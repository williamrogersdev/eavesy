// tauri-nspanel re-exports the legacy `cocoa`/`objc` crates: their APIs are deprecated and
// their `msg_send!` macros trip `unexpected_cfgs`. Moving to objc2 is a separate migration.
#![allow(deprecated, unexpected_cfgs)]

//! Unified sessions & activity overview: merges waiting Claude Code sessions
//! (`agents`), live CLI AI sessions (Claude Code, Codex, Gemini CLI, Aider),
//! running desktop AI apps (ChatGPT, Claude, Cursor, Windsurf, Antigravity),
//! listening dev ports, and leftover counts into one lightweight drawer
//! anchored to the floating command bar (`overview.html`).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::agents::{self, host, queue};
use crate::machine::{ports, procs};

pub const LABEL: &str = "overview";
const WIDTH: f64 = 480.0;
const DEFAULT_HEIGHT: f64 = 460.0;
const MIN_HEIGHT: f64 = 220.0;
const MAX_HEIGHT: f64 = 640.0;
/// Gentle background refresh cadence while the floating bar is visible.
const POLL_INTERVAL: Duration = Duration::from_secs(6);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Approval,
    Question,
    Working,
    Finished,
    Open,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionBadge {
    pub active: usize,
    pub waiting: usize,
    pub leftovers: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRow {
    pub id: String,
    pub queue_id: Option<u64>,
    pub session_id: Option<String>,
    pub name: String,
    pub tool: String,
    pub status: SessionStatus,
    pub summary: Option<String>,
    pub suggestion: Option<String>,
    pub message: Option<String>,
    pub held: bool,
    pub cwd: Option<String>,
    pub full_cwd: Option<String>,
    pub branch: Option<String>,
    pub app: Option<String>,
    pub bundle: Option<String>,
    pub app_path: Option<String>,
    pub pid: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevPortRow {
    pub port: u16,
    pub name: String,
    pub cwd: Option<String>,
    pub owner: &'static str,
    pub pid: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewSnapshot {
    pub sessions: Vec<SessionRow>,
    pub ports: Vec<DevPortRow>,
    pub leftovers: usize,
    pub badge: SessionBadge,
}

/// Reads the current git branch for `dir` directly from `.git/HEAD` (including
/// git worktrees whose `.git` is a `gitdir:` file), with zero subprocesses.
fn git_branch(dir: &Path) -> Option<String> {
    let mut current = Some(dir);
    while let Some(folder) = current {
        let dot_git = folder.join(".git");
        let head_path = if dot_git.is_dir() {
            Some(dot_git.join("HEAD"))
        } else if dot_git.is_file() {
            let content = std::fs::read_to_string(&dot_git).ok()?;
            let raw = content.lines().next()?.trim().strip_prefix("gitdir:")?.trim();
            let resolved = if Path::new(raw).is_absolute() {
                PathBuf::from(raw)
            } else {
                folder.join(raw)
            };
            Some(resolved.join("HEAD"))
        } else {
            None
        };
        if let Some(head_path) = head_path {
            let head = std::fs::read_to_string(head_path).ok()?;
            let line = head.lines().next()?.trim();
            if let Some(branch) = line.strip_prefix("ref: refs/heads/") {
                return Some(branch.to_string());
            }
            if line.len() >= 7 {
                return Some(line[..7].to_string());
            }
            return None;
        }
        current = folder.parent();
    }
    None
}

/// Short readable project/folder label from a path.
fn folder_label(cwd: &str) -> String {
    Path::new(cwd)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| host::short_path(cwd))
}

/// Walks a process's parent chain to find the `.app` container (terminal or
/// editor) that launched it, returning `(display_name, app_bundle_path)`.
fn host_app_for_proc(proc: &procs::Proc, by_pid: &HashMap<u32, &procs::Proc>) -> Option<(String, String)> {
    let mut next = proc.ppid;
    let mut seen = HashSet::new();
    while next > 1 && seen.insert(next) {
        let Some(parent) = by_pid.get(&next) else { break };
        if let Some(app_path) = host::app_bundle_path(&parent.exe) {
            return Some((host::app_display_name(app_path), app_path.to_string()));
        }
        next = parent.ppid;
    }
    None
}

fn build_overview(queue_items: &[queue::Item], all_procs: &[procs::Proc], listeners: Option<&[ports::Listener]>, own_uid: u32, own_pid: u32) -> OverviewSnapshot {
    let by_pid: HashMap<u32, &procs::Proc> = all_procs.iter().map(|p| (p.pid, p)).collect();
    let mut sessions: Vec<SessionRow> = Vec::new();
    let mut queued_cwds: HashSet<String> = HashSet::new();

    // 1. Hook-tracked Claude Code / remote agent sessions first (preserves priority order).
    for item in queue_items {
        let status = match item.kind {
            queue::Kind::Approval => SessionStatus::Approval,
            queue::Kind::Question => SessionStatus::Question,
            queue::Kind::Finished => SessionStatus::Finished,
        };
        if let Some(full) = &item.origin.full_cwd {
            queued_cwds.insert(full.clone());
        }
        sessions.push(SessionRow {
            id: format!("queue:{}", item.id),
            queue_id: Some(item.id),
            session_id: Some(item.session_id.clone()),
            name: item.name.clone(),
            tool: "Claude Code".into(),
            status,
            summary: item.summary.clone(),
            suggestion: item.suggestion.clone(),
            message: item.message.clone(),
            held: item.held,
            cwd: item.origin.cwd.clone(),
            full_cwd: item.origin.full_cwd.clone(),
            branch: item.origin.branch.clone(),
            app: item.origin.app.clone(),
            bundle: item.origin.bundle.clone(),
            app_path: None,
            pid: None,
        });
    }

    // 2. Live CLI AI agent processes (`claude`, `codex`, `gemini`, `aider`).
    let mut seen_cli: HashSet<(String, String)> = HashSet::new();
    for proc in all_procs {
        if proc.uid != own_uid || proc.pid == own_pid {
            continue;
        }
        let Some(tool) = procs::cli_agent_kind(proc) else { continue };
        let full_cwd = proc.cwd.clone().filter(|c| !c.is_empty());
        // Don't duplicate a Claude Code session already surfaced in the waiting queue.
        if tool == "Claude Code" {
            if let Some(cwd) = full_cwd.as_deref() {
                if queued_cwds.contains(cwd) {
                    continue;
                }
            }
        }
        let dedup_key = (tool.to_string(), full_cwd.clone().unwrap_or_else(|| format!("pid:{}", proc.pid)));
        if !seen_cli.insert(dedup_key) {
            continue;
        }
        let (app, app_path) = match host_app_for_proc(proc, &by_pid) {
            Some((name, path)) => (Some(name), Some(path)),
            None => (None, None),
        };
        let branch = full_cwd.as_deref().and_then(|c| git_branch(Path::new(c)));
        let name = full_cwd.as_deref().map(folder_label).unwrap_or_else(|| tool.to_string());
        let cwd = full_cwd.as_deref().map(host::short_path);
        sessions.push(SessionRow {
            id: format!("proc:{}", proc.pid),
            queue_id: None,
            session_id: None,
            name,
            tool: tool.into(),
            status: SessionStatus::Working,
            summary: None,
            suggestion: None,
            message: None,
            held: false,
            cwd,
            full_cwd,
            branch,
            app,
            bundle: None,
            app_path,
            pid: Some(proc.pid),
        });
    }

    // 3. Running desktop AI apps (ChatGPT, Claude Desktop, Cursor, Windsurf, Antigravity, Codex App).
    let mut seen_apps: HashSet<&'static str> = HashSet::new();
    for proc in all_procs {
        if proc.uid != own_uid || proc.zombie {
            continue;
        }
        let Some((display_name, tool_label, bundle_id)) = procs::desktop_ai_app(&proc.exe) else { continue };
        if !seen_apps.insert(bundle_id) {
            continue;
        }
        let app_path = host::app_bundle_path(&proc.exe).map(str::to_string);
        sessions.push(SessionRow {
            id: format!("app:{bundle_id}"),
            queue_id: None,
            session_id: None,
            name: display_name.into(),
            tool: tool_label.into(),
            status: SessionStatus::Open,
            summary: None,
            suggestion: None,
            message: None,
            held: false,
            cwd: None,
            full_cwd: None,
            branch: None,
            app: Some(display_name.into()),
            bundle: Some(bundle_id.into()),
            app_path,
            pid: Some(proc.pid),
        });
    }

    // 4. Leftover count + optional dev ports.
    let labels = procs::classify(all_procs, own_uid, own_pid);
    let orphans = procs::orphan_groups(all_procs, &labels);
    let leftovers = orphans.len();

    let mut port_rows: Vec<DevPortRow> = Vec::new();
    if let Some(listeners) = listeners {
        for listener in listeners {
            let Some(proc) = by_pid.get(&listener.pid) else { continue };
            if proc.uid != own_uid || proc.pid == own_pid {
                continue;
            }
            let owner = match labels.get(&proc.pid) {
                Some(procs::Label::Orphan) => "leftover",
                Some(procs::Label::Live) => "session",
                None => "other",
            };
            port_rows.push(DevPortRow {
                port: listener.port,
                name: proc.name.clone(),
                cwd: proc.cwd.as_deref().map(host::short_path),
                owner,
                pid: proc.pid,
            });
        }
    }

    let waiting = sessions
        .iter()
        .filter(|row| matches!(row.status, SessionStatus::Approval | SessionStatus::Question))
        .count();
    let active = sessions
        .iter()
        .filter(|row| !matches!(row.status, SessionStatus::Finished))
        .count();

    OverviewSnapshot {
        sessions,
        ports: port_rows,
        leftovers,
        badge: SessionBadge { active, waiting, leftovers },
    }
}

/// Fast badge calculation (no `lsof` subprocess), safe for periodic HUD updates.
pub fn compute_badge() -> SessionBadge {
    let queue_items = agents::queue_items();
    let all_procs = procs::snapshot();
    build_overview(&queue_items, &all_procs, None, procs::own_uid(), std::process::id()).badge
}

/// Full overview snapshot including listening dev ports, called on drawer open/refresh.
pub fn compute_overview() -> OverviewSnapshot {
    let queue_items = agents::queue_items();
    let all_procs = procs::snapshot();
    let uid = procs::own_uid();
    let listeners = ports::listening(uid);
    build_overview(&queue_items, &all_procs, Some(&listeners), uid, std::process::id())
}

static LAST_BADGE: Mutex<Option<SessionBadge>> = Mutex::new(None);
static POLLER: AtomicU64 = AtomicU64::new(0);

fn emit_badge_if_changed(app: &AppHandle, badge: SessionBadge, force: bool) {
    let changed = {
        let mut last = LAST_BADGE.lock().unwrap_or_else(|e| e.into_inner());
        if !force && last.as_ref() == Some(&badge) {
            false
        } else {
            *last = Some(badge.clone());
            true
        }
    };
    if changed {
        let _ = app.emit_to("hud", "sessions:badge", badge);
    }
}

/// Called by `agents::refresh` whenever a Claude Code hook changes the queue.
pub fn notify_agents_changed(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let badge = compute_badge();
        emit_badge_if_changed(&app, badge, false);
        if is_visible(&app) {
            let _ = app.emit_to(LABEL, "overview:refresh", ());
        }
    });
}

