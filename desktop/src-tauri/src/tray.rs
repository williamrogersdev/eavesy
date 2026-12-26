use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle,
};

use std::sync::atomic::{AtomicBool, Ordering};

use crate::hotkeys;
#[cfg(target_os = "macos")]
pub(crate) mod cloud;

const TRAY_ID: &str = "eavesy-tray";

/// Whether a capture is recording, i.e. which glyph the tray should show.
static WANT_RECORDING: AtomicBool = AtomicBool::new(false);
/// Whether the tray actually shows the recording glyph (red porch light).
static SHOWING_RECORDING: AtomicBool = AtomicBool::new(false);

/// Whether the menu bar glyph shows (or is about to show) its recording dot.
pub fn is_recording() -> bool {
    WANT_RECORDING.load(Ordering::SeqCst)
}

/// No accelerator for fn or an unbound ("") shortcut.
fn menu_accel(accelerator: &str) -> Option<String> {
    (accelerator != crate::hotkeys::FN && crate::hotkeys::parse_accelerator(accelerator).is_ok()).then(|| accelerator.to_string())
}

pub(crate) fn glyphs(accelerator: &str) -> String {
    if accelerator == crate::hotkeys::FN { return "fn".into(); }
    // fn with a key: "fn Space", "fn ⇧K".
    let tokens: Vec<&str> = accelerator.split('+').collect();
    if tokens.len() > 1 && tokens.iter().any(|t| t.trim().eq_ignore_ascii_case(crate::hotkeys::FN)) {
        let rest: Vec<&str> = tokens.into_iter().filter(|t| !t.trim().eq_ignore_ascii_case(crate::hotkeys::FN)).collect();
        return format!("fn {}", glyphs(&rest.join("+")));
    }
    if cfg!(target_os = "linux") {
        return accelerator.split('+').map(|part| if part.trim().eq_ignore_ascii_case("cmd") { "Super" } else { part.trim() }).collect::<Vec<_>>().join("+");
    }
    accelerator
        .split('+')
        .map(|part| match part.trim().to_ascii_lowercase().as_str() {
            "cmd" | "command" | "super" | "meta" => "⌘".to_string(),
            "shift" => "⇧".to_string(),
            "alt" | "option" => "⌥".to_string(),
            "ctrl" | "control" => "⌃".to_string(),
            other if other.len() == 1 => other.to_ascii_uppercase(),
            _ => part.trim().to_string(),
        })
        .collect()
}

/// What hovering the glyph says. While a capture records it says so, and
/// which kind: the glyph's red dot alone doesn't tell a meeting from a dictation.
fn tooltip_now(settings: &crate::settings::Settings, recording: bool, meeting: bool) -> String {
    match (recording, meeting) {
        (true, true) => "Eavesy is recording this meeting".into(),
        (true, false) => "Eavesy is recording".into(),
        (false, _) => tooltip(settings),
    }
}

fn tooltip_for(app: &AppHandle, recording: bool) -> String {
    let meeting = crate::hud::current().mode.as_deref() == Some(crate::hud::MEETING_MODE);
    tooltip_now(&crate::settings::load(app), recording, meeting)
}

