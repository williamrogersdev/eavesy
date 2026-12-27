use std::str::FromStr;
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

use crate::panel;
use crate::settings::{self, Settings, DEFAULT_ASSISTANT_HOTKEY, DEFAULT_CLIPBOARD_HOTKEY, DEFAULT_CONTROL_HOTKEY, DEFAULT_DICTATION_HOTKEY, DEFAULT_DOWNLOADS_HOTKEY, DEFAULT_FILL_HOTKEY, DEFAULT_NOTE_HOTKEY, DEFAULT_OVERVIEW_HOTKEY, DEFAULT_SCREENSHOTS_HOTKEY, DEFAULT_MEETING_HOTKEY, DEFAULT_SCREENSHOT_HOTKEY, DEFAULT_SCREEN_CONTEXT_HOTKEY, DEFAULT_SCREEN_HOTKEY, DEFAULT_VOICE_NOTE_HOTKEY, DEFAULT_SPOTLIGHT_HOTKEY, DEFAULT_TOGGLE_HOTKEY, OLD_ASSISTANT_HOTKEY};

pub const UNDO_DEFAULT: &str = if cfg!(target_os = "macos") { "Ctrl+Alt+Shift+Z" } else { "" };
pub const EVENT_LAUNCHER_OPENED: &str = "launcher:opened";
/// Emitted when the screen-context shortcut captures the focused window.
pub const EVENT_SCREEN_CONTEXT: &str = "launcher:screen-context";
/// A lone fn tap while shortcuts are suspended for recording one in Settings.
pub const EVENT_FN_TAP: &str = "hotkeys:fn-tap";
/// fn held with a key ("Fn+Space") while recording: WebKit never reports fn,
/// so the Mac app sends the accelerator itself.
pub const EVENT_FN_CHORD: &str = "hotkeys:fn-chord";

/// The accelerator that means "the fn / Globe key on its own".
pub const FN: &str = "Fn";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Toggle,
    /// Instant Spotlight search (apps, files, calculator, captures).
    Spotlight,
    Dictation,
    /// Talk to Eavesy: records like dictation, and the words go to Eavesy.
    Assistant,
    /// Record the screen: press to start, press again to stop.
    Screen,
    /// Hide the capture control, or bring it back.
    Control,
    /// Open the clipboard history.
    Clipboard,
    /// Open the screenshot history.
    Screenshots,
    /// Open recent downloads.
    Downloads,
    /// Paste the saved value the focused form field asks for.
    Fill,
    /// Focus the quick-note input in the floating bar.
    Note,
    /// Open or close the sessions & activity overview drawer.
    Overview,
    /// Capture focused window context (app, URL, selection, text, screenshot) for AI agents.
    ScreenContext,
    /// Take a screenshot into Eavesy.
    Screenshot,
    /// Record a meeting (mic and computer audio): press to start, press again to stop.
    Meeting,
    /// Record a voice note (mic only, kept, not pasted): press to start, press again to stop.
    VoiceNote,
    PasteLast,
    UndoLast,
}

impl Action {
    pub const ALL: [Action; 18] = [Action::Toggle, Action::Spotlight, Action::Dictation, Action::Assistant, Action::Screen, Action::Control, Action::Clipboard, Action::Screenshots, Action::Downloads, Action::Fill, Action::Note, Action::Overview, Action::ScreenContext, Action::Screenshot, Action::Meeting, Action::VoiceNote, Action::PasteLast, Action::UndoLast];

    pub fn parse(s: &str) -> Result<Self, HotkeyError> {
        match s {
            "toggle" => Ok(Action::Toggle),
            "spotlight" => Ok(Action::Spotlight),
            "dictation" => Ok(Action::Dictation),
            "assistant" => Ok(Action::Assistant),
            "screen" => Ok(Action::Screen),
            "control" => Ok(Action::Control),
            "clipboard" => Ok(Action::Clipboard),
            "screenshots" => Ok(Action::Screenshots),
            "downloads" => Ok(Action::Downloads),
            "fill" => Ok(Action::Fill),
            "note" => Ok(Action::Note),
            "overview" => Ok(Action::Overview),
            "screen_context" => Ok(Action::ScreenContext),
            "screenshot" => Ok(Action::Screenshot),
            "meeting" => Ok(Action::Meeting),
            "voice_note" => Ok(Action::VoiceNote),
            "paste_last" => Ok(Action::PasteLast),
            "undo_last" => Ok(Action::UndoLast),
            other => Err(HotkeyError::invalid(format!("unknown shortcut action '{other}'"))),
        }
    }

    /// The name people see in Settings.
    pub fn label(self) -> &'static str {
        match self {
            Action::Toggle => "Open Eavesy",
            Action::Spotlight => "Search",
            Action::Dictation => "Talk",
            Action::Assistant => "Talk to Eavesy",
            Action::Screen => "Record screen",
            Action::Control => "Show or hide Eavesy",
            Action::Clipboard => "Clipboard history",
            Action::Screenshots => "Screenshot history",
            Action::Downloads => "Downloads",
            Action::Fill => "Fill field",
            Action::Note => "Quick note",
            Action::Overview => "Sessions overview",
            Action::ScreenContext => "Capture screen context",
            Action::Screenshot => "Take screenshot",
            Action::Meeting => "Record meeting",
            Action::VoiceNote => "Record voice note",
            Action::PasteLast => "Paste last dictation",
            Action::UndoLast => "Undo last dictation",
        }
    }

    /// The name settings.json and the Settings UI know it by.
    pub fn key(self) -> &'static str {
        match self {
            Action::Toggle => "toggle",
            Action::Spotlight => "spotlight",
            Action::Dictation => "dictation",
            Action::Assistant => "assistant",
            Action::Screen => "screen",
            Action::Control => "control",
            Action::Clipboard => "clipboard",
            Action::Screenshots => "screenshots",
            Action::Downloads => "downloads",
            Action::Fill => "fill",
            Action::Note => "note",
            Action::Overview => "overview",
            Action::ScreenContext => "screen_context",
            Action::Screenshot => "screenshot",
            Action::Meeting => "meeting",
            Action::VoiceNote => "voice_note",
            Action::PasteLast => "paste_last",
            Action::UndoLast => "undo_last",
        }
    }

    /// Pressed, not held: fn belongs to talking, so these never take it.
    fn press_only(self) -> bool {
        matches!(self, Action::Spotlight | Action::Screen | Action::Control | Action::Clipboard | Action::Screenshots | Action::Downloads | Action::Fill | Action::Note | Action::Overview | Action::ScreenContext | Action::Screenshot | Action::Meeting | Action::VoiceNote | Action::PasteLast | Action::UndoLast)
    }

    /// What Settings says when one of those is given fn.
    fn press_rule(self) -> String {
        format!("{} needs a shortcut with ⌘, ⌃ or ⌥, not fn.", self.label())
    }

    pub fn default_accelerator(self) -> &'static str {
        match self {
            Action::Toggle => DEFAULT_TOGGLE_HOTKEY,
            Action::Spotlight => DEFAULT_SPOTLIGHT_HOTKEY,
            Action::Dictation => DEFAULT_DICTATION_HOTKEY,
            Action::Assistant => DEFAULT_ASSISTANT_HOTKEY,
            Action::Screen => DEFAULT_SCREEN_HOTKEY,
            Action::Control => DEFAULT_CONTROL_HOTKEY,
            Action::Clipboard => DEFAULT_CLIPBOARD_HOTKEY,
            Action::Screenshots => DEFAULT_SCREENSHOTS_HOTKEY,
            Action::Downloads => DEFAULT_DOWNLOADS_HOTKEY,
            Action::Fill => DEFAULT_FILL_HOTKEY,
            Action::Note => DEFAULT_NOTE_HOTKEY,
            Action::Overview => DEFAULT_OVERVIEW_HOTKEY,
            Action::ScreenContext => DEFAULT_SCREEN_CONTEXT_HOTKEY,
            Action::Screenshot => DEFAULT_SCREENSHOT_HOTKEY,
            Action::Meeting => DEFAULT_MEETING_HOTKEY,
            Action::VoiceNote => DEFAULT_VOICE_NOTE_HOTKEY,
            Action::PasteLast => "Alt+Shift+P",
            Action::UndoLast => UNDO_DEFAULT,
        }
    }
}

/// Who already holds a shortcut.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TakenBy {
    Toggle,
    Spotlight,
    Dictation,
    Assistant,
    Screen,
    Control,
    Clipboard,
    Screenshots,
    Downloads,
    Fill,
    Note,
    Overview,
    ScreenContext,
    Screenshot,
    Meeting,
    VoiceNote,
    PasteLast,
    UndoLast,
    /// Another app or macOS registered it first.
    Other,
}

impl From<Action> for TakenBy {
    fn from(action: Action) -> Self {
        match action {
            Action::Toggle => TakenBy::Toggle,
            Action::Spotlight => TakenBy::Spotlight,
            Action::Dictation => TakenBy::Dictation,
            Action::Assistant => TakenBy::Assistant,
            Action::Screen => TakenBy::Screen,
            Action::Control => TakenBy::Control,
            Action::Clipboard => TakenBy::Clipboard,
            Action::Screenshots => TakenBy::Screenshots,
            Action::Downloads => TakenBy::Downloads,
            Action::Fill => TakenBy::Fill,
            Action::Note => TakenBy::Note,
            Action::Overview => TakenBy::Overview,
            Action::ScreenContext => TakenBy::ScreenContext,
            Action::Screenshot => TakenBy::Screenshot,
            Action::Meeting => TakenBy::Meeting,
            Action::VoiceNote => TakenBy::VoiceNote,
            Action::PasteLast => TakenBy::PasteLast,
            Action::UndoLast => TakenBy::UndoLast,
        }
    }
}

