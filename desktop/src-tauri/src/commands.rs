use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_notification::NotificationExt;

use crate::hotkeys::{self, Action, HotkeyError};
use crate::panel;
use crate::settings::{self, Settings};
use crate::store;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordingDto {
    pub id: String,
    pub title: String,
    pub started_at_ms: i64,
    pub duration_sec: i64,
    pub source: String,
    pub status: String,
    pub summary: Option<String>,
    pub transcript: Option<String>,
    pub has_audio: bool,
    pub has_video: bool,
}

#[tauri::command]
pub async fn copy_text(app: AppHandle, text: String) -> Result<(), String> {
    copy_to_clipboard(&app, &text)
}

/// Puts Eavesy's words on the clipboard for the user to paste themselves.
/// Every clipboard write Eavesy makes goes through here or the paste below:
/// it calls off a pending restore, so the user's old clipboard never comes
/// back over words they were just told to ⌘V.
pub fn copy_to_clipboard(app: &AppHandle, text: &str) -> Result<(), String> {
    cancel_clipboard_restore();
    app.clipboard()
        .write_text(text.to_string())
        .map_err(|e| format!("failed to copy to clipboard: {e}"))
}

/// For the one clipboard write that isn't text (copying a screenshot): the
/// caller writes the image itself, and this makes sure a pending restore
/// from a dictation can't put the old clipboard back over it.
pub fn cancel_clipboard_restore() {
    restore().cancel();
}

/// Whether a paste has put its words on the clipboard and the user's own
/// contents are still to come back: what is there now was not copied by them.
pub fn paste_in_flight() -> bool {
    restore().pending.is_some()
}

#[tauri::command]
pub async fn paste_to_frontmost(app: AppHandle, text: String, learn: Option<bool>) -> Result<(), String> {
    hide_panel_on_main_thread(&app).await?;

    // Hiding the launcher hands focus back to the app it opened over; wait for that app to be in
    // front before pasting into it.
    std::thread::sleep(std::time::Duration::from_millis(120));
    for _ in 0..8 {
        if !crate::app_menu::is_active() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }

    paste_text_with_learning(&app, &text, learn.unwrap_or(true), None)
}

/// A paste's pending restore of the user's own clipboard. A newer paste
/// takes the restore over, so Eavesy's own words on the clipboard are never
/// mistaken for the user's, and any other change to the clipboard since
/// Eavesy wrote it (the user copying something) calls the restore off.
struct Restore<T> {
    generation: u64,
    /// While a restore is pending: what to put back, or None when the
    /// clipboard held nothing that can be put back.
    pending: Option<Option<T>>,
    /// The pasteboard's change count just after Eavesy wrote its words.
    written: Option<isize>,
}

impl<T> Restore<T> {
    const fn new() -> Self {
        Self { generation: 0, pending: None, written: None }
    }

    /// A paste is about to write its words: what the clipboard holds is kept
    /// to put back. A restore still pending already holds the user's own
    /// clipboard, unless something else was copied since Eavesy's write.
    fn begin(&mut self, count_now: Option<isize>, snapshot: impl FnOnce() -> Option<T>) -> u64 {
        let untouched = self.written.is_some() && self.written == count_now;
        self.pending = match self.pending.take() {
            Some(previous) if untouched => Some(previous),
            _ => Some(snapshot()),
        };
        self.generation += 1;
        self.written = None;
        self.generation
    }

    fn wrote(&mut self, generation: u64, count: Option<isize>) {
        if self.generation == generation {
            self.written = count;
        }
    }

    /// Eavesy's words stay on the clipboard: nothing is put back.
    fn cancel(&mut self) {
        self.generation += 1;
        self.pending = None;
        self.written = None;
    }

    /// What to put back once `generation`'s paste has been read: only for the
    /// newest paste, and only while the clipboard still holds Eavesy's write.
    fn finish(&mut self, generation: u64, count_now: Option<isize>) -> Option<T> {
        if self.generation != generation {
            return None;
        }
        let untouched = self.written.is_some() && self.written == count_now;
        self.written = None;
        self.pending.take().flatten().filter(|_| untouched)
    }
}

static RESTORE: std::sync::Mutex<Restore<clip::Snapshot>> = std::sync::Mutex::new(Restore::new());

fn restore() -> std::sync::MutexGuard<'static, Restore<clip::Snapshot>> {
    RESTORE.lock().unwrap_or_else(|e| e.into_inner())
}

/// How long a pasting app gets to read the pasteboard before the user's own
/// clipboard comes back. Slow web-view apps need a while; the change-count
/// check keeps a late restore from undoing anything the user copied.
const RESTORE_AFTER: std::time::Duration = std::time::Duration::from_millis(800);

pub fn paste_text(app: &AppHandle, text: &str) -> Result<(), String> {
    paste_text_with_learning(app, text, true, None)
}
/// Pastes text Eavesy didn't hear, such as a form-fill value: edits to it
/// teach nothing. `ready` is asked last, right before the clipboard is
/// written and ⌘V posted; when it says no, nothing is pasted and the
/// clipboard is untouched. (⌘V is a key event: it reaches whatever has the
/// keyboard when macOS delivers it, so a focus change in the moment between
/// `ready` and delivery can't be ruled out. That moment is the clipboard write.)
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn paste_text_quietly(app: &AppHandle, text: &str, ready: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    ready()?;
    paste_text_with_learning(app, text, false, None)
}
pub(crate) fn paste_text_with_learning(app: &AppHandle, text: &str, learn: bool, stopped: Option<(crate::performance::Stop, bool)>) -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    let _ = stopped;
    let generation = {
        let mut restore = restore();
        let generation = restore.begin(clip::change_count(), clip::snapshot);
        if let Err(error) = app.clipboard().write_text(text.to_string()) {
            restore.cancel();
            return Err(format!("failed to copy to clipboard: {error}"));
        }
        restore.wrote(generation, clip::change_count());
        generation
    };

    #[cfg(target_os = "linux")]
    {
        let _ = crate::linux::clipboard::set_selection(text);
        if let Err(error) = crate::dictation::press_paste() {
            // The words stay on the clipboard: nothing is put back.
            restore().cancel();
            return Err(format!("{error}. The text is on your clipboard: press Ctrl+V to paste it."));
        }
    }
    #[cfg(target_os = "macos")]
    {
        let learning_target = if learn { crate::paste_learning::capture() } else { None };
        // Fixes made to the last paste are learned from before these words land beside it.
        crate::paste_learning::superseded();
        if let Err(error) = crate::dictation::press_paste() {
            eprintln!("paste: {error}");
            // The words stay on the clipboard for ⌘V: nothing is put back.
            restore().cancel();
            let message = format!(
                "The text is on your clipboard: press ⌘V to paste it. To have Eavesy paste for you, allow it in {}.",
                crate::permissions::ControlList::current().path()
            );
            let _ = app
                .notification()
                .builder()
                .title("Eavesy couldn't paste")
                .body(&message)
                .show();
            return Err(message);
        }
        // Text Eavesy didn't hear (a form-fill value) is not watched for fixes.
        if learn {
            crate::paste_learning::observe(app.clone(), learning_target, text.to_string(), stopped);
        }
    }

    // The key press is posted, not awaited: give the app time to read the
    // pasteboard before the user's own clipboard comes back. Off this
    // thread, so whoever pasted can say so at once. Put back under the lock,
    // so a paste starting meanwhile can't snapshot Eavesy's own words.
    std::thread::spawn(move || {
        std::thread::sleep(RESTORE_AFTER);
        let mut restore = restore();
        if let Some(previous) = restore.finish(generation, clip::change_count()) {
            clip::put_back(&previous);
        }
    });

    Ok(())
}