fn tooltip(settings: &crate::settings::Settings) -> String {
    if settings.dictation_hotkey.is_empty() { return "Eavesy".into(); }
    format!("Eavesy · {} to record", glyphs(&settings.dictation_hotkey))
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let settings = crate::settings::load(app);
    let spotlight_item = MenuItem::with_id(app, "spotlight", "Spotlight Search", true, None::<&str>)?;
    let record_item = MenuItem::with_id(app, "record", "Start or Stop Recording", true, menu_accel(&settings.dictation_hotkey))?;
    let meeting_item = MenuItem::with_id(app, "record_meeting", "Record a Meeting", true, None::<&str>)?;
    let open_item = MenuItem::with_id(app, "open", "Open Library", true, menu_accel(&settings.toggle_hotkey))?;
    let notes_item = MenuItem::with_id(app, "notes", "Open Notes", true, None::<&str>)?;
    #[cfg(target_os = "macos")]
    let do_item = MenuItem::with_id(app, "eavesy_do", "Eavesy Do…", true, None::<&str>)?;
    let control_item = MenuItem::with_id(app, "show_control", "Show Capture Control", true, None::<&str>)?;
    // No key equivalents: the shortcuts are global hotkeys that close the
    // panel when pressed again, and a menu's would fire as well while it is open.
    let clipboard_item = MenuItem::with_id(app, "clipboard", "Clipboard History", true, None::<&str>)?;
    let screenshots_item = MenuItem::with_id(app, "screenshots", "Screenshot History", true, None::<&str>)?;
    let downloads_item = MenuItem::with_id(app, "downloads", "Downloads", true, None::<&str>)?;
    let settings_item = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
    let dictionary_item = MenuItem::with_id(app, "dictionary", "Add to Dictionary…", true, None::<&str>)?;
    let machine_item = MenuItem::with_id(app, "this_mac", "Clean Up This Mac…", true, None::<&str>)?;
    let setup_item = MenuItem::with_id(app, "setup", "Run Setup Again…", true, None::<&str>)?;
    let updates_item = MenuItem::with_id(app, "check_updates", "Check for Updates…", true, None::<&str>)?;
    let about_item = MenuItem::with_id(app, "about", "About Eavesy", true, None::<&str>)?;
    let diagnostics_item = MenuItem::with_id(app, "copy_diagnostics", "Copy Diagnostics", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit Eavesy", true, None::<&str>)?;
    let separator = || PredefinedMenuItem::separator(app);
    let menu = Menu::with_items(
        app,
        &[
            &spotlight_item,
            &separator()?,
            &record_item,
            &meeting_item,
            &open_item,
            &notes_item,
            #[cfg(target_os = "macos")]
            &do_item,
            &control_item,
            &separator()?,
            &clipboard_item,
            &screenshots_item,
            &downloads_item,
            &separator()?,
            &dictionary_item,
            &machine_item,
            &settings_item,
            &setup_item,
            &updates_item,
            &about_item,
            &separator()?,
            &diagnostics_item,
            &quit_item,
        ],
    )?;
    #[cfg(target_os = "macos")]
    cloud::insert(app, &menu)?;
    Ok(menu)
}

pub fn refresh(app: &AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else { return };
    let _ = tray.set_tooltip(Some(tooltip_for(app, WANT_RECORDING.load(Ordering::SeqCst))));
    if let Ok(menu) = build_menu(app) {
        let _ = tray.set_menu(Some(menu));
    }
    // Re-sync the glyph and the Dock badge too, in case an earlier update couldn't be scheduled.
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || apply_recording_glyph(&handle)) {
        eprintln!("tray: couldn't schedule the recording glyph: {error}");
    }
}

/// Swaps the menu bar glyph while a capture records. The idle glyph is a
/// template image (tinted by macOS); the recording one keeps its red dot.
/// Callable from any thread: the swap itself runs on the main thread.
pub fn set_recording(app: &AppHandle, recording: bool) {
    WANT_RECORDING.store(recording, Ordering::SeqCst);
    // The meeting item says "recording" in the same breath as the glyph.
    crate::meeting_bar::refresh(app);
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || apply_recording_glyph(&handle)) {
        eprintln!("tray: couldn't schedule the recording glyph: {error}");
    }
}

/// Brings the glyph and the Dock badge in line with `WANT_RECORDING`, the one source of truth
/// for both, so they never disagree (and `install` re-syncs both). Main thread only. The
/// shown state is recorded only once the swap worked, so a missing tray or a
/// failed swap is retried by the next call (and by `install`).
fn apply_recording_glyph(app: &AppHandle) {
    let want = WANT_RECORDING.load(Ordering::SeqCst);
    dock::show_recording(want);
    let Some(tray) = app.tray_by_id(TRAY_ID) else { return };
    // On every state change, not only when the glyph swaps: the capture's
    // kind is known by now (the control's state is written before this runs).
    let _ = tray.set_tooltip(Some(tooltip_for(app, want)));
    if SHOWING_RECORDING.load(Ordering::SeqCst) == want {
        return;
    }
    // The recording glyph keeps its own colour; the resting one is a template
    // the menu bar tints.
    let swapped = if want {
        tray.set_icon(Some(tauri::include_image!("icons/tray-recording.png")))
    } else {
        tray.set_icon_templated(Some(tauri::include_image!("icons/tray.png")))
    };
    match swapped {
        Ok(()) => SHOWING_RECORDING.store(want, Ordering::SeqCst),
        Err(error) => eprintln!("tray: couldn't swap the recording glyph: {error}"),
    }
}

pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(tooltip(&crate::settings::load(app)))
        .menu(&build_menu(app)?)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "spotlight" => crate::spotlight::open(app),
            "record" => hotkeys::trigger_dictation(app),
            "record_meeting" => crate::meeting_watch::record_now(app),
            "open" => crate::commands::show_library(app, "all"),
            "notes" => crate::commands::show_library(app, "notes"),
            #[cfg(target_os = "macos")]
            "eavesy_do" => crate::assistant::desktop_control::show(app),
            #[cfg(target_os = "macos")]
            id if id == "cloud-open" || id.starts_with("cloud-job:") => cloud::clicked(app, id),
            "show_control" => crate::hud::set_hidden_on_main(app, false),
            "clipboard" => crate::clipboard::open(app, crate::clipboard::View::Clipboard),
            "screenshots" => crate::clipboard::open(app, crate::clipboard::View::Screenshots),
            "downloads" => crate::clipboard::open(app, crate::clipboard::View::Downloads),
            "settings" => { let _ = crate::commands::show_settings(app.clone()); },
            "dictionary" => { let _ = crate::settings_window::show_section(app, "dictionary"); },
            "this_mac" => { let _ = crate::settings_window::show_section(app, "machine"); },
            "setup" => crate::commands::show_setup(app.clone()),
            "check_updates" => crate::updates::check_interactively(app),
            "about" => crate::app_menu::show_about(app),
            "copy_diagnostics" => crate::diagnostics::copy(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                hotkeys::toggle_launcher(tray.app_handle());
            }
        });

    builder = builder.icon_templated(tauri::include_image!("icons/tray.png"));

    builder.build(app)?;
    #[cfg(target_os = "macos")]
    cloud::install(app);
    // A capture may have started before the tray existed.
    SHOWING_RECORDING.store(false, Ordering::SeqCst);
    apply_recording_glyph(app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn badge_maps_recording_to_a_dot_and_otherwise_clears() {
        assert_eq!(dock::badge(true), Some(dock::RECORDING_BADGE));
        assert_eq!(dock::badge(false), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn shortcuts_are_spelled_out_on_linux() {
        assert_eq!(glyphs("Cmd+Shift+D"), "Super+Shift+D");
        assert_eq!(glyphs("Ctrl+Alt+Space"), "Ctrl+Alt+Space");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn shortcuts_render_as_glyphs_and_fn_is_not_a_menu_accelerator() {
        assert_eq!(glyphs("Cmd+Shift+D"), "⌘⇧D");
        assert_eq!(glyphs("Cmd+Shift+Space"), "⌘⇧Space");
        assert_eq!(glyphs("Fn"), "fn");
        assert!(menu_accel("Cmd+Shift+D").is_some());
        assert!(menu_accel("Fn").is_none());
        assert!(menu_accel("").is_none());
        assert_eq!(glyphs("Fn+Space"), "fn Space");
        assert_eq!(glyphs("Fn+Shift+K"), "fn ⇧K");
        assert!(menu_accel("Fn+Space").is_none());
    }

    #[test]
    fn the_tooltip_says_when_a_meeting_is_recording() {
        let settings = crate::settings::Settings::default();
        assert_eq!(tooltip_now(&settings, true, true), "Eavesy is recording this meeting");
        assert_eq!(tooltip_now(&settings, true, false), "Eavesy is recording");
        assert_eq!(tooltip_now(&settings, false, true), tooltip(&settings));
    }
}

/// The Dock icon says what the menu bar glyph says: a badge while the mic or screen records,
/// nothing otherwise. Main thread only.
mod dock {
    /// The badge's label: a dot, read with the red badge as "recording".
    pub(super) const RECORDING_BADGE: &str = "\u{25CF}";

    pub(super) fn badge(recording: bool) -> Option<&'static str> {
        recording.then_some(RECORDING_BADGE)
    }

    #[cfg(target_os = "macos")]
    #[allow(deprecated, unexpected_cfgs)]
    pub fn show_recording(recording: bool) {
        use tauri_nspanel::{
            cocoa::{
                base::{id, nil},
                foundation::NSString,
            },
            objc::{class, msg_send, sel, sel_impl},
        };
        unsafe {
            let app: id = msg_send![class!(NSApplication), sharedApplication];
            let tile: id = msg_send![app, dockTile];
            if tile == nil {
                return;
            }
            match badge(recording) {
                Some(text) => {
                    let label = NSString::alloc(nil).init_str(text);
                    let _: () = msg_send![tile, setBadgeLabel: label];
                    let _: () = msg_send![label, release];
                }
                None => {
                    let _: () = msg_send![tile, setBadgeLabel: nil];
                }
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    pub fn show_recording(_recording: bool) {}
}
