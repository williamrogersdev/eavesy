//! The clipboard, through X11. A Wayland app may only look at it while it
//! has the keyboard; the desktop mirrors it to XWayland, which has no such rule.

use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use arboard::{Clipboard, GetExtLinux, ImageData, LinuxClipboardKind, SetExtLinux};
use x11rb::connection::Connection;
use x11rb::protocol::xfixes::{ConnectionExt as _, SelectionEventMask};
use x11rb::protocol::xproto::{Atom, AtomEnum, ConnectionExt as _, CreateWindowAux, Window, WindowClass};
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;

/// Password managers mark what they copy with this; it is never read.
const PRIVATE: [&[u8]; 1] = [b"x-kde-passwordManagerHint"];

struct Watch {
    conn: RustConnection,
    window: Window,
    clipboard: Atom,
    targets: Atom,
    private: Vec<Atom>,
    changes: isize,
}

impl Watch {
    fn open() -> Option<Watch> {
        let (conn, screen) = x11rb::connect(None).ok()?;
        let root = conn.setup().roots.get(screen)?.root;
        let window = conn.generate_id().ok()?;
        conn.create_window(0, window, root, 0, 0, 1, 1, 0, WindowClass::INPUT_ONLY, 0, &CreateWindowAux::new()).ok()?;
        let atom = |name: &[u8]| Some(conn.intern_atom(false, name).ok()?.reply().ok()?.atom);
        let (clipboard, targets) = (atom(b"CLIPBOARD")?, atom(b"TARGETS")?);
        let private = PRIVATE.iter().filter_map(|name| atom(name)).collect();
        conn.xfixes_query_version(5, 0).ok()?.reply().ok()?;
        conn.xfixes_select_selection_input(window, clipboard, SelectionEventMask::SET_SELECTION_OWNER).ok()?.check().ok()?;
        Some(Watch { conn, window, clipboard, targets, private, changes: 0 })
    }

    /// Counts the changes the server has told of. Asking it something first
    /// means every change made before this call has been told.
    fn count(&mut self) -> Option<isize> {
        self.conn.get_input_focus().ok()?.reply().ok()?;
        while let Some(event) = self.conn.poll_for_event().ok()? {
            self.note(&event);
        }
        Some(self.changes)
    }

    fn note(&mut self, event: &Event) {
        if matches!(event, Event::XfixesSelectionNotify(_)) {
            self.changes += 1;
        }
    }

    fn is_private(&mut self) -> bool {
        let Some(offered) = self.offered() else { return false };
        offered.iter().any(|kind| self.private.contains(kind))
    }

    /// The kinds of data whoever copied last is offering.
    fn offered(&mut self) -> Option<Vec<Atom>> {
        self.conn.convert_selection(self.window, self.clipboard, self.targets, self.targets, x11rb::CURRENT_TIME).ok()?;
        self.conn.flush().ok()?;
        let asked = Instant::now();
        while asked.elapsed() < Duration::from_millis(300) {
            match self.conn.poll_for_event().ok()? {
                Some(Event::SelectionNotify(answer)) => {
                    if answer.property == x11rb::NONE {
                        return None;
                    }
                    let reply = self.conn.get_property(true, self.window, answer.property, AtomEnum::ANY, 0, 1024).ok()?.reply().ok()?;
                    return Some(reply.value32()?.collect());
                }
                Some(event) => self.note(&event),
                None => std::thread::sleep(Duration::from_millis(3)),
            }
        }
        None
    }
}

fn watch() -> Option<MutexGuard<'static, Watch>> {
    static WATCH: OnceLock<Option<Mutex<Watch>>> = OnceLock::new();
    Some(WATCH.get_or_init(|| Watch::open().map(Mutex::new)).as_ref()?.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
}

/// Goes up each time something is copied, by any app.
pub fn change_count() -> Option<isize> {
    watch()?.count()
}

/// Kept for as long as Eavesy runs: an X11 app serves what it copied itself.
fn board<T>(work: impl FnOnce(&mut Clipboard) -> Result<T, arboard::Error>) -> Result<T, String> {
    static BOARD: Mutex<Option<Clipboard>> = Mutex::new(None);
    let mut slot = BOARD.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if slot.is_none() {
        *slot = Some(Clipboard::new().map_err(|error| error.to_string())?);
    }
    work(slot.as_mut().ok_or("no clipboard")?).map_err(|error| error.to_string())
}

pub enum Contents {
    Files(Vec<PathBuf>),
    Text(String),
    Image { width: usize, height: usize, rgba: Vec<u8> },
}

/// What was copied last, unless it is marked private. Files win over their
/// names, and text over a picture of it.
pub fn read() -> Option<Contents> {
    if watch()?.is_private() {
        return None;
    }
    if let Some(files) = board(|board| board.get().file_list()).ok().filter(|files| !files.is_empty()) {
        return Some(Contents::Files(files));
    }
    if let Some(text) = board(|board| board.get().text()).ok().filter(|text| !text.is_empty()) {
        return Some(Contents::Text(text));
    }
    let image = board(|board| board.get().image()).ok()?;
    Some(Contents::Image { width: image.width, height: image.height, rgba: image.bytes.into_owned() })
}

pub fn put(contents: &Contents) -> Result<(), String> {
    board(|board| match contents {
        Contents::Files(files) => board.set().file_list(files),
        Contents::Text(text) => board.set().text(text.as_str()),
        Contents::Image { width, height, rgba } => board.set().image(ImageData { width: *width, height: *height, bytes: rgba.as_slice().into() }),
    })
}

/// The other clipboard, which holds whatever is selected. Shift+Insert
/// pastes it in some terminals, so a paste sets both.
pub fn selection() -> Option<String> {
    board(|board| board.get().clipboard(LinuxClipboardKind::Primary).text()).ok()
}

pub fn set_selection(text: &str) -> Result<(), String> {
    board(|board| board.set().clipboard(LinuxClipboardKind::Primary).text(text))
}
