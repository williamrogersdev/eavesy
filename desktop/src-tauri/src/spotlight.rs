//! The search window: ranking by how often and how recently things are used, app launcher,
//! file finder, and native floating panel shared between the Eavesy Spotlight UI,
//! Eavesy's built-in AI assistant, and the local loopback MCP server
//! (`127.0.0.1:7842`).

// tauri-nspanel re-exports legacy cocoa/objc crates whose msg_send! trips unexpected_cfgs.
#![allow(deprecated, unexpected_cfgs)]

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{OnceLock, RwLock};
use std::time::{Duration, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::sqlite::{self, SpotlightUsageRow, SPOTLIGHT_HALF_LIFE_MS};
use crate::frame::Framed;
use crate::store;

pub const LABEL: &str = "spotlight";
const SIZE: (f64, f64) = (680.0, 470.0);
/// The smallest you can drag it to.
const MIN_SIZE: (f64, f64) = (620.0, 380.0);
/// The bar, a line below it and the foot.
const MIN_FIT: f64 = 150.0;
/// Set while the window is fitted to an answer.
static FIT: std::sync::Mutex<Option<Fit>> = std::sync::Mutex::new(None);
/// Whether the window is on screen with the conversation in it, not the search or another tool.
static ANSWERING: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Copy, Debug, PartialEq)]
struct Fit {
    /// The height you gave the window.
    full: f64,
    /// The height the answer gave it.
    shown: f64,
}

/// Refresh full app discovery at most once every 5 minutes unless forced.
const APP_CACHE_TTL_MS: i64 = 5 * 60 * 1_000;

/// A list younger than this is not made again for a name that isn't in it.
const APP_RECHECK_MS: i64 = 10 * 1_000;

/* -------------------------------------------------------------------------- */
/*  Data Types                                                                */
/* -------------------------------------------------------------------------- */

/// Raw app entry returned by `SwiftAudio --apps`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDiscoveredApp {
    name: String,
    path: String,
    bundle_id: Option<String>,
    category: Option<String>,
    icon_path: Option<String>,
    is_running: bool,
    is_active: bool,
    pid: Option<i32>,
    last_used_ms: Option<i64>,
    use_count: Option<i64>,
}

/// Lightweight running-app record returned by `SwiftAudio --running-apps`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunningAppInfo {
    path: Option<String>,
    bundle_id: Option<String>,
    #[allow(dead_code)]
    name: Option<String>,
    pid: i32,
    is_active: bool,
}

/// Enriched macOS application with smart ranking metadata for UI + AI agents.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacApp {
    pub id: String,
    pub name: String,
    pub path: String,
    pub bundle_id: Option<String>,
    pub category: Option<String>,
    pub icon_path: Option<String>,
    pub is_running: bool,
    pub is_active: bool,
    pub pid: Option<i32>,
    pub last_used_ms: Option<i64>,
    pub use_count: i64,
    pub launch_count: i64,
    pub frecency: f64,
    pub is_favorite: bool,
    pub favorite_order: Option<i64>,
    pub query_affinities: HashMap<String, i64>,
    pub smart_score: f64,
}

/// Local file or folder found via macOS Spotlight (`mdfind`) or path browsing.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileResult {
    pub id: String,
    pub name: String,
    pub path: String,
    pub parent_display: String,
    pub is_dir: bool,
    pub extension: Option<String>,
    pub size_bytes: Option<u64>,
    pub modified_ms: Option<i64>,
    pub kind_label: String,
}

/// Snapshot sent to the Spotlight renderer when opened or refreshed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotlightSnapshot {
    pub apps: Vec<MacApp>,
    pub usage: HashMap<String, SpotlightUsageRow>,
    pub favorites: Vec<String>,
    pub refreshed_at_ms: i64,
}

/// Eavesy capture/recording search hit exposed to Spotlight + AI agents.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureHit {
    pub id: String,
    pub title: String,
    pub source: String,
    pub status: String,
    pub started_at_ms: i64,
    pub duration_sec: i64,
    pub summary: Option<String>,
    pub transcript_excerpt: Option<String>,
    pub folder_path: Option<String>,
    pub has_audio: bool,
    pub has_video: bool,
    pub score: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedSearchResponse {
    pub query: String,
    pub apps: Vec<MacApp>,
    pub files: Vec<FileResult>,
    pub captures: Vec<CaptureHit>,
    pub favorites: Vec<MacApp>,
    pub suggestions: Vec<MacApp>,
}

/* -------------------------------------------------------------------------- */
/*  Native Floating Panel Window (v0.16.0 NSPanel pattern)                    */
/* -------------------------------------------------------------------------- */

pub fn install(app: &AppHandle) -> Result<(), String> {
    let window = tauri::WebviewWindowBuilder::new(
        app,
        LABEL,
        tauri::WebviewUrl::App("spotlight.html".into()),
    )
    .title("Eavesy Spotlight")
    .inner_size(SIZE.0, SIZE.1)
    .transparent(true)
    .decorations(false)
    .always_on_top(true)
    .visible_on_all_workspaces(true)
    .skip_taskbar(true)
    .min_inner_size(MIN_SIZE.0, MIN_SIZE.1).resizable(true)
    .shadow(true)
    .focused(false)
    .visible(false)
    .accept_first_mouse(true)
    .build()
    .map_err(|e| format!("could not build the spotlight panel: {e}"))?;
    let _ = window.resize_to(SIZE.0, SIZE.1);
    imp::install(app, &window)
}

pub fn toggle(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if is_visible(&handle) {
            hide_on_main(&handle, true);
        } else {
            show_on_main(&handle, Opened::default());
        }
    });
}

pub fn open(app: &AppHandle) {
    open_with(app, Opened::default());
}

/// What the search box opens with: text already typed (from the floating
/// bar) and a mode. `was_visible` is set when it was already open, so the
/// box keeps what's typed unless it was given new text or a mode.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub query: Option<String>,
    pub mode: Option<OpenMode>,
    pub was_visible: bool,
    /// A spoken request belongs in the review editor, never the search box.
    pub prompt: Option<Prompt>,
}

#[derive(Serialize, Clone, Debug)]
pub struct Prompt {
    pub exclude: String,
    pub instruction: String,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum OpenMode {
    /// The Quick note shortcut: "Save as note" comes first.
    Note,
    /// Talk to Eavesy: the window opens listening, and the answer grows below.
    Talk,
}

impl OpenMode {
    /// Only known modes; anything else opens the plain search box.
    pub fn parse(mode: Option<&str>) -> Option<Self> {
        match mode {
            Some("note") => Some(Self::Note),
            Some("talk") => Some(Self::Talk),
            _ => None,
        }
    }
}

pub fn open_with(app: &AppHandle, opened: Opened) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || show_on_main(&handle, opened));
}

pub fn is_visible(app: &AppHandle) -> bool {
    imp::is_visible(app)
}

/// Whether an answer would be seen in the search window. Its page says so whenever the
/// conversation comes and goes (`spotlight_fit`), and closing the window ends it.
pub fn shows_answers() -> bool {
    ANSWERING.load(Ordering::SeqCst)
}

/// Opens the window for a Talk to Eavesy, unless you're already in the panel's own conversation.
pub fn open_to_talk(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if !crate::panel::is_visible(&handle) {
            show_on_main(&handle, Opened { mode: Some(OpenMode::Talk), ..Default::default() });
        }
    });
}

fn origin(area: (f64, f64, f64, f64), size: (f64, f64)) -> (f64, f64) {
    let x = area.0 + ((area.2 - size.0) / 2.0).max(0.0);
    let y = area.1 + ((area.3 - size.1) * 0.22).max(24.0);
    (x.round(), y.round())
}

fn place(app: &AppHandle, window: &tauri::WebviewWindow) {
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|point| app.monitor_from_point(point.x, point.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let area = (
        area.position.x as f64 / scale,
        area.position.y as f64 / scale,
        area.size.width as f64 / scale,
        area.size.height as f64 / scale,
    );
    let (x, y) = origin(area, SIZE);
    crate::frame::restore(app, window, area, (x, y, SIZE.0, SIZE.1));
}

fn show_on_main(app: &AppHandle, mut opened: Opened) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    let was_visible = is_visible(app);
    if !was_visible {
        place(app, &window);
        crate::came_from::note(app);
    }
    imp::show(app, &window);
    crate::app_menu::activate();
    opened.was_visible = was_visible;
    let _ = app.emit_to(LABEL, "spotlight:opened", opened);
}

/// How tall the window is for an answer that needs `wanted`: never more than you gave it.
fn fitted(wanted: f64, full: f64) -> f64 {
    if wanted.is_finite() { wanted.clamp(MIN_FIT.min(full), full) } else { full }
}

/// The height you gave the window: the one from before the answer, or the one you dragged it to since.
fn full_height(fit: Option<Fit>, height: f64) -> f64 {
    match fit {
        Some(fit) if (height - fit.shown).abs() < 1.5 => fit.full,
        Some(_) => height.max(MIN_SIZE.1),
        None => height,
    }
}

/// Fits the window to Eavesy's answer, its top edge staying put, or with none gives it back its
/// own height. Main thread only. On Linux a window's size comes later, or not at all, so there
/// it keeps the one it has.
fn fit_on_main(app: &AppHandle, wanted: Option<f64>) {
    ANSWERING.store(wanted.is_some(), Ordering::SeqCst);
    if cfg!(target_os = "linux") {
        return;
    }
    let Some(window) = app.get_webview_window(LABEL) else { return };
    let Some((_, _, width, height)) = window.frame() else { return };
    let mut fit = FIT.lock().unwrap_or_else(|e| e.into_inner());
    if fit.is_none() && wanted.is_none() {
        return;
    }
    let full = full_height(*fit, height);
    let height = wanted.map_or(full, |wanted| fitted(wanted, full));
    *fit = wanted.map(|_| Fit { full, shown: height });
    // Its least height would hold it open. You can't drag it shorter than a short answer.
    let _ = window.set_min_size(Some(tauri::LogicalSize::new(MIN_SIZE.0, height.min(MIN_SIZE.1))));
    let _ = window.resize_to(width, height);
}