impl TakenBy {
    /// The shortcut's own action, unless another app holds it.
    fn action(self) -> Option<Action> {
        match self {
            TakenBy::Toggle => Some(Action::Toggle),
            TakenBy::Spotlight => Some(Action::Spotlight),
            TakenBy::Dictation => Some(Action::Dictation),
            TakenBy::Assistant => Some(Action::Assistant),
            TakenBy::Screen => Some(Action::Screen),
            TakenBy::Control => Some(Action::Control),
            TakenBy::Clipboard => Some(Action::Clipboard),
            TakenBy::Screenshots => Some(Action::Screenshots),
            TakenBy::Downloads => Some(Action::Downloads),
            TakenBy::Fill => Some(Action::Fill),
            TakenBy::Note => Some(Action::Note),
            TakenBy::Overview => Some(Action::Overview),
            TakenBy::ScreenContext => Some(Action::ScreenContext),
            TakenBy::Screenshot => Some(Action::Screenshot),
            TakenBy::Meeting => Some(Action::Meeting),
            TakenBy::VoiceNote => Some(Action::VoiceNote),
            TakenBy::PasteLast => Some(Action::PasteLast),
            TakenBy::UndoLast => Some(Action::UndoLast),
            TakenBy::Other => None,
        }
    }
}

/// Why a shortcut can't be used. Serialized as `{ kind, … }` for the Settings UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum HotkeyError {
    /// Needs ⌘, ⌃ or ⌥ (fn and F1–F12 work alone).
    NeedsModifier,
    Taken { by: TakenBy },
    /// fn needs Input Monitoring, which macOS applies after a relaunch.
    InputMonitoring,
    /// fn with a key needs Accessibility, so Eavesy can keep the key from
    /// reaching the app in front.
    Accessibility,
    Invalid { message: String },
}

impl HotkeyError {
    pub fn invalid(message: impl Into<String>) -> Self { HotkeyError::Invalid { message: message.into() } }

    /// Saved anyway: the shortcut starts working once macOS allows it.
    pub fn waits_for_permission(&self) -> bool {
        matches!(self, HotkeyError::InputMonitoring | HotkeyError::Accessibility)
    }

    /// One line for a notification or log, naming the shortcut that failed.
    pub fn describe(&self, action: Action, accelerator: &str) -> String {
        let keys = crate::tray::glyphs(accelerator);
        let name = action.label();
        match self {
            HotkeyError::NeedsModifier => format!("Your {name} shortcut ({keys}) needs ⌘, ⌃, ⌥ or fn."),
            HotkeyError::Taken { by } => match by.action() {
                Some(other) => format!("Your {name} shortcut ({keys}) is also set for {}.", other.label()),
                None => format!("Your {name} shortcut ({keys}) is in use by another app."),
            },
            HotkeyError::InputMonitoring => format!("Your {name} shortcut (fn) needs Input Monitoring for Eavesy."),
            HotkeyError::Accessibility => format!("Your {name} shortcut ({keys}) needs {} for Eavesy.", crate::permissions::ControlList::current().name()),
            HotkeyError::Invalid { message } => format!("Your {name} shortcut ({keys}) couldn't be set: {message}"),
        }
    }
}

impl std::fmt::Display for HotkeyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HotkeyError::NeedsModifier => f.write_str(MODIFIER_RULE),
            HotkeyError::Taken { by } => match by.action() {
                Some(other) => write!(f, "Already used for {}.", other.label()),
                None => f.write_str("Another app is using that shortcut."),
            },
            HotkeyError::InputMonitoring => f.write_str("fn needs Input Monitoring. Allow Eavesy in Privacy & Security, then relaunch."),
            HotkeyError::Accessibility => write!(f, "fn with a key needs {}. Allow Eavesy in Privacy & Security.", crate::permissions::ControlList::current().name()),
            HotkeyError::Invalid { message } => f.write_str(message),
        }
    }
}

impl From<String> for HotkeyError {
    fn from(message: String) -> Self { HotkeyError::Invalid { message } }
}

pub(crate) fn parse_accelerator(accelerator: &str) -> Result<Shortcut, String> {
    Shortcut::from_str(accelerator)
        .map_err(|e| format!("invalid accelerator '{accelerator}': {e}"))
}

/// The rule, in the words Settings shows.
pub const MODIFIER_RULE: &str = "Use ⌘, ⌃, ⌥ or fn with a key, or fn on its own.";

/// An accelerator taken apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Keys {
    /// The fn / 🌐 key on its own.
    Fn,
    /// fn held with a key, maybe with other modifiers too: "Fn+Space", "Fn+Shift+K".
    FnChord { mods: Modifiers, key: Code },
    /// Anything the global-shortcut plugin registers.
    Plain { mods: Modifiers, key: Code },
}

/// What `accelerator` names; `None` for unbound ("").
pub fn keys(accelerator: &str) -> Result<Option<Keys>, String> {
    if accelerator.trim().is_empty() { return Ok(None); }
    let tokens: Vec<&str> = accelerator.split('+').map(str::trim).collect();
    let (fns, rest): (Vec<&str>, Vec<&str>) = tokens.into_iter().partition(|t| t.eq_ignore_ascii_case(FN));
    if fns.len() > 1 { return Err(format!("invalid accelerator '{accelerator}': fn is named twice")); }
    if rest.is_empty() { return Ok(Some(Keys::Fn)); }
    let shortcut = parse_accelerator(&rest.join("+"))?;
    Ok(Some(if fns.is_empty() {
        Keys::Plain { mods: shortcut.mods, key: shortcut.key }
    } else {
        Keys::FnChord { mods: shortcut.mods, key: shortcut.key }
    }))
}

/// Whether `accelerator` is fn held with a key.
pub fn is_fn_chord(accelerator: &str) -> bool {
    matches!(keys(accelerator), Ok(Some(Keys::FnChord { .. })))
}

/// The keys fn may be held with, as accelerators spell them. Only keys whose
/// keycode never changes under fn: arrows, F-keys, Home/End and Page Up/Down
/// carry the fn flag on their own, and fn turns Delete and Return into other
/// keys on a laptop keyboard.
const CHORD_KEYS: [(Code, &str); 37] = {
    use Code::*;
    [
        (KeyA, "A"), (KeyB, "B"), (KeyC, "C"), (KeyD, "D"), (KeyE, "E"), (KeyF, "F"), (KeyG, "G"),
        (KeyH, "H"), (KeyI, "I"), (KeyJ, "J"), (KeyK, "K"), (KeyL, "L"), (KeyM, "M"), (KeyN, "N"),
        (KeyO, "O"), (KeyP, "P"), (KeyQ, "Q"), (KeyR, "R"), (KeyS, "S"), (KeyT, "T"), (KeyU, "U"),
        (KeyV, "V"), (KeyW, "W"), (KeyX, "X"), (KeyY, "Y"), (KeyZ, "Z"),
        (Digit0, "0"), (Digit1, "1"), (Digit2, "2"), (Digit3, "3"), (Digit4, "4"),
        (Digit5, "5"), (Digit6, "6"), (Digit7, "7"), (Digit8, "8"), (Digit9, "9"),
        (Space, "Space"),
    ]
};

/// The macOS keycode for a key fn may be held with.
pub fn chord_keycode(key: Code) -> Option<u16> {
    if !CHORD_KEYS.iter().any(|(code, _)| *code == key) { return None; }
    crate::shortcut_conflicts::keycode(key).map(|code| code as u16)
}

/// The accelerator for fn held with `keycode` and the modifiers in `flags`
/// (Quartz event flags), or `None` for a key fn can't be held with.
pub fn chord_accelerator(keycode: u16, flags: u64) -> Option<String> {
    let name = CHORD_KEYS.iter().find(|(code, _)| crate::shortcut_conflicts::keycode(*code) == Some(u64::from(keycode)))?.1;
    let mut parts = vec![FN];
    for (flag, label) in [(1u64 << 20, "Cmd"), (1 << 18, "Ctrl"), (1 << 19, "Alt"), (1 << 17, "Shift")] {
        if flags & flag != 0 { parts.push(label); }
    }
    parts.push(name);
    Some(parts.join("+"))
}

/// The one rule for what a shortcut may be: empty (unbound), fn alone, fn with
/// a letter, digit or Space, F1–F12 alone, or anything else with ⌘, ⌃ or ⌥.
pub fn validate(accelerator: &str) -> Result<(), HotkeyError> {
    match keys(accelerator).map_err(HotkeyError::invalid)? {
        None | Some(Keys::Fn) => Ok(()),
        Some(Keys::FnChord { key, .. }) => match chord_keycode(key) {
            Some(_) => Ok(()),
            None => Err(HotkeyError::invalid(CHORD_RULE)),
        },
        Some(Keys::Plain { mods, key }) => {
            if mods.intersects(Modifiers::SUPER | Modifiers::CONTROL | Modifiers::ALT) { return Ok(()); }
            use Code::*;
            if matches!(key, F1 | F2 | F3 | F4 | F5 | F6 | F7 | F8 | F9 | F10 | F11 | F12) { return Ok(()); }
            Err(HotkeyError::NeedsModifier)
        }
    }
}

const CHORD_RULE: &str = "fn works with a letter, a number or Space.";

