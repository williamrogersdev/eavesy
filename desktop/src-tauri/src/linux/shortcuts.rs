//! Global shortcuts on Wayland. The desktop holds them: it shows the user
//! what Eavesy asks for, and tells Eavesy when one is pressed or let go.

use std::sync::Mutex;

use ashpd::desktop::global_shortcuts::{BindShortcutsOptions, GlobalShortcuts, NewShortcut};
use futures_util::StreamExt;
use tauri::AppHandle;
use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};

use crate::hotkeys::Action;

static LISTENING: Mutex<Option<tokio::sync::oneshot::Sender<()>>> = Mutex::new(None);

/// Replaces everything bound before with `wanted`. Returns at once: the
/// desktop may first ask the user.
pub fn bind(app: &AppHandle, wanted: Vec<(Action, String, Shortcut)>) {
    release();
    if wanted.is_empty() {
        return;
    }
    let (stop, stopped) = tokio::sync::oneshot::channel();
    *LISTENING.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(stop);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::select! {
            _ = stopped => {}
            result = listen(&app, wanted) => if let Err(error) = result {
                crate::telemetry::capture("hotkeys.portal", &error.to_string());
            },
        }
    });
}

pub fn release() {
    LISTENING.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take();
}

async fn listen(app: &AppHandle, wanted: Vec<(Action, String, Shortcut)>) -> ashpd::Result<()> {
    super::introduce().await;
    let portal = GlobalShortcuts::new().await?;
    let session = portal.create_session(Default::default()).await?;
    let mut pressed = portal.receive_activated().await?;
    let mut released = portal.receive_deactivated().await?;
    let asked: Vec<NewShortcut> = wanted.iter().map(|(action, keys, shortcut)| NewShortcut::new(id(*action, keys), action.label()).preferred_trigger(trigger(shortcut).as_deref())).collect();
    let yielded = crate::panel::yield_for_system_prompt(app);
    let bound = portal.bind_shortcuts(&session, &asked, None, BindShortcutsOptions::default()).await?.response()?;
    drop(yielded);
    tracing::info!(asked = asked.len(), bound = bound.shortcuts().len(), "shortcuts bound through the desktop");
    let action = |name: &str| wanted.iter().find(|(action, keys, _)| id(*action, keys) == name).map(|(action, _, _)| *action);
    loop {
        tokio::select! {
            Some(event) = pressed.next() => if let Some(action) = action(event.shortcut_id()) { crate::hotkeys::fire(app, action, true) },
            Some(event) = released.next() => if let Some(action) = action(event.shortcut_id()) { crate::hotkeys::fire(app, action, false) },
            else => return Ok(()),
        }
    }
}

/// The desktop keeps the keys it first agreed to for a name, so the keys are
/// part of the name: changing a shortcut in Eavesy asks for the new ones.
fn id(action: Action, keys: &str) -> String {
    format!("{}:{}", action.key(), keys.to_lowercase())
}

/// As the shortcuts spec writes them: `CTRL+ALT+space`.
fn trigger(shortcut: &Shortcut) -> Option<String> {
    let mut parts: Vec<String> = [(Modifiers::CONTROL, "CTRL"), (Modifiers::ALT, "ALT"), (Modifiers::SHIFT, "SHIFT"), (Modifiers::SUPER, "LOGO")]
        .into_iter()
        .filter(|(modifier, _)| shortcut.mods.contains(*modifier))
        .map(|(_, name)| name.to_string())
        .collect();
    parts.push(keysym(shortcut.key)?);
    Some(parts.join("+"))
}

fn keysym(key: Code) -> Option<String> {
    let name = key.to_string();
    if let Some(letter) = name.strip_prefix("Key") {
        return Some(letter.to_lowercase());
    }
    if let Some(digit) = name.strip_prefix("Digit") {
        return Some(digit.to_string());
    }
    Some(
        match key {
            Code::Space => "space",
            Code::Enter => "Return",
            Code::Tab => "Tab",
            Code::Escape => "Escape",
            Code::Backspace => "BackSpace",
            Code::Delete => "Delete",
            Code::Insert => "Insert",
            Code::Home => "Home",
            Code::End => "End",
            Code::PageUp => "Page_Up",
            Code::PageDown => "Page_Down",
            Code::ArrowUp => "Up",
            Code::ArrowDown => "Down",
            Code::ArrowLeft => "Left",
            Code::ArrowRight => "Right",
            Code::Comma => "comma",
            Code::Period => "period",
            Code::Slash => "slash",
            Code::Semicolon => "semicolon",
            Code::Quote => "apostrophe",
            Code::BracketLeft => "bracketleft",
            Code::BracketRight => "bracketright",
            Code::Backslash => "backslash",
            Code::Minus => "minus",
            Code::Equal => "equal",
            Code::Backquote => "grave",
            _ if name.len() <= 3 && name.starts_with('F') => return Some(name),
            _ => return None,
        }
        .to_string(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn triggers_are_written_the_way_the_desktop_reads_them() {
        let spell = |keys: &str| trigger(&crate::hotkeys::parse_accelerator(keys).unwrap()).unwrap();
        assert_eq!(spell("Ctrl+Alt+Space"), "CTRL+ALT+space");
        assert_eq!(spell("Cmd+Shift+D"), "SHIFT+LOGO+d");
        assert_eq!(spell("Alt+Shift+4"), "ALT+SHIFT+4");
        assert_eq!(spell("F9"), "F9");
    }

    #[test]
    fn every_default_shortcut_can_be_asked_for() {
        for action in Action::ALL {
            // Undo uses the Mac accessibility API to verify the previous
            // insertion. It must leave desktop shortcuts alone on Linux.
            if action == Action::UndoLast {
                assert_eq!(action.default_accelerator(), "");
                assert_eq!(crate::hotkeys::keys(action.default_accelerator()), Ok(None));
                continue;
            }
            assert!(trigger(&crate::hotkeys::parse_accelerator(action.default_accelerator()).unwrap()).is_some(), "{action:?}");
        }
    }
}