fn hide_on_main(app: &AppHandle, restore_focus: bool) {
    if !is_visible(app) {
        return;
    }
    // What's remembered is the size you gave it, not an answer's.
    fit_on_main(app, None);
    crate::frame::remember(app, LABEL);
    let returns = restore_focus
        && !crate::clipboard::is_visible(app)
        && !crate::came_from::keeps_keyboard(app, LABEL);
    crate::came_from::close(app, returns, imp::hide);
}

fn hide_spotlight_nonblocking(app: &AppHandle, restore_focus: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        hide_on_main(&handle, restore_focus);
    });
}

#[cfg(target_os = "macos")]
mod imp {
    use tauri::{AppHandle, WebviewWindow};
    use tauri_nspanel::{
        cocoa::appkit::NSWindowCollectionBehavior, panel_delegate, ManagerExt, WebviewWindowExt,
    };
    use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial, NSVisualEffectState};

    const NONACTIVATING_PANEL: i32 = 1 << 7;
    const LEVEL: i32 = 26;

    pub fn install(app: &AppHandle, window: &WebviewWindow) -> Result<(), String> {
        apply_vibrancy(
            window,
            NSVisualEffectMaterial::HudWindow,
            Some(NSVisualEffectState::Active),
            Some(22.0),
        )
        .map_err(|e| format!("failed to apply spotlight vibrancy: {e}"))?;
        let panel = window
            .to_panel()
            .map_err(|e| format!("failed to convert the spotlight window to a panel: {e}"))?;
        panel.set_style_mask(NONACTIVATING_PANEL | (1 << 3)); // NSWindowStyleMaskResizable
        panel.set_level(LEVEL);
        panel.set_collection_behaviour(
            NSWindowCollectionBehavior::NSWindowCollectionBehaviorCanJoinAllSpaces
                | NSWindowCollectionBehavior::NSWindowCollectionBehaviorStationary
                | NSWindowCollectionBehavior::NSWindowCollectionBehaviorFullScreenAuxiliary
                | NSWindowCollectionBehavior::NSWindowCollectionBehaviorIgnoresCycle,
        );
        let delegate = panel_delegate!(EavesySpotlightDelegate { window_did_resign_key });
        let handle = app.clone();
        delegate.set_listener(Box::new(move |name: String| {
            if name == "window_did_resign_key" && !crate::panel::is_yielding() {
                let close = handle.clone();
                let _ = handle.run_on_main_thread(move || super::hide_on_main(&close, false));
            }
        }));
        panel.set_delegate(delegate);
        panel.set_released_when_closed(false);
        Ok(())
    }

    pub fn show(app: &AppHandle, _window: &WebviewWindow) {
        if let Ok(panel) = app.get_webview_panel(super::LABEL) {
            crate::panel::show_with_keyboard(&panel);
        }
    }

    pub fn hide(app: &AppHandle) {
        if let Ok(panel) = app.get_webview_panel(super::LABEL) {
            panel.order_out(None);
        }
    }

    pub fn is_visible(app: &AppHandle) -> bool {
        app.get_webview_panel(super::LABEL)
            .map(|panel| panel.is_visible())
            .unwrap_or(false)
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use tauri::{AppHandle, Manager, WebviewWindow};

    pub fn install(_app: &AppHandle, _window: &WebviewWindow) -> Result<(), String> {
        Ok(())
    }

    pub fn show(_app: &AppHandle, window: &WebviewWindow) {
        #[cfg(target_os = "linux")]
        let _ = crate::linux::windows::show_with_keyboard(window);
        #[cfg(not(target_os = "linux"))]
        {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }

    pub fn hide(app: &AppHandle) {
        if let Some(window) = app.get_webview_window(super::LABEL) {
            let _ = window.hide();
        }
    }

    pub fn is_visible(app: &AppHandle) -> bool {
        app.get_webview_window(super::LABEL)
            .and_then(|window| window.is_visible().ok())
            .unwrap_or(false)
    }
}

/* -------------------------------------------------------------------------- */
/*  App Discovery & Caching                                                   */
/* -------------------------------------------------------------------------- */

#[derive(Default)]
struct AppCache {
    raw_apps: Vec<RawDiscoveredApp>,
    refreshed_at_ms: i64,
}

static APP_CACHE: OnceLock<RwLock<AppCache>> = OnceLock::new();

fn cache() -> &'static RwLock<AppCache> {
    APP_CACHE.get_or_init(|| RwLock::new(AppCache::default()))
}

fn icon_cache_dir(app: &AppHandle) -> Option<PathBuf> {
    let base = app
        .path()
        .app_cache_dir()
        .or_else(|_| app.path().app_data_dir())
        .ok()?;
    let dir = base.join("app-icons");
    let _ = std::fs::create_dir_all(&dir);
    Some(dir)
}

/// Warm the app index and cached Retina icons in the background on startup so
/// the first ⌘Space press opens with zero latency.
pub fn warm_cache(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let _ = refresh_app_cache(&app).await;
    });
}

async fn refresh_app_cache(app: &AppHandle) -> Result<Vec<RawDiscoveredApp>, String> {
    let icon_dir = icon_cache_dir(app);
    if let Some(dir) = &icon_dir {
        let _ = app.asset_protocol_scope().allow_directory(dir, false);
    }

    let discovered = discover_apps(app, icon_dir.as_deref()).await;
    let now = chrono::Utc::now().timestamp_millis();
    if let Ok(mut guard) = cache().write() {
        guard.raw_apps = discovered.clone();
        guard.refreshed_at_ms = now;
    }
    let _ = app.emit_to(LABEL, "spotlight:apps-updated", ());
    Ok(discovered)
}

async fn discover_apps(app: &AppHandle, icon_dir: Option<&Path>) -> Vec<RawDiscoveredApp> {
    #[cfg(target_os = "macos")]
    {
        if let Ok(bin) = crate::audio::capture_bin(app) {
            let mut cmd = tokio::process::Command::new(bin);
            cmd.arg("--apps");
            if let Some(dir) = icon_dir {
                cmd.arg("--icon-dir").arg(dir);
            }
            cmd.kill_on_drop(true);
            if let Ok(Ok(output)) =
                tokio::time::timeout(Duration::from_secs(12), cmd.output()).await
            {
                if output.status.success() {
                    if let Ok(parsed) =
                        serde_json::from_slice::<Vec<RawDiscoveredApp>>(&output.stdout)
                    {
                        if !parsed.is_empty() {
                            return parsed;
                        }
                    }
                }
            }
        }
        discover_apps_fallback()
    }
    #[cfg(target_os = "linux")]
    {
        let _ = app;
        let icons = icon_dir.map(Path::to_path_buf);
        let found = tokio::task::spawn_blocking(move || {
            crate::linux::apps::installed()
                .into_iter()
                .map(|app| RawDiscoveredApp {
                    icon_path: icons.as_deref().and_then(|folder| crate::linux::apps::cache_icon(&app, folder)),
                    name: app.name,
                    path: app.path,
                    bundle_id: Some(app.id),
                    category: None,
                    is_running: false,
                    is_active: false,
                    pid: None,
                    last_used_ms: None,
                    use_count: None,
                })
                .collect()
        });
        found.await.unwrap_or_default()
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (app, icon_dir);
        Vec::new()
    }
}

#[cfg(target_os = "macos")]
async fn fetch_running_apps(app: &AppHandle) -> Option<Vec<RunningAppInfo>> {
    let bin = crate::audio::capture_bin(app).ok()?;
    let mut cmd = tokio::process::Command::new(bin);
    cmd.arg("--running-apps").kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(2), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    serde_json::from_slice::<Vec<RunningAppInfo>>(&output.stdout).ok()
}

/// Pure-Rust `.app` directory scanner used if the Swift sidecar is unavailable.
#[cfg(target_os = "macos")]
fn discover_apps_fallback() -> Vec<RawDiscoveredApp> {
    let mut roots = vec![
        PathBuf::from("/Applications"),
        PathBuf::from("/System/Applications"),
        PathBuf::from("/System/Applications/Utilities"),
        PathBuf::from("/System/Library/CoreServices/Applications"),
    ];
    if let Some(home) = dirs::home_dir() {
        roots.push(home.join("Applications"));
    }

    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for root in roots {
        scan_apps_dir(&root, 0, 2, &mut seen, &mut out);
    }
    let finder = PathBuf::from("/System/Library/CoreServices/Finder.app");
    if finder.exists() {
        push_fallback_app(&finder, &mut seen, &mut out);
    }
    out.sort_by_key(|a| a.name.to_lowercase());
    out
}

#[cfg(target_os = "macos")]
fn scan_apps_dir(
    dir: &Path,
    depth: usize,
    max_depth: usize,
    seen: &mut HashSet<String>,
    out: &mut Vec<RawDiscoveredApp>,
) {
    if depth > max_depth {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("app") {
            push_fallback_app(&path, seen, out);
            continue;
        }
        if depth < max_depth && path.is_dir() {
            scan_apps_dir(&path, depth + 1, max_depth, seen, out);
        }
    }
}