/// The whole general pasteboard, every item and type, so a paste can put back
/// an image or a copied file as well as text.
#[cfg(target_os = "macos")]
#[allow(deprecated, unexpected_cfgs)]
mod clip {
    use tauri_nspanel::cocoa::base::{id, nil};
    use tauri_nspanel::objc::{class, msg_send, sel, sel_impl};

    /// Each pasteboard item's types and their raw data.
    pub struct Snapshot(Vec<Vec<(String, Vec<u8>)>>);

    /// Past this, a clipboard is too big to hold on to: it isn't put back.
    const LIMIT: usize = 32 << 20;
    /// Marked by password managers and the like (nspasteboard.org): never
    /// kept or put back, or their own clearing of it would stop working.
    const PRIVATE: [&str; 3] =
        ["org.nspasteboard.ConcealedType", "org.nspasteboard.TransientType", "org.nspasteboard.AutoGeneratedType"];

    struct Pool(id);
    impl Pool {
        unsafe fn new() -> Self {
            Pool(msg_send![class!(NSAutoreleasePool), new])
        }
    }
    impl Drop for Pool {
        fn drop(&mut self) {
            unsafe {
                let _: () = msg_send![self.0, drain];
            }
        }
    }

    unsafe fn general() -> id {
        msg_send![class!(NSPasteboard), generalPasteboard]
    }

    unsafe fn rust_string(string: id) -> Option<String> {
        if string == nil {
            return None;
        }
        let utf8: *const std::os::raw::c_char = msg_send![string, UTF8String];
        (!utf8.is_null()).then(|| std::ffi::CStr::from_ptr(utf8).to_string_lossy().into_owned())
    }

    pub fn change_count() -> Option<isize> {
        unsafe {
            let _pool = Pool::new();
            let pasteboard = general();
            if pasteboard == nil {
                return None;
            }
            let count: isize = msg_send![pasteboard, changeCount];
            Some(count)
        }
    }

    /// None when the clipboard can't be kept: private, too big, or unreadable.
    pub fn snapshot() -> Option<Snapshot> {
        unsafe {
            let _pool = Pool::new();
            let pasteboard = general();
            if pasteboard == nil {
                return None;
            }
            let items: id = msg_send![pasteboard, pasteboardItems];
            let mut saved = Vec::new();
            let mut total = 0usize;
            let item_count: usize = if items == nil { 0 } else { msg_send![items, count] };
            for index in 0..item_count {
                let item: id = msg_send![items, objectAtIndex: index];
                let types: id = msg_send![item, types];
                let type_count: usize = if types == nil { 0 } else { msg_send![types, count] };
                let mut kept = Vec::new();
                for type_index in 0..type_count {
                    let kind: id = msg_send![types, objectAtIndex: type_index];
                    let Some(name) = rust_string(kind) else { continue };
                    if PRIVATE.contains(&name.as_str()) {
                        return None;
                    }
                    let data: id = msg_send![item, dataForType: kind];
                    if data == nil {
                        continue;
                    }
                    let length: usize = msg_send![data, length];
                    total += length;
                    if total > LIMIT {
                        return None;
                    }
                    let bytes: *const u8 = msg_send![data, bytes];
                    let bytes = if length == 0 || bytes.is_null() {
                        Vec::new()
                    } else {
                        std::slice::from_raw_parts(bytes, length).to_vec()
                    };
                    kept.push((name, bytes));
                }
                saved.push(kept);
            }
            Some(Snapshot(saved))
        }
    }

    pub fn put_back(snapshot: &Snapshot) {
        unsafe {
            let _pool = Pool::new();
            let pasteboard = general();
            if pasteboard == nil {
                return;
            }
            let _: isize = msg_send![pasteboard, clearContents];
            let objects: id = msg_send![class!(NSMutableArray), array];
            for item in snapshot.0.iter().filter(|item| !item.is_empty()) {
                let pasteboard_item: id = msg_send![class!(NSPasteboardItem), new];
                for (name, bytes) in item {
                    let Ok(name) = std::ffi::CString::new(name.as_str()) else { continue };
                    let kind: id = msg_send![class!(NSString), stringWithUTF8String: name.as_ptr()];
                    let data: id = msg_send![class!(NSData), dataWithBytes: bytes.as_ptr() length: bytes.len()];
                    let _: bool = msg_send![pasteboard_item, setData: data forType: kind];
                }
                let _: () = msg_send![objects, addObject: pasteboard_item];
                let _: () = msg_send![pasteboard_item, release];
            }
            let count: usize = msg_send![objects, count];
            if count > 0 {
                let _: bool = msg_send![pasteboard, writeObjects: objects];
            }
        }
    }
}

#[cfg(target_os = "linux")]
mod clip {
    use crate::linux::clipboard::{self, Contents};

    /// The clipboard, and what was selected: a paste sets both.
    pub struct Snapshot(Option<Contents>, Option<String>);

    pub use clipboard::change_count;

    /// None for a password manager's copy: it must not be put back.
    pub fn snapshot() -> Option<Snapshot> {
        let contents = clipboard::read()?;
        Some(Snapshot(Some(contents), clipboard::selection()))
    }

    pub fn put_back(snapshot: &Snapshot) {
        if let Some(contents) = &snapshot.0 {
            let _ = clipboard::put(contents);
        }
        if let Some(text) = &snapshot.1 {
            let _ = clipboard::set_selection(text);
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod clip {
    pub struct Snapshot;
    pub fn change_count() -> Option<isize> {
        None
    }
    pub fn snapshot() -> Option<Snapshot> {
        None
    }
    pub fn put_back(_: &Snapshot) {}
}

#[tauri::command]
pub async fn hide_panel(app: AppHandle) -> Result<(), String> {
    hide_panel_on_main_thread(&app).await
}

async fn hide_panel_on_main_thread(app: &AppHandle) -> Result<(), String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = sender.send(panel::hide(&handle));
    })
    .map_err(|error| format!("failed to schedule launcher hide: {error}"))?;

    receiver
        .await
        .map_err(|_| "launcher hide task ended before returning a result".to_string())?
}

// Reads settings.json (and can rewrite it): off the main thread, so hovering
// the control never waits on the disk.
#[tauri::command(async)]
pub fn get_settings(app: AppHandle) -> Settings {
    let settings = settings::load(&app);
    // Only a page's own code calls this (the launcher, as it mounts), so the
    // first call means a web view's JavaScript is running.
    static FIRST: std::sync::Once = std::sync::Once::new();
    FIRST.call_once(|| tracing::info!("{WEB_VIEW_RUNNING}: first settings read"));
    settings
}

/// Logged once a web view's JavaScript has called into Rust. The release
/// workflow's launch test (macos-release.yml) greps for this exact text.
pub const WEB_VIEW_RUNNING: &str = "web view is running";