/// Whether two accelerators name the same keys ("Cmd+Shift+D" = "Shift+Cmd+D",
/// "Fn+Space" = "fn+space"). Unbound never collides with anything.
fn same_keys(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() { return false; }
    if a == b { return true; }
    matches!((keys(a), keys(b)), (Ok(Some(x)), Ok(Some(y))) if x == y)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Bindings {
    pub toggle: String,
    pub spotlight: String,
    pub dictation: String,
    pub assistant: String,
    pub screen: String,
    pub control: String,
    pub clipboard: String,
    pub screenshots: String,
    pub downloads: String,
    pub fill: String,
    pub note: String,
    pub overview: String,
    pub screen_context: String,
    pub screenshot: String,
    pub meeting: String,
    pub voice_note: String,
    pub paste_last: String,
    pub undo_last: String,
}

impl Bindings {
    pub fn defaults() -> Self {
        Bindings {
            toggle: DEFAULT_TOGGLE_HOTKEY.into(),
            spotlight: DEFAULT_SPOTLIGHT_HOTKEY.into(),
            dictation: DEFAULT_DICTATION_HOTKEY.into(),
            assistant: DEFAULT_ASSISTANT_HOTKEY.into(),
            screen: DEFAULT_SCREEN_HOTKEY.into(),
            control: DEFAULT_CONTROL_HOTKEY.into(),
            clipboard: DEFAULT_CLIPBOARD_HOTKEY.into(),
            screenshots: DEFAULT_SCREENSHOTS_HOTKEY.into(),
            downloads: DEFAULT_DOWNLOADS_HOTKEY.into(),
            fill: DEFAULT_FILL_HOTKEY.into(),
            note: DEFAULT_NOTE_HOTKEY.into(),
            overview: DEFAULT_OVERVIEW_HOTKEY.into(),
            screen_context: DEFAULT_SCREEN_CONTEXT_HOTKEY.into(),
            screenshot: DEFAULT_SCREENSHOT_HOTKEY.into(),
            meeting: DEFAULT_MEETING_HOTKEY.into(),
            voice_note: DEFAULT_VOICE_NOTE_HOTKEY.into(),
            paste_last: "Alt+Shift+P".into(),
            undo_last: UNDO_DEFAULT.into(),
        }
    }

    pub fn of(settings: &Settings) -> Self {
        Bindings {
            toggle: settings.toggle_hotkey.clone(),
            spotlight: settings.spotlight_hotkey.clone(),
            dictation: settings.dictation_hotkey.clone(),
            assistant: settings.assistant_hotkey.clone(),
            screen: settings.screen_hotkey.clone(),
            control: settings.control_hotkey.clone(),
            clipboard: settings.clipboard_hotkey.clone(),
            screenshots: settings.screenshots_hotkey.clone(),
            downloads: settings.downloads_hotkey.clone(),
            fill: settings.fill_hotkey.clone(),
            note: settings.note_hotkey.clone(),
            overview: settings.overview_hotkey.clone(),
            screen_context: settings.screen_context_hotkey.clone(),
            screenshot: settings.screenshot_hotkey.clone(),
            meeting: settings.meeting_hotkey.clone(),
            voice_note: settings.voice_note_hotkey.clone(),
            paste_last: settings.paste_last_hotkey.clone(),
            undo_last: settings.undo_last_hotkey.clone(),
        }
    }

    pub fn get(&self, action: Action) -> &str {
        match action {
            Action::Toggle => &self.toggle,
            Action::Spotlight => &self.spotlight,
            Action::Dictation => &self.dictation,
            Action::Assistant => &self.assistant,
            Action::Screen => &self.screen,
            Action::Control => &self.control,
            Action::Clipboard => &self.clipboard,
            Action::Screenshots => &self.screenshots,
            Action::Downloads => &self.downloads,
            Action::Fill => &self.fill,
            Action::Note => &self.note,
            Action::Overview => &self.overview,
            Action::ScreenContext => &self.screen_context,
            Action::Screenshot => &self.screenshot,
            Action::Meeting => &self.meeting,
            Action::VoiceNote => &self.voice_note,
            Action::PasteLast => &self.paste_last,
            Action::UndoLast => &self.undo_last,
        }
    }

    fn set(&mut self, action: Action, accelerator: String) {
        match action {
            Action::Toggle => self.toggle = accelerator,
            Action::Spotlight => self.spotlight = accelerator,
            Action::Dictation => self.dictation = accelerator,
            Action::Assistant => self.assistant = accelerator,
            Action::Screen => self.screen = accelerator,
            Action::Control => self.control = accelerator,
            Action::Clipboard => self.clipboard = accelerator,
            Action::Screenshots => self.screenshots = accelerator,
            Action::Downloads => self.downloads = accelerator,
            Action::Fill => self.fill = accelerator,
            Action::Note => self.note = accelerator,
            Action::Overview => self.overview = accelerator,
            Action::ScreenContext => self.screen_context = accelerator,
            Action::Screenshot => self.screenshot = accelerator,
            Action::Meeting => self.meeting = accelerator,
            Action::VoiceNote => self.voice_note = accelerator,
            Action::PasteLast => self.paste_last = accelerator,
            Action::UndoLast => self.undo_last = accelerator,
        }
    }
}

/// What the bindings become when `action` is given `accelerator`. If another
/// action already has it, that's an error unless `swap`, in which case the two
/// trade places.
pub fn plan(current: &Bindings, action: Action, accelerator: &str, swap: bool) -> Result<Bindings, HotkeyError> {
    validate(accelerator)?;
    let mut next = current.clone();
    let holder = Action::ALL.into_iter().find(|other| *other != action && same_keys(current.get(*other), accelerator));
    if let Some(other) = holder {
        if !swap { return Err(HotkeyError::Taken { by: other.into() }); }
        next.set(other, current.get(action).to_string());
    }
    next.set(action, accelerator.to_string());
    // Checked on the result, so a swap can't hand a press-only shortcut fn either.
    for pressed in Action::ALL.into_iter().filter(|action| action.press_only()) {
        if next.get(pressed) != current.get(pressed) && matches!(keys(next.get(pressed)), Ok(Some(Keys::Fn | Keys::FnChord { .. }))) {
            return Err(HotkeyError::invalid(pressed.press_rule()));
        }
    }
    Ok(next)
}

/// Held for every change to what is registered, so suspending for recording,
/// resuming and saving a new shortcut happen one at a time, in order.
static REGISTRY: Mutex<bool> = Mutex::new(false);

fn registry() -> std::sync::MutexGuard<'static, bool> {
    REGISTRY.lock().unwrap_or_else(|e| e.into_inner())
}

/// Registers every shortcut. Returns each one that failed and why.
pub fn register_all(app: &AppHandle, settings: &Settings) -> Vec<(Action, String, HotkeyError)> {
    #[cfg(target_os = "macos")]
    refresh_profiles(settings);
    register_bindings(app, &Bindings::of(settings))
}

fn register_bindings(app: &AppHandle, bindings: &Bindings) -> Vec<(Action, String, HotkeyError)> {
    let failures = bind_actions(app, bindings);
    #[cfg(target_os = "macos")]
    remember_active(bindings, &failures);
    *REGISTRATION_ERRORS.lock().unwrap_or_else(|e| e.into_inner()) = failures.iter()
        .map(|(a, key, error)| (a.key(), error.describe(*a, key))).collect();
    failures
}

type Errors = std::collections::BTreeMap<&'static str, String>;
static REGISTRATION_ERRORS: Mutex<Errors> = Mutex::new(Errors::new());