#[cfg(target_os = "macos")]
fn push_fallback_app(
    path: &Path,
    seen: &mut HashSet<String>,
    out: &mut Vec<RawDiscoveredApp>,
) {
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let path_str = canonical.to_string_lossy().into_owned();
    if !seen.insert(path_str.clone()) {
        return;
    }
    let name = canonical
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("App")
        .to_string();
    out.push(RawDiscoveredApp {
        name,
        path: path_str,
        bundle_id: None,
        category: None,
        icon_path: None,
        is_running: false,
        is_active: false,
        pid: None,
        last_used_ms: None,
        use_count: None,
    });
}

/// Build the full enriched Spotlight snapshot (apps + usage + favorites),
/// refreshing running-app indicators live and refreshing the full bundle list
/// in the background whenever the TTL expires.
pub async fn build_snapshot(
    app: &AppHandle,
    force_refresh: bool,
) -> Result<SpotlightSnapshot, String> {
    let now = chrono::Utc::now().timestamp_millis();
    let (mut raw_apps, refreshed_at_ms) = {
        let guard = cache().read().unwrap_or_else(|e| e.into_inner());
        (guard.raw_apps.clone(), guard.refreshed_at_ms)
    };

    if force_refresh || raw_apps.is_empty() {
        raw_apps = refresh_app_cache(app).await?;
    } else {
        if let Some(dir) = icon_cache_dir(app) {
            let _ = app.asset_protocol_scope().allow_directory(&dir, false);
        }
        #[cfg(target_os = "macos")]
        if let Some(running) = fetch_running_apps(app).await {
            apply_running_state(&mut raw_apps, &running);
        }
        if now - refreshed_at_ms > APP_CACHE_TTL_MS {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = refresh_app_cache(&handle).await;
            });
        }
    }

    let usage_rows = sqlite::load_spotlight_usage(app).unwrap_or_default();
    let favorite_rows = sqlite::load_spotlight_favorites(app).unwrap_or_default();

    let usage_map: HashMap<String, SpotlightUsageRow> = usage_rows
        .into_iter()
        .map(|row| (row.item_key.clone(), row))
        .collect();
    let fav_order: HashMap<String, i64> = favorite_rows
        .iter()
        .map(|row| (row.item_key.clone(), row.sort_order))
        .collect();
    let favorites: Vec<String> = favorite_rows.into_iter().map(|r| r.item_key).collect();

    let mut apps: Vec<MacApp> = raw_apps
        .into_iter()
        .map(|raw| {
            let id = format!("app:{}", raw.path);
            let u = usage_map.get(&id);
            let fav = fav_order.get(&id).copied();
            let eavesy_last_used = u.map(|row| row.last_used_at);
            let eavesy_frecency = u.map(|row| row.frecency).unwrap_or(0.0);
            let launch_count = u.map(|row| row.launch_count).unwrap_or(0);
            let query_affinities = u.map(|row| row.query_affinities.clone()).unwrap_or_default();
            let macos_use_count = raw.use_count.unwrap_or(0).max(0);

            let smart_score = compute_smart_suggestion_score(
                now,
                eavesy_frecency,
                eavesy_last_used,
                raw.last_used_ms,
                macos_use_count,
                raw.is_running,
                &raw.name,
            );

            let last_used_ms = match (eavesy_last_used, raw.last_used_ms) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                (None, None) => None,
            };

            MacApp {
                id,
                name: raw.name,
                path: raw.path,
                bundle_id: raw.bundle_id,
                category: raw.category,
                icon_path: raw.icon_path,
                is_running: raw.is_running,
                is_active: raw.is_active,
                pid: raw.pid,
                last_used_ms,
                use_count: macos_use_count,
                launch_count,
                frecency: eavesy_frecency,
                is_favorite: fav.is_some(),
                favorite_order: fav,
                query_affinities,
                smart_score,
            }
        })
        .collect();

    apps.sort_by(|a, b| {
        b.smart_score
            .partial_cmp(&a.smart_score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(SpotlightSnapshot {
        apps,
        usage: usage_map,
        favorites,
        refreshed_at_ms: now,
    })
}

#[cfg(target_os = "macos")]
fn apply_running_state(apps: &mut [RawDiscoveredApp], running: &[RunningAppInfo]) {
    let mut by_path: HashMap<&str, &RunningAppInfo> = HashMap::new();
    let mut by_bundle: HashMap<&str, &RunningAppInfo> = HashMap::new();
    for r in running {
        if let Some(p) = r.path.as_deref() {
            by_path.insert(p, r);
        }
        if let Some(b) = r.bundle_id.as_deref() {
            by_bundle.insert(b, r);
        }
    }
    for app in apps.iter_mut() {
        let hit = by_path
            .get(app.path.as_str())
            .copied()
            .or_else(|| app.bundle_id.as_deref().and_then(|b| by_bundle.get(b).copied()));
        if let Some(info) = hit {
            app.is_running = true;
            app.is_active = info.is_active;
            app.pid = Some(info.pid);
        } else {
            app.is_running = false;
            app.is_active = false;
            app.pid = None;
        }
    }
}

/* -------------------------------------------------------------------------- */
/*  Smart Ranking & Fuzzy Matching                                            */
/* -------------------------------------------------------------------------- */

fn recency_boost(now_ms: i64, last_used_ms: Option<i64>, max_pts: f64) -> f64 {
    let Some(used) = last_used_ms else {
        return 0.0;
    };
    let age_ms = (now_ms - used).max(0) as f64;
    let minutes = age_ms / 60_000.0;
    let factor = if minutes < 15.0 {
        1.0
    } else if minutes < 120.0 {
        0.78
    } else if minutes < 24.0 * 60.0 {
        0.52
    } else if minutes < 3.0 * 24.0 * 60.0 {
        0.30
    } else if minutes < 7.0 * 24.0 * 60.0 {
        0.18
    } else if minutes < 30.0 * 24.0 * 60.0 {
        0.08
    } else {
        0.02
    };
    max_pts * factor
}

fn cold_start_prior(name: &str) -> f64 {
    match name.to_lowercase().as_str() {
        "eavesy" | "finder" | "safari" | "google chrome" | "brave browser" | "arc" | "firefox" => {
            2.5
        }
        "slack" | "claude" | "chatgpt" | "gemini" | "terminal" | "iterm" | "ghostty" | "cursor"
        | "visual studio code" | "notes" | "messages" | "mail" | "calendar" | "system settings" => {
            2.0
        }
        _ => 0.0,
    }
}

/// Computes the smart Suggestion / popularity score for an app at `now_ms`.
/// Combines Eavesy learned frecency (7-day half-life), macOS Spotlight
/// `kMDItemLastUsedDate` recency + `kMDItemUseCount` popularity, currently
/// running app boost, and a tiny cold-start prior.
pub fn compute_smart_suggestion_score(
    now_ms: i64,
    eavesy_frecency: f64,
    eavesy_last_used_ms: Option<i64>,
    macos_last_used_ms: Option<i64>,
    macos_use_count: i64,
    is_running: bool,
    name: &str,
) -> f64 {
    let decayed_frecency = if let Some(last) = eavesy_last_used_ms {
        let elapsed = (now_ms - last).max(0) as f64;
        eavesy_frecency * 0.5_f64.powf(elapsed / SPOTLIGHT_HALF_LIFE_MS)
    } else {
        eavesy_frecency
    };
    let eavesy_freq_pts = (decayed_frecency * 32.0).min(180.0);

    let eavesy_rec = recency_boost(now_ms, eavesy_last_used_ms, 58.0);
    let macos_rec = recency_boost(now_ms, macos_last_used_ms, 46.0);
    let recency_pts = eavesy_rec.max(macos_rec) + 0.25 * eavesy_rec.min(macos_rec);

    let macos_pop_pts = if macos_use_count > 0 {
        ((macos_use_count as f64) + 1.0).ln() * 11.5
    } else {
        0.0
    }
    .min(96.0);

    let running_pts = if is_running { 14.0 } else { 0.0 };

    eavesy_freq_pts + recency_pts + macos_pop_pts + running_pts + cold_start_prior(name)
}

/// Fuzzy match score against a title (and optional extra text).
pub fn fuzzy_match_score(query: &str, title: &str, extra: &str) -> Option<f64> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return Some(0.0);
    }
    let t = title.to_lowercase();

    if t == q {
        return Some(1000.0);
    }
    if t.starts_with(&q) {
        let tightness = (q.len() as f64 / t.len().max(1) as f64) * 60.0;
        return Some(850.0 + tightness);
    }

    // The same letters with different spacing ("chat gpt" -> "ChatGPT", "vscode" -> "VS Code").
    let squash = |text: &str| text.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>();
    let (squashed_query, squashed_title) = (squash(&q), squash(&t));
    if squashed_query.len() >= 3 && (squashed_query != q || squashed_title != t) {
        if squashed_title == squashed_query {
            return Some(980.0);
        }
        if squashed_title.starts_with(&squashed_query) {
            let tightness = (squashed_query.len() as f64 / squashed_title.len().max(1) as f64) * 60.0;
            return Some(830.0 + tightness);
        }
    }

    let words: Vec<&str> = t
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    if words.len() > 1 {
        let initials: String = words.iter().filter_map(|w| w.chars().next()).collect();
        if initials == q {
            return Some(800.0);
        }
        if initials.starts_with(&q) {
            return Some(760.0);
        }
    }

    if let Some(pos) = words.iter().position(|w| w.starts_with(&q)) {
        // A whole word ("screenshot" in "Take screenshot") beats the start of one ("screenshots").
        let whole = if words[pos] == q { 10.0 } else { 0.0 };
        return Some(730.0 - (pos as f64 * 12.0).min(60.0) + whole);
    }

    if let Some(idx) = t.find(&q) {
        return Some(560.0 - (idx as f64 * 3.0).min(80.0));
    }

    if let Some(sub) = subsequence_score(&q, &t) {
        return Some(sub);
    }

    let hay = if extra.is_empty() {
        t.clone()
    } else {
        format!("{t} {}", extra.to_lowercase())
    };
    if !extra.is_empty() && extra.to_lowercase().contains(&q) {
        return Some(180.0);
    }
    let tokens: Vec<&str> = q.split_whitespace().collect();
    if tokens.len() > 1 && tokens.iter().all(|tok| hay.contains(tok)) {
        return Some(150.0);
    }

    None
}