#[tauri::command(async)]
pub fn set_launcher_position(app: AppHandle, position: settings::LauncherPosition) -> Result<(), String> {
    settings::update(&app, |config| config.launcher_position = position)?;
    crate::hud::reset_frame(&app);
    let handle = app.clone();
    app.run_on_main_thread(move || crate::placement::place(&handle))
        .map_err(|error| format!("could not reposition Eavesy: {error}"))
}

/// Turns "Type as I talk" on or off. With `session_id` (the recording
/// control's switch, flipped during that dictation) it applies at once:
/// turned on, the words heard from here on are typed; turned off, the ones
/// typed so far are taken back and the finished words are pasted at the end.
#[tauri::command(async)]
pub fn set_type_as_you_talk(app: AppHandle, enabled: bool, session_id: Option<String>) -> Result<(), String> {
    settings::update(&app, |config| config.type_as_you_talk = Some(enabled))?;
    if let Some(id) = session_id.filter(|id| crate::dictate::is_dictating(&app, id)) {
        if enabled {
            crate::live_typing::start(&app, &id);
        } else {
            crate::live_typing::cancel(&id);
        }
    }
    Ok(())
}

/// Turns Snapshots of shared screens on or off, from the next meeting.
#[tauri::command]
pub fn set_snapshots(app: AppHandle, enabled: bool) -> Result<(), String> {
    settings::update(&app, |config| config.snapshots = Some(enabled)).map(drop)
}

/// Turns live captions on or off. Speech Recognition permission is asked for
/// by the launcher when they are turned on, never by a recording.
#[tauri::command(async)]
pub fn set_live_captions(app: AppHandle, enabled: bool) -> Result<(), String> {
    settings::update(&app, |config| config.live_captions = Some(enabled)).map(drop)
}

/// Setup's practice box is open in the panel and wants the next dictation.
#[tauri::command]
pub fn set_dictation_in_panel(wants: bool) {
    crate::dictation::set_panel_wants_dictation(wants);
}

/// The panel put a dictation's words in its box.
#[tauri::command]
pub fn ack_dictation_text(session_id: String) {
    crate::dictation::ack_panel_dictation(&session_id);
}

/// Turns the start and stop sounds on or off.
#[tauri::command(async)]
pub fn set_capture_sounds(app: AppHandle, enabled: bool) -> Result<(), String> {
    settings::update(&app, |config| config.capture_sounds = Some(enabled)).map(drop)
}

/// How many lines of live words the control shows while recording, whether
/// it is see-through, and (when given) whether faster live words are on and
/// whether a finished dictation opens with its words.
#[tauri::command(async)]
pub fn set_hud_look(app: AppHandle, lines: u8, translucent: bool, fast_live_words: Option<bool>, result_preview: Option<bool>) -> Result<(), String> {
    if !settings::HUD_LINES.contains(&lines) {
        return Err(format!("the preview shows 0, 1, 2, 4 or 8 lines, not {lines}"));
    }
    crate::hud::set_look(&app, lines, translucent, fast_live_words, result_preview);
    Ok(())
}

/// The pill's colour (one of `settings::HUD_TINTS`), how solid it is in
/// percent, and compact vs command bar; any may be left out.
#[tauri::command(async)]
pub fn set_hud_style(app: AppHandle, tint: Option<String>, opacity: Option<u8>, compact: Option<bool>) -> Result<(), String> {
    if let Some(tint) = tint.as_deref().filter(|tint| !settings::HUD_TINTS.contains(tint)) {
        return Err(format!("the pill doesn't come in {tint}"));
    }
    if let Some(percent) = opacity.filter(|percent| !(settings::HUD_OPACITY.0..=settings::HUD_OPACITY.1).contains(percent)) {
        return Err(format!("the pill is {} to {} percent solid, not {percent}", settings::HUD_OPACITY.0, settings::HUD_OPACITY.1));
    }
    crate::hud::set_style(&app, tint, opacity, compact);
    Ok(())
}

/// When the pill is on screen: "always", "capturing" (not at rest) or
/// "never" (only to ask about a meeting, or to say something went wrong).
#[tauri::command]
pub fn set_hud_visibility(app: AppHandle, show: String) -> Result<(), String> {
    let (hidden, quiet) = match show.as_str() {
        "always" => (false, false),
        "capturing" => (true, false),
        "never" => (true, true),
        other => return Err(format!("the pill shows always, capturing or never, not {other}")),
    };
    let handle = app.clone();
    app.run_on_main_thread(move || crate::hud::set_visibility_on_main(&handle, hidden, quiet))
        .map_err(|error| format!("could not reach the pill: {error}"))
}

/// The grip in the corner of a meeting recording's box was dragged to this size.
#[tauri::command]
pub fn resize_meeting_control(app: AppHandle, width: f64, height: f64) -> Result<(), String> {
    let handle = app.clone();
    app.run_on_main_thread(move || crate::hud::resize_meeting_on_main(&handle, width, height))
        .map_err(|error| format!("could not reach the pill: {error}"))
}

/// Opens or closes the dictation options under the recording controls;
/// returns once the control has their size, with whether they are open.
#[tauri::command]
pub async fn hud_options(app: AppHandle, open: bool) -> bool {
    tauri::async_runtime::spawn_blocking(move || crate::hud::set_options(&app, open)).await.unwrap_or(false)
}

/// Opens or closes the idle capture menu on the command bar; returns once the
/// window has been resized.
#[tauri::command]
pub async fn hud_capture_menu(app: AppHandle, open: bool) -> bool {
    tauri::async_runtime::spawn_blocking(move || crate::hud::set_capture_menu(&app, open)).await.unwrap_or(false)
}

/// Opens a meeting's transcript under its pill, or folds it away; returns
/// once the window has its size, with whether it is open.
#[tauri::command]
pub async fn hud_meeting_open(app: AppHandle, open: bool) -> bool {
    tauri::async_runtime::spawn_blocking(move || crate::hud::set_meeting_open(&app, open)).await.unwrap_or(false)
}

/// Opens the resting bar from the tiny pill, or folds it back; returns once
/// the window has its size, with whether the bar is open. `hold_ms` keeps it
/// open that long without the pointer on it.
#[tauri::command]
pub async fn hud_expand(app: AppHandle, open: bool, hold_ms: Option<u64>) -> bool {
    let hold = hold_ms.map(|ms| std::time::Duration::from_millis(ms.min(10_000)));
    tauri::async_runtime::spawn_blocking(move || crate::hud::set_expanded(&app, open, hold)).await.unwrap_or(false)
}

/// Asks Eavesy from an Eavesy window: validates and claims the turn atomically,
/// closes HUD drawers, opens the main panel into the conversation, and runs it.
#[tauri::command]
pub async fn hud_ask_eavesy(app: AppHandle, window: tauri::WebviewWindow, text: String) -> Result<(), String> {
    // Only Eavesy's own windows. The search window is one: it shows capture
    // titles, transcripts and file names as plain text (React-escaped, never
    // HTML), and asks only with what the person typed in its box.
    if !matches!(window.label(), "hud" | "overview" | "main" | "settings" | "spotlight") {
        return Err("This only works from Eavesy's own windows.".into());
    }
    let (trimmed, guard) = crate::assistant::thread::claim_send(&app, text)?;
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        crate::hud::close_idle_drawers_on_main(&handle);
        crate::hud::release_preview_editor_on_main(&handle);
    });
    crate::hotkeys::show_launcher_and_emit(&app, Some(crate::assistant::EVENT_SHOW));
    let send_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::assistant::thread::run_claimed(&send_app, trimmed, false, guard);
    });
    Ok(())
}

