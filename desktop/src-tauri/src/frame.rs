//! Where a window is and how big, right after Eavesy has said so. macOS and
//! Windows move it there and then. GTK does it later, and not at all until the
//! window is on screen, so reading it back would give the place it just left.

use tauri::WebviewWindow;

/// `(x, y, width, height)`, in points.
pub type Frame = (f64, f64, f64, f64);

pub trait Framed {
    /// The frame the window has, or is about to have.
    fn frame(&self) -> Option<Frame>;
    /// Gives a window the user can't resize its size.
    fn fit(&self, width: f64, height: f64) -> Result<(), String>;
    /// Gives a window the user can resize a size, within its own limits.
    fn resize_to(&self, width: f64, height: f64) -> Result<(), String>;
    fn move_to(&self, x: f64, y: f64) -> Result<(), String>;
    /// Size and place in one step, for one that changes both. `fixed` as in `fit`.
    fn place(&self, to: Frame, fixed: bool) -> Result<(), String> {
        if fixed { self.fit(to.2, to.3)? } else { self.resize_to(to.2, to.3)? }
        self.move_to(to.0, to.1)
    }
}

fn measured(window: &WebviewWindow) -> Option<Frame> {
    let scale = window.scale_factor().ok()?;
    let position = window.outer_position().ok()?.to_logical::<f64>(scale);
    let size = window.outer_size().ok()?.to_logical::<f64>(scale);
    Some((position.x, position.y, size.width, size.height))
}

#[cfg(not(target_os = "linux"))]
impl Framed for WebviewWindow {
    fn frame(&self) -> Option<Frame> {
        measured(self)
    }
    fn fit(&self, width: f64, height: f64) -> Result<(), String> {
        self.resize_to(width, height)
    }
    fn resize_to(&self, width: f64, height: f64) -> Result<(), String> {
        self.set_size(tauri::LogicalSize::new(width, height)).map_err(|e| e.to_string())
    }
    fn move_to(&self, x: f64, y: f64) -> Result<(), String> {
        self.set_position(tauri::LogicalPosition::new(x, y)).map_err(|e| e.to_string())
    }
}

#[cfg(target_os = "linux")]
pub use linux::limit;

#[cfg(target_os = "linux")]
mod linux {
    use super::{measured, Frame, Framed};
    use std::collections::HashMap;
    use std::sync::{LazyLock, Mutex};
    use std::time::{Duration, Instant};
    use tauri::WebviewWindow;

    /// How long a window on screen may take to get where it was sent. After
    /// that it is where it is: a window manager can say no, and a user can drag.
    const SETTLE: Duration = Duration::from_millis(600);

    #[derive(Clone, Copy, Default)]
    pub struct Asked {
        position: Option<(f64, f64)>,
        size: Option<(f64, f64)>,
        /// When the window was first seen on screen since it was asked.
        shown: Option<Instant>,
    }

    impl Asked {
        /// The frame to go by, and whether what was asked for still matters.
        pub fn settle(&mut self, real: Frame, visible: bool, now: Instant) -> (Frame, bool) {
            let (x, y) = self.position.unwrap_or((real.0, real.1));
            let (width, height) = self.size.unwrap_or((real.2, real.3));
            let asked = (x, y, width, height);
            if !visible {
                self.shown = None;
                return (asked, true);
            }
            let since = *self.shown.get_or_insert(now);
            let there = [(real.0, x), (real.1, y), (real.2, width), (real.3, height)].iter().all(|(a, b)| (a - b).abs() < 1.5);
            if there || now.duration_since(since) > SETTLE { (real, false) } else { (asked, true) }
        }
    }

    static ASKED: LazyLock<Mutex<HashMap<String, Asked>>> = LazyLock::new(Default::default);

    fn ask(window: &WebviewWindow, change: impl FnOnce(&mut Asked)) {
        let mut all = ASKED.lock().unwrap_or_else(|error| error.into_inner());
        let asked = all.entry(window.label().to_string()).or_default();
        change(asked);
        asked.shown = None;
    }