fn subsequence_score(query: &str, target: &str) -> Option<f64> {
    let q_chars: Vec<char> = query.chars().collect();
    let t_chars: Vec<char> = target.chars().collect();
    if q_chars.len() > t_chars.len() || q_chars.is_empty() {
        return None;
    }

    let mut qi = 0;
    let mut prev_match: Option<usize> = None;
    let mut consecutive = 0;
    let mut bonus = 0.0;
    let mut first_match = 0;

    for (ti, &tc) in t_chars.iter().enumerate() {
        if tc == q_chars[qi] {
            if qi == 0 {
                first_match = ti;
            }
            let at_word_start = ti == 0 || !t_chars[ti - 1].is_alphanumeric();
            if at_word_start {
                bonus += 24.0;
            }
            if let Some(prev) = prev_match {
                if ti == prev + 1 {
                    consecutive += 1;
                    bonus += 18.0 + (consecutive as f64 * 4.0).min(20.0);
                } else {
                    consecutive = 0;
                    let gap = (ti - prev - 1) as f64;
                    bonus -= (gap * 3.5).min(30.0);
                }
            }
            prev_match = Some(ti);
            qi += 1;
            if qi == q_chars.len() {
                break;
            }
        }
    }
    if qi < q_chars.len() {
        return None;
    }
    let span = (prev_match.unwrap_or(0) - first_match + 1) as f64;
    let compactness = (q_chars.len() as f64 / span.max(1.0)) * 80.0;
    Some((240.0 + bonus + compactness).clamp(130.0, 510.0))
}

pub fn query_affinity_bonus(query: &str, affinities: &HashMap<String, i64>) -> f64 {
    let q = query.trim().to_lowercase();
    if q.is_empty() || affinities.is_empty() {
        return 0.0;
    }
    let mut bonus = 0.0;
    if let Some(&exact) = affinities.get(&q) {
        bonus += (exact.min(10) as f64) * 200.0;
    }
    for (k, &count) in affinities {
        if k != &q && k.starts_with(&q) {
            bonus += (count.min(10) as f64) * 45.0;
        }
    }
    bonus.min(2200.0)
}

pub fn rank_apps(apps: &[MacApp], query: &str, limit: usize) -> Vec<MacApp> {
    let q = query.trim();
    if q.is_empty() {
        let mut out = apps.to_vec();
        out.sort_by(|a, b| {
            b.smart_score
                .partial_cmp(&a.smart_score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        out.truncate(limit);
        return out;
    }

    let mut scored: Vec<(f64, MacApp)> = apps
        .iter()
        .filter_map(|app| {
            let extra = app.bundle_id.as_deref().unwrap_or("");
            let text_score = fuzzy_match_score(q, &app.name, extra)?;
            let affinity = query_affinity_bonus(q, &app.query_affinities);
            let fav_boost = if app.is_favorite { 45.0 } else { 0.0 };
            let running_boost = if app.is_running { 15.0 } else { 0.0 };
            let popularity = app.smart_score.min(220.0) * 0.9;
            let total = text_score + affinity + fav_boost + running_boost + popularity;
            Some((total, app.clone()))
        })
        .collect();

    scored.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.name.to_lowercase().cmp(&b.1.name.to_lowercase()))
    });
    scored.into_iter().take(limit).map(|(_, a)| a).collect()
}

/* -------------------------------------------------------------------------- */
/*  Spotlight File & Folder Search (`mdfind` + Path Browsing)                 */
/* -------------------------------------------------------------------------- */

const IGNORED_PATH_FRAGMENTS: &[&str] = &[
    "/node_modules/",
    "/.git/",
    "/.Trash/",
    "/target/debug/",
    "/target/release/",
    "/.cargo/",
    "/.npm/",
    "/.bun/",
    "/.cache/",
    "/.next/",
    "/.venv/",
    "/__pycache__/",
    "/dist/",
];

pub(crate) fn is_noisy_path(path: &str) -> bool {
    if path.ends_with(".app") || path.ends_with(".localized") {
        return true;
    }
    // Skip ~/Library internals (HTTPStorages, Caches, pnpm store, etc.) while
    // keeping iCloud Drive (~/Library/Mobile Documents/) searchable.
    if path.contains("/Library/") && !path.contains("/Library/Mobile Documents/") {
        return true;
    }
    IGNORED_PATH_FRAGMENTS.iter().any(|frag| path.contains(frag))
}

fn escape_mdfind_literal(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' | '\'' | '"' | '*' | '?' => {
                out.push('\\');
                out.push(ch);
            }
            '\n' | '\r' | '\0' => {}
            _ => out.push(ch),
        }
    }
    out
}

fn format_parent_display(path: &Path, home: Option<&Path>) -> String {
    let parent = path.parent().unwrap_or(path);
    if let Some(h) = home {
        if let Ok(rel) = parent.strip_prefix(h) {
            if rel.as_os_str().is_empty() {
                return "~".to_string();
            }
            return format!("~/{}", rel.to_string_lossy());
        }
    }
    parent.to_string_lossy().into_owned()
}

fn file_kind_label(is_dir: bool, ext: Option<&str>) -> String {
    if is_dir {
        return "Folder".to_string();
    }
    match ext.map(|e| e.to_lowercase()).as_deref() {
        Some("pdf") => "PDF".into(),
        Some("md" | "markdown" | "txt" | "rtf") => "Document".into(),
        Some("doc" | "docx" | "pages") => "Document".into(),
        Some("xls" | "xlsx" | "csv" | "numbers") => "Spreadsheet".into(),
        Some("ppt" | "pptx" | "key") => "Presentation".into(),
        Some("png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "heic" | "avif") => "Image".into(),
        Some("mp4" | "mov" | "mkv" | "webm" | "avi") => "Video".into(),
        Some("m4a" | "mp3" | "wav" | "aac" | "flac" | "ogg") => "Audio".into(),
        Some("zip" | "tar" | "gz" | "dmg" | "pkg") => "Archive".into(),
        Some(
            "ts" | "tsx" | "js" | "jsx" | "rs" | "swift" | "py" | "go" | "json" | "toml" | "yaml"
            | "yml" | "sql" | "html" | "css",
        ) => "Code".into(),
        Some(other) if !other.is_empty() => other.to_uppercase(),
        _ => "File".into(),
    }
}

fn build_file_result(path: &Path, home: Option<&Path>) -> Option<FileResult> {
    let meta = std::fs::metadata(path).ok()?;
    let is_dir = meta.is_dir();
    let name = path.file_name()?.to_string_lossy().into_owned();
    let path_str = path.to_string_lossy().into_owned();
    let extension = if is_dir {
        None
    } else {
        path.extension().and_then(|e| e.to_str()).map(str::to_string)
    };
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64);
    let size_bytes = if is_dir { None } else { Some(meta.len()) };
    let kind_label = file_kind_label(is_dir, extension.as_deref());
    let parent_display = format_parent_display(path, home);

    Some(FileResult {
        id: format!("file:{path_str}"),
        name,
        path: path_str,
        parent_display,
        is_dir,
        extension,
        size_bytes,
        modified_ms,
        kind_label,
    })
}

fn browse_path(query: &str, limit: usize) -> Vec<FileResult> {
    let home = dirs::home_dir();
    let expanded = if query == "~" {
        home.clone().unwrap_or_else(|| PathBuf::from("/"))
    } else if let Some(rest) = query.strip_prefix("~/") {
        home.clone()
            .unwrap_or_else(|| PathBuf::from("/"))
            .join(rest)
    } else {
        PathBuf::from(query)
    };

    let (dir, prefix) = if expanded.is_dir() && (query.ends_with('/') || query == "~") {
        (expanded, String::new())
    } else {
        let parent = expanded
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("/"));
        let stem = expanded
            .file_name()
            .map(|n| n.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        (parent, stem)
    };

    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut results: Vec<FileResult> = entries
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let name = p.file_name()?.to_string_lossy().to_lowercase();
            if name.starts_with('.') && !prefix.starts_with('.') {
                return None;
            }
            if !prefix.is_empty() && !name.contains(&prefix) {
                return None;
            }
            build_file_result(&p, home.as_deref())
        })
        .collect();

    results.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    results.truncate(limit);
    results
}