/// Starts the gentle background badge updater. Skips work completely while the
/// floating command bar is hidden.
pub fn start(app: &AppHandle) {
    let generation = POLLER.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    let _ = std::thread::Builder::new().name("eavesy-sessions".into()).spawn(move || {
        // Initial warm read shortly after startup.
        std::thread::sleep(Duration::from_millis(800));
        while POLLER.load(Ordering::SeqCst) == generation {
            let hud_visible = app
                .get_webview_window("hud")
                .is_some_and(|w| w.is_visible().unwrap_or(false));
            if hud_visible || is_visible(&app) {
                let badge = compute_badge();
                emit_badge_if_changed(&app, badge, false);
            }
            std::thread::sleep(POLL_INTERVAL);
        }
    });
}

#[tauri::command]
pub async fn sessions_badge() -> SessionBadge {
    tauri::async_runtime::spawn_blocking(compute_badge).await.unwrap_or_default()
}

#[tauri::command]
pub async fn sessions_overview() -> OverviewSnapshot {
    tauri::async_runtime::spawn_blocking(compute_overview).await.unwrap_or_else(|_| OverviewSnapshot {
        sessions: Vec::new(),
        ports: Vec::new(),
        leftovers: 0,
        badge: SessionBadge::default(),
    })
}

/// Brings a session's host app (and folder, for editors) to the front and
/// closes the overview drawer.
#[tauri::command]
pub fn sessions_focus(
    app: AppHandle,
    bundle: Option<String>,
    app_path: Option<String>,
    cwd: Option<String>,
    queue_id: Option<u64>,
) -> Result<(), String> {
    let result = if let Some(id) = queue_id {
        agents::agents_open(id)
    } else if let Some(path) = app_path.as_deref().filter(|p| !p.is_empty()) {
        host::bring_app_path_forward(path, cwd.as_deref())
            .or_else(|err| match bundle.as_deref() {
                Some(b) if !b.is_empty() => host::bring_forward(b, cwd.as_deref()),
                _ => Err(err),
            })
    } else if let Some(b) = bundle.as_deref().filter(|b| !b.is_empty()) {
        host::bring_forward(b, cwd.as_deref())
    } else {
        Err("Eavesy doesn't know which app that session is in.".into())
    };
    if result.is_ok() {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || hide_on_main(&handle, false));
    }
    result
}