    /// How small and how large a window may be.
    ///
    /// GTK gives a window that "can't be resized" its content's own size,
    /// which for a web view is never under 200 tall. So none of Eavesy's is
    /// one: each can be resized, between limits that may be the same.
    pub fn limit(window: &WebviewWindow, min: (f64, f64), max: (f64, f64)) {
        use gtk::prelude::{GtkWindowExt, ObjectExt};
        let inner = window.clone();
        let _ = window.run_on_main_thread(move || {
            let Ok(gtk_window) = inner.gtk_window() else { return };
            const MARK: &str = "eavesy-resizable";
            // SAFETY: only ever set here, as a bool, and only checked for.
            if unsafe { gtk_window.data::<bool>(MARK) }.is_none() {
                unsafe { gtk_window.set_data(MARK, true) };
                // The toolkit puts its own setting back when the window first shows.
                gtk_window.connect_resizable_notify(|window| {
                    if !window.is_resizable() { window.set_resizable(true); }
                });
                gtk_window.set_resizable(true);
            }
            let unit = |value: f64| Some(tauri::PixelUnit::Logical(value.into()));
            let _ = inner.set_size_constraints(tauri::WindowSizeConstraints {
                min_width: unit(min.0),
                min_height: unit(min.1),
                max_width: unit(max.0),
                max_height: unit(max.1),
            });
        });
    }

    /// Sends a window to where it was asked to be, in one step.
    ///
    /// GTK on its own moves a window at once and resizes it later. A window
    /// manager that keeps windows on screen would judge the move by the old
    /// size, and leave a bar that shrinks against an edge short of it.
    fn send(window: &WebviewWindow) {
        use gtk::prelude::{GtkWindowExt, WidgetExt};
        let Some(Asked { position: Some((x, y)), size: Some((width, height)), .. }) = ASKED.lock().unwrap_or_else(|error| error.into_inner()).get(window.label()).copied() else { return };
        let Ok(gtk_window) = window.gtk_window() else { return };
        let Some(surface) = gtk_window.window().filter(|_| gtk_window.is_mapped()) else { return };
        let (x, y, width, height) = (x.round() as i32, y.round() as i32, width.round() as i32, height.round() as i32);
        gtk_window.resize(width, height);
        surface.move_resize(x, y, width, height);
    }

    /// Looks again once the window has had time to open: one placed while it
    /// was hidden opens where it was last.
    fn check(window: &WebviewWindow) {
        let window = window.clone();
        gtk::glib::timeout_add_local_once(Duration::from_millis(60), move || {
            let Some(real) = measured(&window) else { return };
            let off = |asked: Asked| asked.position.is_some_and(|(x, y)| (real.0 - x).abs() > 1.5 || (real.1 - y).abs() > 1.5);
            let pending = ASKED.lock().unwrap_or_else(|error| error.into_inner()).get(window.label()).copied();
            if window.is_visible().unwrap_or(false) && pending.is_some_and(off) { send(&window); }
        });
    }