/// Gives the keyboard to the resting pill's note field. Only at rest: a
/// capture's own editor asks through `focus_preview_editor`.
#[tauri::command]
pub fn focus_hud_input(app: AppHandle) -> Result<(), String> {
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if crate::hud::current().phase == crate::hud::Phase::Idle {
            crate::hud::focus_editor_on_main(&handle);
        }
    })
    .map_err(|error| format!("Could not give the note field the keyboard: {error}"))
}

/// Hands keyboard focus back from the floating bar's inline Quick Note input.
#[tauri::command]
pub async fn release_hud_input(app: AppHandle) -> Result<(), String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        crate::hud::release_preview_editor_on_main(&handle);
        let _ = sender.send(());
    })
    .map_err(|error| format!("Could not hand the keyboard back: {error}"))?;
    receiver.await.map_err(|_| "Could not hand the keyboard back".to_string())
}

#[derive(Debug, Clone, Serialize)]
pub struct SetupStatus {
    pub paired: bool,
    pub completed: bool,
}

// Reads settings.json and the Keychain: off the main thread, so Talk never waits on them.
#[tauri::command(async)]
pub fn get_setup_status(app: AppHandle) -> SetupStatus {
    let config = settings::load(&app);
    SetupStatus {
        paired: settings::device_token(&app).is_some(),
        completed: config.setup_completed,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountInfo {
    pub email: Option<String>,
    pub name: Option<String>,
}

#[tauri::command]
pub async fn account_info(app: AppHandle) -> Option<AccountInfo> {
    let credential = settings::device_credential(&app)?;
    let unknown = AccountInfo { email: None, name: None };
    let Ok(client) = reqwest::Client::builder().timeout(std::time::Duration::from_secs(8)).build() else {
        return Some(unknown);
    };
    match client
        .get(format!("{}/api/devices/me", credential.base))
        .bearer_auth(credential.token)
        .send()
        .await
    {
        Ok(response) if response.status() == reqwest::StatusCode::UNAUTHORIZED => None,
        Ok(response) if response.status().is_success() => Some(response.json().await.unwrap_or(unknown)),
        _ => Some(unknown),
    }
}

#[tauri::command]
pub async fn disconnect_account(app: AppHandle) -> Result<(), String> {
    if let Some(credential) = settings::device_credential(&app) {
        if let Ok(client) = reqwest::Client::builder().timeout(std::time::Duration::from_secs(8)).build() {
            let _ = client
                .delete(format!("{}/api/devices/me", credential.base))
                .bearer_auth(credential.token)
                .send()
                .await;
        }
    }
    // The server has let this Mac go: forget its meetings even if the local delete fails.
    let deleted = settings::delete_device_token(&app);
    #[cfg(target_os = "macos")]
    crate::tray::cloud::reset(&app);
    crate::meeting_watch::signed_out();
    crate::meeting_bar::refresh(&app);
    deleted.map_err(|error| format!("eavesy.com has let this Mac go, but its sign-in couldn't be removed from the keychain ({error}). Try Disconnect again."))
}

#[tauri::command(async)]
pub fn complete_setup(app: AppHandle) -> Result<(), String> {
    let mut again = false;
    settings::update(&app, |config| {
        again = config.setup_completed;
        config.setup_completed = true;
    })?;
    crate::telemetry::track("setup_completed", serde_json::json!({ "again": again }));
    Ok(())
}

/// Setup's steps, in the launcher's order.
const SETUP_STEPS: [&str; 4] = ["sign_in", "permissions", "agents", "try_it"];

/// The launcher showed a setup step. The last one an install reports is where
/// it stopped, which `app_launched` alone (`setup_completed: false`) can't say.
#[tauri::command(async)]
pub fn setup_step_shown(app: AppHandle, step: u8) -> Result<(), String> {
    let name = setup_step_name(step).ok_or_else(|| format!("setup has no step {step}"))?;
    // The step before, so going back (a step that confused someone) shows up.
    static LAST_STEP: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(u8::MAX);
    let from = LAST_STEP.swap(step, std::sync::atomic::Ordering::SeqCst);
    let from_name = setup_step_name(from);
    crate::telemetry::track(
        "setup_step_viewed",
        serde_json::json!({
            "step": step,
            "step_name": name,
            // `step` numbers changed meaning when sign-in moved first (2) and when agents came in (3):
            // compare by name, or by this.
            "step_order": 3,
            "from_step_name": from_name,
            "went_back": from_name.is_some() && from > step,
            "paired": settings::device_token(&app).is_some(),
        }),
    );
    Ok(())
}

fn setup_step_name(step: u8) -> Option<&'static str> {
    SETUP_STEPS.get(usize::from(step)).copied()
}

/// Gives `action` ("toggle" or "dictation") a shortcut; "" leaves it unbound.
/// With `swap`, takes the other action's shortcut and gives it this one's.
#[tauri::command]
pub fn set_hotkey(app: AppHandle, action: String, accelerator: String, swap: Option<bool>) -> Result<(), HotkeyError> {
    let action = Action::parse(&action)?;
    let result = hotkeys::set_hotkey(&app, action, &accelerator, swap.unwrap_or(false));
    hotkeys_changed(&app);
    result
}

/// The tray menu, the HUD and the panel's Eavesy tab show the current shortcuts; tell them.
fn hotkeys_changed(app: &AppHandle) {
    crate::tray::refresh(app);
    let _ = app.emit_to("hud", "hotkeys:changed", ());
    let _ = app.emit_to("main", "hotkeys:changed", ());
}

#[tauri::command]
pub fn get_hotkey_defaults() -> hotkeys::Bindings {
    hotkeys::Bindings::defaults()
}

#[tauri::command]
pub fn reset_hotkey(app: AppHandle, action: String, swap: Option<bool>) -> Result<(), HotkeyError> {
    let action = Action::parse(&action)?;
    let result = hotkeys::set_hotkey(&app, action, action.default_accelerator(), swap.unwrap_or(false));
    hotkeys_changed(&app);
    result
}

#[tauri::command]
pub fn reset_all_hotkeys(app: AppHandle) -> Result<(), HotkeyError> {
    let result = hotkeys::reset_all(&app);
    hotkeys_changed(&app);
    result
}

#[derive(Serialize)]
pub struct FnStatus {
    input_monitoring: bool,
    /// fn held with a key needs Accessibility (an event tap that can drop the key).
    accessibility: bool,
    globe_action: &'static str,
}

/// What still stands between the fn key and an Eavesy shortcut.
#[tauri::command(async)]
pub fn fn_status() -> FnStatus {
    #[cfg(target_os = "macos")]
    {
        let globe = match crate::fn_key::GlobeAction::read() {
            crate::fn_key::GlobeAction::DoNothing => "do_nothing",
            crate::fn_key::GlobeAction::InputSource => "input_source",
            crate::fn_key::GlobeAction::Emoji => "emoji",
            crate::fn_key::GlobeAction::Dictation => "dictation",
            crate::fn_key::GlobeAction::Unknown => "unknown",
        };
        FnStatus {
            input_monitoring: crate::fn_key::input_monitoring_granted(),
            accessibility: crate::permissions::accessibility_granted(),
            globe_action: globe,
        }
    }
    #[cfg(not(target_os = "macos"))]
    FnStatus { input_monitoring: false, accessibility: false, globe_action: "unknown" }
}

#[tauri::command]
pub fn show_launcher(app: AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        crate::hud::close_idle_drawers_on_main(&handle);
    });
    let _ = app.emit("launcher:recordings", ());
    hotkeys::show_launcher(&app);
}