pub async fn search_files(
    query: &str,
    limit: usize,
    directory: Option<&str>,
) -> Vec<FileResult> {
    let q = query.trim();
    if q.is_empty() {
        return Vec::new();
    }
    let capped_limit = limit.clamp(1, 50);

    if q.starts_with('/') || q.starts_with('~') {
        return browse_path(q, capped_limit);
    }
    if q.len() < 2 {
        return Vec::new();
    }

    #[cfg(target_os = "macos")]
    {
        let home = dirs::home_dir();
        let scope_dir = directory
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
            .or_else(|| home.clone())
            .unwrap_or_else(|| PathBuf::from("/"));

        let escaped = escape_mdfind_literal(q);
        let name_expr = format!("kMDItemFSName == '*{escaped}*'cdw");

        let mut raw_paths: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();

        if let Some(lines) = run_mdfind(&scope_dir, &name_expr).await {
            for line in lines {
                if !is_noisy_path(&line) && seen.insert(line.clone()) {
                    raw_paths.push(line);
                    if raw_paths.len() >= capped_limit * 4 {
                        break;
                    }
                }
            }
        }

        if raw_paths.len() < capped_limit && q.len() >= 3 {
            if let Some(lines) = run_mdfind(&scope_dir, q).await {
                for line in lines {
                    if !is_noisy_path(&line) && seen.insert(line.clone()) {
                        raw_paths.push(line);
                        if raw_paths.len() >= capped_limit * 5 {
                            break;
                        }
                    }
                }
            }
        }

        let now = chrono::Utc::now().timestamp_millis();
        let mut scored: Vec<(f64, FileResult)> = raw_paths
            .into_iter()
            .filter_map(|p| {
                let res = build_file_result(Path::new(&p), home.as_deref())?;
                let name_score =
                    fuzzy_match_score(q, &res.name, &res.parent_display).unwrap_or(60.0);
                let recency = recency_boost(now, res.modified_ms, 55.0);
                let dir_bonus = if res.is_dir { 12.0 } else { 0.0 };
                Some((name_score + recency + dir_bonus, res))
            })
            .collect();

        scored.sort_by(|a, b| {
            b.0.partial_cmp(&a.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.1.name.to_lowercase().cmp(&b.1.name.to_lowercase()))
        });
        scored
            .into_iter()
            .take(capped_limit)
            .map(|(_, r)| r)
            .collect()
    }

    #[cfg(target_os = "linux")]
    {
        let home = dirs::home_dir();
        let root = directory.map(PathBuf::from).filter(|path| path.is_dir()).or_else(|| home.clone()).unwrap_or_else(|| PathBuf::from("/"));
        let query = q.to_string();
        let found = tokio::task::spawn_blocking(move || crate::linux::find_files(&root, &query, capped_limit * 4, Duration::from_millis(900)));
        let now = chrono::Utc::now().timestamp_millis();
        let mut scored: Vec<(f64, FileResult)> = found
            .await
            .unwrap_or_default()
            .iter()
            .filter(|path| !is_noisy_path(path))
            .filter_map(|path| {
                let file = build_file_result(Path::new(path), home.as_deref())?;
                let name = fuzzy_match_score(q, &file.name, &file.parent_display).unwrap_or(60.0);
                Some((name + recency_boost(now, file.modified_ms, 55.0) + if file.is_dir { 12.0 } else { 0.0 }, file))
            })
            .collect();
        scored.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.name.to_lowercase().cmp(&b.1.name.to_lowercase())));
        scored.into_iter().take(capped_limit).map(|(_, file)| file).collect()
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = directory;
        Vec::new()
    }
}

#[cfg(target_os = "macos")]
async fn run_mdfind(scope_dir: &Path, query: &str) -> Option<Vec<String>> {
    let mut cmd = tokio::process::Command::new("/usr/bin/mdfind");
    cmd.arg("-onlyin").arg(scope_dir).arg(query);
    cmd.kill_on_drop(true);

    let output = tokio::time::timeout(Duration::from_secs(2), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    Some(
        text.lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(str::to_string)
            .collect(),
    )
}

/* -------------------------------------------------------------------------- */
/*  Eavesy Captures Search & Unified Search (shared with Assistant + MCP)     */
/* -------------------------------------------------------------------------- */

pub fn search_captures(app: &AppHandle, query: &str, limit: usize) -> Vec<CaptureHit> {
    let q = query.trim();
    let capped = limit.clamp(1, 50);
    let recordings = match store::page(app, 0, capped * 2, q, "all", None) {
        Ok(page) => page.items,
        Err(_) => return Vec::new(),
    };

    let mut hits: Vec<CaptureHit> = recordings
        .into_iter()
        .map(|rec| {
            let body = format!(
                "{} {}",
                rec.summary.as_deref().unwrap_or(""),
                rec.transcript.as_deref().unwrap_or("")
            );
            let s = if q.is_empty() {
                0.0
            } else {
                fuzzy_match_score(q, &rec.title, &body).unwrap_or(120.0)
            };
            let excerpt = rec
                .transcript
                .as_deref()
                .map(|t| snippet_around(t, q, 220));
            CaptureHit {
                id: rec.id,
                title: rec.title,
                source: rec.source,
                status: rec.status,
                started_at_ms: rec.started_at_ms,
                duration_sec: rec.duration_sec,
                summary: rec.summary,
                transcript_excerpt: excerpt,
                folder_path: None,
                has_audio: rec.has_audio,
                has_video: rec.has_video,
                score: s,
            }
        })
        .collect();

    hits.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.started_at_ms.cmp(&a.started_at_ms))
    });
    hits.truncate(capped);
    hits
}

fn snippet_around(text: &str, query: &str, max_len: usize) -> String {
    let clean = text.trim();
    if clean.len() <= max_len {
        return clean.to_string();
    }
    let q = query.trim().to_lowercase();
    if !q.is_empty() {
        let lower = clean.to_lowercase();
        if let Some(pos) = lower.find(&q) {
            let start = clean.floor_char_boundary(pos.saturating_sub(60));
            let end = clean.floor_char_boundary((start + max_len).min(clean.len()));
            let prefix = if start > 0 { "…" } else { "" };
            let suffix = if end < clean.len() { "…" } else { "" };
            return format!("{prefix}{}{suffix}", &clean[start..end]);
        }
    }
    let end = clean.floor_char_boundary(max_len.min(clean.len()));
    format!("{}…", &clean[..end])
}

/// Unified search across apps, local files, and Eavesy captures/uploads.
/// Shared by Eavesy's built-in AI assistant and the local MCP server.
pub async fn search_everything(
    app: &AppHandle,
    query: &str,
    limit: usize,
) -> Result<UnifiedSearchResponse, String> {
    let snapshot = build_snapshot(app, false).await?;
    let capped = limit.clamp(1, 30);

    let mut favorites: Vec<MacApp> = snapshot
        .apps
        .iter()
        .filter(|a| a.is_favorite)
        .cloned()
        .collect();
    favorites.sort_by_key(|a| a.favorite_order.unwrap_or(i64::MAX));

    let suggestions: Vec<MacApp> = snapshot
        .apps
        .iter()
        .filter(|a| !a.is_favorite)
        .take(8)
        .cloned()
        .collect();

    let apps = rank_apps(&snapshot.apps, query, capped);
    let files = search_files(query, capped, None).await;
    let captures = search_captures(app, query, capped);

    Ok(UnifiedSearchResponse {
        query: query.to_string(),
        apps,
        files,
        captures,
        favorites,
        suggestions,
    })
}

/* -------------------------------------------------------------------------- */
/*  Launch, File & System Actions                                             */
/* -------------------------------------------------------------------------- */

pub fn open_app_path(
    app: &AppHandle,
    path: &str,
    query: Option<&str>,
    hide_panel: bool,
) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("App path is empty.".to_string());
    }
    let item_key = format!("app:{trimmed}");
    let _ = sqlite::record_spotlight_usage(app, &item_key, "app", query);

    if hide_panel {
        hide_spotlight_nonblocking(app, false);
    }

    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("/usr/bin/open")
            .arg("-a")
            .arg(trimmed)
            .status()
            .map_err(|e| format!("Could not launch application: {e}"))?;
        if !status.success() {
            return Err(format!("macOS could not open '{trimmed}'."));
        }
        Ok(())
    }
    #[cfg(target_os = "linux")]
    return crate::linux::apps::open(trimmed);
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        Err("Launching applications is supported on macOS.".to_string())
    }
}

/// Resolve an app ONLY by exact path, bundle ID, or case-insensitive name and open it.
/// Returns `Ok(None)` when no exact installed app matches, avoiding accidental fuzzy launches.
pub async fn open_app_exact(app: &AppHandle, target: &str) -> Result<Option<MacApp>, String> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err("Provide an application name, bundle ID, or path.".to_string());
    }
    let snapshot = build_snapshot(app, false).await?;
    let matched = snapshot
        .apps
        .iter()
        .find(|a| {
            a.path.eq_ignore_ascii_case(trimmed)
                || a.bundle_id
                    .as_deref()
                    .is_some_and(|b| b.eq_ignore_ascii_case(trimmed))
                || a.name.eq_ignore_ascii_case(trimmed)
        })
        .cloned();
    let Some(found) = matched else {
        return Ok(None);
    };
    open_app_path(app, &found.path, Some(trimmed), false)?;
    Ok(Some(found))
}