#[tauri::command]
pub fn toggle_overview(app: AppHandle) {
    toggle(&app);
}

#[tauri::command]
pub fn close_overview(app: AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || hide_on_main(&handle, true));
}

#[tauri::command]
pub fn fit_overview(app: AppHandle, height: f64) {
    if !height.is_finite() {
        return;
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || fit_on_main(&handle, height));
}

pub fn toggle(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if is_visible(&handle) {
            hide_on_main(&handle, true);
        } else {
            show_on_main(&handle, true);
        }
    });
}

fn clamp_height(height: f64) -> f64 {
    if height.is_finite() {
        height.clamp(MIN_HEIGHT, MAX_HEIGHT).round()
    } else {
        DEFAULT_HEIGHT
    }
}

fn fit_on_main(app: &AppHandle, height: f64) {
    use crate::frame::Framed;
    let Some(window) = app.get_webview_window(LABEL) else { return };
    let target_h = clamp_height(height);
    match crate::placement::anchored_popup(app, WIDTH, target_h) {
        Some((x, y, _low)) => { let _ = window.place((x, y, WIDTH, target_h), true); }
        None => { let _ = window.fit(WIDTH, target_h); }
    }
}

/// Holds an open asked for before the drawer's page was listening.
static GATE: crate::lazy_panel::Gate<()> = crate::lazy_panel::Gate::new();

