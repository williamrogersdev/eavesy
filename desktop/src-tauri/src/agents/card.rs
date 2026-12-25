//! The reply card: the bar at the top centre of the screen you're on, which
//! shows the session at the front of the queue. It never takes focus by
//! itself, so a session finishing can't pull your typing away, and neither can
//! its buttons. Only clicking into a text field does, until you leave it.
//!
//! Eavesy only speaks once the card says it has drawn the item
//! (`agents_rendered`), so nothing is ever said without the card on screen.

use tauri::AppHandle;

pub const LABEL: &str = "agents";
/// Whether you're typing in the card, the only time it may have the keyboard.
static TYPING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Whether you came to the card from one of Eavesy's own windows.
#[cfg(target_os = "macos")]
static FROM_EAVESY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// The bar is 12 narrower: its own margin is part of the window.
const WIDTH: f64 = 592.0;
/// Where the card starts before it has measured itself.
const HEIGHT: f64 = 240.0;
const MIN_HEIGHT: f64 = 72.0;
const MAX_HEIGHT: f64 = 560.0;
/// From the top and bottom of the work area (already below the menu bar).
const MARGIN: f64 = 6.0;

/// The height the card asked for, kept within reason and within the
/// `room` left below its top edge on its screen.
pub fn clamp_height(height: f64, room: Option<f64>) -> f64 {
    let max = room.map_or(MAX_HEIGHT, |room| room.min(MAX_HEIGHT)).max(MIN_HEIGHT);
    if height.is_finite() { height.clamp(MIN_HEIGHT, max) } else { HEIGHT.min(max) }
}

/// Room below the card's top edge on the screen it's on.
#[cfg(target_os = "macos")]
fn room_below(window: &tauri::WebviewWindow) -> Option<f64> {
    let monitor = window.current_monitor().ok().flatten()?;
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let bottom = area.position.to_logical::<f64>(scale).y + area.size.to_logical::<f64>(scale).height;
    let top = window.outer_position().ok()?.to_logical::<f64>(scale).y;
    Some(bottom - top - MARGIN)
}

/// Top centre of the screen with the pointer, where you're looking, rather
/// than the main display.
#[cfg(target_os = "macos")]
fn place(app: &AppHandle, window: &tauri::WebviewWindow) {
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|point| app.monitor_from_point(point.x, point.y).ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let size = area.size.to_logical::<f64>(scale);
    let origin = area.position.to_logical::<f64>(scale);
    let _ = window.set_position(tauri::LogicalPosition::new(origin.x + ((size.width - WIDTH) / 2.0).max(0.0).round(), origin.y + MARGIN));
}

// tauri-nspanel's collection-behaviour type is marked deprecated; the HUD and
// the launcher use the same one.
#[cfg(target_os = "macos")]
#[allow(deprecated)]
pub fn show(app: &AppHandle) {
    let app = app.clone();
    let _ = app.clone().run_on_main_thread(move || {
        use tauri::Manager;
        use tauri_nspanel::{cocoa::appkit::NSWindowCollectionBehavior, ManagerExt, WebviewWindowExt};
        const NONACTIVATING_PANEL: i32 = 1 << 7;
        /// Level with the HUD and the launcher (hud.rs, panel.rs).
        const CARD_LEVEL: i32 = 25;
        if let Ok(panel) = app.get_webview_panel(LABEL) {
            if !panel.is_visible() {
                if let Some(window) = app.get_webview_window(LABEL) {
                    place(&app, &window);
                }
            }
            panel.order_front_regardless();
            return;
        }
        let window = match tauri::WebviewWindowBuilder::new(&app, LABEL, tauri::WebviewUrl::App("agents.html".into()))
            .title("Eavesy Sessions")
            .inner_size(WIDTH, HEIGHT)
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
        {
            Ok(window) => window,
            Err(error) => {
                tracing::warn!("could not open the reply card: {error}");
                return;
            }
        };
        place(&app, &window);
        match window.to_panel() {
            Ok(panel) => {
                panel.set_style_mask(NONACTIVATING_PANEL);
                stay_in_background(&panel);
                crate::key_window::guard_card(&panel);
                panel.set_level(CARD_LEVEL);
                panel.set_collection_behaviour(
                    NSWindowCollectionBehavior::NSWindowCollectionBehaviorCanJoinAllSpaces
                        | NSWindowCollectionBehavior::NSWindowCollectionBehaviorStationary
                        | NSWindowCollectionBehavior::NSWindowCollectionBehaviorFullScreenAuxiliary
                        | NSWindowCollectionBehavior::NSWindowCollectionBehaviorIgnoresCycle,
                );
                panel.set_released_when_closed(false);
                panel.order_front_regardless();
            }
            Err(_) => {
                let _ = window.show();
            }
        }
    });
}