/// Resolve an app by exact path, bundle ID, or fuzzy name and open it.
/// How a name an agent gave was matched to an installed app.
#[derive(Debug, Clone)]
pub enum AppChoice {
    /// The path, bundle id or whole name, whichever is in `matched_on`.
    Exact { app: MacApp, matched_on: &'static str },
    /// The name is not exact but one app clearly leads; `others` are the runners-up.
    Closest { app: MacApp, others: Vec<MacApp> },
    /// Several apps fit about as well: none is opened, the caller picks one.
    Unclear { candidates: Vec<MacApp> },
    NotFound,
}

/// A name must match at least this well (the start of a word in the app's name) to be opened without being exact.
const CLEAR_NAME_SCORE: f64 = 650.0;
/// And lead the next app's name match by this much.
const CLEAR_NAME_LEAD: f64 = 60.0;

/// Picks the app `target` names, and never guesses between near-equal matches:
/// "chrome" with Google Chrome and Chrome Canary installed is `Unclear`, since
/// opening the wrong one is worse for an agent than being asked to say which.
pub fn choose_app(apps: &[MacApp], target: &str) -> AppChoice {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return AppChoice::NotFound;
    }
    if let Some(app) = apps.iter().find(|a| a.path.eq_ignore_ascii_case(trimmed)) {
        return AppChoice::Exact { app: app.clone(), matched_on: "path" };
    }
    if let Some(app) = apps.iter().find(|a| a.bundle_id.as_deref().is_some_and(|b| b.eq_ignore_ascii_case(trimmed))) {
        return AppChoice::Exact { app: app.clone(), matched_on: "bundle_id" };
    }
    let named: Vec<&MacApp> = apps.iter().filter(|a| a.name.eq_ignore_ascii_case(trimmed)).collect();
    match named.as_slice() {
        [app] => return AppChoice::Exact { app: (*app).clone(), matched_on: "name" },
        [] => {}
        // Two installs with one name: only a path or bundle id tells them apart.
        several => return AppChoice::Unclear { candidates: several.iter().map(|a| (*a).clone()).collect() },
    }
    let name_score = |a: &MacApp| fuzzy_match_score(trimmed, &a.name, "").unwrap_or(0.0);
    let mut by_name: Vec<(f64, &MacApp)> = apps.iter().map(|a| (name_score(a), a)).filter(|(score, _)| *score > 0.0).collect();
    by_name.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.1.name.to_lowercase().cmp(&b.1.name.to_lowercase())));
    let Some((best, app)) = by_name.first().copied() else {
        // Nothing in any name: a bundle id fragment or a habit is only ever offered, never opened.
        let candidates = rank_apps(apps, trimmed, 5);
        return if candidates.is_empty() { AppChoice::NotFound } else { AppChoice::Unclear { candidates } };
    };
    let others: Vec<MacApp> = by_name.iter().skip(1).take(4).map(|(_, a)| (*a).clone()).collect();
    let next = by_name.get(1).map_or(0.0, |(score, _)| *score);
    // Or it is inside one app's name ("gpt" in ChatGPT) and nothing else comes near.
    let alone = best >= 480.0 && best - next >= 250.0;
    // Another app carries the name as a whole word: "word" is Microsoft Word as much as
    // WordPress, and "code" Visual Studio Code as much as Code Runner. Asked, never guessed.
    let rival = by_name.iter().skip(1).any(|(_, other)| has_word(&other.name, trimmed));
    if rival {
        let mut candidates = vec![app.clone()];
        candidates.extend(others);
        // The app that carries the name as a word is always offered, however far down it ranks.
        for (_, other) in by_name.iter().skip(1).filter(|(_, other)| has_word(&other.name, trimmed)) {
            if !candidates.iter().any(|c| c.path == other.path) {
                candidates.push((*other).clone());
            }
        }
        return AppChoice::Unclear { candidates };
    }
    if alone || (best >= CLEAR_NAME_SCORE && best - next >= CLEAR_NAME_LEAD) {
        return AppChoice::Closest { app: app.clone(), others };
    }
    let mut candidates = vec![app.clone()];
    candidates.extend(others);
    AppChoice::Unclear { candidates }
}

/// Whether `word` is one of the words of `name`, ignoring case: "Word" in "Microsoft Word", not in "WordPress".
fn has_word(name: &str, word: &str) -> bool {
    name.split(|c: char| !c.is_alphanumeric()).any(|part| part.eq_ignore_ascii_case(word))
}

/// What opening an app by name did, for a caller that cannot see the screen.
#[derive(Debug, Clone)]
pub struct AppOpened {
    pub app: MacApp,
    /// "path", "bundle_id", "name" or "closest".
    pub matched_on: &'static str,
    /// Other apps the name could have meant, best first.
    pub others: Vec<MacApp>,
    /// The app in front shortly after, as macOS reports it. None when it is Eavesy or unknown.
    pub frontmost: Option<String>,
    /// Whether that is the app that was asked for.
    pub in_front: bool,
}

/// Whether macOS's name for the app in front is the app that was opened.
pub fn is_front(frontmost: Option<&str>, app: &MacApp) -> bool {
    let bundle_name = Path::new(&app.path).file_stem().and_then(|stem| stem.to_str()).unwrap_or("");
    frontmost.is_some_and(|front| front.eq_ignore_ascii_case(&app.name) || front.eq_ignore_ascii_case(bundle_name))
}

/// `choose_app` among installed apps only (agent_open.rs).
fn choose_installed_app(mut apps: Vec<MacApp>, target: &str, home: Option<&Path>) -> AppChoice {
    apps.retain(|app| crate::agent_open::is_installed(&app.path, home));
    match same_place(&apps, target) {
        Some(path) => choose_app(&apps, &path),
        None => choose_app(&apps, target),
    }
}

/// The apps after a fresh look at the folders. Calls that arrive together share one look,
/// and there is at most one every `APP_RECHECK_MS`, whether or not it worked.
async fn look_again(app: &AppHandle) -> Option<Vec<MacApp>> {
    static LAST_LOOK_MS: tokio::sync::Mutex<i64> = tokio::sync::Mutex::const_new(0);
    let mut last_look = LAST_LOOK_MS.lock().await;
    let now = chrono::Utc::now().timestamp_millis();
    let refreshed = cache().read().unwrap_or_else(|e| e.into_inner()).refreshed_at_ms;
    let due = now - refreshed.max(*last_look) > APP_RECHECK_MS;
    if due {
        *last_look = now;
    }
    match build_snapshot(app, due).await {
        Ok(snapshot) => Some(snapshot.apps),
        Err(error) => {
            eprintln!("apps: couldn't list them again: {error}");
            None
        }
    }
}

/// The listed path of the app a path leads to: the list has where /Applications/Safari.app
/// points, not the link itself.
fn same_place(apps: &[MacApp], target: &str) -> Option<String> {
    let path = Path::new(target.trim());
    if !path.is_absolute() {
        return None;
    }
    let real = path.canonicalize().ok()?;
    apps.iter().find(|app| Path::new(&app.path).canonicalize().is_ok_and(|listed| listed == real)).map(|app| app.path.clone())
}

/// Opens or switches to the one app `target` names and reports what happened.
/// `Ok(Err(candidates))` when the name fits several apps: nothing is opened.
/// Agents call this, so only installed apps count.
pub async fn open_app_checked(app: &AppHandle, target: &str) -> Result<Result<AppOpened, Vec<MacApp>>, String> {
    if target.trim().is_empty() {
        return Err("Provide an application name, bundle ID, or path.".to_string());
    }
    let home = dirs::home_dir();
    let mut choice = choose_installed_app(build_snapshot(app, false).await?.apps, target, home.as_deref());
    // Perhaps installed since the list was made.
    if matches!(choice, AppChoice::NotFound) {
        if let Some(apps) = look_again(app).await {
            choice = choose_installed_app(apps, target, home.as_deref());
        }
    }
    let (found, matched_on, others) = match choice {
        AppChoice::Exact { app, matched_on } => (app, matched_on, Vec::new()),
        AppChoice::Closest { app, others } => (app, "closest", others),
        AppChoice::Unclear { candidates } => return Ok(Err(candidates)),
        AppChoice::NotFound => return Err(format!("No installed application matched '{}'.", target.trim())),
    };
    open_app_path(app, &found.path, Some(target.trim()), false)?;
    // macOS brings the app forward a moment after `open` returns: look for up to 2 s.
    let mut frontmost = None;
    for _ in 0..10 {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        frontmost = front_app_name();
        if is_front(frontmost.as_deref(), &found) {
            break;
        }
    }
    let in_front = is_front(frontmost.as_deref(), &found);
    Ok(Ok(AppOpened { app: found, matched_on, others, frontmost, in_front }))
}

#[cfg(target_os = "macos")]
fn front_app_name() -> Option<String> {
    objc2::rc::autoreleasepool(|_| crate::app_menu::frontmost().and_then(|(_, name)| name))
}

#[cfg(not(target_os = "macos"))]
fn front_app_name() -> Option<String> {
    None
}

pub fn open_file_path(
    app: &AppHandle,
    path: &str,
    reveal: bool,
    query: Option<&str>,
    hide_panel: bool,
) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("File path is empty.".to_string());
    }
    if !Path::new(trimmed).exists() {
        return Err(format!("Path does not exist: {trimmed}"));
    }

    let item_key = format!("file:{trimmed}");
    let _ = sqlite::record_spotlight_usage(app, &item_key, "file", query);

    if hide_panel {
        hide_spotlight_nonblocking(app, false);
    }

    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("/usr/bin/open");
        if reveal {
            cmd.arg("-R");
        }
        cmd.arg(trimmed);
        let status = cmd
            .status()
            .map_err(|e| format!("Could not open file: {e}"))?;
        if !status.success() {
            return Err(format!("macOS could not open '{trimmed}'."));
        }
        Ok(())
    }
    #[cfg(target_os = "linux")]
    return if reveal { crate::linux::reveal(Path::new(trimmed)) } else { crate::linux::open(trimmed) };
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = reveal;
        Err("Opening files is supported on macOS.".to_string())
    }
}

pub fn open_safe_url(app: &AppHandle, url: &str, hide_panel: bool) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("Only http:// and https:// URLs can be opened.".to_string());
    }
    if hide_panel {
        hide_spotlight_nonblocking(app, false);
    }
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("/usr/bin/open")
            .arg(trimmed)
            .status()
            .map_err(|e| format!("Could not open URL: {e}"))?;
        if !status.success() {
            return Err("Could not open URL in your browser.".to_string());
        }
        Ok(())
    }
    #[cfg(target_os = "linux")]
    return crate::linux::open(trimmed);
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        Err("Opening URLs is supported on macOS.".to_string())
    }
}