    impl Framed for WebviewWindow {
        fn place(&self, to: Frame, fixed: bool) -> Result<(), String> {
            let visible = self.is_visible().unwrap_or(false);
            if fixed { limit(self, (to.2, to.3), (to.2, to.3)); }
            if !visible {
                self.resize_to(to.2, to.3)?;
                self.move_to(to.0, to.1)?;
            } else {
                ask(self, |asked| (asked.position, asked.size) = (Some((to.0, to.1)), Some((to.2, to.3))));
            }
            let window = self.clone();
            self.run_on_main_thread(move || { if visible { send(&window); } check(&window); }).map_err(|error| error.to_string())
        }
        fn frame(&self) -> Option<Frame> {
            let mut real = measured(self)?;
            // Never shown, the toolkit hasn't measured it: GTK knows the size it will open at.
            if real.2 < 2.0 && gtk::is_initialized_main_thread() {
                use gtk::prelude::GtkWindowExt;
                let (width, height) = self.gtk_window().ok()?.size();
                (real.2, real.3) = (width.into(), height.into());
            }
            let mut all = ASKED.lock().unwrap_or_else(|error| error.into_inner());
            let Some(asked) = all.get_mut(self.label()) else { return Some(real) };
            let (frame, pending) = asked.settle(real, self.is_visible().unwrap_or(false), Instant::now());
            if !pending { all.remove(self.label()); }
            Some(frame)
        }
        fn fit(&self, width: f64, height: f64) -> Result<(), String> {
            limit(self, (width, height), (width, height));
            self.resize_to(width, height)
        }
        fn resize_to(&self, width: f64, height: f64) -> Result<(), String> {
            ask(self, |asked| asked.size = Some((width, height)));
            self.set_size(tauri::LogicalSize::new(width, height)).map_err(|e| e.to_string())
        }
        fn move_to(&self, x: f64, y: f64) -> Result<(), String> {
            ask(self, |asked| asked.position = Some((x, y)));
            self.set_position(tauri::LogicalPosition::new(x, y)).map_err(|e| e.to_string())
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn a_window_is_where_it_was_sent_until_it_gets_there_or_moves_on() {
            let start = Instant::now();
            let mut asked = Asked { position: Some((526.0, 938.0)), size: Some((548.0, 46.0)), shown: None };
            let stale = (0.0, 0.0, 1.0, 1.0);
            let sent = (526.0, 938.0, 548.0, 46.0);
            // Hidden, it stays asked for however long that is.
            assert_eq!(asked.settle(stale, false, start), (sent, true));
            assert_eq!(asked.settle(stale, false, start + SETTLE * 9), (sent, true));
            // On screen but not there yet.
            let shown = start + SETTLE * 10;
            assert_eq!(asked.settle(stale, true, shown), (sent, true));
            assert_eq!(asked.settle(sent, true, shown + SETTLE / 2), (sent, false));
            // Never got there: believe the screen.
            let dragged = (40.0, 60.0, 548.0, 46.0);
            assert_eq!(asked.settle(dragged, true, shown + SETTLE * 2), (dragged, false));
        }
    }
}

// Keep the panel on the pointer's display even after unplugging a monitor.
fn bounded(frame: Frame, area: Frame) -> Frame {
    let width = frame.2.max(620.0).min(area.2);
    let height = frame.3.max(380.0).min(area.3);
    (frame.0.clamp(area.0, area.0 + (area.2 - width)),
     frame.1.clamp(area.1, area.1 + (area.3 - height)), width, height)
}

pub fn restore(app: &tauri::AppHandle, window: &WebviewWindow, area: Frame, fallback: Frame) {
    let saved = crate::settings::load(app).activity_frames.get(window.label()).copied()
        .filter(|&(x,y,w,h)| x >= area.0 && y >= area.1 && x < area.0 + area.2 && y < area.1 + area.3 && w > 0.0 && h > 0.0);
    let _ = window.place(bounded(saved.unwrap_or(fallback), area), false);
}

pub fn remember(app: &tauri::AppHandle, label: &str) {
    use tauri::Manager;
    let Some(frame) = app.get_webview_window(label).and_then(|w| w.frame()) else { return };
    if frame.2 < 1.0 || frame.3 < 1.0 { return; }
    if crate::settings::load(app).activity_frames.get(label) != Some(&frame) {
        let _ = crate::settings::update(app, |s| { s.activity_frames.insert(label.into(), frame); });
    }
}

#[test]
fn saved_panel_fits_after_display_change() {
    let area = (-900.0, 20.0, 900.0, 680.0);
    assert_eq!(bounded((-800.0, 60.0, 680.0, 480.0), area), (-800.0, 60.0, 680.0, 480.0));
    assert_eq!(bounded((-100.0, 100.0, 1800.0, 900.0), area), (-900.0, 20.0, 900.0, 680.0));
}
