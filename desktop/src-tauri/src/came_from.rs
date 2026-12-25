//! Which of Eavesy's own windows you were in before a panel took the keyboard
//! (search, the clipboard, the overview, the reply card, the pill's transcript
//! box), so closing it sends you back there instead of to the app behind.
//!
//! A window being open isn't enough: it can sit beside the app you're in.

use std::sync::Mutex;
use tauri::{AppHandle, Manager};

/// The windows you work in, unlike the panels that open over whatever you're doing.
const WINDOWS: [&str; 2] = ["main", "settings"];
/// Shared, as one panel can open from another: the clipboard from search, over the main window.
static CAME_FROM: Mutex<Option<&'static str>> = Mutex::new(None);

struct Window {
    label: &'static str,
    visible: bool,
    focused: bool,
}

fn windows(app: &AppHandle) -> Vec<Window> {
    WINDOWS
        .into_iter()
        .filter_map(|label| {
            let window = app.get_webview_window(label)?;
            let visible = if label == "main" { crate::panel::is_visible(app) } else { window.is_visible().unwrap_or(false) };
            Some(Window { label, visible, focused: window.is_focused().unwrap_or(false) })
        })
        .collect()
}

/// A panel is about to take the keyboard. Main thread only, before it's shown.
pub fn note(app: &AppHandle) {
    let mut came_from = CAME_FROM.lock().unwrap_or_else(|e| e.into_inner());
    *came_from = origin(&windows(app), crate::app_menu::is_active(), *came_from);
}

/// Whether one of Eavesy's windows gets the keyboard when `closing` closes: the one you came
/// from, or one you've clicked since. Ask before hiding `closing`: macOS may give the keyboard
/// to any window after that.
pub fn keeps_keyboard(app: &AppHandle, closing: &str) -> bool {
    let windows = windows(app);
    windows.iter().any(|window| window.label != closing && window.visible && window.focused) || still_open(&windows, closing)
}

/// Gives the keyboard to the window you came from, for a panel that stays open after you're done
/// typing in it. False when that window isn't open. Does nothing once you're in another app.
pub fn go_back(app: &AppHandle) -> bool {
    let windows = windows(app);
    let came_from = *CAME_FROM.lock().unwrap_or_else(|e| e.into_inner());
    let Some(label) = came_from.filter(|_| still_open(&windows, "")) else { return false };
    if crate::app_menu::is_active() {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.set_focus();
        }
    }
    true
}

/// Hides a panel. When the keyboard `returns` to the app behind, no other Eavesy panel may take it on the way.
pub fn close(app: &AppHandle, returns: bool, hide: impl FnOnce(&AppHandle)) {
    #[cfg(target_os = "macos")]
    if returns {
        crate::key_window::hand_back();
    }
    hide(app);
    if returns {
        crate::app_menu::return_focus(app);
    }
}

fn origin(windows: &[Window], active: bool, before: Option<&'static str>) -> Option<&'static str> {
    match windows.iter().find(|window| window.visible && window.focused) {
        Some(window) => Some(window.label),
        // Another Eavesy panel has the keyboard, so you're still where that one found you.
        None if active => before,
        None => None,
    }
}

fn still_open_from(windows: &[Window], closing: &str, came_from: Option<&str>) -> bool {
    windows.iter().any(|window| window.label != closing && window.visible && came_from == Some(window.label))
}

fn still_open(windows: &[Window], closing: &str) -> bool {
    still_open_from(windows, closing, *CAME_FROM.lock().unwrap_or_else(|e| e.into_inner()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(label: &'static str, visible: bool, focused: bool) -> Window {
        Window { label, visible, focused }
    }

    #[test]
    fn remembers_the_window_you_were_in() {
        let settings = [window("main", false, false), window("settings", true, true)];
        assert_eq!(origin(&settings, true, None), Some("settings"));
        // Open beside the app you're in.
        let beside = [window("main", true, false), window("settings", true, false)];
        assert_eq!(origin(&beside, false, Some("main")), None);
    }

    #[test]
    fn a_panel_opened_from_another_goes_back_to_where_that_one_opened() {
        let beside = [window("main", true, false)];
        assert_eq!(origin(&beside, true, Some("main")), Some("main"));
        assert_eq!(origin(&beside, true, None), None);
    }

    #[test]
    fn only_an_open_window_other_than_the_closing_one_gets_the_keyboard_back() {
        let open = [window("main", true, false), window("settings", true, false)];
        assert!(still_open_from(&open, "clipboard", Some("settings")));
        assert!(!still_open_from(&open, "clipboard", None));
        assert!(!still_open_from(&open, "main", Some("main")));
        let closed = [window("main", true, false), window("settings", false, false)];
        assert!(!still_open_from(&closed, "clipboard", Some("settings")));
    }
}
