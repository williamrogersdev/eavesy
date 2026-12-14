//! Focused-window screen context capture and agent-bundle builder.
//!
//! Captures the frontmost macOS window (metadata, browser URL, Accessibility
//! selection + bounded visible text, and a JPEG screenshot) via `SwiftAudio
//! --snapshot`, writes agent-ready bundles under `~/Eavesy/Captures/`, keeps
//! `~/Eavesy/Captures/latest.md` & `latest.json` atomically updated, and
//! optionally uploads to `/api/devices/captures/context` for MCP sync.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};

use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::{audio, base_url, fs_writer, panel, settings, store};

static CAPTURE_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

pub struct CaptureFlightGuard;

impl CaptureFlightGuard {
    pub fn try_acquire() -> Option<Self> {
        CAPTURE_IN_FLIGHT
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self)
    }
}

impl Drop for CaptureFlightGuard {
    fn drop(&mut self) {
        CAPTURE_IN_FLIGHT.store(false, Ordering::Release);
    }
}

/// Hide Eavesy's panel synchronously on the main thread so the prior app's window
/// becomes frontmost before `SwiftAudio --snapshot` captures it.
/// Cancels the queued hide if the 500 ms wait times out so a late hide never dismisses a restored panel.
pub fn hide_panel_and_wait(app: &AppHandle) -> Result<bool, String> {
    let was_visible = panel::is_visible(app);
    if !was_visible {
        return Ok(false);
    }
    let (tx, rx) = mpsc::sync_channel::<()>(1);
    let aborted = Arc::new(AtomicBool::new(false));
    let aborted_closure = Arc::clone(&aborted);
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if aborted_closure.load(Ordering::Acquire) {
            return;
        }
        let _ = panel::hide(&handle);
        let _ = tx.send(());
    })
    .map_err(|e| format!("could not schedule panel hide: {e}"))?;

    if rx
        .recv_timeout(std::time::Duration::from_millis(500))
        .is_err()
    {
        aborted.store(true, Ordering::Release);
        return Err("panel did not hide in time".to_string());
    }
    // Brief yield so WindowServer finishes activating the underlying app window.
    std::thread::sleep(std::time::Duration::from_millis(60));
    Ok(true)
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SnapshotPermissions {
    #[serde(default)]
    pub screen: bool,
    #[serde(default)]
    pub accessibility: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScreenContextDraft {
    pub id: String,
    pub captured_at_ms: i64,
    pub app_name: String,
    pub bundle_id: Option<String>,
    pub window_title: Option<String>,
    pub url: Option<String>,
    pub selected_text: Option<String>,
    pub ax_text: Option<String>,
    pub screenshot_path: Option<String>,
    pub screenshot_data_url: Option<String>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub redacted: bool,
    pub permissions: SnapshotPermissions,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SaveScreenContextArgs {
    pub id: String,
    pub captured_at_ms: i64,
    pub app_name: String,
    pub bundle_id: Option<String>,
    pub window_title: Option<String>,
    pub url: Option<String>,
    pub selected_text: Option<String>,
    pub ax_text: Option<String>,
    pub user_note: Option<String>,
    pub screenshot_path: Option<String>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    #[serde(default = "default_true")]
    pub include_screenshot: bool,
    #[serde(default = "default_true")]
    pub include_selection: bool,
    #[serde(default = "default_true")]
    pub include_ax_text: bool,
    #[serde(default = "default_true")]
    pub sync_to_cloud: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavedScreenContext {
    pub id: String,
    pub title: String,
    pub folder_path: String,
    pub context_md_path: String,
    pub context_md: String,
    pub latest_md_path: String,
    pub screenshot_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SwiftSnapshotEvent {
    event: String,
    captured_at_ms: Option<i64>,
    app_name: Option<String>,
    bundle_id: Option<String>,
    window_title: Option<String>,
    url: Option<String>,
    selected_text: Option<String>,
    ax_text: Option<String>,
    screenshot_path: Option<String>,
    width: Option<i64>,
    height: Option<i64>,
    #[serde(default)]
    redacted: bool,
    #[serde(default)]
    permissions: SnapshotPermissions,
}

/// Captures the currently focused macOS window via `SwiftAudio --snapshot`.
/// Callers must invoke this BEFORE showing Eavesy's launcher panel so Eavesy
/// never captures itself.
pub fn capture_screen_context_inner(app: &AppHandle) -> Result<ScreenContextDraft, String> {
    let bin = audio::capture_bin(app)?;
    let id = uuid::Uuid::new_v4().to_string();
    let tmp_jpg = std::env::temp_dir().join(format!("eavesy-snap-{id}.jpg"));
    let tmp_jpg_str = tmp_jpg.to_string_lossy().to_string();

    let output = std::process::Command::new(&bin)
        .args(["--snapshot", "--out", &tmp_jpg_str])
        .output()
        .map_err(|e| format!("could not run screen context capture: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("screen context capture failed: {}", stderr.trim()));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed = stdout
        .lines()
        .filter_map(|line| serde_json::from_str::<SwiftSnapshotEvent>(line.trim()).ok())
        .find(|ev| ev.event == "snapshot")
        .ok_or_else(|| "screen context capture produced no snapshot event".to_string())?;

    let screenshot_path = parsed
        .screenshot_path
        .filter(|p| !p.is_empty() && Path::new(p).exists());

    let screenshot_data_url = screenshot_path
        .as_deref()
        .and_then(|p| std::fs::read(p).ok())
        .filter(|bytes| !bytes.is_empty())
        .map(|bytes| {
            format!(
                "data:image/jpeg;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(&bytes)
            )
        });

    Ok(ScreenContextDraft {
        id,
        captured_at_ms: parsed
            .captured_at_ms
            .unwrap_or_else(|| chrono::Utc::now().timestamp_millis()),
        app_name: parsed
            .app_name
            .unwrap_or_else(|| "Unknown App".to_string()),
        bundle_id: parsed.bundle_id,
        window_title: parsed.window_title,
        url: parsed.url,
        selected_text: parsed.selected_text,
        ax_text: parsed.ax_text,
        screenshot_path,
        screenshot_data_url,
        width: parsed.width,
        height: parsed.height,
        redacted: parsed.redacted,
        permissions: parsed.permissions,
    })
}

fn show_panel_on_main(app: &AppHandle) {
    let _ = app.run_on_main_thread({
        let handle = app.clone();
        move || {
            if let Some(window) = handle.get_webview_window("main") {
                let _ = panel::show(&handle, &window);
            }
        }
    });
}

/// Trigger a focused-window snapshot from the launcher UI. Hides Eavesy briefly
/// so macOS returns focus to the user's prior window, captures it, then re-shows.
#[tauri::command(async)]
pub fn capture_screen_context(app: AppHandle) -> Result<ScreenContextDraft, String> {
    let _guard = CaptureFlightGuard::try_acquire()
        .ok_or_else(|| "a screen context capture is already in progress".to_string())?;
    let was_visible = match hide_panel_and_wait(&app) {
        Ok(v) => v,
        Err(err) => {
            show_panel_on_main(&app);
            return Err(err);
        }
    };
    let result = capture_screen_context_inner(&app);
    if was_visible {
        show_panel_on_main(&app);
    }
    result
}

/// Save a captured screen context bundle to `~/Eavesy/Captures/`, update
/// `latest.md`, add it to the local history, and upload to cloud/MCP when signed in.
/// Discard only our own temporary snapshot. Saved bundles are never touched.
#[tauri::command(async)]
pub fn discard_screen_context(id: String) {
    if let Ok(id) = uuid::Uuid::parse_str(&id) {
        let _ = std::fs::remove_file(std::env::temp_dir().join(format!("eavesy-snap-{id}.jpg")));
    }
}

#[tauri::command(async)]
pub fn save_screen_context(
    app: AppHandle,
    args: SaveScreenContextArgs,
) -> Result<SavedScreenContext, String> {
    let captures_root = captures_root_folder(&app)?;
    if let Ok(Some(existing)) = store::get(&app, &args.id) {
        let folder = existing.folder_path.unwrap_or_default();
        let folder_path_buf = PathBuf::from(&folder);
        let context_md_path = folder_path_buf.join("context.md");
        let screenshot = folder_path_buf.join("screenshot.jpg");
        return Ok(SavedScreenContext {
            id: existing.id,
            title: existing.title,
            folder_path: folder,
            context_md_path: context_md_path.to_string_lossy().to_string(),
            context_md: existing.transcript.unwrap_or_default(),
            latest_md_path: captures_root.join("latest.md").to_string_lossy().to_string(),
            screenshot_path: screenshot
                .exists()
                .then(|| screenshot.to_string_lossy().to_string()),
        });
    }
    std::fs::create_dir_all(&captures_root)
        .map_err(|e| format!("could not create Captures folder: {e}"))?;

    let title = default_snapshot_title(&args.app_name, args.window_title.as_deref());
    let started = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(args.captured_at_ms)
        .unwrap_or_else(chrono::Utc::now);
    let slug = capture_folder_slug(&title, started);
    let folder = captures_root.join(&slug);
    std::fs::create_dir_all(&folder)
        .map_err(|e| format!("could not create capture bundle folder: {e}"))?;

    let mut final_screenshot_path: Option<PathBuf> = None;
    if args.include_screenshot {
        if let Some(src_str) = args.screenshot_path.as_deref() {
            let src = Path::new(src_str);
            if src.exists() {
                let dest = folder.join("screenshot.jpg");
                std::fs::copy(src, &dest)
                    .map_err(|e| format!("could not copy screenshot into bundle: {e}"))?;
                final_screenshot_path = Some(dest);
                if src.starts_with(std::env::temp_dir()) {
                    let _ = std::fs::remove_file(src);
                }
            }
        }
    } else if let Some(src_str) = args.screenshot_path.as_deref() {
        let src = Path::new(src_str);
        if src.starts_with(std::env::temp_dir()) {
            let _ = std::fs::remove_file(src);
        }
    }

    let selected_text = if args.include_selection {
        args.selected_text
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    } else {
        None
    };
    let ax_text = if args.include_ax_text {
        args.ax_text
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    } else {
        None
    };
    let user_note = args
        .user_note
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let context_md = build_snapshot_markdown(&SnapshotMarkdownInput {
        id: &args.id,
        title: &title,
        captured_at_ms: args.captured_at_ms,
        app_name: &args.app_name,
        bundle_id: args.bundle_id.as_deref(),
        window_title: args.window_title.as_deref(),
        url: args.url.as_deref(),
        user_note: user_note.as_deref(),
        selected_text: selected_text.as_deref(),
        ax_text: ax_text.as_deref(),
        screenshot_path: final_screenshot_path.as_deref(),
    });

    let context_md_path = folder.join("context.md");
    fs_writer::atomic_write(&context_md_path, context_md.as_bytes())?;

    let metadata_obj = serde_json::json!({
        "id": args.id,
        "mode": "context_snapshot",
        "title": title,
        "capturedAtMs": args.captured_at_ms,
        "appName": args.app_name,
        "bundleId": args.bundle_id,
        "windowTitle": args.window_title,
        "pageUrl": args.url,
        "userNote": user_note,
        "selectedText": selected_text,
        "axText": ax_text,
        "width": args.width,
        "height": args.height,
        "screenshotPath": final_screenshot_path.as_ref().map(|p| p.to_string_lossy().to_string()),
        "folderPath": folder.to_string_lossy().to_string(),
    });
    let metadata_json = serde_json::to_string_pretty(&metadata_obj)
        .map_err(|e| format!("could not serialize context.json: {e}"))?;
    fs_writer::atomic_write(&folder.join("context.json"), metadata_json.as_bytes())?;

    let latest_md_path = captures_root.join("latest.md");
    fs_writer::atomic_write(&latest_md_path, context_md.as_bytes())?;
    fs_writer::atomic_write(&captures_root.join("latest.json"), metadata_json.as_bytes())?;

    let folder_str = folder.to_string_lossy().to_string();
    let rec = store::StoredRecording {
        id: args.id.clone(),
        title: title.clone(),
        started_at_ms: args.captured_at_ms,
        duration_sec: 0,
        source: "context_snapshot".to_string(),
        status: "complete".to_string(),
        summary: user_note.clone(),
        transcript: Some(context_md.clone()),
        notes: user_note.clone(),
        has_audio: false,
        has_video: false,
        folder_path: Some(folder_str.clone()),
    };
    store::append(&app, rec)?;
    let _ = app.emit("recordings:updated", ());

    if args.sync_to_cloud {
        if let Some(token) = settings::device_token(&app) {
            let api_base = base_url::api_base();
            let upload_payload = CloudUploadPayload {
                api_base,
                token,
                client_capture_id: args.id.clone(),
                captured_at_ms: args.captured_at_ms,
                title: title.clone(),
                screenshot_path: final_screenshot_path.clone(),
                context_json: serde_json::json!({
                    "appName": args.app_name,
                    "bundleId": args.bundle_id,
                    "windowTitle": args.window_title,
                    "pageUrl": args.url,
                    "userNote": user_note,
                    "selectedText": selected_text,
                    "axText": ax_text,
                    "width": args.width,
                    "height": args.height,
                })
                .to_string(),
            };
            tauri::async_runtime::spawn(async move {
                upload_context_with_retries(upload_payload).await;
            });
        }
    }

    Ok(SavedScreenContext {
        id: args.id,
        title,
        folder_path: folder_str,
        context_md_path: context_md_path.to_string_lossy().to_string(),
        context_md,
        latest_md_path: latest_md_path.to_string_lossy().to_string(),
        screenshot_path: final_screenshot_path.map(|p| p.to_string_lossy().to_string()),
    })
}

struct CloudUploadPayload {
    api_base: String,
    token: String,
    client_capture_id: String,
    captured_at_ms: i64,
    title: String,
    screenshot_path: Option<PathBuf>,
    context_json: String,
}

async fn upload_context_with_retries(payload: CloudUploadPayload) {
    let Ok(client) = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(60))
        .build()
    else {
        return;
    };
    let endpoint = base_url::join(&payload.api_base, "/api/devices/captures/context");

    for attempt in 0..3_u32 {
        if attempt > 0 {
            tokio::time::sleep(std::time::Duration::from_secs(2_u64.pow(attempt))).await;
        }
        let mut form = reqwest::multipart::Form::new()
            .text("clientCaptureId", payload.client_capture_id.clone())
            .text("capturedAt", payload.captured_at_ms.to_string())
            .text("title", payload.title.clone())
            .text("contextJson", payload.context_json.clone());

        if let Some(ref path) = payload.screenshot_path {
            if let Ok(bytes) = tokio::fs::read(path).await {
                if let Ok(part) = reqwest::multipart::Part::bytes(bytes)
                    .file_name("screenshot.jpg")
                    .mime_str("image/jpeg")
                {
                    form = form.part("file", part);
                }
            }
        }

        match client
            .post(&endpoint)
            .bearer_auth(&payload.token)
            .multipart(form)
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => return,
            Ok(resp) if resp.status().is_client_error() => {
                tracing::warn!("screen context upload rejected: HTTP {}", resp.status());
                return;
            }
            Ok(resp) => {
                tracing::warn!(
                    "screen context upload attempt {} failed: HTTP {}",
                    attempt + 1,
                    resp.status()
                );
            }
            Err(err) => {
                tracing::warn!("screen context upload attempt {} error: {err}", attempt + 1);
            }
        }
    }
}

pub struct SnapshotMarkdownInput<'a> {
    pub id: &'a str,
    pub title: &'a str,
    pub captured_at_ms: i64,
    pub app_name: &'a str,
    pub bundle_id: Option<&'a str>,
    pub window_title: Option<&'a str>,
    pub url: Option<&'a str>,
    pub user_note: Option<&'a str>,
    pub selected_text: Option<&'a str>,
    pub ax_text: Option<&'a str>,
    pub screenshot_path: Option<&'a Path>,
}

fn fence_for(text: &str) -> String {
    let mut max_run = 2usize;
    let mut run = 0usize;
    for ch in text.chars() {
        if ch == '`' {
            run += 1;
            if run > max_run {
                max_run = run;
            }
        } else {
            run = 0;
        }
    }
    "`".repeat(max_run + 1)
}

pub fn build_snapshot_markdown(input: &SnapshotMarkdownInput<'_>) -> String {
    let iso = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(input.captured_at_ms)
        .unwrap_or_else(chrono::Utc::now)
        .to_rfc3339();

    let mut md = String::new();
    md.push_str("---\n");
    md.push_str(&format!("id: {}\n", input.id));
    md.push_str("mode: context_snapshot\n");
    md.push_str(&format!("captured_at: {iso}\n"));
    md.push_str(&format!("app: {}\n", yaml_quote(input.app_name)));
    if let Some(b) = input.bundle_id.filter(|s| !s.is_empty()) {
        md.push_str(&format!("bundle_id: {}\n", yaml_quote(b)));
    }
    if let Some(w) = input.window_title.filter(|s| !s.is_empty()) {
        md.push_str(&format!("window: {}\n", yaml_quote(w)));
    }
    if let Some(u) = input.url.filter(|s| !s.is_empty()) {
        md.push_str(&format!("url: {}\n", yaml_quote(u)));
    }
    if let Some(p) = input.screenshot_path {
        md.push_str(&format!(
            "screenshot: {}\n",
            yaml_quote(&p.to_string_lossy())
        ));
    }
    md.push_str("---\n\n");
    let clean_title = input.title.replace(['\r', '\n'], " ");
    md.push_str(&format!("# {}\n\n", clean_title.trim()));

    if let Some(note) = input.user_note.filter(|s| !s.is_empty()) {
        md.push_str("## Note\n\n");
        md.push_str(note);
        md.push_str("\n\n");
    }
    if let Some(sel) = input.selected_text.filter(|s| !s.is_empty()) {
        let fence = fence_for(sel);
        md.push_str(&format!("## Selected Text\n\n{fence}\n{sel}\n{fence}\n\n"));
    }
    if let Some(ax) = input.ax_text.filter(|s| !s.is_empty()) {
        let fence = fence_for(ax);
        md.push_str(&format!(
            "## Visible Screen Content\n\n{fence}\n{ax}\n{fence}\n\n"
        ));
    }
    if let Some(p) = input.screenshot_path {
        md.push_str(&format!("## Screenshot\n\n`{}`\n", p.to_string_lossy()));
    }
    md
}

fn captures_root_folder(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(recordings) = fs_writer::recordings_root(app) {
        if let Some(parent) = recordings.parent() {
            return Ok(parent.join("Captures"));
        }
    }
    fs_writer::default_recordings_root()
        .and_then(|p| p.parent().map(|root| root.join("Captures")))
        .ok_or_else(|| "could not resolve home folder".to_string())
}

fn default_snapshot_title(app_name: &str, window_title: Option<&str>) -> String {
    match window_title.map(str::trim).filter(|s| !s.is_empty()) {
        Some(win) => format!("{app_name} — {win}"),
        None => format!("{app_name} screen context"),
    }
}

fn capture_folder_slug(title: &str, at: chrono::DateTime<chrono::Utc>) -> String {
    let stamp = at.format("%Y-%m-%d %H-%M-%S").to_string();
    let mut safe = String::with_capacity(title.len());
    let mut last_was_space = false;
    for ch in title.chars() {
        let is_safe =
            ch.is_ascii() && !matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|');
        if !is_safe {
            continue;
        }
        if ch.is_whitespace() {
            if last_was_space {
                continue;
            }
            last_was_space = true;
            safe.push(' ');
        } else {
            last_was_space = false;
            safe.push(ch);
        }
    }
    let trimmed: String = safe.trim().chars().take(60).collect();
    if trimmed.is_empty() {
        format!("{stamp} Capture")
    } else {
        format!("{stamp} {trimmed}")
    }
}

fn yaml_quote(s: &str) -> String {
    let cleaned = s.replace(['\r', '\n'], " ");
    format!("\"{}\"", cleaned.replace('\\', "\\\\").replace('"', "\\\""))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_markdown_includes_frontmatter_and_sections() {
        let md = build_snapshot_markdown(&SnapshotMarkdownInput {
            id: "cap_123",
            title: "Chrome — Pull Request #42",
            captured_at_ms: 1_700_000_000_000,
            app_name: "Google Chrome",
            bundle_id: Some("com.google.Chrome"),
            window_title: Some("Pull Request #42"),
            url: Some("https://github.com/org/repo/pull/42"),
            user_note: Some("Check why CI failed"),
            selected_text: Some("TypeError: undefined is not a function"),
            ax_text: Some("Run tests failed at step 3"),
            screenshot_path: Some(Path::new("/Users/test/Eavesy/Captures/x/screenshot.jpg")),
        });
        assert!(md.contains("mode: context_snapshot"));
        assert!(md.contains("url: \"https://github.com/org/repo/pull/42\""));
        assert!(md.contains("## Note\n\nCheck why CI failed"));
        assert!(md.contains("## Selected Text\n\n```\nTypeError: undefined is not a function\n```"));
        assert!(md.contains("## Visible Screen Content\n\n```\nRun tests failed at step 3\n```"));
        assert!(md.contains("/Users/test/Eavesy/Captures/x/screenshot.jpg"));
    }
}