/// Opens the panel on one capture: what "Open" means on a result, rather than
/// wherever the panel was left.
#[tauri::command]
pub fn show_capture(app: AppHandle, id: String) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        crate::hud::close_idle_drawers_on_main(&handle);
        crate::hud::release_preview_editor_on_main(&handle);
    });
    hotkeys::show_launcher_and_emit_payload(&app, "launcher:capture", serde_json::json!({ "id": id }));
}

/// Opens the library on one kind of capture ("notes") or everything ("all"), with
/// no search left over: what the menus' Library and Notes mean, wherever the panel was left.
pub fn show_library(app: &AppHandle, filter: &'static str) {
    open_library(app, "", filter);
}

#[tauri::command]
pub fn show_launcher_search(app: AppHandle, query: String) {
    open_library(&app, &query, "all");
}

fn open_library(app: &AppHandle, query: &str, filter: &str) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        crate::hud::close_idle_drawers_on_main(&handle);
        crate::hud::release_preview_editor_on_main(&handle);
    });
    hotkeys::show_launcher_and_emit_payload(app, "launcher:search", serde_json::json!({ "query": query, "filter": filter }));
}

#[tauri::command]
pub fn focus_preview_editor(app: AppHandle, session_id: String) -> Result<u64, String> {
    validate_live_preview_session(&crate::hud::current(), &session_id)?;
    let revision = crate::live_edit::revision(&session_id);
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let state = crate::hud::current();
        if matches!(state.phase, crate::hud::Phase::Recording | crate::hud::Phase::Transcribing | crate::hud::Phase::Done) && state.session_id.as_deref() == Some(session_id.as_str()) {
            crate::hud::focus_editor_on_main(&handle);
        }
    }).map_err(|error| format!("Could not focus transcript editor: {error}"))?;
    Ok(revision)
}

/// The transcript box let go of the keyboard (blur, Esc, a tone button or
/// Copy): hand it back to the app the user was in, so their next keystroke
/// lands there and not in Eavesy. With `session_id`, only while that capture
/// is still the one on screen. Does nothing when the box never took it.
#[tauri::command]
pub async fn release_preview_editor(app: AppHandle, session_id: Option<String>) -> Result<(), String> {
    if session_id.is_some() && crate::hud::current().session_id != session_id {
        return Ok(());
    }
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        crate::hud::release_preview_editor_on_main(&handle);
        let _ = sender.send(());
    })
    .map_err(|error| format!("Could not hand the keyboard back: {error}"))?;
    receiver.await.map_err(|_| "Could not hand the keyboard back".to_string())
}

fn validate_live_preview_session(state: &crate::hud::HudState, session_id: &str) -> Result<(), String> {
    // Done allows an edit already in flight when Stop completed. Other captures
    // and idle/failed previews may only use the explicit saved-transcript editor.
    if state.session_id.as_deref() == Some(session_id)
        && matches!(state.phase, crate::hud::Phase::Recording | crate::hud::Phase::Transcribing | crate::hud::Phase::Done) {
        Ok(())
    } else { Err("This capture is no longer accepting live corrections".into()) }
}

#[tauri::command]
pub async fn update_live_preview_edit(app: AppHandle, session_id: String, source: String, text: String, revision: u64) -> Result<(), String> {
    validate_live_preview_session(&crate::hud::current(), &session_id)?;
    crate::live_edit::update(&session_id, source, text, revision)?;
    tauri::async_runtime::spawn_blocking(move || {
        validate_live_preview_session(&crate::hud::current(), &session_id)?;
        if let Some(recording) = store::get(&app, &session_id)? {
            if recording.folder_path.is_some() {
                if let Some(text) = crate::live_edit::corrected(&session_id, recording.transcript.as_deref().unwrap_or("")) {
                    if !store::save_live_preview_transcript(&app, &session_id, &text)? {
                        return Err("Transcript was edited in its folder; reopen it before correcting".into());
                    }
                }
            }
        }
        Ok(())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn dismiss_hud(app: AppHandle, session_id: Option<String>) {
    let state = crate::hud::current();
    if session_id.is_some() && state.session_id != session_id { return; }
    if !matches!(state.phase, crate::hud::Phase::Recording | crate::hud::Phase::Transcribing) {
        let mut idle = crate::hud::HudState::idle();
        idle.session_id = state.session_id;
        crate::hud::set_state(&app, idle);
    }
}


/// Hovering a finished dictation opens its transcript drawer; returns once
/// the control has the drawer's size.
#[tauri::command]
pub async fn peek_hud(app: AppHandle, session_id: String, open: bool) {
    let _ = tauri::async_runtime::spawn_blocking(move || crate::hud::set_peek(&app, session_id, open)).await;
}

/// A dictation rewritten in another tone (`style`, and as a prompt for an AI
/// agent with `forAgents`), from the HUD's tone buttons.
#[tauri::command]
pub async fn restyle_dictation(app: AppHandle, session_id: String, text: String, style: String, for_agents: bool) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = crate::dictation::pasted_project(&session_id);
        crate::transcribe::restyle_dictation(&app, &text, project.as_deref(), &style, for_agents)
    })
    .await
    .map_err(|error| format!("Could not change the tone: {error}"))?
}

/// Puts a rewrite where the dictation's words went: "replaced" in the app, or "copied".
#[tauri::command]
pub async fn replace_dictation(app: AppHandle, session_id: String, text: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || crate::dictation::deliver_rewrite(&app, &session_id, &text).map(str::to_string))
        .await
        .map_err(|error| format!("Could not put the rewrite in place: {error}"))?
}

/// The capture control painted a new phase: its native shadow can follow now.
/// `rest` says the shape painted is the resting capsule, which a fold waits
/// for before it shrinks the window.
#[tauri::command]
pub fn hud_painted(app: AppHandle, rest: Option<bool>) {
    if rest == Some(true) {
        crate::hud::rest_painted();
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || crate::hud::repainted_on_main(&handle));
}

/// Hides the capture control while its capture keeps recording.
#[tauri::command]
pub fn tuck_hud(app: AppHandle) -> Result<(), String> {
    let handle = app.clone();
    app.run_on_main_thread(move || { crate::hud::tuck_on_main(&handle); })
        .map_err(|error| format!("could not hide the capture control: {error}"))
}

