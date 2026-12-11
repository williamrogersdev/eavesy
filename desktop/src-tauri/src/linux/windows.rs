//! The window in front, as far as X11 can tell. On Wayland that is only the
//! apps drawing through XWayland, Eavesy among them; a native one is unknown.

use std::sync::{Mutex, OnceLock};

use x11rb::connection::Connection;
use x11rb::protocol::xproto::{Atom, AtomEnum, ClientMessageEvent, ConnectionExt, EventMask, Window};
use x11rb::rust_connection::RustConnection;

#[derive(Debug, Clone, PartialEq)]
pub struct Front {
    pub pid: i32,
    pub app: Option<String>,
    pub title: Option<String>,
}

struct Display {
    conn: RustConnection,
    root: Window,
    active: Atom,
    pid: Atom,
    name: Atom,
}

fn display() -> Option<std::sync::MutexGuard<'static, Display>> {
    static DISPLAY: OnceLock<Option<Mutex<Display>>> = OnceLock::new();
    let display = DISPLAY.get_or_init(|| {
        let (conn, screen) = x11rb::connect(None).ok()?;
        let root = conn.setup().roots.get(screen)?.root;
        let atom = |name: &[u8]| Some(conn.intern_atom(false, name).ok()?.reply().ok()?.atom);
        let (active, pid, name) = (atom(b"_NET_ACTIVE_WINDOW")?, atom(b"_NET_WM_PID")?, atom(b"_NET_WM_NAME")?);
        Some(Mutex::new(Display { conn, root, active, pid, name }))
    });
    Some(display.as_ref()?.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
}

pub fn front() -> Option<Front> {
    let display = display()?;
    let number = |window: Window, property: Atom| {
        let reply = display.conn.get_property(false, window, property, AtomEnum::ANY, 0, 1).ok()?.reply().ok()?;
        let value = reply.value32()?.next();
        value.filter(|value| *value != 0)
    };
    let text = |window: Window, property: Atom| {
        let reply = display.conn.get_property(false, window, property, AtomEnum::ANY, 0, 1024).ok()?.reply().ok()?;
        (!reply.value.is_empty()).then(|| String::from_utf8_lossy(&reply.value).into_owned())
    };
    let window = number(display.root, display.active)?;
    let pid = number(window, display.pid)? as i32;
    // WM_CLASS holds two names, each ended by a zero: the second is the app's.
    let app = text(window, AtomEnum::WM_CLASS.into()).and_then(|names| names.split('\0').filter(|name| !name.is_empty()).next_back().map(str::to_string));
    Some(Front { pid, app, title: text(window, display.name) })
}

pub fn eavesy_in_front() -> bool {
    front().is_some_and(|front| front.pid == std::process::id() as i32)
}

/// Shows a window and gives it the keyboard. Main thread only.
///
/// GNOME keeps the keyboard with the app in use when another app's window
/// opens, and can't tell that a shortcut asked for this one. Asking without
/// saying when counts as asking now, which it lets through.
pub fn show_with_keyboard(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use gtk::prelude::{Cast, GtkWindowExt, WidgetExt};
    let gtk = window.gtk_window()?;
    // One built without focus only starts to accept it once it has been drawn.
    gtk.set_accept_focus(true);
    // Showing happens a moment later, and the id is needed now.
    gtk.realize();
    window.show()?;
    window.set_focus()?;
    let Some(surface) = gtk.window().and_then(|window| window.downcast::<gdkx11::X11Window>().ok()) else { return Ok(()) };
    let id = surface.xid() as Window;
    // The window isn't there to be activated until GNOME has seen it.
    std::thread::spawn(move || {
        for _ in 0..12 {
            std::thread::sleep(std::time::Duration::from_millis(25));
            if activate(id) != Some(false) {
                return;
            }
        }
        tracing::info!("the desktop kept the keyboard where it was");
    });
    Ok(())
}

/// Asks for `window` to be the active one, unless it already is. Whether it
/// was, or None without X11.
fn activate(window: Window) -> Option<bool> {
    let display = display()?;
    let active = display.conn.get_property(false, display.root, display.active, AtomEnum::ANY, 0, 1).ok()?.reply().ok()?.value32()?.next();
    if active == Some(window) {
        return Some(true);
    }
    let ask = ClientMessageEvent::new(32, window, display.active, [0u32; 5]);
    display.conn.send_event(false, display.root, EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY, ask).ok()?;
    display.conn.flush().ok()?;
    Some(false)
}