#[tauri::command]
pub fn shortcut_errors() -> Errors {
    REGISTRATION_ERRORS.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

fn bind_actions(app: &AppHandle, bindings: &Bindings) -> Vec<(Action, String, HotkeyError)> {
    // On Wayland the desktop takes them all at once, after asking the user.
    #[cfg(target_os = "linux")]
    if crate::linux::wayland() {
        let mut failures = Vec::new();
        let mut wanted = Vec::new();
        for action in Action::ALL {
            let accelerator = bindings.get(action).to_string();
            match keys(&accelerator) {
                Ok(None) => {}
                Ok(Some(Keys::Plain { .. })) => match parse_accelerator(&accelerator) {
                    Ok(shortcut) => wanted.push((action, accelerator, shortcut)),
                    Err(error) => failures.push((action, accelerator, HotkeyError::invalid(error))),
                },
                Ok(Some(_)) => failures.push((action, accelerator, HotkeyError::invalid("fn works on macOS only"))),
                Err(error) => failures.push((action, accelerator, HotkeyError::invalid(error))),
            }
        }
        crate::linux::shortcuts::bind(app, wanted);
        return failures;
    }
    Action::ALL
        .into_iter()
        .filter_map(|action| {
            let accelerator = bindings.get(action);
            register(app, action, accelerator).err().map(|e| (action, accelerator.to_string(), e))
        })
        .collect()
}

fn unregister_everything(app: &AppHandle) {
    crate::dictate::reset_key();
    let _ = app.global_shortcut().unregister_all();
    #[cfg(target_os = "macos")]
    crate::fn_key::unbind();
    #[cfg(target_os = "linux")]
    crate::linux::shortcuts::release();
}

fn register(app: &AppHandle, action: Action, accelerator: &str) -> Result<(), HotkeyError> {
    if action != Action::Toggle { crate::dictate::reset_key(); }
    let shortcut = match keys(accelerator).map_err(HotkeyError::invalid)? {
        None => return Ok(()),
        // On load as on edit: a saved fn binding for one of these is never bound as Talk.
        Some(Keys::Fn | Keys::FnChord { .. }) if action.press_only() => return Err(HotkeyError::invalid(action.press_rule())),
        Some(Keys::Fn) => {
            #[cfg(target_os = "macos")]
            return crate::fn_key::bind(app, match action { Action::Toggle => 1, Action::Dictation => 2, _ => crate::fn_key::TALK });
            #[cfg(not(target_os = "macos"))]
            return Err(HotkeyError::invalid("fn works on macOS only"));
        }
        Some(Keys::FnChord { mods, key }) => {
            let keycode = chord_keycode(key).ok_or_else(|| HotkeyError::invalid(CHORD_RULE))?;
            #[cfg(target_os = "macos")]
            return crate::fn_key::bind_chord(app, action, keycode, crate::shortcut_conflicts::flags(mods));
            #[cfg(not(target_os = "macos"))]
            {
                let _ = (mods, keycode);
                return Err(HotkeyError::invalid("fn works on macOS only"));
            }
        }
        Some(Keys::Plain { .. }) => parse_accelerator(accelerator).map_err(HotkeyError::invalid)?,
    };
    if app.global_shortcut().is_registered(shortcut) {
        return Err(HotkeyError::Taken { by: TakenBy::Other });
    }
    let registered = app.global_shortcut().on_shortcut(shortcut, move |app, _shortcut, event| fire(app, action, event.state == ShortcutState::Pressed));
    // macOS refuses a hotkey another app already registered.
    registered.map_err(|e| {
        crate::telemetry::capture("hotkeys.register_one", &format!("{accelerator}: {e}"));
        HotkeyError::Taken { by: TakenBy::Other }
    })
}

/// What pressing a shortcut does, and for the ones that are held, letting go.
pub fn fire(app: &AppHandle, action: Action, pressed: bool) {
    if test_event(action, pressed) { return; }
    match action {
        Action::Dictation if pressed => crate::dictate::key_down(app),
        Action::Dictation => crate::dictate::key_up(app),
        Action::Assistant if pressed => crate::dictate::talk_key_down(app),
        Action::Assistant => crate::dictate::talk_key_up(app),
        _ if !pressed => {}
        Action::Toggle => toggle_launcher(app),
        Action::Spotlight => crate::spotlight::toggle(app),
        Action::Screen => crate::audio::toggle_screen_recording(app),
        Action::Clipboard => crate::clipboard::toggle(app, crate::clipboard::View::Clipboard),
        Action::Screenshots => crate::clipboard::toggle(app, crate::clipboard::View::Screenshots),
        Action::Downloads => crate::clipboard::toggle(app, crate::clipboard::View::Downloads),
        Action::Fill => crate::form_fill::fill(app),
        Action::Note => crate::spotlight::open_with(app, crate::spotlight::Opened { mode: Some(crate::spotlight::OpenMode::Note), ..Default::default() }),
        Action::Overview => crate::sessions::toggle(app),
        Action::ScreenContext => {
            let Some(guard) = crate::screen_context::CaptureFlightGuard::try_acquire() else {
                return;
            };
            let handle = app.clone();
            std::thread::spawn(move || {
                let _guard = guard;
                if let Err(err) = crate::screen_context::hide_panel_and_wait(&handle) {
                    tracing::warn!("screen context aborted: {err}");
                    show_launcher(&handle);
                    return;
                }
                match crate::screen_context::capture_screen_context_inner(&handle) {
                    Ok(draft) => show_launcher_and_emit_payload(&handle, EVENT_SCREEN_CONTEXT, draft),
                    Err(err) => {
                        tracing::warn!("screen context capture failed: {err}");
                        show_launcher(&handle);
                    }
                }
            });
        }
        Action::Screenshot => crate::visual::take_screenshot_from_shortcut(app),
        Action::Meeting => crate::audio::toggle_meeting(app),
        Action::VoiceNote => crate::audio::toggle_voice_note(app),
        Action::PasteLast => crate::dictation::recover(app, false),
        Action::UndoLast => crate::dictation::recover(app, true),
        Action::Control => {
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || crate::hud::toggle_visible_on_main(&handle));
        }
    }
}

/// Starts or stops dictation without opening the launcher, so focus stays in
/// the app the words are going to.
pub fn trigger_dictation(app: &AppHandle) {
    crate::dictate::toggle(app);
}

pub fn toggle_launcher(app: &AppHandle) {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || toggle_launcher_on_main(&handle)) {
        let message = format!("failed to schedule launcher toggle: {error}");
        crate::telemetry::capture("launcher.toggle.dispatch", &message);
    }
}

fn toggle_launcher_on_main(app: &AppHandle) {
    if panel::is_visible(app) {
        let _ = panel::hide(app);
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        if panel::show(app, &window).is_ok() {
            let _ = app.emit(EVENT_LAUNCHER_OPENED, ());
            // Bring in notes and images the user's other Macs just saved.
            crate::capture_sync::nudge();
        }
    }
}

pub fn show_launcher(app: &AppHandle) {
    show_launcher_and_emit(app, None);
}

pub fn show_launcher_and_emit(app: &AppHandle, event: Option<&'static str>) {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        show_launcher_on_main(&handle);
        if let Some(event) = event {
            let _ = handle.emit(event, ());
        }
    }) {
        let message = format!("failed to schedule launcher open: {error}");
        crate::telemetry::capture("launcher.open.dispatch", &message);
    }
}

pub fn show_launcher_and_emit_payload<S: Serialize + Clone + Send + 'static>(app: &AppHandle, event: &'static str, payload: S) {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        show_launcher_on_main(&handle);
        let _ = handle.emit(event, payload);
    }) {
        let message = format!("failed to schedule launcher open: {error}");
        crate::telemetry::capture("launcher.open.dispatch", &message);
    }
}

fn show_launcher_on_main(app: &AppHandle) {
    let was_visible = panel::is_visible(app);
    if let Some(window) = app.get_webview_window("main") {
        if panel::show(app, &window).is_ok() && !was_visible {
            let _ = app.emit(EVENT_LAUNCHER_OPENED, ());
            // Bring in notes and images the user's other Macs just saved.
            crate::capture_sync::nudge();
        }
    }
}

/// While Settings records a shortcut, every shortcut is off so pressing the
/// current one doesn't fire it, and a lone fn tap is reported as
/// `EVENT_FN_TAP` instead. Resuming registers the saved shortcuts again.
pub fn suspend(app: &AppHandle, suspended: bool) -> Result<bool, HotkeyError> {
    let mut is_suspended = registry();
    unregister_everything(app);
    *is_suspended = suspended;
    if suspended {
        // Whether a lone fn tap can be heard while recording, so Settings
        // only says "or tap fn" when it's true.
        #[cfg(target_os = "macos")]
        return Ok(match crate::fn_key::capture(app) {
            Ok(()) => true,
            Err(error) => {
                if error != HotkeyError::InputMonitoring { crate::telemetry::capture("hotkeys.fn_capture", &error.to_string()); }
                false
            }
        });
        #[cfg(not(target_os = "macos"))]
        return Ok(false);
    }
    // The startup notice lists every failure; on resume the first is enough
    // for the caller, and each row re-reads its own state.
    let failures = register_all(app, &settings::load(app));
    failures.into_iter().next().map_or(Ok(false), |(_, _, e)| Err(e))
}

/// Gives `action` a new shortcut ("" unbinds it), trading with the other
/// action when `swap` is set. Either both shortcuts end up registered and
/// saved, or nothing changes. Also ends a suspension.
pub fn set_hotkey(app: &AppHandle, action: Action, accelerator: &str, swap: bool) -> Result<(), HotkeyError> {
    {
        let mut suspended = registry();
        let mut settings = settings::load(app);
        let current = Bindings::of(&settings);
        let next = plan(&current, action, accelerator, swap)?;
        apply(app, &mut settings, &current, &next)?;
        *suspended = false;
    }
    report_change(Some(action), accelerator, swap);
    // Choosing fn is when to ask for Input Monitoring (fn alone) or
    // Accessibility (fn with a key): only for that choice, only once it's
    // saved, and outside the registry lock.
    #[cfg(target_os = "macos")]
    if accelerator == FN && !crate::fn_key::input_monitoring_granted() {
        crate::permissions::request_input_monitoring_inner(app);
    } else if is_fn_chord(accelerator) && !crate::permissions::accessibility_granted() {
        crate::permissions::request_accessibility(app.clone());
    }
    Ok(())
}

/// Puts both shortcuts back to their defaults.
pub fn reset_all(app: &AppHandle) -> Result<(), HotkeyError> {
    let mut suspended = registry();
    let mut settings = settings::load(app);
    let current = Bindings::of(&settings);
    apply(app, &mut settings, &current, &Bindings::defaults())?;
    *suspended = false;
    report_change(None, "", false);
    Ok(())
}

fn apply(app: &AppHandle, settings: &mut Settings, current: &Bindings, next: &Bindings) -> Result<(), HotkeyError> {
    for (name, rules) in &settings.app_shortcuts {
        profile(next, rules).map_err(|e| HotkeyError::invalid(format!("{name}: {e}")))?;
    }
    unregister_everything(app);
    let failures = register_bindings(app, next);
    // fn without Input Monitoring (or fn with a key without Accessibility) is
    // still saved: it starts working once the permission is there, and
    // Settings shows how to get there.
    let blocking = failures.into_iter().find(|(_, _, e)| !e.waits_for_permission());
    if let Some((_, _, error)) = blocking {
        unregister_everything(app);
        let _ = register_bindings(app, current);
        return Err(error);
    }
    // Only the shortcuts are written, onto the file as it is now, so a
    // setting saved elsewhere since `settings` was read is kept.
    let saved = settings::update(app, |config| {
        config.toggle_hotkey = next.toggle.clone();
        config.spotlight_hotkey = next.spotlight.clone();
        config.dictation_hotkey = next.dictation.clone();
        config.assistant_hotkey = next.assistant.clone();
        config.screen_hotkey = next.screen.clone();
        config.control_hotkey = next.control.clone();
        config.clipboard_hotkey = next.clipboard.clone();
        config.screenshots_hotkey = next.screenshots.clone();
        config.downloads_hotkey = next.downloads.clone();
        config.fill_hotkey = next.fill.clone();
        config.note_hotkey = next.note.clone();
        config.overview_hotkey = next.overview.clone();
        config.screen_context_hotkey = next.screen_context.clone();
        config.screenshot_hotkey = next.screenshot.clone();
        config.meeting_hotkey = next.meeting.clone();
        config.voice_note_hotkey = next.voice_note.clone();
        config.paste_last_hotkey = next.paste_last.clone();
        config.undo_last_hotkey = next.undo_last.clone();
        // Someone who chose their Talk to Eavesy shortcut keeps it.
        if next.assistant != current.assistant { config.assistant_hotkey_settled = Some(true); }
    });
    match saved {
        Ok(config) => {
            #[cfg(target_os = "macos")]
            refresh_profiles(&config);
            *settings = config;
            Ok(())
        }
        Err(error) => {
            unregister_everything(app);
            let _ = register_bindings(app, current);
            Err(HotkeyError::invalid(error))
        }
    }
}