/// Makes a click on the card leave the app you're in at the front. AppKit tells
/// the window server that a panel doesn't activate its app only while creating
/// it, and Tauri's window becomes a panel after that, so this says it again
/// (https://philz.blog/nspanel-nonactivating-style-mask-flag/). The method is
/// private: without it, a click brings Eavesy forward and everything else works.
#[cfg(target_os = "macos")]
#[allow(deprecated, unexpected_cfgs)]
fn stay_in_background(panel: &tauri_nspanel::raw_nspanel::RawNSPanel) {
    use tauri_nspanel::cocoa::base::{BOOL, YES};
    use tauri_nspanel::objc::{msg_send, sel, sel_impl};
    unsafe {
        let known: BOOL = msg_send![panel, respondsToSelector: sel!(_setPreventsActivation:)];
        if known == YES {
            let _: () = msg_send![panel, _setPreventsActivation: YES];
        }
    }
}

/// Fits the card to what it drew; its top edge stays put.
#[cfg(target_os = "macos")]
pub fn fit(app: &AppHandle, height: f64) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        use tauri::Manager;
        if let Some(window) = handle.get_webview_window(LABEL) {
            let _ = window.set_size(tauri::LogicalSize::new(WIDTH, clamp_height(height, room_below(&window))));
        }
    });
}

#[cfg(target_os = "macos")]
pub fn hide(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        use tauri_nspanel::ManagerExt;
        // Asked first: once the card is gone, macOS may pick any window.
        let moved_on = in_another_window(&handle);
        if let Ok(panel) = handle.get_webview_panel(LABEL) {
            // Asked for on every event with nothing to show, too.
            if panel.is_visible() {
                // macOS now looks for another window to give the keyboard to.
                if !moved_on {
                    crate::key_window::hand_back();
                }
                panel.order_out(None);
            }
        }
        release(&handle, moved_on);
    });
}

/// You clicked into the reply to edit it: let the card take the keyboard.
/// Eavesy comes to the front for as long as you type, as for the HUD's
/// transcript box: that is what makes macOS send it every key.
#[cfg(target_os = "macos")]
pub fn take_keys(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        use tauri_nspanel::ManagerExt;
        let Ok(panel) = handle.get_webview_panel(LABEL) else { return };
        // The item may have gone while the click was on its way here.
        if !panel.is_visible() {
            return;
        }
        if !TYPING.swap(true, std::sync::atomic::Ordering::SeqCst) {
            FROM_EAVESY.store(crate::app_menu::is_active(), std::sync::atomic::Ordering::SeqCst);
        }
        crate::app_menu::activate_for_card();
        panel.make_key_window();
    });
}

/// You left the text field: hand the keyboard back to the app you were in.
/// Nothing to do if the card never took it.
#[cfg(target_os = "macos")]
pub fn give_keys_back(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let moved_on = in_another_window(&handle);
        release(&handle, moved_on);
    });
}

/// You went from the card to another window. If it's one of Eavesy's, like
/// Settings, the card's buttons may no longer take the keyboard from it. After
/// a switch to another app the field keeps it, for when you ⌘Tab back.
#[cfg(target_os = "macos")]
pub fn left(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if in_another_window(&handle) {
            lose_keys();
        }
    });
}

/// Whether you've gone from the card to another of Eavesy's windows, like
/// Settings. The keyboard is where you want it then.
#[cfg(target_os = "macos")]
fn in_another_window(app: &AppHandle) -> bool {
    use tauri::Manager;
    app.webview_windows().values().any(|window| window.label() != LABEL && window.is_focused().unwrap_or(false))
}

#[cfg(target_os = "macos")]
fn release(app: &AppHandle, moved_on: bool) {
    use std::sync::atomic::Ordering::SeqCst;
    if !TYPING.swap(false, SeqCst) || moved_on || (FROM_EAVESY.load(SeqCst) && crate::panel::is_visible(app)) {
        return;
    }
    crate::key_window::hand_back();
    crate::app_menu::return_focus();
}

/// The keyboard is another Eavesy window's now, and so is handing it back.
pub fn lose_keys() {
    TYPING.store(false, std::sync::atomic::Ordering::SeqCst);
}

/// Whether you're typing in the card.
pub fn has_keys() -> bool {
    TYPING.load(std::sync::atomic::Ordering::SeqCst)
}

#[cfg(not(target_os = "macos"))]
pub fn show(_app: &AppHandle) {}
#[cfg(not(target_os = "macos"))]
pub fn fit(_app: &AppHandle, _height: f64) {}
#[cfg(not(target_os = "macos"))]
pub fn hide(_app: &AppHandle) {}
#[cfg(not(target_os = "macos"))]
pub fn take_keys(_app: &AppHandle) {}
#[cfg(not(target_os = "macos"))]
pub fn give_keys_back(_app: &AppHandle) {}
#[cfg(not(target_os = "macos"))]
pub fn left(_app: &AppHandle) {}

#[cfg(test)]
mod tests {
    #[test]
    fn heights_stay_on_screen() {
        assert_eq!(super::clamp_height(10.0, None), 72.0);
        assert_eq!(super::clamp_height(300.0, None), 300.0);
        assert_eq!(super::clamp_height(5000.0, None), 560.0);
        assert_eq!(super::clamp_height(f64::NAN, None), 240.0);
        // A short screen keeps the card's bottom edge on it.
        assert_eq!(super::clamp_height(500.0, Some(400.0)), 400.0);
        assert_eq!(super::clamp_height(f64::NAN, Some(200.0)), 200.0);
        assert_eq!(super::clamp_height(500.0, Some(20.0)), 72.0);
    }
}