#[tauri::command]
pub fn close_hud(app: AppHandle) -> Result<(), String> {
    let handle = app.clone();
    app.run_on_main_thread(move || crate::hud::set_hidden_on_main(&handle, true))
        .map_err(|error| format!("could not close the capture control: {error}"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairStart {
    code: String,
    verification_url: String,
    expires_in_sec: Option<u64>,
}

#[derive(Deserialize)]
struct PairStatus {
    status: String,
    token: Option<String>,
}

#[tauri::command]
pub async fn pair_device(app: AppHandle) -> Result<(), String> {
    if PAIRING.swap(true, Ordering::SeqCst) {
        return Err("Sign-in is already in progress. Finish it in your browser or cancel it.".to_string());
    }
    struct Done;
    impl Drop for Done {
        fn drop(&mut self) { PAIRING.store(false, Ordering::SeqCst); }
    }
    let _done = Done;
    let generation = PAIR_GENERATION.load(Ordering::SeqCst);

    let result = pair_device_inner(&app, generation).await;
    let cancelled = matches!(&result, Err(e) if e == PAIR_CANCELLED);
    if !cancelled {
        let (title, body) = match &result {
            Ok(()) => ("Signed in", crate::wording::per_os("Eavesy for Mac is connected to your account.", "Eavesy is connected to your account.").to_string()),
            Err(e) => (crate::wording::per_os("Couldn't connect this Mac", "Couldn't connect this computer"), e.clone()),
        };
        let _ = app.notification().builder().title(title).body(body).show();
    }
    if result.is_ok() {
        if settings::load(&app).setup_completed {
            let _ = show_settings(app.clone());
        } else {
            show_setup(app.clone());
        }
    }
    if let Err(error) = &result {
        if !cancelled {
            crate::telemetry::capture("device.pair", error);
        }
    }
    result
}

static PAIRING: AtomicBool = AtomicBool::new(false);
static PAIR_GENERATION: AtomicU64 = AtomicU64::new(0);
const PAIR_CANCELLED: &str = "Sign-in cancelled.";

#[tauri::command]
pub fn cancel_pairing() {
    PAIR_GENERATION.fetch_add(1, Ordering::SeqCst);
}

async fn pair_device_inner(app: &AppHandle, generation: u64) -> Result<(), String> {
    let cancelled = || PAIR_GENERATION.load(Ordering::SeqCst) != generation;
    let config = settings::load(app);
    let recordings_root = crate::fs_writer::recordings_root(app)?;
    let base = crate::base_url::api_base();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| format!("could not start pairing: {e}"))?;
    let response = client
        .post(format!("{}/api/devices/pair/start", base.trim_end_matches('/')))
        .json(&serde_json::json!({
            "deviceId": &config.device_id,
            "name": "Eavesy for Mac",
            "rootFolderPath": recordings_root.to_string_lossy(),
        }))
        .send()
        .await
        .map_err(|e| format!("could not contact Eavesy: {e}"))?;
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err("Too many sign-in attempts. Wait a minute, then click Sign in at eavesy.com again.".to_string());
    }
    if !response.status().is_success() {
        return Err(format!(
            "Eavesy couldn't start signing in (HTTP {}). Try Sign in at eavesy.com again in a moment.",
            response.status().as_u16()
        ));
    }
    if cancelled() {
        return Err(PAIR_CANCELLED.to_string());
    }
    let pairing: PairStart = response
        .json()
        .await
        .map_err(|e| format!("invalid pairing response: {e}"))?;

    if !crate::base_url::same_origin(&pairing.verification_url, &base) {
        return Err("The server returned a sign-in link on a different site, so it was not opened.".to_string());
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    crate::cmd::open(&pairing.verification_url).map_err(|e| format!("could not open your browser: {e}"))?;

    const POLL_INTERVAL_SEC: u64 = 2;
    let window_sec = pairing.expires_in_sec.unwrap_or(600);
    let minutes = window_sec / 60;

    for _ in 0..(window_sec / POLL_INTERVAL_SEC) {
        tokio::time::sleep(std::time::Duration::from_secs(POLL_INTERVAL_SEC)).await;
        if cancelled() {
            return Err(PAIR_CANCELLED.to_string());
        }
        let response = match client
            .post(format!("{}/api/devices/pair/status", base.trim_end_matches('/')))
            .json(&serde_json::json!({
                "code": &pairing.code,
                "deviceId": &config.device_id,
            }))
            .send()
            .await
        {
            Ok(r) => r,
            Err(_) => continue,
        };
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Err("The sign-in link expired. Click Sign in at eavesy.com to get a new one.".to_string());
        }
        if response.status() == reqwest::StatusCode::CONFLICT {
            // Approving in the browser was refused; this code will never pair.
            return Err("This Mac is still signed in to another Eavesy account. Click Sign in at eavesy.com again and use that account.".to_string());
        }
        if !response.status().is_success() {
            continue;
        }
        let status: PairStatus = response
            .json()
            .await
            .map_err(|e| format!("invalid pairing status: {e}"))?;
        if status.status == "paired" {
            let token = status.token.ok_or("pairing completed without a credential")?;
            settings::save_device_token(app, &base, &token)?;
            #[cfg(target_os = "macos")]
            {
                crate::tray::cloud::reset(app);
                crate::tray::cloud::refresh();
            }
            crate::sync::wake();
            return Ok(());
        }
    }
    Err(format!(
        "Sign-in timed out. Click Sign in at eavesy.com again and approve it in the browser within {minutes} minutes."
    ))
}

// SQLite, filesystem migration, and serialization run off the UI thread.
#[tauri::command(async)]
pub fn list_recordings(app: AppHandle, offset: Option<usize>, limit: Option<usize>, query: Option<String>, filter: Option<String>, search: Option<crate::history_search::Request>) -> Result<store::HistoryPage, String> {
    let token=search.as_ref().map(crate::history_search::register).transpose()?;
    let mut page = store::page(&app, offset.unwrap_or(0), limit.unwrap_or(50), query.as_deref().unwrap_or(""), match filter.as_deref() { None | Some("all") => "library", Some(name) => name }, token.as_ref())?;
    let mut origins = crate::cloud_pull::origins(&app);
    origins.extend(crate::capture_sync::origins(&app));
    let saved_by = crate::capture_sync::saved_by(&app);
    let updated = crate::capture_sync::note_updates(&app);
    let unsent = crate::capture_sync::unsent_edits(&app);
    for item in &mut page.items {
        item.device = origins.get(&item.id).cloned();
        item.saved_by = saved_by.get(&item.id).cloned();
        item.updated_at_ms = updated.get(&item.id).copied();
        item.unsynced = unsent.contains(&item.id);
    }
    Ok(page)
}

#[tauri::command(async)]
pub fn cancel_history_search(search: crate::history_search::Request) -> Result<(),String> {
    crate::history_search::cancel(search)
}

#[derive(Serialize)]
pub struct RecordingDetails {
    #[serde(flatten)]
    recording: RecordingDto,
    revision: i64,
}

#[tauri::command(async)]
pub fn get_recording(app: AppHandle, id: String) -> Result<Option<RecordingDetails>, String> {
    Ok(store::details(&app, &id)?.map(|(r,revision)| RecordingDetails { revision, recording: RecordingDto {
        id:r.id,title:r.title,started_at_ms:r.started_at_ms,duration_sec:r.duration_sec,source:r.source,status:r.status,
        summary:r.summary,transcript:r.transcript,has_audio:r.has_audio,has_video:r.has_video,
    }}))
}

/// Checks a shortcut before saving it: the modifier rule, the other action,
/// then macOS and common app shortcuts.
/// Runs off the main thread: it shells out to `defaults` and `plutil`.
#[tauri::command(async)]
pub fn check_hotkey(app: AppHandle, action: String, accelerator: String) -> Result<Option<crate::shortcut_conflicts::Conflict>, HotkeyError> {
    let action = Action::parse(&action)?;
    let settings = settings::load(&app);
    let current = hotkeys::Bindings::of(&settings);
    crate::shortcut_conflicts::check(&current, action, &accelerator)
}

/// What else uses each saved shortcut (macOS, another app, a 🌐 shortcut),
/// for the notes Settings keeps under them.
/// Runs off the main thread: it shells out to `defaults` and `plutil`.
#[tauri::command(async)]
pub fn check_all_hotkeys(app: AppHandle) -> crate::shortcut_conflicts::SavedConflicts {
    let settings = settings::load(&app);
    crate::shortcut_conflicts::check_saved(&hotkeys::Bindings::of(&settings))
}

/// What the Settings row says after "Turn off in macOS".
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleasedShortcut {
    /// What macOS calls the shortcut it turned off, like "Spotlight".
    name: String,
    /// False when the change takes effect at the next login instead of now.
    applied_now: bool,
}

/// Turns off the macOS shortcut on `accelerator` (like Spotlight's ⌘Space),
/// then gives `action` those keys, so Eavesy gets them. `accelerator`
/// defaults to `action`'s saved shortcut. When Eavesy then can't take the
/// keys, macOS's shortcut is turned back on and the error says so, so nobody
/// is left with neither shortcut working.
#[tauri::command(async)]
pub fn release_system_shortcut(app: AppHandle, action: String, accelerator: Option<String>) -> Result<ReleasedShortcut, String> {
    let action = Action::parse(&action).map_err(|_| format!("Unknown shortcut '{action}'."))?;
    let accelerator = accelerator.unwrap_or_else(|| hotkeys::Bindings::of(&settings::load(&app)).get(action).to_string());
    // Checked first, so macOS's shortcut is never turned off for keys Eavesy can't use.
    hotkeys::plan(&hotkeys::Bindings::of(&settings::load(&app)), action, &accelerator, false).map_err(|error| error.describe(action, &accelerator))?;
    let released = crate::shortcut_conflicts::release_system(&accelerator)?;
    let saved = hotkeys::set_hotkey(&app, action, &accelerator, false);
    // Restored before telling listeners, so they only ever see the final state.
    let result = match saved {
        Err(error) => {
            let restored = crate::shortcut_conflicts::restore_system(&released);
            Err(crate::shortcut_conflicts::rollback_message(&error.describe(action, &accelerator), &released.name, restored))
        }
        Ok(_) => Ok(()),
    };
    hotkeys_changed(&app);
    result?;
    Ok(ReleasedShortcut { name: released.name, applied_now: released.applied_now })
}

#[tauri::command]
// Shell::open is deprecated in favour of tauri-plugin-opener; migrating adds a plugin and capability change, so it is left for a separate change.
#[allow(deprecated)]
pub fn open_keyboard_settings(app: AppHandle, input_monitoring: bool) -> Result<(), String> {
    use tauri_plugin_shell::ShellExt;
    let url = if input_monitoring {
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent"
    } else { "x-apple.systempreferences:com.apple.Keyboard-Settings.extension" };
    app.shell().open(url, None).map_err(|e| e.to_string())?;
    if input_monitoring {
        crate::permission_guide::show(&app, "input_monitoring");
    }
    crate::make_room::after_opening_settings(&app);
    crate::panel::yield_while_settings_open(&app);
    Ok(())
}

#[tauri::command]
// Shell::open is deprecated in favour of tauri-plugin-opener; migrating adds a plugin and capability change, so it is left for a separate change.
#[allow(deprecated)]
pub fn open_web_app(app: AppHandle, path: Option<String>) -> Result<(), String> {
    use tauri_plugin_shell::ShellExt;
    let url = format!("{}/app{}", crate::sync::api_base(), web_app_path(path.as_deref()));
    app.shell().open(url, None).map_err(|e| e.to_string())
}

/// Opens a meeting's page on eavesy.com: its notes, summary, transcript and chat.
/// `id` is a local recording id, or the meeting id of one brought in from the cloud.
#[tauri::command(async)]
#[allow(deprecated)]
pub fn open_meeting(app: AppHandle, id: String) -> Result<(), String> {
    use tauri_plugin_shell::ShellExt;
    let remote = match crate::sqlite::remote_meeting_id(&app, &id)? {
        Some(remote) => remote,
        None if crate::cloud_pull::is_pulled(&app, &id) => id,
        None => return Err("This meeting hasn’t synced to your account yet.".to_string()),
    };
    if remote.is_empty() || !remote.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("This meeting can’t be opened.".to_string());
    }
    let url = format!("{}/app/meetings/{remote}", crate::sync::api_base());
    app.shell().open(url, None).map_err(|e| e.to_string())
}