/// The startup notification body: shortcuts that failed to register, then
/// anything else worth saying about them (`notes`: a moved default, a
/// shortcut another app also uses).
pub fn startup_notice(failures: &[(Action, String, HotkeyError)], notes: &[String]) -> Option<String> {
    let mut lines: Vec<String> = failures.iter().map(|(action, accelerator, error)| error.describe(*action, accelerator)).collect();
    lines.extend(notes.iter().cloned());
    if lines.is_empty() { return None; }
    let bar = crate::wording::per_os("menu bar", "top bar");
    Some(format!("{} Open Settings from the Eavesy {bar} icon to change it.", lines.join(" ")))
}

/// Talk to Eavesy used to default to ⌥Space, which Raycast, ChatGPT and Alfred
/// also default to. Someone who never chose it and has one of those apps on
/// that shortcut gets the new default instead, once. Returns the sentence
/// that says so. `holder` names the app that uses an accelerator, if any.
pub fn migrate_assistant_default(settings: &mut Settings, holder: impl FnOnce(&str) -> Option<String>) -> Option<String> {
    if settings.assistant_hotkey != OLD_ASSISTANT_HOTKEY || settings.assistant_hotkey_settled == Some(true) { return None; }
    let app = holder(OLD_ASSISTANT_HOTKEY)?;
    let next = plan(&Bindings::of(settings), Action::Assistant, DEFAULT_ASSISTANT_HOTKEY, false).ok()?;
    settings.assistant_hotkey = next.assistant;
    settings.assistant_hotkey_settled = Some(true);
    Some(format!(
        "Talk to Eavesy is now {}, because {app} also uses {}.",
        crate::tray::glyphs(DEFAULT_ASSISTANT_HOTKEY),
        crate::tray::glyphs(OLD_ASSISTANT_HOTKEY),
    ))
}

/// The capture shortcuts (take screenshot, record meeting, voice note) came
/// later than the rest. The first time they are seen, each default that is
/// already another Eavesy shortcut, or another installed app's, is left
/// unset instead of failing at every launch. Returns `None` once settled,
/// else a sentence for each shortcut left unset, saying why.
pub fn settle_capture_defaults(settings: &mut Settings, holder: impl Fn(&str) -> Option<String>) -> Option<Vec<String>> {
    let recovery = settings.recovery_hotkeys_settled != Some(true);
    let capture = settings.capture_hotkeys_settled != Some(true);
    if !recovery && !capture { return None; }
    let mut bindings = Bindings::of(settings);
    let mut lines = Vec::new();
    let actions = [Action::PasteLast, Action::UndoLast, Action::Screenshot, Action::Meeting, Action::VoiceNote];
    for action in actions {
        if matches!(action, Action::PasteLast | Action::UndoLast) {
            if !recovery { continue; }
        } else if !capture { continue; }
        let accelerator = bindings.get(action).to_string();
        if accelerator.is_empty() { continue; }
        let owner = Action::ALL
            .into_iter()
            .find(|other| *other != action && same_keys(bindings.get(*other), &accelerator))
            .map(|other| format!("your {} shortcut", other.label()))
            .or_else(|| holder(&accelerator).map(|app| format!("{app}’s shortcut")));
        if let Some(owner) = owner {
            bindings.set(action, String::new());
            lines.push(format!("{} has no shortcut yet: {} is {owner}.", action.label(), crate::tray::glyphs(&accelerator)));
        }
    }
    settings.screenshot_hotkey = bindings.screenshot;
    settings.meeting_hotkey = bindings.meeting;
    settings.voice_note_hotkey = bindings.voice_note;
    settings.capture_hotkeys_settled = Some(true);
    settings.paste_last_hotkey = bindings.paste_last;
    settings.undo_last_hotkey = bindings.undo_last;
    settings.recovery_hotkeys_settled = Some(true);
    Some(lines)
}

/// Moves an old ⌥Space default (see `migrate_assistant_default`) and settles
/// the capture shortcuts (see `settle_capture_defaults`) before the shortcuts
/// are registered. Returns the settings to register and what to say.
pub fn migrate_defaults(app: &AppHandle, settings: Settings) -> (Settings, Vec<String>) {
    let mut moved = settings.clone();
    let note = migrate_assistant_default(&mut moved, crate::shortcut_conflicts::app_holding);
    let settled = settle_capture_defaults(&mut moved, crate::shortcut_conflicts::app_holding);
    if note.is_none() && settled.is_none() { return (settings, Vec::new()); }
    let notes: Vec<String> = note.into_iter().chain(settled.into_iter().flatten()).collect();
    let saved = settings::update(app, |config| {
        config.assistant_hotkey = moved.assistant_hotkey.clone();
        config.assistant_hotkey_settled = moved.assistant_hotkey_settled;
        config.screenshot_hotkey = moved.screenshot_hotkey.clone();
        config.meeting_hotkey = moved.meeting_hotkey.clone();
        config.voice_note_hotkey = moved.voice_note_hotkey.clone();
        config.capture_hotkeys_settled = moved.capture_hotkeys_settled;
        config.recovery_hotkeys_settled = moved.recovery_hotkeys_settled;
        config.paste_last_hotkey = moved.paste_last_hotkey.clone();
        config.undo_last_hotkey = moved.undo_last_hotkey.clone();
    });
    match saved {
        Ok(saved) => (saved, notes),
        Err(error) => {
            crate::telemetry::capture("hotkeys.migrate_default", &error);
            (settings, Vec::new())
        }
    }
}

/// Off the main thread (it asks Launch Services and reads other apps'
/// preferences): says once, in a notification, when a saved shortcut is also
/// another installed app's, like Raycast's ⌥Space.
pub fn notice_app_conflicts(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let settings = settings::load(&app);
        let mut noted = settings.shortcut_conflicts_noted.clone().unwrap_or_default();
        let lines = crate::shortcut_conflicts::new_app_conflicts(&Bindings::of(&settings), &mut noted, crate::shortcut_conflicts::app_holding);
        if lines.is_empty() { return; }
        if let Err(error) = settings::update(&app, |config| config.shortcut_conflicts_noted = Some(noted)) {
            // Better quiet than the same notice every launch.
            crate::telemetry::capture("hotkeys.conflicts_noted", &error);
            return;
        }
        let Some(body) = startup_notice(&[], &lines) else { return };
        use tauri_plugin_notification::NotificationExt;
        let _ = app.notification().builder().title("A shortcut may not reach Eavesy").body(body).show();
    });
}

/// How a shortcut is set, for analytics: the keys themselves (never anything
/// the person typed or said), whether it is still the default, and fn.
fn binding_kind(action: Action, accelerator: &str) -> &'static str {
    if accelerator.is_empty() { "unbound" }
    else if accelerator == FN { "fn" }
    else if is_fn_chord(accelerator) { "fn_chord" }
    else if same_keys(accelerator, action.default_accelerator()) { "default" }
    else { "custom" }
}

/// Properties describing one shortcut and what else may hold it.
fn binding_properties(props: &mut serde_json::Map<String, serde_json::Value>, prefix: &str, action: Action, accelerator: &str) {
    props.insert(format!("{prefix}shortcut"), (if accelerator.is_empty() { "unbound" } else { accelerator }).into());
    props.insert(format!("{prefix}kind"), binding_kind(action, accelerator).into());
    let conflict = (!accelerator.is_empty()).then(|| crate::shortcut_conflicts::lookup(accelerator, true)).flatten();
    let (kind, with) = match conflict {
        Some(crate::shortcut_conflicts::Conflict::System { name }) => ("system", Some(name)),
        Some(crate::shortcut_conflicts::Conflict::App { name }) => ("app", Some(name)),
        Some(crate::shortcut_conflicts::Conflict::Globe { name }) => ("globe", Some(name)),
        Some(crate::shortcut_conflicts::Conflict::Common { name }) => ("common", Some(name)),
        None => ("none", None),
    };
    props.insert(format!("{prefix}conflict"), kind.into());
    props.insert(format!("{prefix}conflict_with"), with.into());
}

/// Every shortcut as it stands at launch and what it may clash with, so a
/// shortcut that never reaches Eavesy shows up in analytics even though it
/// registered fine. Off the main thread: finding other apps' shortcuts reads
/// their preferences.
pub fn report_bindings(app: &AppHandle, failures: &[(Action, String, HotkeyError)]) {
    let bindings = Bindings::of(&settings::load(app));
    let failed: Vec<&'static str> = failures.iter().map(|(action, _, _)| action.key()).collect();
    std::thread::spawn(move || {
        let mut props = serde_json::Map::new();
        let mut clashes = 0;
        for action in Action::ALL {
            binding_properties(&mut props, &format!("{}_", action.key()), action, bindings.get(action));
            if props.get(&format!("{}_conflict", action.key())).and_then(|v| v.as_str()) != Some("none") { clashes += 1; }
        }
        props.insert("conflicts".into(), clashes.into());
        props.insert("failed".into(), failed.into());
        crate::telemetry::track("shortcuts_at_launch", serde_json::Value::Object(props));
    });
}