/// `toggle`: a click or shortcut, which cancels the same open still waiting.
fn show_on_main(app: &AppHandle, toggle: bool) {
    use crate::lazy_panel::Open;
    let window = app.get_webview_window(LABEL);
    match GATE.open((), window.is_some(), toggle, std::time::Instant::now()) {
        Open::Show(()) => present(app, &window.expect("built")),
        Open::Build => {
            // Built on first use: a hidden drawer's web view is its own
            // process, tens of MB, kept for a drawer most sessions never open.
            if let Err(error) = install(app) {
                GATE.failed();
                if let Some(window) = app.get_webview_window(LABEL) { let _ = window.destroy(); }
                crate::telemetry::capture("sessions.install", &error);
            }
        }
        Open::Wait | Open::Cancelled => {}
    }
}

fn present(app: &AppHandle, window: &tauri::WebviewWindow) {
    use crate::frame::Framed;
    let height = window.frame().map_or(DEFAULT_HEIGHT, |frame| clamp_height(frame.3));
    match crate::placement::anchored_popup(app, WIDTH, height) {
        Some((x, y, _low)) => { let _ = window.place((x, y, WIDTH, height), true); }
        None => { let _ = window.fit(WIDTH, height); }
    }
    if !is_visible(app) {
        FROM_EAVESY.store(crate::app_menu::is_active(), std::sync::atomic::Ordering::SeqCst);
    }
    imp::show(app, window);
    crate::app_menu::activate();
    let _ = app.emit_to(LABEL, "overview:opened", ());
}