/// A page under /app, such as `/settings#projects`; anything else opens /app.
fn web_app_path(path: Option<&str>) -> &str {
    match path {
        Some(path)
            if path.starts_with('/')
                && !path.starts_with("//")
                && path.chars().all(|c| c.is_ascii_alphanumeric() || "/-_#".contains(c)) =>
        {
            path
        }
        _ => "",
    }
}

#[tauri::command]
pub fn set_panel_pinned(pinned: bool) { panel::set_pinned(pinned); }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    signed_out: bool,
}

/// Whether uploads are paused because the server rejected this Mac's credential.
#[tauri::command]
pub fn sync_status() -> SyncStatus {
    SyncStatus { signed_out: crate::sync::signed_out() }
}

#[tauri::command]
pub async fn get_hud_state(app: AppHandle) -> serde_json::Value {
    let handle = app.clone();
    let state = tauri::async_runtime::spawn_blocking(move || {
        let mut state = crate::hud::current();
        if state.phase == crate::hud::Phase::Done {
            if let Some(recording) = state.session_id.as_deref().and_then(|id| store::get(&app, id).ok().flatten()) {
                if let Some(transcript) = recording.transcript { state.message = Some(transcript); }
            }
        }
        state
    }).await.unwrap_or_else(|_| crate::hud::current());
    crate::hud::shown(&handle, &state)
}