/// A shortcut someone changed in Settings (or put back to its default).
fn report_change(action: Option<Action>, accelerator: &str, swap: bool) {
    let accelerator = accelerator.to_string();
    std::thread::spawn(move || {
        let mut props = serde_json::Map::new();
        match action {
            Some(action) => {
                props.insert("action".into(), action.key().into());
                props.insert("swap".into(), swap.into());
                binding_properties(&mut props, "", action, &accelerator);
            }
            None => { props.insert("action".into(), "reset_all".into()); }
        }
        crate::telemetry::track("shortcut_changed", serde_json::Value::Object(props));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bindings(toggle: &str, dictation: &str) -> Bindings {
        Bindings { toggle: toggle.into(), dictation: dictation.into(), control: String::new(), ..Bindings::defaults() }
    }

    #[test]
    fn validation_needs_a_real_modifier_except_fn_and_function_keys() {
        for ok in ["", "Fn", "F1", "F12", "Cmd+K", "Ctrl+Space", "Alt+D", "Cmd+Shift+Space", "Alt+Shift+F13"] {
            assert_eq!(validate(ok), Ok(()), "{ok}");
        }
        for needs in ["K", "Shift+K", "Space", "Shift+Space", "F13"] {
            assert_eq!(validate(needs), Err(HotkeyError::NeedsModifier), "{needs}");
        }
        assert!(matches!(validate("Cmd+Nope"), Err(HotkeyError::Invalid { .. })));
    }

    #[test]
    fn choosing_the_other_actions_shortcut_is_taken_unless_swapped() {
        let now = bindings("Cmd+Shift+Space", "Cmd+Shift+D");
        assert_eq!(plan(&now, Action::Toggle, "Cmd+Shift+D", false), Err(HotkeyError::Taken { by: TakenBy::Dictation }));
        assert_eq!(plan(&now, Action::Dictation, "Shift+Cmd+Space", false), Err(HotkeyError::Taken { by: TakenBy::Toggle }));
        assert_eq!(plan(&now, Action::Toggle, "Cmd+Shift+D", true), Ok(bindings("Cmd+Shift+D", "Cmd+Shift+Space")));
        assert_eq!(plan(&bindings("Fn", "Alt+D"), Action::Dictation, "Fn", true), Ok(bindings("Alt+D", "Fn")));
    }

    #[test]
    fn talk_to_eavesy_is_a_third_shortcut_that_trades_with_either() {
        let now = bindings("Cmd+Shift+Space", "Cmd+Shift+D");
        assert_eq!(plan(&now, Action::Assistant, "Cmd+Shift+D", false), Err(HotkeyError::Taken { by: TakenBy::Dictation }));
        let swapped = plan(&now, Action::Assistant, "Cmd+Shift+D", true).unwrap();
        assert_eq!((swapped.dictation.as_str(), swapped.assistant.as_str()), (DEFAULT_ASSISTANT_HOTKEY, "Cmd+Shift+D"));
        assert_eq!(plan(&now, Action::Toggle, DEFAULT_ASSISTANT_HOTKEY, false), Err(HotkeyError::Taken { by: TakenBy::Assistant }));
        assert_eq!(HotkeyError::Taken { by: TakenBy::Assistant }.to_string(), "Already used for Talk to Eavesy.");
        assert_eq!(plan(&now, Action::Dictation, DEFAULT_SCREEN_HOTKEY, false), Err(HotkeyError::Taken { by: TakenBy::Screen }));
        assert_eq!(plan(&now, Action::Screen, "Ctrl+Alt+R", false).unwrap().screen, "Ctrl+Alt+R");
        assert_eq!(plan(&now, Action::Screen, "", false).unwrap().screen, "", "it can be turned off");
        for fn_key in ["Fn", "Fn+R"] {
            assert_eq!(plan(&now, Action::Screen, fn_key, false), Err(HotkeyError::invalid(Action::Screen.press_rule())));
        }
        assert_eq!(Action::parse("screen").unwrap().label(), "Record screen");
        let talk_on_fn = Bindings { dictation: "Fn".into(), ..now.clone() };
        assert_eq!(plan(&talk_on_fn, Action::Dictation, DEFAULT_SCREEN_HOTKEY, true), Err(HotkeyError::invalid(Action::Screen.press_rule())), "a swap would give it fn");
        assert_eq!(validate(DEFAULT_ASSISTANT_HOTKEY), Ok(()));
    }

    #[test]
    fn the_clipboard_and_screenshot_panels_have_their_own_shortcuts() {
        let now = Bindings::defaults();
        assert_eq!((now.clipboard.as_str(), now.screenshots.as_str(), now.downloads.as_str()), ("Alt+Shift+V", "Alt+Shift+S", "Alt+Shift+D"));
        for action in [Action::Clipboard, Action::Screenshots, Action::Downloads, Action::Fill] {
            assert_eq!(validate(action.default_accelerator()), Ok(()));
            assert_eq!(Action::parse(action.key()), Ok(action));
            assert_eq!(plan(&now, action, "Ctrl+Alt+V", false).map(|next| next.get(action).to_string()), Ok("Ctrl+Alt+V".into()));
            assert_eq!(plan(&now, action, "", false).map(|next| next.get(action).to_string()), Ok(String::new()), "it can be turned off");
            for fn_key in ["Fn", "Fn+V"] {
                assert_eq!(plan(&now, action, fn_key, false), Err(HotkeyError::invalid(action.press_rule())));
            }
        }
        assert_eq!(Action::Clipboard.press_rule(), "Clipboard history needs a shortcut with ⌘, ⌃ or ⌥, not fn.");
        assert_eq!(plan(&now, Action::Screenshots, "Alt+Shift+V", false), Err(HotkeyError::Taken { by: TakenBy::Clipboard }));
        let swapped = plan(&now, Action::Screenshots, "Alt+Shift+V", true).unwrap();
        assert_eq!((swapped.clipboard.as_str(), swapped.screenshots.as_str()), ("Alt+Shift+S", "Alt+Shift+V"));
        assert_eq!(HotkeyError::Taken { by: TakenBy::Clipboard }.to_string(), "Already used for Clipboard history.");
        assert_eq!(serde_json::to_value(TakenBy::Screenshots).unwrap(), serde_json::json!("screenshots"));
        // Every action's default is its own.
        for (index, action) in Action::ALL.into_iter().enumerate() {
            for other in &Action::ALL[index + 1..] {
                assert!(!same_keys(action.default_accelerator(), other.default_accelerator()), "{action:?} and {other:?}");
            }
        }
    }

    #[test]
    fn unbound_never_collides_and_is_allowed_for_both() {
        let now = bindings("", "Cmd+Shift+D");
        assert_eq!(plan(&now, Action::Dictation, "", false), Ok(bindings("", "")));
        assert_eq!(plan(&bindings("", ""), Action::Toggle, "Cmd+K", false), Ok(bindings("Cmd+K", "")));
    }

    #[test]
    fn reset_is_setting_the_default() {
        let now = bindings("Fn", "Alt+D");
        let action = Action::Toggle;
        assert_eq!(plan(&now, action, action.default_accelerator(), false), Ok(bindings(DEFAULT_TOGGLE_HOTKEY, "Alt+D")));
        let clash = bindings("Alt+D", DEFAULT_TOGGLE_HOTKEY);
        assert_eq!(plan(&clash, action, action.default_accelerator(), false), Err(HotkeyError::Taken { by: TakenBy::Dictation }));
        assert_eq!(validate(DEFAULT_TOGGLE_HOTKEY), Ok(()));
        assert_eq!(validate(DEFAULT_DICTATION_HOTKEY), Ok(()));
    }

    #[test]
    fn errors_serialize_with_a_kind_for_the_ui() {
        assert_eq!(serde_json::to_value(HotkeyError::NeedsModifier).unwrap(), serde_json::json!({"kind": "needsModifier"}));
        assert_eq!(serde_json::to_value(HotkeyError::Taken { by: TakenBy::Dictation }).unwrap(), serde_json::json!({"kind": "taken", "by": "dictation"}));
        assert_eq!(serde_json::to_value(HotkeyError::InputMonitoring).unwrap(), serde_json::json!({"kind": "inputMonitoring"}));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn startup_notice_names_the_failing_shortcut_and_why() {
        assert_eq!(startup_notice(&[], &[]), None);
        let notice = startup_notice(&[
            (Action::Dictation, "Fn".into(), HotkeyError::InputMonitoring),
            (Action::Toggle, "Cmd+Shift+Space".into(), HotkeyError::Taken { by: TakenBy::Other }),
            (Action::Assistant, "Fn+Space".into(), HotkeyError::Accessibility),
        ], &[]).unwrap();
        assert!(notice.contains("Talk shortcut (fn) needs Input Monitoring"), "{notice}");
        assert!(notice.contains("Open Eavesy shortcut (⌘⇧Space) is in use by another app"), "{notice}");
        assert!(notice.contains("Talk to Eavesy shortcut (fn Space) needs Accessibility"), "{notice}");
        let moved = startup_notice(&[], &["Talk to Eavesy is now ⌥⇧Space.".into()]).unwrap();
        assert!(moved.starts_with("Talk to Eavesy is now ⌥⇧Space."), "{moved}");
    }

    #[test]
    fn fn_chords_parse_validate_and_collide_like_any_shortcut() {
        assert_eq!(keys(""), Ok(None));
        assert_eq!(keys("Fn"), Ok(Some(Keys::Fn)));
        assert_eq!(keys("Fn+Space"), Ok(Some(Keys::FnChord { mods: Modifiers::empty(), key: Code::Space })));
        assert_eq!(keys("fn+Shift+K"), Ok(Some(Keys::FnChord { mods: Modifiers::SHIFT, key: Code::KeyK })));
        assert_eq!(keys("Alt+Space"), Ok(Some(Keys::Plain { mods: Modifiers::ALT, key: Code::Space })));
        assert!(keys("Fn+Fn+Space").is_err());
        for ok in ["Fn+Space", "Fn+K", "Fn+7", "Fn+Ctrl+Space", "Fn+Cmd+Shift+A"] {
            assert_eq!(validate(ok), Ok(()), "{ok}");
        }
        // Keys that carry the fn flag on their own, or change under fn.
        for refused in ["Fn+Left", "Fn+ArrowUp", "Fn+F5", "Fn+Enter", "Fn+Backspace", "Fn+Home", "Fn+Tab"] {
            assert!(matches!(validate(refused), Err(HotkeyError::Invalid { .. })), "{refused}");
        }
        assert!(same_keys("Fn+Space", "fn+space"));
        assert!(same_keys("Fn+Shift+Ctrl+K", "fn+ctrl+shift+k"));
        assert!(!same_keys("Fn+Space", "Space"));
        assert!(!same_keys("Fn", "Fn+Space"));
        let now = Bindings { toggle: "Cmd+Shift+Space".into(), dictation: "Fn".into(), assistant: "Fn+Space".into(), screen: String::new(), control: String::new(), ..Bindings::defaults() };
        assert_eq!(plan(&now, Action::Toggle, "fn+space", false), Err(HotkeyError::Taken { by: TakenBy::Assistant }));
        assert_eq!(plan(&now, Action::Toggle, "Fn+K", false).map(|b| b.toggle), Ok("Fn+K".to_string()));
        assert!(is_fn_chord("Fn+Space") && !is_fn_chord("Fn") && !is_fn_chord("Alt+Space"));
    }

    #[test]
    fn a_recorded_fn_chord_spells_its_accelerator() {
        const SHIFT: u64 = 1 << 17;
        const CTRL: u64 = 1 << 18;
        const FN_FLAG: u64 = 1 << 23;
        assert_eq!(chord_accelerator(49, FN_FLAG).as_deref(), Some("Fn+Space"));
        assert_eq!(chord_accelerator(40, FN_FLAG | CTRL | SHIFT).as_deref(), Some("Fn+Ctrl+Shift+K"));
        assert_eq!(chord_accelerator(126, FN_FLAG), None, "arrows carry fn on their own");
        assert_eq!(chord_accelerator(36, FN_FLAG), None, "Return is not a chord key");
        assert_eq!(chord_keycode(Code::Space), Some(49));
        assert_eq!(chord_keycode(Code::ArrowUp), None);
        for spelled in ["Fn+Space", "Fn+Ctrl+Shift+K"] {
            assert_eq!(validate(spelled), Ok(()));
        }
    }

    #[test]
    fn errors_that_wait_for_a_permission_do_not_block_saving() {
        assert!(HotkeyError::InputMonitoring.waits_for_permission());
        assert!(HotkeyError::Accessibility.waits_for_permission());
        assert!(!HotkeyError::Taken { by: TakenBy::Other }.waits_for_permission());
        assert_eq!(serde_json::to_value(HotkeyError::Accessibility).unwrap(), serde_json::json!({"kind": "accessibility"}));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_old_option_space_default_moves_once_and_only_when_an_app_holds_it() {
        let raycast = |_: &str| Some("Raycast".to_string());
        let nobody = |_: &str| None;
        let mut old = Settings { assistant_hotkey: OLD_ASSISTANT_HOTKEY.into(), ..Settings::default() };
        assert_eq!(migrate_assistant_default(&mut old.clone(), nobody), None, "no app on ⌥Space: leave it");
        let note = migrate_assistant_default(&mut old, raycast).unwrap();
        assert_eq!(old.assistant_hotkey, DEFAULT_ASSISTANT_HOTKEY);
        assert_eq!(old.assistant_hotkey_settled, Some(true));
        assert!(note.contains("Raycast also uses ⌥Space"), "{note}");
        // Picking ⌥Space again afterwards sticks.
        old.assistant_hotkey = OLD_ASSISTANT_HOTKEY.into();
        assert_eq!(migrate_assistant_default(&mut old, raycast), None);
        // A shortcut the person chose is never moved.
        let mut chosen = Settings { assistant_hotkey: "Cmd+Alt+K".into(), ..Settings::default() };
        assert_eq!(migrate_assistant_default(&mut chosen, raycast), None);
        // Nor is it moved onto a shortcut another action already has.
        let mut clash = Settings { assistant_hotkey: OLD_ASSISTANT_HOTKEY.into(), toggle_hotkey: DEFAULT_ASSISTANT_HOTKEY.into(), ..Settings::default() };
        assert_eq!(migrate_assistant_default(&mut clash, raycast), None);
        assert_eq!(clash.assistant_hotkey, OLD_ASSISTANT_HOTKEY);
    }

    #[test]
    fn capture_defaults_are_dropped_once_when_taken_and_kept_otherwise() {
        let nobody = |_: &str| None;
        let mut fresh = Settings::default();
        assert_eq!(settle_capture_defaults(&mut fresh, nobody), Some(vec![]));
        assert_eq!((fresh.screenshot_hotkey.as_str(), fresh.meeting_hotkey.as_str(), fresh.voice_note_hotkey.as_str()), (DEFAULT_SCREENSHOT_HOTKEY, DEFAULT_MEETING_HOTKEY, DEFAULT_VOICE_NOTE_HOTKEY));
        assert_eq!(fresh.capture_hotkeys_settled, Some(true));
        // Someone who already gave ⌥⇧M to another action keeps it there.
        let mut taken = Settings { note_hotkey: DEFAULT_MEETING_HOTKEY.into(), ..Settings::default() };
        let zoom = |accelerator: &str| (accelerator == DEFAULT_VOICE_NOTE_HOTKEY).then(|| "Zoom".to_string());
        let lines = settle_capture_defaults(&mut taken, zoom).unwrap();
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert!(lines[0].starts_with("Record meeting has no shortcut yet") && lines[0].contains("your Quick note shortcut"), "{lines:?}");
        assert!(lines[1].contains("Zoom’s shortcut"), "{lines:?}");
        assert_eq!(taken.note_hotkey, DEFAULT_MEETING_HOTKEY);
        assert_eq!(taken.meeting_hotkey, "", "another Eavesy shortcut has it");
        assert_eq!(taken.voice_note_hotkey, "", "another app has it");
        assert_eq!(taken.screenshot_hotkey, DEFAULT_SCREENSHOT_HOTKEY);
        // Once settled, a shortcut chosen later is never touched.
        taken.meeting_hotkey = DEFAULT_MEETING_HOTKEY.into();
        assert_eq!(settle_capture_defaults(&mut taken, zoom), None);
        assert_eq!(taken.meeting_hotkey, DEFAULT_MEETING_HOTKEY);
    }
}

// A test observes the registered callback, even outside Settings. Never
// intercept unrelated keys or start dictation as a side effect of a test.
#[derive(Default)]
struct Probe {
    waiting: Option<(Action, std::time::Instant, std::sync::mpsc::Sender<()>)>,
    held: Option<(Action, std::time::Instant)>,
}

impl Probe {
    fn observe(&mut self, action: Action, pressed: bool, now: std::time::Instant) -> bool {
        if let Some((held, until)) = self.held {
            if now >= until { self.held = None; }
            else if held == action {
                if !pressed { self.held = None; }
                return true;
            }
        }
        if !pressed || !self.waiting.as_ref().is_some_and(|(target, end, _)| action == *target && now < *end) {
            return false;
        }
        let (_, _, tx) = self.waiting.take().unwrap();
        if tx.send(()).is_err() { return false; }
        self.held = Some((action, now + std::time::Duration::from_secs(3)));
        true
    }
}

static PROBE: Mutex<Probe> = Mutex::new(Probe { waiting: None, held: None });

pub fn test_event(action: Action, pressed: bool) -> bool {
    PROBE.lock().unwrap_or_else(|e| e.into_inner()).observe(action, pressed, std::time::Instant::now())
}

#[tauri::command]
pub async fn test_shortcut(window: tauri::WebviewWindow, action: String) -> Result<bool, String> {
    let action = Action::parse(&action).map_err(|_| "Unknown shortcut".to_owned())?;
    tauri::async_runtime::spawn_blocking(move || {
        let (tx, rx) = std::sync::mpsc::channel();
        let timeout = std::time::Duration::from_secs(10);
        PROBE.lock().unwrap_or_else(|e| e.into_inner()).waiting = Some((action, std::time::Instant::now() + timeout, tx));
        let start = std::time::Instant::now();
        loop {
            match rx.recv_timeout(std::time::Duration::from_millis(150)) {
                Ok(()) => return true,
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return false,
                Err(_) if start.elapsed() >= timeout || !window.is_visible().unwrap_or(false) => return false,
                Err(_) => {}
            }
        }
    }).await.map_err(|e| e.to_string())
}

#[test]
fn probe_is_bounded_and_consumes_only_the_tested_press_and_release() {
    let now = std::time::Instant::now();
    for action in Action::ALL {
        let (tx, rx) = std::sync::mpsc::channel();
        let mut probe = Probe { waiting: Some((action, now + std::time::Duration::from_secs(10), tx)), held: None };
        for other in Action::ALL {
            if action != other { assert!(!probe.observe(other, true, now)); }
        }
        assert!(!probe.observe(action, false, now));
        assert!(probe.observe(action, true, now));
        assert!(rx.try_recv().is_ok());
        assert!(probe.observe(action, true, now));
        assert!(probe.observe(action, false, now));
        assert!(!probe.observe(action, true, now));
        let (tx, _rx) = std::sync::mpsc::channel();
        probe.waiting = Some((action, now, tx));
        assert!(!probe.observe(action, true, now));
    }
}


type Rules = std::collections::BTreeMap<String, String>;
pub type Profiles = std::collections::BTreeMap<String, Rules>;

// An absent action inherits the global binding. Empty releases it to the app.
// Clear all overridden keys before assigning so swaps are order independent.
fn profile(base: &Bindings, rules: &Rules) -> Result<Bindings, String> {
    let mut result = base.clone();
    for key in rules.keys() {
        result.set(Action::parse(key).map_err(|e| e.to_string())?, String::new());
    }
    for (key, value) in rules {
        let action = Action::parse(key).map_err(|e| e.to_string())?;
        result = plan(&result, action, value, false).map_err(|e| e.describe(action, value))?;
    }
    Ok(result)
}

#[tauri::command(async)]
pub fn save_app_shortcut(app: AppHandle, name: String, action: String, accelerator: Option<String>) -> Result<Profiles, String> {
    if !cfg!(target_os = "macos") { return Err("App shortcuts require macOS.".into()); }
    let _lock = registry();
    let settings = settings::load(&app);
    let mut profiles = settings.app_shortcuts.clone();
    let name = name.trim().to_owned();
    if name.is_empty() || name.len() > 180 { return Err("Enter the app name as shown in the menu bar.".into()); }
    let action = Action::parse(&action).map_err(|e| e.to_string())?;
    let name = profiles.keys().find(|n| n.eq_ignore_ascii_case(&name)).cloned().unwrap_or(name);
    let rules = profiles.entry(name.clone()).or_default();
    if let Some(value) = accelerator {
        rules.insert(action.key().into(), value);
        profile(&Bindings::of(&settings), rules)?;
    } else {
        rules.remove(action.key());
        if rules.is_empty() { profiles.remove(&name); }
    }
    let updated = settings::update(&app, |s| s.app_shortcuts = profiles.clone())?;
    #[cfg(target_os = "macos")]
    refresh_profiles(&updated);
    #[cfg(not(target_os = "macos"))]
    let _ = updated;
    Ok(profiles)
}

#[cfg(target_os = "macos")]
static PROFILES: Mutex<Option<(Bindings, Profiles)>> = Mutex::new(None);

#[cfg(target_os = "macos")]
fn refresh_profiles(settings: &Settings) {
    *PROFILES.lock().unwrap_or_else(|e| e.into_inner()) = Some((Bindings::of(settings), settings.app_shortcuts.clone()));
    request_profile_refresh();
}

#[cfg(target_os = "macos")]
pub fn request_profile_refresh() {
    if let Some(tx) = PROFILE_REFRESH.get() { let _ = tx.try_send(()); }
}

#[cfg(target_os = "macos")]
static PROFILE_REFRESH: std::sync::OnceLock<std::sync::mpsc::SyncSender<()>> = std::sync::OnceLock::new();

#[cfg(target_os = "macos")]
static ACTIVE: Mutex<Option<Bindings>> = Mutex::new(None);

#[cfg(any(target_os = "macos", test))]
fn acquired(bindings: &Bindings, failures: &[(Action, String, HotkeyError)]) -> Bindings {
    let mut result = bindings.clone();
    for (action, _, _) in failures { result.set(*action, String::new()); }
    result
}

#[test]
fn failed_keys_are_not_counted_as_registered() {
    let base = Bindings::of(&Settings::default());
    let missing = acquired(&base, &[(Action::Clipboard, base.clipboard.clone(), HotkeyError::Taken { by: TakenBy::Other })]);
    assert_eq!(missing.clipboard, "");
    assert_eq!(missing.toggle, base.toggle);
    assert_ne!(missing, base);
    assert_eq!(acquired(&base, &[]), base);
}

#[cfg(target_os = "macos")]
fn remember_active(bindings: &Bindings, failures: &[(Action, String, HotkeyError)]) {
    // Track only keys actually acquired, so a failed action retries on the
    // next activation and we never unregister another feature's shortcut.
    *ACTIVE.lock().unwrap_or_else(|e| e.into_inner()) = Some(acquired(bindings, failures));
}

#[cfg(target_os = "macos")]
#[allow(deprecated, unexpected_cfgs)]
pub fn watch_apps(app: &AppHandle) {
    use tauri_nspanel::{cocoa::{base::{id, nil}, foundation::NSString}, objc::{class, msg_send, sel, sel_impl}};
    // Never hold the registration lock on the workspace notification thread.
    // Registering global shortcuts can itself require the main thread.
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let _ = PROFILE_REFRESH.set(tx.clone());
    let _ = tx.try_send(());
    crate::app_menu::note_activated(std::ptr::null_mut());
    let block = block2::RcBlock::new(move |notification: *mut objc2::runtime::AnyObject| {
        let notification = notification as id;
        unsafe {
            let info: id = msg_send![notification, userInfo];
            let key = NSString::alloc(nil).init_str("NSWorkspaceApplicationKey");
            let application: id = msg_send![info, objectForKey: key];
            let _: () = msg_send![key, release];
            if application != nil { crate::app_menu::note_activated(application.cast()); }
        }
        let _ = tx.try_send(());
    });
    unsafe {
        let workspace: id = msg_send![class!(NSWorkspace), sharedWorkspace];
        let center: id = msg_send![workspace, notificationCenter];
        let event = NSString::alloc(nil).init_str("NSWorkspaceDidActivateApplicationNotification");
        let _: id = msg_send![center, addObserverForName:event object:nil queue:nil usingBlock:(&*block as *const _ as id)];
        let _: () = msg_send![event, release];
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        let mut waiting_for_capture = false;
        loop {
            if waiting_for_capture {
                // Poll only while a long hold is blocking a pending change.
                // No release event is needed when the recording stops another way.
                if let Err(std::sync::mpsc::RecvTimeoutError::Disconnected) = rx.recv_timeout(std::time::Duration::from_secs(1)) { break; }
                if crate::dictate::holding_shortcut() && crate::dictate::capture_busy(&handle) { continue; }
                waiting_for_capture = false;
            } else if rx.recv().is_err() { break; }
            let waiting = std::time::Instant::now();
            while crate::dictate::holding_shortcut() && waiting.elapsed().as_secs() < 5 {
                std::thread::sleep(std::time::Duration::from_millis(40));
            }
            // The key-up requests a fresh check for a genuine long hold.
            // After a missed release, recover once capture has ended.
            if crate::dictate::holding_shortcut() {
                if crate::dictate::capture_busy(&handle) { waiting_for_capture = true; continue; }
                crate::dictate::reset_key();
            }
            let suspended = registry();
            if *suspended { continue; }
            let Some((base, profiles)) = PROFILES.lock().unwrap_or_else(|e| e.into_inner()).clone() else { continue };
            let name = objc2::rc::autoreleasepool(|_| crate::app_menu::frontmost().and_then(|(_, name)| name));
            let rules = profiles.iter().find(|(app, _)| name.as_ref().is_some_and(|n| n.eq_ignore_ascii_case(app)));
            let next = rules.and_then(|(_, rules)| profile(&base, rules).ok()).unwrap_or(base);
            let Some(previous) = ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).clone() else { continue };
            if previous == next { continue; }
            // Temporary shortcuts (e.g. Escape to cancel) belong to other
            // features. Leave those registered when foreground apps change.
            for action in Action::ALL {
                if let Ok(shortcut) = parse_accelerator(previous.get(action)) {
                    let _ = handle.global_shortcut().unregister(shortcut);
                }
            }
            crate::fn_key::unbind();
            let before = shortcut_errors();
            let failures = if rules.is_some() {
                let failed = bind_actions(&handle, &next);
                remember_active(&next, &failed);
                failed
            } else {
                register_bindings(&handle, &next)
            };
            if rules.is_none() && before == shortcut_errors() { continue; }
            if let Some(body) = startup_notice(&failures, &[]) {
                use tauri_plugin_notification::NotificationExt;
                let _ = handle.notification().builder().title("Shortcut unavailable in this app").body(body).show();
            }
        }
    });
}

#[test]
fn app_rules_release_replace_and_reject_collisions_for_every_action() {
    let base = Bindings::defaults();
    for action in Action::ALL {
        let mut rules = Rules::from([(action.key().to_string(), String::new())]);
        let released = profile(&base, &rules).unwrap();
        assert_eq!(released.get(action), "");
        rules.insert(action.key().into(), "Ctrl+Alt+Shift+9".into());
        let custom = profile(&base, &rules).unwrap();
        assert_eq!(custom.get(action), "Ctrl+Alt+Shift+9");
        for other in Action::ALL {
            if other == action { continue; }
            assert_eq!(custom.get(other), base.get(other));
            if base.get(other).is_empty() { continue; }
            rules.insert(action.key().into(), base.get(other).into());
            assert!(profile(&base, &rules).is_err());
        }
    }
}


#[test]
fn new_recovery_defaults_leave_existing_user_keys_alone() {
    let mut settings = Settings {
        capture_hotkeys_settled: Some(true),
        clipboard_hotkey: "Alt+Shift+P".into(),
        ..Settings::default()
    };
    let notes = settle_capture_defaults(&mut settings, |_| None).unwrap();
    assert_eq!(notes.len(), 1);
    assert!(settings.paste_last_hotkey.is_empty());
    assert_eq!(settings.clipboard_hotkey, "Alt+Shift+P");
    assert!(settle_capture_defaults(&mut settings, |_| None).is_none());
}