/* -------------------------------------------------------------------------- */
/*  Tauri IPC Commands                                                        */
/* -------------------------------------------------------------------------- */

#[tauri::command]
pub async fn spotlight_snapshot(app: AppHandle) -> Result<SpotlightSnapshot, String> {
    build_snapshot(&app, false).await
}

#[tauri::command]
pub async fn spotlight_refresh_apps(app: AppHandle) -> Result<SpotlightSnapshot, String> {
    build_snapshot(&app, true).await
}

#[tauri::command]
pub async fn spotlight_search_files(query: String, limit: Option<usize>) -> Vec<FileResult> {
    search_files(&query, limit.unwrap_or(14), None).await
}

#[tauri::command]
pub async fn spotlight_open_app(
    app: AppHandle,
    path: String,
    query: Option<String>,
) -> Result<(), String> {
    open_app_path(&app, &path, query.as_deref(), true)
}

#[tauri::command]
pub async fn spotlight_open_file(
    app: AppHandle,
    path: String,
    reveal: Option<bool>,
    query: Option<String>,
) -> Result<(), String> {
    open_file_path(&app, &path, reveal.unwrap_or(false), query.as_deref(), true)
}

#[tauri::command]
pub async fn spotlight_open_url(app: AppHandle, url: String) -> Result<(), String> {
    open_safe_url(&app, &url, true)
}

#[tauri::command]
pub fn spotlight_toggle_favorite(
    app: AppHandle,
    item_key: String,
    item_kind: String,
) -> Result<bool, String> {
    sqlite::toggle_spotlight_favorite(&app, &item_key, &item_kind)
}

#[tauri::command]
pub fn spotlight_record_usage(
    app: AppHandle,
    item_key: String,
    item_kind: String,
    query: Option<String>,
) -> Result<SpotlightUsageRow, String> {
    sqlite::record_spotlight_usage(&app, &item_key, &item_kind, query.as_deref())
}

#[tauri::command]
pub fn spotlight_hide(app: AppHandle) {
    hide_spotlight_nonblocking(&app, true);
}