#[tauri::command]
pub async fn save_preview_transcript(app: AppHandle, session_id: String, text: String, live: Option<bool>, learn: Option<bool>) -> Result<(), String> {
    // The readiness wait and durable writes use blocking filesystem/SQLite APIs.
    tauri::async_runtime::spawn_blocking(move || {
        // Fast paste can finish just before the recording's folder is registered.
        for _ in 0..50 {
            let ready = store::get(&app, &session_id)?.is_some_and(|rec| rec.folder_path.is_some());
            if ready {
                let original = store::get(&app, &session_id)?.and_then(|rec| rec.transcript);
                if live.unwrap_or(false) {
                    if !store::save_live_preview_transcript(&app, &session_id, &text)? {
                        return Err("Transcript was edited in its folder; reopen it before correcting".into());
                    }
                } else { store::save_preview_transcript(&app, &session_id, &text)?; }
                crate::live_edit::forget(&session_id);
                // A tone change rewrites on purpose: nothing in it is a spelling to learn.
                if let Some(original) = original.filter(|original| original != &text && learn != Some(false)) {
                    let learning_app = app.clone();
                    let corrected = text.clone();
                    // Durable local edits work offline; dictionary feedback follows separately.
                    std::thread::spawn(move || {
                        crate::writing::observe(&learning_app, &original, &corrected);
                        if crate::settings::device_credential(&learning_app).is_none() { return; }
                        match crate::learning::feedback(&learning_app, &original, &corrected) {
                            Ok(value) => crate::learning::notify(&learning_app, serde_json::json!({ "status": "saved", "learned": value["learned"], "words": value["words"] })),
                            Err(_) => crate::learning::notify(&learning_app, serde_json::json!({ "status": "failed", "message": "Transcript saved. Dictionary could not connect; use Edit transcript to retry learning." })),
                        }
                    });
                }
                let _ = app.emit("recordings:updated", ());
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        Err("Recording is still being saved. Please retry.".into())
    }).await.map_err(|error| format!("Could not save transcript: {error}"))?
}

#[tauri::command(async)]
pub fn show_settings(app: AppHandle) -> Result<(), String> {
    crate::settings_window::show(&app)
}

#[tauri::command]
pub fn show_setup(app: AppHandle) {
    hotkeys::show_launcher_and_emit(&app, Some("launcher:setup"));
}

#[tauri::command]
// Shell::open is deprecated in favour of tauri-plugin-opener; migrating adds a plugin and capability change, so it is left for a separate change.
#[allow(deprecated)]
pub fn open_privacy_settings(app: AppHandle, pane: String) -> Result<(), String> {
    use tauri_plugin_shell::ShellExt;
    let url = match pane.as_str() {
        "notifications" => crate::permissions::NOTIFICATIONS_SETTINGS_URL.to_string(),
        other => {
            let anchor = crate::permissions::privacy_anchor(other).ok_or_else(|| format!("unknown privacy pane '{other}'"))?;
            format!("x-apple.systempreferences:com.apple.preference.security?{anchor}")
        }
    };
    if pane == "accessibility" {
        crate::permissions::list_as_recently_requested();
    }
    app.shell().open(url, None).map_err(|e| e.to_string())?;
    crate::permission_guide::show(&app, &pane);
    crate::make_room::after_opening_settings(&app);
    crate::panel::yield_while_settings_open(&app);
    Ok(())
}

#[tauri::command]
pub fn relaunch_app(app: AppHandle) -> Result<(), String> {
    use tauri::Manager;
    if app.state::<crate::audio::Captures>().is_busy() {
        return Err("Stop the current recording before reopening Eavesy.".into());
    }
    app.restart()
}

#[tauri::command]
pub fn show_notice(app: AppHandle, title: String, body: String) {
    let _ = app.notification().builder().title(title).body(body).show();
}

#[tauri::command]
/// Returns whether a lone fn tap will be reported while suspended.
pub fn suspend_hotkeys(app: AppHandle, suspended: bool) -> Result<bool, HotkeyError> {
    hotkeys::suspend(&app, suspended)
}

#[cfg(test)]
mod tests {
    use super::{setup_step_name, Restore, WEB_VIEW_RUNNING};

    #[test]
    fn setup_steps_are_named_in_the_launchers_order() {
        // The launcher's setupStep numbering (STEPS in setup-view.tsx) must match.
        let names: Vec<_> = (0..5).map(setup_step_name).collect();
        assert_eq!(names, [Some("sign_in"), Some("permissions"), Some("agents"), Some("try_it"), None]);
    }

    #[test]
    fn the_release_launch_test_waits_for_the_web_view_line() {
        let workflow = include_str!("../../../.github/workflows/macos-release.yml");
        assert!(workflow.contains(&format!("grep -qh \"{WEB_VIEW_RUNNING}\"")));
    }

    #[test]
    fn the_users_clipboard_comes_back_after_a_paste() {
        let mut restore = Restore::new();
        let paste = restore.begin(Some(1), || Some("theirs"));
        restore.wrote(paste, Some(2));
        assert_eq!(restore.finish(paste, Some(2)), Some("theirs"));
        assert_eq!(restore.finish(paste, Some(2)), None, "only once");
    }

    #[test]
    fn nothing_comes_back_over_something_copied_since() {
        let mut restore = Restore::new();
        let paste = restore.begin(Some(1), || Some("theirs"));
        restore.wrote(paste, Some(2));
        // The user pressed ⌘C before the restore ran.
        assert_eq!(restore.finish(paste, Some(3)), None);
    }

    #[test]
    fn eavesys_own_copy_calls_a_pending_restore_off() {
        let mut restore = Restore::new();
        let paste = restore.begin(Some(1), || Some("theirs"));
        restore.wrote(paste, Some(2));
        // "Copied — press ⌘V": those words must stay.
        restore.cancel();
        assert_eq!(restore.finish(paste, Some(2)), None);
    }

    #[test]
    fn back_to_back_pastes_restore_the_users_clipboard_not_eavesys() {
        let mut restore = Restore::new();
        let first = restore.begin(Some(1), || Some("theirs"));
        restore.wrote(first, Some(2));
        let second = restore.begin(Some(2), || Some("eavesy's first paste"));
        restore.wrote(second, Some(3));
        assert_eq!(restore.finish(first, Some(3)), None);
        assert_eq!(restore.finish(second, Some(3)), Some("theirs"));
        // Copied in between: what they copied is what comes back.
        let mut restore = Restore::new();
        let first = restore.begin(Some(1), || Some("theirs"));
        restore.wrote(first, Some(2));
        let second = restore.begin(Some(5), || Some("copied since"));
        restore.wrote(second, Some(6));
        assert_eq!(restore.finish(second, Some(6)), Some("copied since"));
    }

    #[test]
    fn a_clipboard_that_cannot_be_kept_is_left_alone() {
        let mut restore = Restore::<&str>::new();
        let paste = restore.begin(Some(1), || None);
        restore.wrote(paste, Some(2));
        assert_eq!(restore.finish(paste, Some(2)), None);
    }

    #[test]
    fn live_corrections_only_target_the_current_capture() {
        use crate::hud::{HudState, Phase};
        for phase in [Phase::Recording, Phase::Transcribing, Phase::Done] {
            let state = HudState { phase, session_id: Some("current".into()), ..HudState::idle() };
            assert!(super::validate_live_preview_session(&state, "current").is_ok());
            assert!(super::validate_live_preview_session(&state, "another").is_err());
        }
        for phase in [Phase::Idle, Phase::Failed, Phase::Saved] {
            let state = HudState { phase, session_id: Some("current".into()), ..HudState::idle() };
            assert!(super::validate_live_preview_session(&state, "current").is_err());
        }
    }
    #[test]
    fn only_plain_app_pages_open_in_the_browser() {
        assert_eq!(super::web_app_path(Some("/settings#projects")), "/settings#projects");
        assert_eq!(super::web_app_path(Some("//evil.example")), "");
        assert_eq!(super::web_app_path(Some("/a?b=c")), "");
        assert_eq!(super::web_app_path(None), "");
    }
}