/// Whether you were in one of Eavesy's own windows when the overview opened.
static FROM_EAVESY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn hide_on_main(app: &AppHandle, return_focus: bool) {
    GATE.dismissed();
    if !is_visible(app) {
        return;
    }
    let returns = return_focus
        && !crate::clipboard::is_visible(app)
        && !crate::panel::keeps_keyboard(app, FROM_EAVESY.load(std::sync::atomic::Ordering::SeqCst));
    #[cfg(target_os = "macos")]
    if returns {
        crate::key_window::hand_back();
    }
    imp::hide(app);
    if returns {
        crate::app_menu::return_focus(app);
    }
}

pub fn is_visible(app: &AppHandle) -> bool {
    imp::is_visible(app)
}

/// The drawer's page is listening: an open that built it can show it now,
/// with nothing blank on screen and no `overview:opened` lost.
#[tauri::command]
pub fn overview_ready(app: AppHandle) {
    if GATE.ready(std::time::Instant::now()).is_none() { return; }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window(LABEL) { present(&handle, &window); }
    });
}

/// Builds the drawer, hidden. Done on first use, not at launch.
fn install(app: &AppHandle) -> Result<(), String> {
    let window = tauri::WebviewWindowBuilder::new(app, LABEL, tauri::WebviewUrl::App("overview.html".into()))
        .title("Eavesy Sessions")
        .inner_size(WIDTH, DEFAULT_HEIGHT)
        .transparent(true)
        .decorations(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(true)
        .focused(false)
        .visible(false)
        .accept_first_mouse(true)
        .build()
        .map_err(|e| format!("could not build the overview drawer: {e}"))?;
    let _ = crate::frame::Framed::fit(&window, WIDTH, DEFAULT_HEIGHT);
    imp::install(app, &window)
}

#[cfg(target_os = "macos")]
mod imp {
    use tauri::{AppHandle, WebviewWindow};
    use tauri_nspanel::{cocoa::appkit::NSWindowCollectionBehavior, panel_delegate, ManagerExt, WebviewWindowExt};
    use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial, NSVisualEffectState};

    const NONACTIVATING_PANEL: i32 = 1 << 7;
    const LEVEL: i32 = 26;

    pub fn install(app: &AppHandle, window: &WebviewWindow) -> Result<(), String> {
        apply_vibrancy(window, NSVisualEffectMaterial::Popover, Some(NSVisualEffectState::Active), Some(16.0))
            .map_err(|e| format!("failed to apply vibrancy: {e}"))?;
        let panel = window.to_panel().map_err(|e| format!("failed to convert the overview window to a panel: {e}"))?;
        panel.set_style_mask(NONACTIVATING_PANEL);
        panel.set_level(LEVEL);
        panel.set_collection_behaviour(
            NSWindowCollectionBehavior::NSWindowCollectionBehaviorCanJoinAllSpaces
                | NSWindowCollectionBehavior::NSWindowCollectionBehaviorStationary
                | NSWindowCollectionBehavior::NSWindowCollectionBehaviorFullScreenAuxiliary
                | NSWindowCollectionBehavior::NSWindowCollectionBehaviorIgnoresCycle,
        );
        let delegate = panel_delegate!(EavesyOverviewDelegate { window_did_resign_key });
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
            panel.show();
            panel.make_key_window();
        }
    }

    pub fn hide(app: &AppHandle) {
        if let Ok(panel) = app.get_webview_panel(super::LABEL) {
            panel.order_out(None);
        }
    }

    pub fn is_visible(app: &AppHandle) -> bool {
        app.get_webview_panel(super::LABEL).map(|panel| panel.is_visible()).unwrap_or(false)
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use tauri::{AppHandle, Manager, WebviewWindow};

    pub fn install(_app: &AppHandle, _window: &WebviewWindow) -> Result<(), String> { Ok(()) }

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

#[cfg(test)]
mod tests {
    use super::*;

    fn proc(pid: u32, ppid: u32, name: &str, exe: &str, cwd: Option<&str>) -> procs::Proc {
        procs::Proc {
            pid,
            ppid,
            uid: 501,
            started_us: pid as u64 * 1000,
            zombie: false,
            name: name.into(),
            exe: exe.into(),
            cwd: cwd.map(str::to_string),
            tag: None,
        }
    }

    #[test]
    fn merges_queue_cli_agents_and_desktop_ai_apps_without_duplicates() {
        let queued = vec![queue::Item {
            id: 1,
            session_id: "s1".into(),
            name: "eavesy".into(),
            kind: queue::Kind::Question,
            summary: Some("Should I ship?".into()),
            suggestion: Some("Yes".into()),
            message: None,
            held: true,
            spoken: false,
            draft: None,
            typing: false,
            declined: false,
            received_at: 10,
            origin: queue::Origin {
                agent: Default::default(),
                cwd: Some("~/Developer/eavesy".into()),
                branch: Some("main".into()),
                app: Some("Ghostty".into()),
                bundle: Some("com.mitchellh.ghostty".into()),
                full_cwd: Some("/Users/will/Developer/eavesy".into()),
            },
            lingering: false,
            request: None,
            tool_key: None,
        }];
        let all_procs = vec![
            proc(10, 1, "ghostty", "/Applications/Ghostty.app/Contents/MacOS/ghostty", None),
            // Duplicate of the queued session — should be deduped.
            proc(11, 10, "claude", "/usr/local/bin/claude", Some("/Users/will/Developer/eavesy")),
            // Second live Claude Code session in another folder.
            proc(12, 10, "claude", "/usr/local/bin/claude", Some("/Users/will/Developer/repackify")),
            // Codex CLI session.
            proc(13, 10, "codex", "/opt/homebrew/bin/codex", Some("/Users/will/Developer/notes")),
            // Running ChatGPT Desktop + a helper process that must be ignored.
            proc(20, 1, "ChatGPT", "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT", None),
            proc(21, 20, "ChatGPT Helper", "/Applications/ChatGPT.app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper", None),
        ];

        let snap = build_overview(&queued, &all_procs, None, 501, 999);
        assert_eq!(snap.badge.waiting, 1);
        assert_eq!(snap.badge.active, 4);
        assert_eq!(snap.sessions.len(), 4);
        assert_eq!(snap.sessions[0].status, SessionStatus::Question);
        assert_eq!(snap.sessions[1].name, "repackify");
        assert_eq!(snap.sessions[1].app.as_deref(), Some("Ghostty"));
        assert_eq!(snap.sessions[2].tool, "Codex");
        assert_eq!(snap.sessions[3].name, "ChatGPT");
        assert_eq!(snap.sessions[3].bundle.as_deref(), Some("com.openai.chat"));
    }
}