/// The window's page shows an answer this tall, or (none) its search again.
#[tauri::command]
pub fn spotlight_fit(app: AppHandle, window: tauri::WebviewWindow, height: Option<f64>) -> Result<(), String> {
    if window.label() != LABEL {
        return Err("Only the search window can do that.".into());
    }
    let handle = app.clone();
    app.run_on_main_thread(move || {
        // Already closed: it opens at its own height.
        if is_visible(&handle) {
            fit_on_main(&handle, height);
        }
    })
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn spotlight_show(app: AppHandle, query: Option<String>, mode: Option<String>) {
    open_with(&app, Opened { query, mode: OpenMode::parse(mode.as_deref()), ..Default::default() });
}

/* -------------------------------------------------------------------------- */
/*  Unit Tests                                                                */
/* -------------------------------------------------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_never_makes_the_window_taller_than_you_did() {
        assert_eq!(fitted(220.0, 470.0), 220.0);
        assert_eq!(fitted(20.0, 470.0), MIN_FIT);
        assert_eq!(fitted(2_000.0, 470.0), 470.0);
        assert_eq!(fitted(f64::NAN, 470.0), 470.0);
    }

    #[test]
    fn the_window_gets_back_the_height_you_gave_it_last() {
        assert_eq!(full_height(None, 470.0), 470.0);
        let fit = Some(Fit { full: 470.0, shown: 220.0 });
        assert_eq!(full_height(fit, 220.4), 470.0);
        // Dragged while the answer was up.
        assert_eq!(full_height(fit, 600.0), 600.0);
        assert_eq!(full_height(fit, 260.0), MIN_SIZE.1);
    }

    #[test]
    fn opens_only_in_modes_it_knows() {
        assert_eq!(OpenMode::parse(Some("note")), Some(OpenMode::Note));
        assert_eq!(OpenMode::parse(Some("talk")), Some(OpenMode::Talk));
        assert_eq!(OpenMode::parse(Some("other")), None);
        assert_eq!(OpenMode::parse(None), None);
        // The name the window's page listens for.
        assert_eq!(serde_json::to_value(OpenMode::Talk).unwrap(), "talk");
    }

    fn sample_app(
        name: &str,
        use_count: i64,
        last_used_ms: Option<i64>,
        is_running: bool,
        frecency: f64,
        affinities: &[(&str, i64)],
    ) -> MacApp {
        let now = 1_750_000_000_000_i64;
        let query_affinities = affinities
            .iter()
            .map(|(k, v)| ((*k).to_string(), *v))
            .collect();
        let smart_score = compute_smart_suggestion_score(
            now,
            frecency,
            None,
            last_used_ms,
            use_count,
            is_running,
            name,
        );
        MacApp {
            id: format!("app:/Applications/{name}.app"),
            name: name.to_string(),
            path: format!("/Applications/{name}.app"),
            bundle_id: None,
            category: None,
            icon_path: None,
            is_running,
            is_active: false,
            pid: None,
            last_used_ms,
            use_count,
            launch_count: 0,
            frecency,
            is_favorite: false,
            favorite_order: None,
            query_affinities,
            smart_score,
        }
    }

    #[test]
    fn recent_and_popular_apps_rise_to_the_top_of_suggestions() {
        let now = 1_750_000_000_000_i64;
        let rare = sample_app("Calculator", 1, Some(now - 60 * 86_400_000), false, 0.0, &[]);
        let popular_recent =
            sample_app("Google Chrome", 12000, Some(now - 5 * 60_000), true, 0.0, &[]);
        let active_chat = sample_app("Claude", 140, Some(now - 2 * 60_000), true, 3.0, &[]);

        let ranked = rank_apps(&[rare, popular_recent, active_chat], "", 10);
        assert_eq!(ranked[0].name, "Claude");
        assert_eq!(ranked[1].name, "Google Chrome");
        assert_eq!(ranked[2].name, "Calculator");
    }

    #[test]
    fn query_affinity_promotes_habitual_selection_to_number_one() {
        let now = 1_750_000_000_000_i64;
        let safari = sample_app("Safari", 500, Some(now - 10 * 60_000), true, 0.0, &[]);
        let slack = sample_app("Slack", 20, Some(now - 30 * 60_000), true, 1.0, &[("s", 3)]);

        let ranked = rank_apps(&[safari, slack], "s", 5);
        assert_eq!(ranked[0].name, "Slack");
    }

    fn installed(names: &[(&str, &str)]) -> Vec<MacApp> {
        names
            .iter()
            .map(|(name, bundle)| {
                let mut app = sample_app(name, 0, None, false, 0.0, &[]);
                app.path = format!("/Applications/{name}.app");
                app.bundle_id = Some((*bundle).to_string());
                app
            })
            .collect()
    }

    #[test]
    fn a_name_typed_with_different_spacing_still_finds_the_app() {
        assert_eq!(fuzzy_match_score("chat gpt", "ChatGPT", ""), Some(980.0));
        assert_eq!(fuzzy_match_score("chatgpt", "Chat GPT", ""), Some(980.0));
        assert_eq!(fuzzy_match_score("vscode", "VS Code", ""), Some(980.0));
        assert!(fuzzy_match_score("visual studio c", "Visual Studio Code", "").unwrap() > 830.0);
        // Spacing alone never beats the exact name, and two letters are too few to go on.
        assert_eq!(fuzzy_match_score("chatgpt", "ChatGPT", ""), Some(1000.0));
        assert!(fuzzy_match_score("c g", "ChatGPT", "").unwrap_or(0.0) < 600.0);
    }

    #[test]
    fn an_app_is_chosen_only_when_the_name_points_at_one() {
        let apps = installed(&[
            ("Google Chrome", "com.google.Chrome"),
            ("Google Chrome Canary", "com.google.Chrome.canary"),
            ("ChatGPT", "com.openai.chat"),
            ("Claude", "com.anthropic.claudefordesktop"),
            ("Slack", "com.tinyspeck.slackmacgap"),
        ]);
        let name = |choice: &AppChoice| match choice {
            AppChoice::Exact { app, .. } | AppChoice::Closest { app, .. } => app.name.clone(),
            other => panic!("nothing chosen: {other:?}"),
        };

        // Exact: the whole name, the bundle id or the path, in any case.
        assert!(matches!(choose_app(&apps, "google chrome"), AppChoice::Exact { matched_on: "name", .. }));
        assert_eq!(name(&choose_app(&apps, "Google Chrome")), "Google Chrome");
        assert!(matches!(choose_app(&apps, "COM.OPENAI.CHAT"), AppChoice::Exact { matched_on: "bundle_id", .. }));
        assert!(matches!(choose_app(&apps, "/applications/claude.app"), AppChoice::Exact { matched_on: "path", .. }));

        // Close: one app clearly meant.
        for (typed, app) in [("chat gpt", "ChatGPT"), ("chatg", "ChatGPT"), ("gpt", "ChatGPT"), ("claud", "Claude"), ("slac", "Slack")] {
            let choice = choose_app(&apps, typed);
            assert!(matches!(choice, AppChoice::Closest { .. }), "{typed}: {choice:?}");
            assert_eq!(name(&choice), app, "{typed}");
        }

        // Unclear: both Chromes fit "chrome", and both are offered, with nothing chosen.
        for typed in ["chrome", "google", "gc"] {
            match choose_app(&apps, typed) {
                AppChoice::Unclear { candidates } => {
                    let names: Vec<&str> = candidates.iter().map(|a| a.name.as_str()).collect();
                    assert!(names.contains(&"Google Chrome") && names.contains(&"Google Chrome Canary"), "{typed}: {names:?}");
                }
                other => panic!("{typed} should not pick an app: {other:?}"),
            }
        }

        // A fragment of a bundle id is offered, never opened.
        assert!(matches!(choose_app(&apps, "tinyspeck"), AppChoice::Unclear { .. }));
        assert!(matches!(choose_app(&apps, "photoshop"), AppChoice::NotFound));
        assert!(matches!(choose_app(&apps, "   "), AppChoice::NotFound));
    }

    #[test]
    fn a_name_another_app_carries_as_a_whole_word_is_asked_about_not_guessed() {
        let apps = installed(&[
            ("Visual Studio Code", "com.microsoft.VSCode"),
            ("Xcode", "com.apple.dt.Xcode"),
            ("Code Runner", "com.example.coderunner"),
            ("Notes", "com.apple.Notes"),
            ("Notion", "notion.id"),
            ("Mail", "com.apple.mail"),
            ("Mailspring", "com.mailspring.mailspring"),
            ("Messages", "com.apple.MobileSMS"),
            ("Messenger", "com.facebook.archon"),
            ("Microsoft Teams", "com.microsoft.teams2"),
            ("Microsoft Word", "com.microsoft.Word"),
            ("WordPress", "com.automattic.wordpress"),
            ("zoom.us", "us.zoom.xos"),
            ("Terminal", "com.apple.Terminal"),
            ("iTerm", "com.googlecode.iterm2"),
        ]);
        let chosen = |typed: &str| match choose_app(&apps, typed) {
            AppChoice::Exact { app, .. } | AppChoice::Closest { app, .. } => Some(app.name),
            _ => None,
        };
        let offered = |typed: &str| match choose_app(&apps, typed) {
            AppChoice::Unclear { candidates } => candidates.into_iter().map(|a| a.name).collect::<Vec<_>>(),
            other => panic!("{typed} should not pick an app: {other:?}"),
        };

        // An exact name always wins over a longer lookalike.
        for (typed, app) in [("notes", "Notes"), ("mail", "Mail"), ("messages", "Messages"), ("terminal", "Terminal"), ("xcode", "Xcode")] {
            assert_eq!(chosen(typed).as_deref(), Some(app), "{typed}");
        }
        // "word" starts WordPress, but is Microsoft Word's own name: both offered, neither opened.
        let word = offered("word");
        assert!(word.contains(&"Microsoft Word".to_string()) && word.contains(&"WordPress".to_string()), "{word:?}");
        let code = offered("code");
        assert!(code.contains(&"Visual Studio Code".to_string()) && code.contains(&"Code Runner".to_string()), "{code:?}");
        assert!(matches!(choose_app(&apps, "microsoft"), AppChoice::Unclear { .. }));
        assert_ne!(chosen("term").as_deref(), Some("iTerm"));
        // A short name only one app carries still opens it.
        assert_eq!(chosen("zoom").as_deref(), Some("zoom.us"));
        assert_eq!(chosen("teams").as_deref(), Some("Microsoft Teams"));
    }

    #[test]
    fn the_app_that_carries_the_name_as_a_word_is_offered_however_far_down_it_ranks() {
        let apps = installed(&[
            ("WordPress", "a.wordpress"),
            ("Wordle", "a.wordle"),
            ("WordWeb", "a.wordweb"),
            ("Wordsmith", "a.wordsmith"),
            ("WordLens", "a.wordlens"),
            ("Microsoft Word", "com.microsoft.Word"),
        ]);
        match choose_app(&apps, "word") {
            AppChoice::Unclear { candidates } => assert!(candidates.iter().any(|a| a.name == "Microsoft Word"), "{candidates:?}"),
            other => panic!("word should not pick an app: {other:?}"),
        }
    }

    /// Only macOS lists apps by folder, so only there does the folder decide.
    #[cfg(target_os = "macos")]
    #[test]
    fn an_app_outside_the_applications_folders_is_not_found() {
        let mut apps = installed(&[("Notes", "com.apple.Notes"), ("Built Here", "com.example.built")]);
        apps[0].path = "/System/Applications/Notes.app".into();
        apps[1].path = "/Users/me/code/Built Here.app".into();
        let home = Some(Path::new("/Users/me"));
        for target in ["Built Here", "com.example.built", "/Users/me/code/Built Here.app"] {
            assert!(matches!(choose_installed_app(apps.clone(), target, home), AppChoice::NotFound), "{target}");
        }
        assert!(matches!(choose_installed_app(apps, "com.apple.Notes", home), AppChoice::Exact { .. }));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_an_app_names_the_app_it_leads_to() {
        let home = std::env::temp_dir().join(format!("eavesy-app-link-{}", uuid::Uuid::new_v4()));
        let place = |name: &str| home.join(name).to_string_lossy().into_owned();
        for app in ["Applications/Real.app", "Downloads/Other.app"] {
            std::fs::create_dir_all(home.join(app)).unwrap();
        }
        std::os::unix::fs::symlink(home.join("Applications/Real.app"), home.join("Link.app")).unwrap();
        std::os::unix::fs::symlink(home.join("Downloads/Other.app"), home.join("Applications/Other.app")).unwrap();
        let mut apps = installed(&[("Real", "com.example.real"), ("Other", "com.example.other")]);
        apps[0].path = place("Applications/Real.app");
        apps[1].path = place("Downloads/Other.app");

        assert!(matches!(choose_installed_app(apps.clone(), &place("Link.app"), Some(&home)), AppChoice::Exact { ref app, .. } if app.name == "Real"));
        assert_eq!(same_place(&apps, &place("Missing.app")), None);
        assert_eq!(same_place(&apps, "Real"), None);
        // A link in Applications to an app that isn't installed there: where it leads decides.
        #[cfg(target_os = "macos")]
        {
            let choice = choose_installed_app(apps, &place("Applications/Other.app"), Some(&home));
            assert!(!matches!(choice, AppChoice::Exact { .. } | AppChoice::Closest { .. }), "{choice:?}");
        }
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn two_installs_with_one_name_are_told_apart_only_by_path_or_bundle_id() {
        let mut apps = installed(&[("Notes", "com.apple.Notes"), ("Notes", "com.example.notes")]);
        apps[1].path = "/Users/me/Applications/Notes.app".into();
        assert!(matches!(choose_app(&apps, "notes"), AppChoice::Unclear { ref candidates } if candidates.len() == 2));
        assert!(matches!(choose_app(&apps, "com.example.notes"), AppChoice::Exact { ref app, .. } if app.path.starts_with("/Users/me")));
    }

    #[test]
    fn the_app_in_front_is_checked_by_its_name_or_its_bundle_name() {
        let mut app = installed(&[("Visual Studio Code", "com.microsoft.VSCode")]).remove(0);
        app.path = "/Applications/Visual Studio Code.app".into();
        assert!(is_front(Some("Visual Studio Code"), &app));
        app.name = "VS Code".into();
        assert!(is_front(Some("visual studio code"), &app), "the name macOS uses can be the bundle's");
        assert!(!is_front(Some("Google Chrome"), &app));
        assert!(!is_front(None, &app), "Eavesy in front, or unknown, is not a confirmed switch");
    }

    #[test]
    fn fuzzy_matcher_handles_acronyms_word_starts_and_subsequences() {
        let gc = fuzzy_match_score("gc", "Google Chrome", "").unwrap();
        let bb = fuzzy_match_score("bb", "Brave Browser", "").unwrap();
        let vsc = fuzzy_match_score("vsc", "Visual Studio Code", "").unwrap();
        let exact = fuzzy_match_score("slack", "Slack", "").unwrap();
        let subseq = fuzzy_match_score("slk", "Slack", "").unwrap();

        assert!(exact > gc);
        assert!(gc >= 760.0);
        assert!(bb >= 760.0);
        assert!(vsc >= 760.0);
        assert!(subseq > 130.0);
        assert!(fuzzy_match_score("zzz", "Slack", "").is_none());
        // A whole word beats the start of a longer one.
        assert!(fuzzy_match_score("screenshot", "Take screenshot", "").unwrap() > fuzzy_match_score("screenshot", "Your screenshots", "").unwrap());
    }

    #[test]
    fn mdfind_literal_escaping_sanitizes_quotes_and_wildcards() {
        assert_eq!(
            escape_mdfind_literal("a'b\"c*d?e\\f"),
            r#"a\'b\"c\*d\?e\\f"#
        );
    }

    #[test]
    fn noisy_path_filters_library_internals_but_keeps_icloud() {
        assert!(is_noisy_path("/Users/me/Library/HTTPStorages/foo/bar"));
        assert!(is_noisy_path("/Users/me/Documents/.localized"));
        assert!(!is_noisy_path("/Users/me/Library/Mobile Documents/com~apple~CloudDocs/plan.pdf"));
        assert!(!is_noisy_path("/Users/me/Downloads/report.pdf"));
    }
}

#[tauri::command(async)]
pub fn export_activity(window: tauri::WebviewWindow, text: String) -> Result<String, String> {
    use std::io::Write;
    if window.label() != LABEL || text.trim().is_empty() { return Err("Choose text in the launcher first.".into()); }
    if text.len() > 4_000_000 { return Err("Choose less than 4 MB of text to export.".into()); }
    let dir = crate::downloads::downloads_dir().ok_or("Downloads unavailable.")?;
    let name = format!("Eavesy-{}.md", chrono::Local::now().format("%Y-%m-%d-%H%M%S-%3f"));
    let mut file = std::fs::File::create_new(dir.join(&name)).map_err(|e| e.to_string())?;
    file.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    Ok(name)
}
