// tauri-nspanel re-exports the legacy `cocoa`/`objc` crates: their APIs are deprecated and
// their `msg_send!` macros trip `unexpected_cfgs`. Moving to objc2 is a separate migration.
#![allow(deprecated, unexpected_cfgs)]

use serde::Serialize;
use crate::settings::{self, HudFrame, Settings};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Idle,
    Saved,
    Recording,
    /// Stopped, and the words are on their way.
    Transcribing,
    Done,
    Failed,
    /// A call started: the control offers to record it (`meeting_watch`).
    /// `started_at_ms` is when its countdown ends, or none when it only asks.
    Prompt,
}

/// A dictation that started as an answer to a Claude Code card: `{ sessionId, name }`.
pub const EVENT_ANSWERING: &str = "hud:answering";

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HudState {
    pub phase: Phase,
    pub session_id: Option<String>,
    pub mode: Option<String>,
    pub started_at_ms: Option<i64>,
    pub message: Option<String>,
    /// Where the words went when they could not be pasted ("Copied — …"),
    /// shown apart from `message`, which is then the words themselves.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

impl HudState {
    pub fn idle() -> Self { Self { phase: Phase::Idle, session_id: None, mode: None, started_at_ms: None, message: None, notice: None } }

    /// Recording with a session: the engine is running and the mic is live.
    pub fn is_live(&self) -> bool {
        self.phase == Phase::Recording && self.session_id.is_some()
    }
}
/// `HudState::mode` while a meeting (both sides of a call) records.
pub const MEETING_MODE: &str = "meeting";

/// The session whose control the user hid while it records (a meeting, while
/// sharing the screen). It stays hidden through saving, and comes back when
/// they ask for it or something goes wrong.
static TUCKED: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

fn tucked(state: &HudState) -> bool {
    let tucked = TUCKED.lock().unwrap_or_else(|error| error.into_inner());
    tucked.is_some() && *tucked == state.session_id
}

/// Whether the control stays put away in `state`: only the session that was
/// hidden, and never a failure, which has to be seen.
fn keeps_tuck(tucked: Option<&str>, state: &HudState) -> bool {
    tucked.is_some() && tucked == state.session_id.as_deref() && !matches!(state.phase, Phase::Failed | Phase::Idle | Phase::Prompt)
}

/// The screen recording that is paused, and since when. The control shows it
/// with the timer stopped; see [`set_paused`].
static PAUSED: std::sync::Mutex<Option<(String, i64)>> = std::sync::Mutex::new(None);

/// Since when `state`'s recording has been paused, if it is.
fn paused_at(paused: Option<&(String, i64)>, state: &HudState) -> Option<i64> {
    let (session_id, at_ms) = paused?;
    (state.phase == Phase::Recording && state.session_id.as_deref() == Some(session_id)).then_some(*at_ms)
}

/// The recording's timer start once a pause from `paused_at_ms` to `now_ms`
/// is left out of it.
fn started_after_pause(started_at_ms: Option<i64>, paused_at_ms: i64, now_ms: i64) -> Option<i64> {
    started_at_ms.map(|started| started + (now_ms - paused_at_ms).max(0))
}

/// Shows `session_id`'s recording as paused, or as running again. On resume
/// the timer's start moves on by the length of the pause, so it carries on
/// from where it stopped. False when that recording is not the one on screen.
pub fn set_paused(app: &AppHandle, session_id: &str, paused: bool, now_ms: i64) -> bool {
    // Read, changed and put back in one step with the paused slot, so no
    // other state can go out carrying half of a pause.
    let mut unchanged = false;
    let set = set_state_from(app, |now| {
        if now.phase != Phase::Recording || now.session_id.as_deref() != Some(session_id) {
            return None;
        }
        let mut next = now.clone();
        let mut slot = PAUSED.lock().unwrap_or_else(|error| error.into_inner());
        let was = slot.as_ref().filter(|(id, _)| id == session_id).map(|(_, at_ms)| *at_ms);
        match (paused, was) {
            (true, None) => *slot = Some((session_id.to_string(), now_ms)),
            (false, Some(at_ms)) => {
                *slot = None;
                next.started_at_ms = started_after_pause(next.started_at_ms, at_ms, now_ms);
            }
            _ => {
                unchanged = true;
                return None;
            }
        }
        Some(next)
    });
    set || unchanged
}

static TRANSITION: std::sync::Mutex<()> = std::sync::Mutex::new(());
/// What the control shows. Written in exactly one place, [`set_state_if`],
/// under [`TRANSITION`]: that is what lets a check-then-set there be atomic.
static CURRENT: std::sync::Mutex<Option<HudState>> = std::sync::Mutex::new(None);
pub fn current() -> HudState {
    CURRENT.lock().unwrap_or_else(|error| error.into_inner()).clone().unwrap_or_else(HudState::idle)
}

pub fn set_state(app: &AppHandle, state: HudState) {
    set_state_if(app, state, |_| true);
}

/// Moves `session_id` on to `state`, but only while it is still the session
/// on screen and in one of the phases `from` (say, still Transcribing), so a
/// late result never reopens a capture the user dismissed or has moved past.
/// Returns whether it did.
pub fn advance_from(app: &AppHandle, session_id: &str, from: &[Phase], state: HudState) -> bool {
    set_state_if(app, state, |now| now.session_id.as_deref() == Some(session_id) && from.contains(&now.phase))
}

/// [`set_state`], only when `allowed` says yes to the state on screen now.
/// The check and the change happen in one step: no other state can come in
/// between. `allowed` gets the current state; it must not call [`current`].
pub fn set_state_if(app: &AppHandle, state: HudState, allowed: impl FnOnce(&HudState) -> bool) -> bool {
    set_state_from(app, |now| allowed(now).then_some(state))
}

/// Moves on to the state `next` makes of the one on screen now, or stays put
/// when it returns None. `next` runs inside the transition; it must not call
/// [`current`].
fn set_state_from(app: &AppHandle, next: impl FnOnce(&HudState) -> Option<HudState>) -> bool {
    // Stop, completion and dismissal can arrive on different threads. Keep
    // their renderer events in the same order as CURRENT, which sizes the
    // native window. Otherwise a result can render inside an idle-sized pill.
    let _transition = TRANSITION.lock().unwrap_or_else(|error| error.into_inner());
    let Some(state) = next(&current()) else {
        return false;
    };
    let previous = CURRENT.lock().unwrap_or_else(|error| error.into_inner()).replace(state.clone());
    {
        let mut tucked = TUCKED.lock().unwrap_or_else(|error| error.into_inner());
        if !keeps_tuck(tucked.as_deref(), &state) {
            *tucked = None;
        }
    }
    {
        // A pause ends with its recording: stopped, failed or replaced.
        let mut paused = PAUSED.lock().unwrap_or_else(|error| error.into_inner());
        if paused_at(paused.as_ref(), &state).is_none() {
            *paused = None;
        }
    }
    {
        // An open drawer belongs to the dictation it was opened on. It may be
        // opened while the words are still being heard or written down (the
        // live editor), so it survives Recording and Transcribing for that
        // session; any other session, or a dismissed/saved/failed control,
        // closes it, so it can't reopen by itself later.
        let mut peek = PEEK.lock().unwrap_or_else(|error| error.into_inner());
        let keeps_peek = matches!(state.phase, Phase::Recording | Phase::Transcribing | Phase::Done);
        if !keeps_peek || (peek.is_some() && *peek != state.session_id) {
            *peek = None;
        }
        // The dictation options belong to the recording they were opened on.
        if state.phase != Phase::Recording {
            OPTIONS.store(false, std::sync::atomic::Ordering::SeqCst);
        }
        // The idle capture menu belongs to Idle only.
        if state.phase != Phase::Idle {
            CAPTURE_MENU.store(false, std::sync::atomic::Ordering::SeqCst);
        }
    }
    // The sound and the red tray glyph mean the mic is live, not that a key
    // was pressed: a recording still starting has no session yet.
    let was_live = previous.is_some_and(|previous| previous.is_live());
    if let Some(cue) = crate::sounds::cue_for(was_live, state.is_live(), state.phase == Phase::Failed) {
        crate::sounds::play(app, cue);
    }
    crate::tray::set_recording(app, state.is_live());
    let _ = app.emit_to("main", "capture:state", state.clone());
    let _ = app.emit_to("spotlight", "capture:state", state.clone());
    if app.get_webview_window("hud").is_none() {
        return true;
    }

    // Size the window first, then tell the renderer. The other way round, a
    // result card is laid out inside the resting pill until the main thread
    // gets to the resize, which can take a while when Stop is handing focus
    // back: cramped, with Close cut off. Main-thread tasks run in order, so
    // the renderer still sees the states in the order they were set.
    let handle = app.clone();
    let emitted = state.clone();
    let dispatched = app.run_on_main_thread(move || {
        // The latest phase, like the sizing below: a queued idle must not
        // hand the keyboard away from a recording that has started since.
        if !matches!(current().phase, Phase::Recording | Phase::Transcribing | Phase::Done) {
            release_editor_on_main(&handle);
        }
        // Sized for the state this task draws, not the newest: when two are
        // queued, each is drawn in its own size, and the last one wins.
        show_on_main_for(&handle, &emitted);
        fit_for_on_main(&handle, &emitted);
        let _ = handle.emit_to("hud", "hud:state", shown(&handle, &emitted));
    });
    if let Err(error) = dispatched {
        // No main thread to size the window: the renderer still has to move on.
        tracing::warn!("capture control: could not reach the main thread: {error}");
        let _ = app.emit_to("hud", "hud:state", shown(app, &state));
    }
    true
}

/// The renderer has painted the new phase. The native shadow follows the
/// pill's opaque pixels, so it is recomputed now, not at resize time when the
/// old content was still on screen (that left a dark ring of the last shape).
pub fn repainted_on_main(app: &AppHandle) {
    imp::refresh_shadow(app);
}

/// A recording is stopping: leave the red state at once, with the stop sound,
/// and say the words are on their way. What happens next replaces it.
pub fn show_stopping(app: &AppHandle, session_id: &str) {
    let now = current();
    if now.phase != Phase::Recording || now.session_id.as_deref().is_some_and(|id| id != session_id) {
        return;
    }
    release_editor(app);
    set_state(app, HudState {
        phase: Phase::Transcribing,
        session_id: Some(session_id.to_string()),
        mode: now.mode,
        started_at_ms: None,
        message: None,
        notice: None,
    });
    // Every stop ends in Saved, Done or Failed. Should one ever not, the
    // control must not stay stuck saying it is writing.
    let app = app.clone();
    let session_id = session_id.to_string();
    std::thread::spawn(move || {
        std::thread::sleep(STOPPING_TIMEOUT);
        let idle = HudState { session_id: Some(session_id.clone()), ..HudState::idle() };
        advance_from(&app, &session_id, &[Phase::Transcribing], idle);
    });
}

/// Longer than any stop takes to seal its files and paste. A duplicate stop
/// stands down for the same time (`audio::JUST_STOPPED_FOR`).
pub(crate) const STOPPING_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// The control at rest with nothing to say: the note pill. A click on it
/// starts a note, a drop saves one, and its dots open the bar below, which
/// folds back when the pointer has gone.
/// Keep in step with `MINI_SIZE` in launcher-ui/src/hud.tsx.
const MINI_SIZE: (f64, f64) = (360.0, 36.0);
/// The compact pill the tiny one opens into: Open Eavesy, Talk, Meeting, Screenshot, Video, Clipboard and close.
const DEFAULT_SIZE: (f64, f64) = (300.0, 36.0);
/// The command bar the tiny pill opens into: Home, + Capture/Attach menu, unified Omni-Bar
/// (Ask AI / Quick Note / Search / Mic / Drop), live Sessions overview pill, Screenshots, Clipboard and close.
const COMMAND_BAR_SIZE: (f64, f64) = (548.0, 46.0);
/// The resting bar with the quick-capture menu open above (or below) it.
/// Keep in step with `CAPTURE_MENU_HEIGHT` in launcher-ui/src/hud.tsx.
const CAPTURE_MENU_HEIGHT: f64 = 246.0;

/// A meeting's box until it is dragged to another size.
fn meeting_default(compact: bool) -> (f64, f64) {
    // A meeting opens under the pill's row, like every capture, whatever the bar at rest is.
    let _ = compact;
    MEETING
}

pub(crate) fn resting_size(compact: bool) -> (f64, f64) {
    if compact { DEFAULT_SIZE } else { COMMAND_BAR_SIZE }
}
/// Recording and writing it down: controls above a scrollable transcript.
const WIDE: (f64, f64) = (400.0, 142.0);
/// A meeting recording: the controls above everything said so far, to scroll back through.
const MEETING: (f64, f64) = (400.0, 380.0);
/// How small and how large a meeting's box can be dragged. At its narrowest
/// the controls above it still fit.
const MEETING_MIN: (f64, f64) = (320.0, 200.0);
const MEETING_MAX: (f64, f64) = (900.0, 1200.0);

/// A meeting with its transcript open: the box that can be dragged to a size.
/// Until then a meeting records in the pill, like a Talk.
fn is_meeting(state: &HudState) -> bool {
    records_meeting(state) && meeting_open()
}

fn records_meeting(state: &HudState) -> bool {
    state.phase == Phase::Recording && state.mode.as_deref() == Some(MEETING_MODE)
}

/// Whether the meeting being recorded has its transcript open under the pill.
/// Shut for every new meeting: it records quietly until you ask to read along.
static MEETING_OPEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn meeting_open() -> bool {
    // The sizes under test are an open meeting's; folded is the pill's.
    cfg!(test) || MEETING_OPEN.load(std::sync::atomic::Ordering::SeqCst)
}

/// Opens a meeting's transcript under its pill, or folds it away, and resizes
/// the window; returns whether it is open.
pub fn set_meeting_open(app: &AppHandle, open: bool) -> bool {
    use std::sync::atomic::Ordering::SeqCst;
    let handle = app.clone();
    let (done, fitted) = std::sync::mpsc::channel::<bool>();
    let dispatched = app.run_on_main_thread(move || {
        let opened = {
            let _transition = TRANSITION.lock().unwrap_or_else(|error| error.into_inner());
            let opened = open && records_meeting(&current());
            MEETING_OPEN.store(opened, SeqCst);
            opened
        };
        fit_on_main(&handle);
        let _ = done.send(opened);
    });
    dispatched.is_ok() && fitted.recv_timeout(std::time::Duration::from_millis(500)).unwrap_or(false)
}

/// A failure this short is read on the pill; a longer one gets the room to be read.
/// Keep in step with `FAILED_LINE` in launcher-ui/src/hud.tsx.
const FAILED_LINE: usize = 44;

fn fails_in_a_line(state: &HudState) -> bool {
    state.message.as_deref().map_or(0, |text| text.trim().chars().count()) <= FAILED_LINE
}

/// A meeting's box at the size `wanted` (the one the user dragged it to, or
/// the usual one), within its limits and the screen it is on (`area`).
fn meeting_size(wanted: Option<(f64, f64)>, area: Option<(f64, f64)>) -> (f64, f64) {
    let (width, height) = wanted.filter(|(width, height)| width.is_finite() && height.is_finite()).unwrap_or(MEETING);
    let (max_width, max_height) = match area {
        Some((width, height)) => (MEETING_MAX.0.min(width).max(MEETING_MIN.0), MEETING_MAX.1.min(height).max(MEETING_MIN.1)),
        None => MEETING_MAX,
    };
    (width.clamp(MEETING_MIN.0, max_width).round(), height.clamp(MEETING_MIN.1, max_height).round())
}
/// Recording with the live words turned off: the light, the time, the voice
/// bars, how the words are written, Cancel and Stop. The fixed parts take about
/// 205pt; the rest is the write chip's, which shortens its own name with an
/// ellipsis before anything else in the row gives way.
const BAR: (f64, f64) = MINI_SIZE;
/// The controls with the dictation options open under them: the six ways the
/// words are written, "Attach transcript" (always shown, live only for an AI
/// prompt), then "Type as I talk". They take the live words' place. Keep in
/// step with `OPTIONS_HEIGHT` in launcher-ui/src/hud.tsx.
const OPTIONS_HEIGHT: f64 = 292.0;

/// Recording or writing it down, with `lines` of live words under the controls.
fn live_size(lines: u8) -> (f64, f64) {
    if lines == 0 { BAR } else { (WIDE.0, WIDE.1 - 80.0 + 20.0 * f64::from(lines)) }
}
/// The transcript drawer, opened by hovering a finished dictation: recording's
/// width, so the words stay where they were read, with the tone row under them.
const RESULT: (f64, f64) = (400.0, 176.0);
/// A finished dictation at rest: the pill with what happened to the words
/// ("Pasted · 16 words", "Copied", "Not pasted" and Allow).
const RECEIPT: (f64, f64) = MINI_SIZE;
/// A screen recording: one row, with the timer, Highlight, cancel and Stop.
const VIDEO_LIVE: (f64, f64) = (400.0, 36.0);
/// A saved screen recording: how long it is, whether it is ready, Open and Copy.
const VIDEO_DONE: (f64, f64) = (380.0, 36.0);
/// A screenshot just taken, with its thumbnail.
const SHOT: (f64, f64) = (360.0, 172.0);

/// The control's size in each phase, and with a finished dictation's drawer
/// open (`peek`). The window takes it in one step when either changes and
/// never measures its content.
#[cfg(test)]
pub fn size_for(state: &HudState, lines: u8, peek: bool, options: bool) -> (f64, f64) {
    size_for_mode(state, lines, peek, options, true, false)
}

/// Full sizing including compact vs expanded command bar and the idle capture menu.
///
/// Only the bar opened at rest is a command bar. A capture happens in the pill
/// the control rests as: the same width from rest through recording, writing
/// and the receipt, so nothing jumps sideways when Talk starts or ends. Only
/// what opens under its row (live words, a result, a meeting) makes it larger.
pub fn size_for_mode(state: &HudState, lines: u8, peek: bool, options: bool, compact: bool, capture_menu: bool) -> (f64, f64) {
    let rest = if state.phase == Phase::Idle { resting_size(compact) } else { MINI_SIZE };
    pill_size(state, lines, peek, options, rest, capture_menu)
}

fn pill_size(state: &HudState, lines: u8, peek: bool, options: bool, rest: (f64, f64), capture_menu: bool) -> (f64, f64) {
    let video = state.mode.as_deref() == Some("video");
    // Talking to Eavesy always shows your words as you say them, and its answer after.
    let eavesy = state.mode.as_deref() == Some(crate::assistant::voice::MODE);
    match state.phase {
        // Saved with a notice says why nothing was typed ("Saved. Sign in to
        // have it typed for you"): room for it, like Failed.
        Phase::Saved if state.notice.is_some() => WIDE,
        Phase::Idle if capture_menu => (rest.0.max(320.0), CAPTURE_MENU_HEIGHT),
        Phase::Idle | Phase::Saved => rest,
        Phase::Recording if video => VIDEO_LIVE,
        Phase::Transcribing if video => rest,
        Phase::Recording if state.mode.as_deref() == Some(MEETING_MODE) => if meeting_open() { MEETING } else { BAR },
        Phase::Recording | Phase::Transcribing if eavesy => live_size(lines.max(1)),
        Phase::Recording if options && state.mode.as_deref() == Some("audio") => (live_size(lines).0, OPTIONS_HEIGHT),
        Phase::Recording | Phase::Transcribing => live_size(lines),
        Phase::Failed if fails_in_a_line(state) => rest,
        Phase::Failed | Phase::Prompt => WIDE,
        Phase::Done => match state.mode.as_deref() {
            Some("image") => SHOT,
            _ if eavesy => RESULT,
            Some("video") => VIDEO_DONE,
            _ if state.message.as_deref().is_some_and(|text| !text.trim().is_empty()) => if peek { RESULT } else { RECEIPT },
            _ if state.notice.is_some() => WIDE,
            _ => rest,
        },
    }
}

/// Where a frame `from` goes when it becomes `size`: same centre, and its top
/// edge kept, or its bottom edge when it sits in the lower half of the screen.
fn refit(from: (f64, f64, f64, f64), size: (f64, f64), keep_bottom: bool) -> (f64, f64, f64, f64) {
    let (x, y, width, height) = from;
    let left = x + (width - size.0) / 2.0;
    let top = if keep_bottom { y + height - size.1 } else { y };
    (left.round(), top.round(), size.0, size.1)
}

/// The resting bar this frame stands for: what is saved and restored, so a
/// wide or screenshot size never outlives its phase.
fn resting_for(frame: (f64, f64, f64, f64), keep_bottom: bool, rest: (f64, f64)) -> HudFrame {
    let (x, y, width, height) = refit(frame, rest, keep_bottom);
    HudFrame { x, y, width, height }
}

#[cfg(test)]
fn resting(frame: (f64, f64, f64, f64), keep_bottom: bool) -> HudFrame {
    resting_for(frame, keep_bottom, DEFAULT_SIZE)
}

/// `refit` for Cocoa's bottom-left origin: keeping the top edge there means
/// keeping `y + height`, and keeping the bottom edge means keeping `y`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn refit_cocoa(from: (f64, f64, f64, f64), size: (f64, f64), keep_bottom: bool) -> (f64, f64, f64, f64) {
    let (x, y, width, height) = from;
    let left = x + (width - size.0) / 2.0;
    let bottom = if keep_bottom { y } else { y + height - size.1 };
    (left.round(), bottom.round(), size.0, size.1)
}

fn frame_of(window: &tauri::WebviewWindow) -> Option<(f64, f64, f64, f64)> {
    crate::frame::Framed::frame(window)
}

type Frame = (f64, f64, f64, f64);

fn near(a: Frame, b: Frame) -> bool {
    (a.0 - b.0).abs() < 1.0 && (a.1 - b.1).abs() < 1.0 && (a.2 - b.2).abs() < 1.0 && (a.3 - b.3).abs() < 1.0
}

/// The control's resting pill, which it grows from and shrinks back to, and
/// the frame Eavesy last gave the window (both in one coordinate space).
#[derive(Clone, Copy, Debug, PartialEq)]
struct Placement {
    anchor: Frame,
    set: Frame,
}

/// Where the window goes to become `size`, and the resting anchor it went
/// from. While the window is still where Eavesy last put it, that is the
/// anchor kept from before: a grow pushed in from a screen edge then shrinks
/// back to exactly where the user left the pill. Once anything else moved it
/// (a drag, a restore), its own frame is the new anchor.
fn anchored_for(current: Frame, last: Option<Placement>, size: (f64, f64), rest: (f64, f64), keep_bottom: bool, refit: fn(Frame, (f64, f64), bool) -> Frame) -> (Frame, Frame) {
    let anchor = match last {
        Some(placement) if near(placement.set, current) => placement.anchor,
        _ => refit(current, rest, keep_bottom),
    };
    (refit(anchor, size, keep_bottom), anchor)
}

#[cfg(test)]
fn anchored(current: Frame, last: Option<Placement>, size: (f64, f64), keep_bottom: bool, refit: fn(Frame, (f64, f64), bool) -> Frame) -> (Frame, Frame) {
    anchored_for(current, last, size, DEFAULT_SIZE, keep_bottom, refit)
}

/// The window frame (logical, as `frame_of` reads it) Eavesy set last. A
/// move or resize event that leaves the window there was Eavesy's own, and
/// is not saved as where the user wants the pill.
static PLACED: std::sync::Mutex<Option<Frame>> = std::sync::Mutex::new(None);

fn note_placed(window: &tauri::WebviewWindow) {
    *PLACED.lock().unwrap_or_else(|error| error.into_inner()) = frame_of(window);
}

/// Gives the control the size of the phase it is in.
pub fn fit_on_main(app: &AppHandle) {
    fit_for_on_main(app, &current());
}

/// Gives the control the size of `state`.
fn fit_for_on_main(app: &AppHandle, state: &HudState) {
    // Before anything can return early: the next meeting starts folded even
    // if this fit had no window to size.
    if !records_meeting(state) {
        MEETING_OPEN.store(false, std::sync::atomic::Ordering::SeqCst);
    }
    let Some(window) = app.get_webview_window("hud") else { return };
    let Some(from) = frame_of(&window) else { return };
    let prefs = prefs(app);
    let meeting = is_meeting(state);
    let size = if meeting {
        let fitted = MEETING_FITTED.load(std::sync::atomic::Ordering::SeqCst);
        meeting_size(meeting_wanted(fitted, (from.2, from.3), prefs.meeting.map(|size| (size.width, size.height))).or(Some(meeting_default(prefs.compact))), screen_of(app, from))
    } else if rests_small(state, expanded(), capture_menu_open()) {
        MINI_SIZE
    } else {
        size_for_mode(state, prefs.lines, peeking(state) || opens_by_itself(state, prefs.preview), options_open(), prefs.compact, capture_menu_open())
    };
    MEETING_FITTED.store(meeting, std::sync::atomic::Ordering::SeqCst);
    // Only a meeting's box can be dragged by its edges.
    imp::set_user_resizable(&window, meeting.then_some((MEETING_MIN, MEETING_MAX)));
    // The NSPanel is resized through Cocoa below. Keep the embedded webview's
    // viewport in step too, including when the outer frame already matches.
    // Otherwise the toolbar can still render inside the resting pill's width.
    let webview: &tauri::Webview = window.as_ref();
    let _ = webview.set_size(tauri::LogicalSize::new(size.0, size.1));
    let low = crate::placement::in_lower_half(app, from.0 + from.2 / 2.0, from.1, from.3);
    emit_low(app, low);
    if (from.2 - size.0).abs() < 1.0 && (from.3 - size.1).abs() < 1.0 {
        return;
    }
    imp::resize(&window, size, resting_size(prefs.compact), low);
    note_placed(&window);
}

/// The size a meeting's box should take. One already on screen (`fitted`,
/// and no smaller than a box gets: a pill shown again is not one) keeps the
/// size it has, which the user may be dragging right now. Otherwise it opens
/// at the size they left it at. Fits and the grip's resizes all run on the
/// main thread, so none comes between this reading and the resize.
fn meeting_wanted(fitted: bool, window: (f64, f64), saved: Option<(f64, f64)>) -> Option<(f64, f64)> {
    if fitted && window.0 >= MEETING_MIN.0 && window.1 >= MEETING_MIN.1 { Some(window) } else { saved }
}

/// The window was last sized as a meeting's box.
static MEETING_FITTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The size of the screen's usable area under `frame`.
fn screen_of(app: &AppHandle, frame: Frame) -> Option<(f64, f64)> {
    crate::placement::work_area_at(app, frame.0 + frame.2 / 2.0, frame.1 + frame.3 / 2.0).map(|(_, _, width, height)| (width, height))
}

/// The grip in the corner of a meeting's box was dragged: the box becomes
/// `width` by `height`, and its top left stays where it is.
pub fn resize_meeting_on_main(app: &AppHandle, width: f64, height: f64) {
    if !width.is_finite() || !height.is_finite() || !is_meeting(&current()) {
        return;
    }
    let Some(window) = app.get_webview_window("hud") else { return };
    let Some(from) = frame_of(&window) else { return };
    let size = meeting_size(Some((width, height)), screen_of(app, from));
    if (from.2 - size.0).abs() < 1.0 && (from.3 - size.1).abs() < 1.0 {
        return;
    }
    let webview: &tauri::Webview = window.as_ref();
    let _ = webview.set_size(tauri::LogicalSize::new(size.0, size.1));
    // Not noted as placed: this is the user's size, and `save_frame` keeps it.
    imp::resize_from_top_left(&window, size);
}

/// The dictation options are open under the recording controls.
static OPTIONS: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn options_open() -> bool {
    OPTIONS.load(std::sync::atomic::Ordering::SeqCst)
}

/// Counts requests to open or close the options. A main-thread task acts
/// only while its request is still the latest, so one that timed out, or
/// that a newer request overtook, can't change the flag behind its back.
static OPTIONS_REQUEST: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Opens or closes the dictation options under the recording controls, and
/// gives the control their size. Returns whether they are open and the
/// window has room for them: false when the recording ended first, or the
/// window could not be reached in time.
pub fn set_options(app: &AppHandle, open: bool) -> bool {
    use std::sync::atomic::Ordering::SeqCst;
    let request = OPTIONS_REQUEST.fetch_add(1, SeqCst) + 1;
    let handle = app.clone();
    let (done, fitted) = std::sync::mpsc::channel::<bool>();
    // The flag and the window change together, on the thread that sizes the
    // window and in line with `set_state_if`, so a recording that ends
    // meanwhile can't leave one saying open and the other closed.
    let dispatched = app.run_on_main_thread(move || {
        let opened = {
            let _transition = TRANSITION.lock().unwrap_or_else(|error| error.into_inner());
            if OPTIONS_REQUEST.load(SeqCst) != request {
                // Given up on, or overtaken: the newer request has the say.
                let _ = done.send(false);
                return;
            }
            let opened = open && current().phase == Phase::Recording;
            OPTIONS.store(opened, SeqCst);
            opened
        };
        fit_on_main(&handle);
        let _ = done.send(opened);
    });
    let opened = dispatched.is_ok() && fitted.recv_timeout(std::time::Duration::from_millis(500)).unwrap_or(false);
    if !opened && open {
        // Too late to trust. Giving the request up stops the task above if it
        // has not run; if it ran just now, this one closes what it opened,
        // unless a newer request has taken over since.
        let abandoned = OPTIONS_REQUEST.fetch_add(1, SeqCst) + 1;
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            {
                let _transition = TRANSITION.lock().unwrap_or_else(|error| error.into_inner());
                if OPTIONS_REQUEST.load(SeqCst) != abandoned {
                    return;
                }
                OPTIONS.store(false, SeqCst);
            }
            fit_on_main(&handle);
        });
    }
    opened
}

/// The idle capture menu is open above (or below) the resting bar.
static CAPTURE_MENU: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn capture_menu_open() -> bool {
    CAPTURE_MENU.load(std::sync::atomic::Ordering::SeqCst)
}

static CAPTURE_MENU_REQUEST: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Opens or closes the capture menu on the resting bar and resizes the window.
pub fn set_capture_menu(app: &AppHandle, open: bool) -> bool {
    use std::sync::atomic::Ordering::SeqCst;
    let request = CAPTURE_MENU_REQUEST.fetch_add(1, SeqCst) + 1;
    let handle = app.clone();
    let (done, fitted) = std::sync::mpsc::channel::<bool>();
    let dispatched = app.run_on_main_thread(move || {
        let opened = {
            let _transition = TRANSITION.lock().unwrap_or_else(|error| error.into_inner());
            if CAPTURE_MENU_REQUEST.load(SeqCst) != request {
                let _ = done.send(false);
                return;
            }
            let opened = open && current().phase == Phase::Idle;
            CAPTURE_MENU.store(opened, SeqCst);
            opened
        };
        fit_on_main(&handle);
        let _ = done.send(opened);
    });
    let opened = dispatched.is_ok() && fitted.recv_timeout(std::time::Duration::from_millis(500)).unwrap_or(false);
    if !opened && open {
        let abandoned = CAPTURE_MENU_REQUEST.fetch_add(1, SeqCst) + 1;
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            {
                let _transition = TRANSITION.lock().unwrap_or_else(|error| error.into_inner());
                if CAPTURE_MENU_REQUEST.load(SeqCst) != abandoned {
                    return;
                }
                CAPTURE_MENU.store(false, SeqCst);
            }
            fit_on_main(&handle);
        });
    }
    opened
}

/// Closes the idle capture menu, if open, and refits.
pub fn close_idle_drawers_on_main(app: &AppHandle) {
    use std::sync::atomic::Ordering::SeqCst;
    CAPTURE_MENU_REQUEST.fetch_add(1, SeqCst);
    if CAPTURE_MENU.swap(false, SeqCst) {
        fit_on_main(app);
    }
}

/// The resting bar is open: the pointer is on it, or it has something to show.
static EXPANDED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// The open bar stays open until then whatever the pointer does: a stamp to
/// read ("Saved image"), or a drag on its way in.
static EXPANDED_HOLD: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
/// One thread at a time watches for the pointer leaving the open bar.
static EXPANDED_WATCH: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn expanded() -> bool {
    EXPANDED.load(std::sync::atomic::Ordering::SeqCst)
}

/// At rest the control is the tiny pill: idle, not opened by the pointer, and
/// with no menu open on it.
fn rests_small(state: &HudState, expanded: bool, capture_menu: bool) -> bool {
    state.phase == Phase::Idle && !expanded && !capture_menu
}

fn emit_expanded(app: &AppHandle) {
    let _ = app.emit_to("hud", "hud:rest", serde_json::json!({ "expanded": expanded() }));
}

/// How often the open bar looks for the pointer, and how many looks in a row
/// must miss it before the bar folds: about half a second, so cutting a
/// corner on the way to a button does not close it.
const EXPANDED_LOOK: std::time::Duration = std::time::Duration::from_millis(150);
const EXPANDED_MISSES: u8 = 3;
/// The longest the fold waits to hear the capsule is drawn before the window
/// shrinks to it anyway: a renderer that never answers must not leave the
/// bar's window open.
const FOLD_PAINT_LIMIT: std::time::Duration = std::time::Duration::from_millis(250);

/// Counts how often the renderer has said a shape is on screen, so a thread
/// can wait for the next time it says so.
struct Paints {
    seen: std::sync::Mutex<u64>,
    more: std::sync::Condvar,
}

impl Paints {
    const fn new() -> Self {
        Self { seen: std::sync::Mutex::new(0), more: std::sync::Condvar::new() }
    }

    fn seen(&self) -> u64 {
        *self.seen.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn mark(&self) {
        *self.seen.lock().unwrap_or_else(|error| error.into_inner()) += 1;
        self.more.notify_all();
    }

    /// Waits for a paint later than the count `since`, at most `limit`.
    /// Returns whether one came. One marked between reading `since` and
    /// calling this counts: nothing is lost in that gap.
    fn wait_after(&self, since: u64, limit: std::time::Duration) -> bool {
        let seen = self.seen.lock().unwrap_or_else(|error| error.into_inner());
        let (seen, _) = self.more.wait_timeout_while(seen, limit, |seen| *seen == since)
            .unwrap_or_else(|error| error.into_inner());
        *seen != since
    }
}

/// The resting capsule's paints, as the renderer reports them.
static REST_PAINTS: Paints = Paints::new();

/// The renderer has the resting capsule on screen: a fold waiting to shrink
/// the window around it can go on. Safe from any thread.
pub fn rest_painted() {
    REST_PAINTS.mark();
}
/// The pointer counts as on the bar this far outside it (physical pixels).
const EXPANDED_REACH: f64 = 10.0;

/// Whether a point is on a window at `origin` of `size`, or within reach of it.
fn pointer_within(at: (f64, f64), origin: (f64, f64), size: (f64, f64)) -> bool {
    at.0 >= origin.0 - EXPANDED_REACH && at.0 <= origin.0 + size.0 + EXPANDED_REACH
        && at.1 >= origin.1 - EXPANDED_REACH && at.1 <= origin.1 + size.1 + EXPANDED_REACH
}

/// A pointer or window that can't be read counts as gone, so nothing unreadable keeps the bar open.
fn pointer_on(app: &AppHandle) -> bool {
    let Some(window) = app.get_webview_window("hud") else { return false };
    let (Ok(at), Ok(origin), Ok(size)) = (app.cursor_position(), window.outer_position(), window.outer_size()) else { return false };
    pointer_within((at.x, at.y), (f64::from(origin.x), f64::from(origin.y)), (f64::from(size.width), f64::from(size.height)))
}

/// The later of two holds: asking for a shorter one never cuts a longer one short.
fn longer_hold(held: Option<std::time::Instant>, until: std::time::Instant) -> std::time::Instant {
    held.map_or(until, |was| was.max(until))
}

fn held_at(until: Option<std::time::Instant>, now: std::time::Instant) -> bool {
    until.is_some_and(|until| until > now)
}

fn held() -> bool {
    held_at(*EXPANDED_HOLD.lock().unwrap_or_else(|error| error.into_inner()), std::time::Instant::now())
}

/// The misses in a row after a look: a pointer found on the bar starts the count again.
fn misses_after(misses: u8, on: bool) -> u8 {
    if on { 0 } else { misses.saturating_add(1) }
}

/// Opens the resting bar from the tiny pill, or folds it back, and gives the
/// window its size. `hold` keeps it open that long without the pointer.
/// Returns whether the bar is open. Never call on the main thread.
pub fn set_expanded(app: &AppHandle, open: bool, hold: Option<std::time::Duration>) -> bool {
    use std::sync::atomic::Ordering::SeqCst;
    if let (true, Some(hold)) = (open, hold) {
        let mut held = EXPANDED_HOLD.lock().unwrap_or_else(|error| error.into_inner());
        *held = Some(longer_hold(*held, std::time::Instant::now() + hold));
    }
    let handle = app.clone();
    let (done, fitted) = std::sync::mpsc::channel::<()>();
    let dispatched = app.run_on_main_thread(move || {
        let opened = {
            let _transition = TRANSITION.lock().unwrap_or_else(|error| error.into_inner());
            let opened = open && current().phase == Phase::Idle;
            EXPANDED.store(opened, SeqCst);
            opened
        };
        fit_on_main(&handle);
        emit_expanded(&handle);
        // Started here, with the flag, so an open bar always has its watcher,
        // also when the caller below has stopped waiting for this to run.
        if opened && !EXPANDED_WATCH.swap(true, SeqCst) {
            let app = handle.clone();
            std::thread::spawn(move || watch_expanded(&app));
        }
        let _ = done.send(());
    });
    if dispatched.is_ok() {
        let _ = fitted.recv_timeout(std::time::Duration::from_millis(500));
    }
    // The flag is the truth. Should the main thread answer late, the
    // renderer still hears how the bar is from `hud:rest`.
    expanded()
}

/// Folds the open bar back into the tiny pill once the pointer has left it.
/// A capture keeps the bar as it is; the look starts again when it is over.
fn watch_expanded(app: &AppHandle) {
    use std::sync::atomic::Ordering::SeqCst;
    loop {
        let mut misses = 0u8;
        while expanded() {
            std::thread::sleep(EXPANDED_LOOK);
            if held() || current().phase != Phase::Idle || capture_menu_open() {
                misses = 0;
                continue;
            }
            let (tx, rx) = std::sync::mpsc::channel::<bool>();
            let handle = app.clone();
            if app.run_on_main_thread(move || { let _ = tx.send(pointer_on(&handle)); }).is_err() {
                // No main thread left to fold on: the app is going away.
                EXPANDED_WATCH.store(false, SeqCst);
                return;
            }
            // A main thread too busy to answer says nothing about the pointer.
            let Ok(on) = rx.recv_timeout(std::time::Duration::from_millis(500)) else { continue };
            misses = misses_after(misses, on);
            if misses < EXPANDED_MISSES {
                continue;
            }
            misses = 0;
            let handle = app.clone();
            // Read before the renderer is told, so its answer can't be missed.
            let painted = REST_PAINTS.seen();
            let (tx, folded) = std::sync::mpsc::channel::<bool>();
            let _ = app.run_on_main_thread(move || {
                let _transition = TRANSITION.lock().unwrap_or_else(|error| error.into_inner());
                // A menu opened, a capture began or something asked to
                // be read since the last look.
                if held() || current().phase != Phase::Idle || capture_menu_open() {
                    let _ = tx.send(false);
                    return;
                }
                EXPANDED.store(false, SeqCst);
                emit_expanded(&handle);
                let _ = tx.send(true);
            });
            // Wait for the fold itself, however busy the main thread is: the
            // capsule can't be painted before the renderer is told of it.
            // Not folded after all, or the main thread is gone and never
            // will: there is no capsule to wait for.
            if folded.recv() != Ok(true) {
                continue;
            }
            // The renderer draws the capsule first, in the bar's window, and
            // only then does the window shrink around it: the other way
            // round, the bar shows cut off in the small window for a frame.
            // It says when the capsule is drawn (`hud_painted`); the limit is
            // for a renderer that doesn't.
            if !REST_PAINTS.wait_after(painted, FOLD_PAINT_LIMIT) {
                tracing::debug!("capture control: no word of the capsule being painted, folding anyway");
            }
            // Opened again in that time: the open already sized the window,
            // and the fit reads the state as it is now, not as it was.
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                let _transition = TRANSITION.lock().unwrap_or_else(|error| error.into_inner());
                if !expanded() {
                    fit_on_main(&handle);
                }
            });
        }
        EXPANDED_WATCH.store(false, SeqCst);
        // Opened again between the last look and standing down: this thread
        // watches that one too, unless another has already taken it.
        if !expanded() || EXPANDED_WATCH.swap(true, SeqCst) {
            return;
        }
    }
}

/// Whether the HUD currently sits in the lower half of its screen.
fn is_low(app: &AppHandle) -> bool {
    if let Some(window) = app.get_webview_window("hud") {
        if let Some(frame) = frame_of(&window) {
            return crate::placement::in_lower_half(app, frame.0 + frame.2 / 2.0, frame.1, frame.3);
        }
    }
    settings::load(app).launcher_position.is_bottom()
}

fn emit_low(app: &AppHandle, low: bool) {
    let _ = app.emit_to("hud", "hud:position", serde_json::json!({ "low": low }));
}

/// The finished dictation whose transcript drawer is open under the pointer.
static PEEK: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// The state as the HUD gets it, with this side's reading of it: `receipt`
/// (what happened to a finished dictation's words), `opensItself`, and
/// `written` (the tone the words are in, when the server said). The
/// renderer draws from these instead of working them out again, so it draws
/// the drawer exactly when the window is sized for it.
pub fn shown(app: &AppHandle, state: &HudState) -> serde_json::Value {
    let mut value = match serde_json::to_value(state) {
        Ok(value) => value,
        Err(error) => {
            tracing::warn!("capture control: could not send the state: {error}");
            return serde_json::Value::Null;
        }
    };
    if let Some(object) = value.as_object_mut() {
        object.insert("receipt".into(), receipt(state).into());
        if let Some(name) = state.session_id.as_deref().and_then(crate::dictation::destination) {
            object.insert("destination".into(), name.into());
        }
        object.insert("opensItself".into(), opens_by_itself(state, prefs(app).preview).into());
        object.insert("low".into(), is_low(app).into());
        object.insert("expanded".into(), expanded().into());
        let paused = PAUSED.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(at_ms) = paused_at(paused.as_ref(), state) {
            object.insert("pausedAtMs".into(), at_ms.into());
        }
        if let Some(written) = state.session_id.as_deref().and_then(crate::dictation::written_as).and_then(|written| serde_json::to_value(written).ok()) {
            object.insert("written".into(), written);
        }
    }
    value
}

/// What a finished dictation's pill says happened to its words: pasted,
/// copied, or blocked (copied, and Accessibility is needed to paste). None
/// for anything that isn't a finished dictation with words.
fn receipt(state: &HudState) -> Option<&'static str> {
    let words = state.message.as_deref().is_some_and(|text| !text.trim().is_empty());
    if state.phase != Phase::Done || matches!(state.mode.as_deref(), Some("image" | "video" | crate::assistant::voice::MODE)) || !words {
        return None;
    }
    Some(match state.notice.as_deref() {
        None => "pasted",
        notice if notice == crate::dictation::Delivery::CopiedNoAccessibility.notice() => "blocked",
        notice if notice == crate::dictation::Delivery::DraftKept.notice() => "kept",
        Some(_) => "copied",
    })
}

/// A finished dictation opens straight into its drawer when the words are
/// shown after dictation, unless it is blocked on Accessibility: then the
/// pill keeps its Allow button. Without a recording there is nothing to edit.
fn opens_by_itself(state: &HudState, preview: bool) -> bool {
    preview && state.session_id.is_some() && matches!(receipt(state), Some("pasted" | "copied" | "kept"))
}

fn peeking(state: &HudState) -> bool {
    state.session_id.is_some() && *PEEK.lock().unwrap_or_else(|error| error.into_inner()) == state.session_id
}

/// Opens or closes the transcript drawer of a finished dictation, and gives
/// the control its size. Returns once the window has it, so the drawer never
/// renders inside the smaller pill. Never call on the main thread.
pub fn set_peek(app: &AppHandle, session_id: String, open: bool) {
    {
        let mut peek = PEEK.lock().unwrap_or_else(|error| error.into_inner());
        if open {
            *peek = Some(session_id);
        } else if peek.as_deref() == Some(session_id.as_str()) {
            *peek = None;
        }
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        fit_on_main(&handle);
        let _ = tx.send(());
    });
    let _ = rx.recv_timeout(std::time::Duration::from_millis(500));
}

/// Whether the control comes up for a recording: not when Settings keeps it
/// off screen ("Never").
pub fn shows_recordings(app: &AppHandle) -> bool {
    !prefs(app).quiet
}

/// The user closed the control with its X: it stays hidden while idle, until
/// the panel folds back into it, which brings the pill back.
pub fn hidden_by_user(app: &AppHandle) -> bool {
    prefs(app).hidden
}

/// Shown even when the user closed the pill: a capture running, and what it
/// just produced, stay on screen until the result is dismissed.
fn is_active(phase: &Phase) -> bool {
    // A meeting prompt is how you hear Eavesy is about to record: always on screen.
    matches!(phase, Phase::Recording | Phase::Transcribing | Phase::Done | Phase::Saved | Phase::Failed | Phase::Prompt)
}

#[derive(Clone, Copy)]
struct Prefs {
    frame: Option<HudFrame>,
    meeting: Option<settings::PanelSize>,
    hidden: bool,
    quiet: bool,
    lines: u8,
    preview: bool,
    compact: bool,
}

impl Prefs {
    fn of(config: &Settings) -> Self {
        Prefs { frame: config.hud_frame, meeting: config.hud_meeting_size, hidden: config.hud_hidden, quiet: config.hud_quiet, lines: config.hud_preview_lines(), preview: config.hud_result_preview(), compact: config.hud_compact() }
    }

    /// Whether the control is on screen for `state`. Hidden, it still shows
    /// a capture and what came of it; quiet, only what needs an answer or
    /// went wrong.
    fn shows(&self, state: &HudState) -> bool {
        if self.quiet {
            return speaks_up(state);
        }
        !self.hidden || is_active(&state.phase)
    }
}

/// What a pill kept off screen while recording still comes up for: a meeting
/// about to be recorded, a failure, and words that could not be pasted.
fn speaks_up(state: &HudState) -> bool {
    match state.phase {
        Phase::Prompt | Phase::Failed => true,
        Phase::Done | Phase::Saved => state.notice.is_some(),
        Phase::Idle | Phase::Recording | Phase::Transcribing => false,
    }
}
static PREFS: std::sync::Mutex<Option<Prefs>> = std::sync::Mutex::new(None);

fn prefs(app: &AppHandle) -> Prefs {
    let mut guard = PREFS.lock().unwrap_or_else(|error| error.into_inner());
    *guard.get_or_insert_with(|| {
        Prefs::of(&settings::load(app))
    })
}

fn update_prefs(app: &AppHandle, change: impl Fn(&mut Settings)) {
    let config = settings::update(app, &change).unwrap_or_else(|error| {
        // Not saved, but it still applies for as long as Eavesy runs.
        tracing::warn!("capture control: could not save its settings: {error}");
        let mut config = settings::load(app);
        change(&mut config);
        config
    });
    *PREFS.lock().unwrap_or_else(|error| error.into_inner()) =
        Some(Prefs::of(&config));
}

/// How the control looks: how many lines of live words while recording,
/// whether it is see-through, and (when given) whether a finished dictation
/// opens with its words. Takes effect at once, mid-recording too.
/// Faster live words, when given, apply from the next recording.
pub fn set_look(app: &AppHandle, lines: u8, translucent: bool, fast_live_words: Option<bool>, result_preview: Option<bool>) {
    update_prefs(app, |config| {
        config.hud_preview_lines = Some(lines);
        config.hud_translucent = Some(translucent);
        if let Some(fast) = fast_live_words {
            config.fast_live_words = Some(fast);
        }
        if let Some(preview) = result_preview {
            config.hud_result_preview = Some(preview);
        }
    });
    send_look(app);
}

/// The pill's colour, how solid it is (30 to 100 percent), and compact vs command bar,
/// whichever is given. Takes effect at once.
pub fn set_style(app: &AppHandle, tint: Option<String>, opacity: Option<u8>, compact: Option<bool>) {
    update_prefs(app, |config| {
        if let Some(tint) = &tint {
            config.hud_tint = Some(tint.clone());
        }
        if let Some(percent) = opacity {
            config.hud_opacity = Some(percent);
            // Older builds read the switch: keep it saying the nearest thing.
            config.hud_translucent = Some(percent < 100);
        }
        if let Some(compact) = compact {
            config.hud_compact = Some(compact);
        }
    });
    send_look(app);
}

/// When the pill is on screen: "always", "capturing" (not at rest) or
/// "never" (only to ask about a meeting or say something went wrong).
pub fn set_visibility_on_main(app: &AppHandle, hidden: bool, quiet: bool) {
    update_prefs(app, |config| {
        config.hud_hidden = hidden;
        config.hud_quiet = quiet;
    });
    let now = current();
    if prefs(app).shows(&now) && !tucked(&now) { show_on_main(app); } else { imp::hide(app); }
}

/// Refits the window for the saved look and tells the control about it.
fn send_look(app: &AppHandle) {
    let config = settings::load(app);
    let opacity = config.hud_opacity();
    let look = serde_json::json!({
        "lines": prefs(app).lines, "translucent": opacity < 100, "preview": prefs(app).preview,
        "tint": config.hud_tint(), "opacity": opacity, "compact": prefs(app).compact,
        "low": is_low(app),
    });
    let handle = app.clone();
    let emitted = look.clone();
    // In line with set_state's tasks, so the state sent below is never
    // followed by an older one still queued.
    let _transition = TRANSITION.lock().unwrap_or_else(|error| error.into_inner());
    let dispatched = app.run_on_main_thread(move || {
        fit_on_main(&handle);
        let _ = handle.emit_to("hud", "hud:look", emitted);
        // The window was just resized for the new look, and whether a result
        // opens by itself may have changed with it: the renderer must read
        // that from the state, or it draws a drawer in a receipt-sized pill.
        let _ = handle.emit_to("hud", "hud:state", shown(&handle, &current()));
    });
    if let Err(error) = dispatched {
        tracing::warn!("capture control: could not reach the main thread: {error}");
        let _ = app.emit_to("hud", "hud:look", look);
        let _ = app.emit_to("hud", "hud:state", shown(app, &current()));
    }
}

pub fn user_frame(app: &AppHandle) -> Option<HudFrame> {
    prefs(app).frame
}

pub fn reset_frame(app: &AppHandle) {
    update_prefs(app, |config| config.hud_frame = None);
}

/// Puts the control away while its capture keeps recording. The menu bar's
/// red dot and tooltip still say it is. Returns whether there was one to hide.
pub fn tuck_on_main(app: &AppHandle) -> bool {
    {
        // Read and written under the lock state changes take, so the session
        // named here is the one on the control.
        let _transition = TRANSITION.lock().unwrap_or_else(|error| error.into_inner());
        let now = current();
        if !matches!(now.phase, Phase::Recording | Phase::Transcribing) || now.session_id.is_none() {
            return false;
        }
        *TUCKED.lock().unwrap_or_else(|error| error.into_inner()) = now.session_id;
    }
    release_editor_on_main(app);
    imp::hide(app);
    true
}

/// The "Show or hide Eavesy" shortcut: away if it is on screen, back if not.
pub fn toggle_visible_on_main(app: &AppHandle) {
    let visible = app.get_webview_window("hud").is_some_and(|window| window.is_visible().unwrap_or(false));
    if !visible {
        set_hidden_on_main(app, false);
    } else if !tuck_on_main(app) {
        set_hidden_on_main(app, true);
    }
}

/// The pill's own close, and Show and Hide Capture Control in the menu.
/// Showing it also ends "never", and brings back a recording that was put
/// away: asking for the pill means wanting it back.
pub fn set_hidden_on_main(app: &AppHandle, hidden: bool) {
    if !hidden {
        // Under the lock every other write to it takes, in the same order.
        let _transition = TRANSITION.lock().unwrap_or_else(|error| error.into_inner());
        *TUCKED.lock().unwrap_or_else(|error| error.into_inner()) = None;
    }
    let quiet = hidden && prefs(app).quiet;
    set_visibility_on_main(app, hidden, quiet);
}

fn on_screen(app: &AppHandle, frame: &HudFrame) -> bool {
    crate::placement::work_area_at(app, frame.x + frame.width / 2.0, frame.y + frame.height / 2.0).is_some()
}

pub fn show_on_main(app: &AppHandle) {
    show_on_main_for(app, &current());
}

fn show_on_main_for(app: &AppHandle, state: &HudState) {
    if crate::panel::is_visible(app) { return; }
    show_unchecked(app, state);
}

/// The panel folds back into the pill, even one the user closed earlier: the
/// panel's close is "collapse", and the pill's own close is how to put it away.
pub fn collapse_from_panel_on_main(app: &AppHandle) {
    // Not one set to stay off screen while recording: that is a standing
    // choice in Settings, not a pill put away for now.
    if prefs(app).quiet {
        show_unchecked(app, &current());
        return;
    }
    if prefs(app).hidden {
        update_prefs(app, |config| config.hud_hidden = false);
    }
    {
        let _transition = TRANSITION.lock().unwrap_or_else(|error| error.into_inner());
        *TUCKED.lock().unwrap_or_else(|error| error.into_inner()) = None;
    }
    follow_panel(app);
    show_unchecked(app, &current());
}

fn show_unchecked(app: &AppHandle, state: &HudState) {
    use crate::frame::Framed;
    let Some(window) = app.get_webview_window("hud") else {
        return;
    };
    let prefs = prefs(app);
    if !prefs.shows(state) || tucked(state) {
        imp::hide(app);
        return;
    }
    if !window.is_visible().unwrap_or(false) {
        let rest = resting_size(prefs.compact);
        match prefs.frame.filter(|frame| on_screen(app, frame)) {
            Some(frame) => {
                let low = crate::placement::in_lower_half(app, frame.x + frame.width / 2.0, frame.y, frame.height);
                let frame = resting_for((frame.x, frame.y, frame.width, frame.height), low, rest);
                let _ = window.place((frame.x, frame.y, frame.width, frame.height), true);
            }
            None => {
                let _ = window.fit(rest.0, rest.1);
                crate::placement::place(app);
            }
        }
        note_placed(&window);
    }
    fit_for_on_main(app, state);
    imp::show(app, &window);
}

pub fn geometry_changed(app: &AppHandle) {
    static SAVER: std::sync::OnceLock<std::sync::mpsc::Sender<()>> = std::sync::OnceLock::new();
    let sender = SAVER.get_or_init(|| {
        let (sender, receiver) = std::sync::mpsc::channel::<()>();
        let app = app.clone();
        std::thread::spawn(move || {
            use std::sync::mpsc::RecvTimeoutError;
            while receiver.recv().is_ok() {
                loop {
                    match receiver.recv_timeout(std::time::Duration::from_millis(400)) {
                        Ok(()) => continue,
                        Err(RecvTimeoutError::Timeout) => break,
                        Err(RecvTimeoutError::Disconnected) => return,
                    }
                }
                save_frame(&app);
            }
        });
        sender
    });
    let _ = sender.send(());
}

fn follow_panel(app: &AppHandle) {
    let Some(main) = app.get_webview_window("main") else { return };
    let Some((left, top, panel_width, panel_height)) = crate::frame::Framed::frame(&main) else { return };
    let saved = prefs(app).frame;
    let (width, height) = resting_size(prefs(app).compact);
    // A control docked low opened the panel upwards: hand it back at the bottom.
    let low = match saved {
        Some(frame) => crate::placement::in_lower_half(app, frame.x + frame.width / 2.0, frame.y, frame.height),
        None => settings::load(app).launcher_position.is_bottom(),
    };
    let y = if low {
        top + panel_height - height
    } else {
        top
    };
    let frame = HudFrame { x: left + (panel_width - width) / 2.0, y, width, height };
    if prefs(app).frame != Some(frame) {
        update_prefs(app, |config| config.hud_frame = Some(frame));
    }
}

fn save_frame(app: &AppHandle) {
    let Some(window) = app.get_webview_window("hud") else { return };
    if !window.is_visible().unwrap_or(false) { return; }
    let Some(current) = frame_of(&window) else { return };
    // Still where Eavesy put it: the events were a resize for a phase, or a
    // restore, not the user moving the pill. Saving those would let a grow
    // pushed in from a screen edge creep into where the pill rests.
    if PLACED.lock().unwrap_or_else(|error| error.into_inner()).is_some_and(|placed| near(placed, current)) {
        return;
    }
    // A meeting's box the user dragged to a new size opens at it next time.
    if is_meeting(&self::current()) && current.2 >= MEETING_MIN.0 && current.3 >= MEETING_MIN.1 {
        let (width, height) = meeting_size(Some((current.2, current.3)), None);
        let size = settings::PanelSize { width, height };
        if prefs(app).meeting.map_or((width, height) != meeting_default(prefs(app).compact), |saved| saved != size) {
            update_prefs(app, |config| config.hud_meeting_size = Some(size));
        }
    }
    let low = crate::placement::in_lower_half(app, current.0 + current.2 / 2.0, current.1, current.3);
    emit_low(app, low);
    let frame = resting_for(current, low, resting_size(prefs(app).compact));
    if prefs(app).frame != Some(frame) {
        update_prefs(app, |config| config.hud_frame = Some(frame));
    }
}

pub fn hide_on_main(app: &AppHandle) { imp::hide(app); }

static EDITOR_ACTIVE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// When the editor last handed the keyboard back, so a paste right after
/// waits for focus to arrive even if another thread did the handing back.
static RELEASED_AT: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
/// How long focus takes to reach the other app once Eavesy lets go.
const FOCUS_SETTLE: std::time::Duration = std::time::Duration::from_millis(150);
/// The longest a paste waits for focus to settle, however the stamp moves.
const SETTLE_LIMIT: std::time::Duration = std::time::Duration::from_millis(400);

/// Editing opts into app activation so AppKit routes the Edit menu shortcuts
/// to WKWebView. Merely showing a completed dictation remains passive.
pub fn focus_editor_on_main(app: &AppHandle) {
    if !EDITOR_ACTIVE.swap(true, std::sync::atomic::Ordering::SeqCst) {
        crate::came_from::note(app);
    }
    crate::app_menu::activate();
    imp::focus_editor(app);
}

/// The transcript box let go of the keyboard (blur, Esc, a tone or Copy):
/// hand it back to the app the user was in. Nothing to do if it never took it.
pub fn release_preview_editor_on_main(app: &AppHandle) {
    release_editor_on_main(app);
}

// Publish the handoff under the same lock a paste uses to read the stamp.
// A paste seeing the cleared flag cannot miss the in-progress transition.
fn begin_release(
    active: &std::sync::atomic::AtomicBool,
    released: &std::sync::Mutex<Option<std::time::Instant>>,
) -> bool {
    let mut stamp = released.lock().unwrap_or_else(|e| e.into_inner());
    if !active.swap(false, std::sync::atomic::Ordering::SeqCst) {
        return false;
    }
    *stamp = Some(std::time::Instant::now());
    true
}

#[cfg(target_os = "macos")]
pub fn editor_settling() -> bool {
    EDITOR_ACTIVE.load(std::sync::atomic::Ordering::SeqCst)
        || RELEASED_AT.lock().unwrap_or_else(|e| e.into_inner())
            .is_some_and(|at| settle_left(at.elapsed()).is_some())
}

fn release_editor_on_main(app: &AppHandle) {
    if begin_release(&EDITOR_ACTIVE, &RELEASED_AT) && !crate::came_from::keeps_keyboard(app, "hud") {
        crate::app_menu::return_focus(app);
        mark_released();
    }
}

fn mark_released() {
    *RELEASED_AT.lock().unwrap_or_else(|e| e.into_inner()) = Some(std::time::Instant::now());
}

/// A recording is stopping: if the transcript box has the keyboard, give it
/// back to the app the user was in. Otherwise the paste, and the user's own
/// ⌘V after "Copied", land in Eavesy's box instead of where they were typing.
/// Safe on any thread; does not wait.
pub fn release_editor(app: &AppHandle) {
    // A passive HUD never took focus. Preserve any real handoff stamp
    // from a concurrent blur without starting a new wait for every stop.
    if !EDITOR_ACTIVE.load(std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    mark_released();
    let _ = app.emit_to("hud", "hud:release-editor", ());
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || release_editor_on_main(&handle));
}

/// [`release_editor`], then waits for focus to reach the other app so a paste
/// right after it lands there. Never call on the main thread.
pub fn release_editor_and_wait(app: &AppHandle) {
    if EDITOR_ACTIVE.load(std::sync::atomic::Ordering::SeqCst) {
        // Stamped here too, so the settle below waits even if the main
        // thread is too busy to hand focus back within the timeout.
        mark_released();
        let _ = app.emit_to("hud", "hud:release-editor", ());
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            release_editor_on_main(&handle);
            let _ = tx.send(());
        });
        let _ = rx.recv_timeout(std::time::Duration::from_millis(500));
    }
    // Stop may have handed focus back a moment ago: let it arrive. The main
    // thread stamps again once it actually hands focus back, so re-read the
    // stamp after each wait, up to SETTLE_LIMIT in all.
    let deadline = std::time::Instant::now() + SETTLE_LIMIT;
    loop {
        let released = *RELEASED_AT.lock().unwrap_or_else(|e| e.into_inner());
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        match released.and_then(|at| settle_left(at.elapsed())).map(|wait| wait.min(left)) {
            Some(wait) if !wait.is_zero() => std::thread::sleep(wait),
            _ => break,
        }
    }
}

/// What is left of the focus settle, `elapsed` after the hand-back.
fn settle_left(elapsed: std::time::Duration) -> Option<std::time::Duration> {
    FOCUS_SETTLE.checked_sub(elapsed).filter(|left| !left.is_zero())
}

#[cfg(target_os = "macos")]
mod imp {
    use tauri::{AppHandle, WebviewWindow};
    use tauri_nspanel::{cocoa::appkit::NSWindowCollectionBehavior, ManagerExt, WebviewWindowExt};

    pub fn focus_editor(app: &AppHandle) {
        crate::key_window::take();
        if let Ok(panel) = app.get_webview_panel("hud") {
            panel.make_key_window();
        }
    }

    pub fn hide(app: &AppHandle) {
        if let Ok(panel) = app.get_webview_panel("hud") { panel.order_out(None); }
    }

    pub fn refresh_shadow(app: &AppHandle) {
        use tauri_nspanel::cocoa::base::id;
        use tauri_nspanel::objc::{msg_send, sel, sel_impl};
        use tauri::Manager;
        let Some(window) = app.get_webview_window("hud") else { return };
        let Ok(ns_window) = window.ns_window() else { return };
        unsafe {
            let _: () = msg_send![ns_window as id, invalidateShadow];
        }
    }

    /// Where the pill rests and where it was last put, in Cocoa coordinates.
    static PLACEMENT: std::sync::Mutex<Option<super::Placement>> = std::sync::Mutex::new(None);

    /// Gives the window `size` in one step, without animation, keeping the
    /// resting pill's centre and its top edge (or bottom edge when
    /// `keep_bottom`). Reads the live Cocoa frame, so repeated state changes
    /// cannot leave the renderer inside a partially resized window.
    pub fn resize(window: &WebviewWindow, size: (f64, f64), rest: (f64, f64), keep_bottom: bool) {
        use tauri_nspanel::cocoa::{base::id, foundation::NSRect};
        use tauri_nspanel::objc::{msg_send, sel, sel_impl};
        let Ok(ns_window) = window.ns_window() else { return };
        let ns_window = ns_window as id;
        let mut placement = PLACEMENT.lock().unwrap_or_else(|error| error.into_inner());
        unsafe {
            let rect: NSRect = msg_send![ns_window, frame];
            let current = (rect.origin.x, rect.origin.y, rect.size.width, rect.size.height);
            let ((mut x, mut y, width, height), anchor) =
                super::anchored_for(current, *placement, size, rest, keep_bottom, super::refit_cocoa);
            let screen: id = msg_send![ns_window, screen];
            if !screen.is_null() {
                let area: NSRect = msg_send![screen, visibleFrame];
                x = x.clamp(area.origin.x, (area.origin.x + area.size.width - width).max(area.origin.x));
                y = y.clamp(area.origin.y, (area.origin.y + area.size.height - height).max(area.origin.y));
            }
            let mut target = rect;
            target.origin.x = x;
            target.origin.y = y;
            target.size.width = width;
            target.size.height = height;
            let _: () = msg_send![ns_window, setFrame: target display: true animate: false];
            let _: () = msg_send![ns_window, invalidateShadow];
            let set: NSRect = msg_send![ns_window, frame];
            *placement = Some(super::Placement {
                anchor,
                set: (set.origin.x, set.origin.y, set.size.width, set.size.height),
            });
        }
    }

    const NS_WINDOW_STYLE_MASK_RESIZABLE: u64 = 1 << 3;

    /// Lets the user drag the window's edges between `limits` (smallest,
    /// largest), or not at all. The style mask is only written when it
    /// changes: writing it drops the keyboard focus inside the window.
    pub fn set_user_resizable(window: &WebviewWindow, limits: Option<((f64, f64), (f64, f64))>) {
        use tauri_nspanel::cocoa::{base::id, foundation::NSSize};
        use tauri_nspanel::objc::{msg_send, sel, sel_impl};
        let Ok(ns_window) = window.ns_window() else { return };
        let ns_window = ns_window as id;
        unsafe {
            let mask: u64 = msg_send![ns_window, styleMask];
            let wanted = if limits.is_some() { mask | NS_WINDOW_STYLE_MASK_RESIZABLE } else { mask & !NS_WINDOW_STYLE_MASK_RESIZABLE };
            // With no limits they go back to none at all: AppKit also holds
            // `setContentSize` to them, which would keep the pill at the
            // meeting's smallest size once the meeting ends.
            let (smallest, largest) = limits.unwrap_or(((0.0, 0.0), (f64::from(f32::MAX), f64::from(f32::MAX))));
            let _: () = msg_send![ns_window, setContentMinSize: NSSize::new(smallest.0, smallest.1)];
            let _: () = msg_send![ns_window, setContentMaxSize: NSSize::new(largest.0, largest.1)];
            if wanted != mask {
                let _: () = msg_send![ns_window, setStyleMask: wanted];
            }
        }
    }

    /// Gives the window `size` with its top left corner where it is.
    pub fn resize_from_top_left(window: &WebviewWindow, size: (f64, f64)) {
        use tauri_nspanel::cocoa::{base::id, foundation::NSRect};
        use tauri_nspanel::objc::{msg_send, sel, sel_impl};
        let Ok(ns_window) = window.ns_window() else { return };
        let ns_window = ns_window as id;
        unsafe {
            let mut target: NSRect = msg_send![ns_window, frame];
            target.origin.y += target.size.height - size.1;
            target.size.width = size.0;
            target.size.height = size.1;
            let _: () = msg_send![ns_window, setFrame: target display: true animate: false];
            let _: () = msg_send![ns_window, invalidateShadow];
        }
    }

    const NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL: i32 = 1 << 7;
    const HUD_WINDOW_LEVEL: i32 = 25;

    pub fn show(app: &AppHandle, window: &WebviewWindow) {
        if let Ok(panel) = app.get_webview_panel("hud") {
            panel.order_front_regardless();
            return;
        }
        let Ok(panel) = window.to_panel() else {
            let _ = window.show();
            return;
        };
        crate::key_window::guard(&panel);
        // No native glass: the pill draws itself, so its corners and the
        // window's always agree.
        panel.set_style_mask(NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL);
        if super::is_meeting(&super::current()) {
            set_user_resizable(window, Some((super::MEETING_MIN, super::MEETING_MAX)));
        }
        panel.set_level(HUD_WINDOW_LEVEL);
        panel.set_collection_behaviour(
            NSWindowCollectionBehavior::NSWindowCollectionBehaviorCanJoinAllSpaces
                | NSWindowCollectionBehavior::NSWindowCollectionBehaviorStationary
                | NSWindowCollectionBehavior::NSWindowCollectionBehaviorFullScreenAuxiliary
                | NSWindowCollectionBehavior::NSWindowCollectionBehaviorIgnoresCycle,
        );
        panel.set_released_when_closed(false);
        panel.order_front_regardless();
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use crate::frame::Framed;
    use tauri::{AppHandle, Manager, WebviewWindow};
    pub fn focus_editor(app: &AppHandle) {
        let Some(window) = app.get_webview_window("hud") else { return };
        #[cfg(target_os = "linux")]
        let _ = crate::linux::windows::show_with_keyboard(&window);
        #[cfg(not(target_os = "linux"))]
        let _ = window.set_focus();
    }
    pub fn hide(app: &AppHandle) { if let Some(window) = app.get_webview_window("hud") { let _ = window.hide(); } }
    pub fn refresh_shadow(_app: &AppHandle) {}
    pub fn show(_app: &AppHandle, window: &WebviewWindow) {
        let _ = window.show();
    }
    pub fn set_user_resizable(window: &WebviewWindow, limits: Option<((f64, f64), (f64, f64))>) {
        // On Linux the size given next sets the limits of one that can't be.
        #[cfg(target_os = "linux")]
        if let Some((min, max)) = limits { crate::frame::limit(window, min, max); }
        #[cfg(not(target_os = "linux"))]
        let _ = window.set_resizable(limits.is_some());
    }
    pub fn resize_from_top_left(window: &WebviewWindow, size: (f64, f64)) {
        let _ = window.resize_to(size.0, size.1);
    }
    static PLACEMENT: std::sync::Mutex<Option<super::Placement>> = std::sync::Mutex::new(None);

    pub fn resize(window: &WebviewWindow, size: (f64, f64), rest: (f64, f64), keep_bottom: bool) {
        let Some(current) = super::frame_of(window) else { return };
        let mut placement = PLACEMENT.lock().unwrap_or_else(|error| error.into_inner());
        let ((x, y, width, height), anchor) = super::anchored_for(current, *placement, size, rest, keep_bottom, super::refit);
        // A meeting's box keeps the limits it was just given.
        let fixed = !super::MEETING_FITTED.load(std::sync::atomic::Ordering::SeqCst);
        let _ = window.place((x, y, width, height), fixed);
        *placement = super::frame_of(window).map(|set| super::Placement { anchor, set });
    }
}

#[cfg(test)]
mod tests {
    use super::{paused_at, started_after_pause, Prefs, OPTIONS_HEIGHT, meeting_size, meeting_wanted, MEETING_MAX, MEETING_MIN, anchored, is_active, keeps_tuck, live_size, opens_by_itself, receipt, refit, refit_cocoa, resting, settle_left, size_for, HudFrame, Placement, FOCUS_SETTLE, HudState, Phase, BAR, DEFAULT_SIZE, MEETING, MEETING_MODE, RECEIPT, RESULT, SHOT, VIDEO_DONE, VIDEO_LIVE, WIDE};

    #[test]
    fn a_fold_goes_on_as_soon_as_the_capsule_is_painted() {
        use std::time::{Duration, Instant};
        let paints = std::sync::Arc::new(super::Paints::new());
        let since = paints.seen();
        let renderer = paints.clone();
        let painter = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            renderer.mark();
        });
        let began = Instant::now();
        assert!(paints.wait_after(since, Duration::from_secs(10)));
        assert!(began.elapsed() < Duration::from_secs(2));
        painter.join().unwrap();
        // Painted between reading the count and waiting: still heard, at once.
        let since = paints.seen();
        paints.mark();
        assert!(paints.wait_after(since, Duration::ZERO));
    }

    #[test]
    fn a_fold_stops_waiting_for_a_capsule_that_is_never_painted() {
        use std::time::{Duration, Instant};
        let paints = super::Paints::new();
        // An earlier paint is not the one being waited for.
        paints.mark();
        let since = paints.seen();
        let limit = Duration::from_millis(40);
        let began = Instant::now();
        assert!(!paints.wait_after(since, limit));
        assert!(began.elapsed() >= limit);
        assert!(began.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn only_real_editor_handoffs_start_a_focus_wait() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let active = AtomicBool::new(false);
        let released = std::sync::Mutex::new(None);
        assert!(!super::begin_release(&active, &released));
        assert!(released.lock().unwrap().is_none());
        active.store(true, Ordering::SeqCst);
        assert!(super::begin_release(&active, &released));
        assert!(!active.load(Ordering::SeqCst));
        let stamp = released.lock().unwrap().unwrap();
        assert!(!super::begin_release(&active, &released));
        assert_eq!(*released.lock().unwrap(), Some(stamp));
    }

    #[test]
    fn a_hidden_recording_stays_hidden_until_it_fails_or_ends() {
        let live = HudState { session_id: Some("m1".into()), ..state(Phase::Recording, Some(MEETING_MODE), None) };
        assert!(keeps_tuck(Some("m1"), &live));
        assert!(keeps_tuck(Some("m1"), &HudState { phase: Phase::Transcribing, ..live.clone() }));
        assert!(keeps_tuck(Some("m1"), &HudState { phase: Phase::Saved, ..live.clone() }));
        // A failure has to be seen, and the next capture is not the hidden one.
        assert!(!keeps_tuck(Some("m1"), &HudState { phase: Phase::Failed, ..live.clone() }));
        assert!(!keeps_tuck(Some("m1"), &HudState::idle()));
        assert!(!keeps_tuck(Some("m1"), &HudState { session_id: Some("m2".into()), ..live.clone() }));
        assert!(!keeps_tuck(None, &live));
    }

    #[test]
    fn a_meeting_recording_has_room_to_scroll_back() {
        let meeting = state(Phase::Recording, Some(MEETING_MODE), None);
        assert_eq!(size_for(&meeting, 4, false, false), MEETING);
        assert_eq!(size_for(&meeting, 1, false, false), MEETING);
        // The transcript is what a meeting is for: it shows whatever dictation's line count is.
        assert_eq!(size_for(&meeting, 0, false, false), MEETING);
        assert_eq!(size_for(&state(Phase::Recording, Some("audio"), None), 0, false, false), BAR);
        assert_eq!(size_for(&state(Phase::Recording, Some("audio"), None), 4, false, false), WIDE);
    }

    #[test]
    fn a_meeting_box_opens_at_the_size_it_was_dragged_to() {
        assert_eq!(meeting_size(None, None), MEETING);
        assert_eq!(meeting_size(Some((560.4, 620.0)), None), (560.0, 620.0));
        assert_eq!(meeting_size(Some((100.0, 100.0)), None), MEETING_MIN);
        assert_eq!(meeting_size(Some((5000.0, 5000.0)), None), MEETING_MAX);
        // Never larger than the screen it is on, nor smaller than its controls need.
        assert_eq!(meeting_size(Some((800.0, 1100.0)), Some((1440.0, 875.0))), (800.0, 875.0));
        assert_eq!(meeting_size(Some((800.0, 1100.0)), Some((200.0, 100.0))), MEETING_MIN);
        assert_eq!(meeting_size(Some((f64::NAN, 300.0)), None), MEETING);
    }

    #[test]
    fn a_meeting_box_on_screen_keeps_its_size_and_a_new_one_opens_at_the_saved_one() {
        let saved = Some((560.0, 620.0));
        assert_eq!(meeting_wanted(true, (480.0, 300.0), saved), Some((480.0, 300.0)));
        assert_eq!(meeting_wanted(false, (480.0, 300.0), saved), saved);
        // Shown again as a pill mid-meeting: back to the saved size, not the pill's.
        assert_eq!(meeting_wanted(true, (300.0, 36.0), saved), saved);
        assert_eq!(meeting_wanted(false, (300.0, 36.0), None), None);
    }

    #[test]
    fn saved_without_typing_has_room_to_say_why() {
        let saved = HudState { notice: Some("Saved. Sign in to have it typed for you".into()), ..state(Phase::Saved, Some("audio"), None) };
        assert_eq!(size_for(&saved, 4, false, false), WIDE);
        assert_eq!(size_for(&saved, 0, false, false), WIDE);
        // A failure with more to say than the pill's line has gets the same room.
        let failed = HudState { notice: Some("x".into()), ..state(Phase::Failed, Some("audio"), Some("The microphone stopped answering, so nothing was saved.")) };
        assert_eq!(size_for(&saved, 4, false, false), size_for(&failed, 4, false, false));
    }

    #[test]
    fn a_grow_pushed_in_from_the_edge_shrinks_back_to_where_the_pill_rests() {
        // Resting near the right edge; growing gets clamped 50pt to the left.
        let rest = (858.0, 40.0, 300.0, 36.0);
        let (wide, anchor) = anchored(rest, None, WIDE, false, refit);
        assert_eq!(anchor, rest);
        assert_eq!(wide, (808.0, 40.0, 400.0, 142.0));
        let clamped = (758.0, 40.0, 400.0, 142.0);
        let placed = Some(Placement { anchor, set: clamped });
        let (back, anchor) = anchored(clamped, placed, DEFAULT_SIZE, false, refit);
        assert_eq!(back, rest, "not re-centred on the clamped frame");
        assert_eq!(anchor, rest);
    }

    #[test]
    fn a_pill_moved_since_its_last_resize_rests_where_it_was_moved() {
        let placed = Some(Placement { anchor: (858.0, 40.0, 300.0, 36.0), set: (758.0, 40.0, 400.0, 142.0) });
        let dragged = (300.0, 200.0, 400.0, 142.0);
        let (back, anchor) = anchored(dragged, placed, DEFAULT_SIZE, false, refit);
        assert_eq!(anchor, (350.0, 200.0, 300.0, 36.0));
        assert_eq!(back, anchor);
    }

    fn state(phase: Phase, mode: Option<&str>, message: Option<&str>) -> HudState {
        HudState { phase, mode: mode.map(str::to_string), message: message.map(str::to_string), ..HudState::idle() }
    }

    #[test]
    fn only_the_paused_recording_on_screen_shows_as_paused() {
        let recording = |id: &str| HudState { session_id: Some(id.into()), ..state(Phase::Recording, Some("video"), None) };
        let paused = ("a".to_string(), 7_000);
        assert_eq!(paused_at(Some(&paused), &recording("a")), Some(7_000));
        assert_eq!(paused_at(Some(&paused), &recording("b")), None);
        assert_eq!(paused_at(None, &recording("a")), None);
        // Once it stops, the saving and saved states are not "paused".
        let saving = HudState { session_id: Some("a".into()), ..state(Phase::Transcribing, Some("video"), None) };
        assert_eq!(paused_at(Some(&paused), &saving), None);
    }

    #[test]
    fn the_timer_carries_on_from_where_a_pause_stopped_it() {
        // 4s in, paused for 10s: the start moves on 10s, so it still reads 4s.
        assert_eq!(started_after_pause(Some(1_000), 5_000, 15_000), Some(11_000));
        assert_eq!(started_after_pause(Some(1_000), 5_000, 4_000), Some(1_000));
        assert_eq!(started_after_pause(None, 5_000, 15_000), None);
    }

    #[test]
    fn talking_writing_and_the_pasted_words_share_one_width() {
        let talk = Some("audio");
        assert_eq!(size_for(&state(Phase::Recording, talk, None), 4, false, false), WIDE);
        assert_eq!(size_for(&state(Phase::Transcribing, talk, None), 4, false, false), WIDE);
        assert_eq!(size_for(&state(Phase::Done, talk, Some("hello there")), 4, true, false), RESULT);
        assert_eq!(RESULT.0, WIDE.0);
    }

    #[test]
    fn the_control_rests_tiny_until_the_pointer_or_a_capture_opens_it() {
        use super::{rests_small, COMMAND_BAR_SIZE, MINI_SIZE};
        let idle = HudState::idle();
        assert!(rests_small(&idle, false, false));
        // Under the pointer, or with its menu open, it is the bar.
        assert!(!rests_small(&idle, true, false));
        assert!(!rests_small(&idle, false, true));
        // A capture and what came of it are never squeezed into the tiny pill.
        for phase in [Phase::Recording, Phase::Transcribing, Phase::Done, Phase::Saved, Phase::Failed, Phase::Prompt] {
            assert!(!rests_small(&state(phase, Some("audio"), None), false, false));
        }
        // A stamp to read holds the bar open until its time is up, and a shorter hold never cuts it short.
        use super::{held_at, longer_hold, misses_after, pointer_within, EXPANDED_MISSES, EXPANDED_REACH};
        let now = std::time::Instant::now();
        let second = std::time::Duration::from_secs(1);
        assert!(!held_at(None, now));
        assert!(held_at(Some(now + second), now));
        assert!(!held_at(Some(now), now) && !held_at(Some(now), now + second));
        assert_eq!(longer_hold(None, now + second), now + second);
        assert_eq!(longer_hold(Some(now + 3 * second), now + second), now + 3 * second);
        assert_eq!(longer_hold(Some(now + second), now + 3 * second), now + 3 * second);
        // It folds only after the pointer was missed several looks in a row.
        let mut misses = 0;
        for on in [false, false, true, false, false] {
            misses = misses_after(misses, on);
            assert!(misses < EXPANDED_MISSES);
        }
        assert_eq!(misses_after(misses, false), EXPANDED_MISSES);
        assert_eq!(misses_after(u8::MAX, false), u8::MAX);
        // On the bar, or just off its edge; not further out on any side.
        let (origin, size) = ((100.0, 50.0), (548.0, 46.0));
        assert!(pointer_within((374.0, 73.0), origin, size));
        assert!(pointer_within((100.0 - EXPANDED_REACH, 50.0 - EXPANDED_REACH), origin, size));
        assert!(pointer_within((648.0 + EXPANDED_REACH, 96.0 + EXPANDED_REACH), origin, size));
        for away in [(100.0 - EXPANDED_REACH - 1.0, 73.0), (648.0 + EXPANDED_REACH + 1.0, 73.0), (374.0, 50.0 - EXPANDED_REACH - 1.0), (374.0, 96.0 + EXPANDED_REACH + 1.0)] {
            assert!(!pointer_within(away, origin, size));
        }
        // Smaller than either bar it opens into, both ways.
        assert!(MINI_SIZE.0 < COMMAND_BAR_SIZE.0 && MINI_SIZE.1 < COMMAND_BAR_SIZE.1);
    }

    #[test]
    fn a_finished_dictation_rests_as_a_receipt_until_hovered() {
        let pasted = state(Phase::Done, Some("audio"), Some("hello there"));
        assert_eq!(size_for(&pasted, 4, false, false), RECEIPT);
        assert_eq!(size_for(&pasted, 4, true, false), RESULT);
        // The drawer is only ever a finished dictation's.
        assert_eq!(size_for(&state(Phase::Recording, Some("audio"), None), 4, true, false), WIDE);
        // Talking to Eavesy shows your words even with live words off, then its answer.
        assert_eq!(size_for(&state(Phase::Recording, Some("assistant"), None), 0, false, false), live_size(1));
        let answer = state(Phase::Done, Some("assistant"), Some("Six dev servers."));
        assert_eq!(size_for(&answer, 0, false, false), RESULT);
        assert_eq!(receipt(&answer), None);
        assert_eq!(size_for(&HudState::idle(), 4, true, false), DEFAULT_SIZE);
    }

    #[test]
    fn a_finished_dictation_opens_with_its_words_unless_it_needs_allowing() {
        let pasted = HudState { session_id: Some("s1".into()), ..state(Phase::Done, Some("audio"), Some("hello there")) };
        assert!(opens_by_itself(&pasted, true));
        assert!(!opens_by_itself(&pasted, false));
        let copied = HudState { notice: Some("Copied — press ⌘V to paste".into()), ..pasted.clone() };
        assert!(opens_by_itself(&copied, true));
        let blocked = HudState { notice: crate::dictation::Delivery::CopiedNoAccessibility.notice().map(str::to_string), ..pasted.clone() };
        assert!(!opens_by_itself(&blocked, true));
        assert_eq!(receipt(&pasted), Some("pasted"));
        assert_eq!(receipt(&copied), Some("copied"));
        assert_eq!(receipt(&blocked), Some("blocked"));
        let kept = HudState { notice: crate::dictation::Delivery::DraftKept.notice().map(Into::into), ..pasted.clone() };
        assert!(opens_by_itself(&kept, true));
        assert_eq!(receipt(&kept), Some("kept"));
        let empty = HudState { session_id: Some("s1".into()), ..state(Phase::Done, Some("audio"), Some("  ")) };
        assert!(!opens_by_itself(&empty, true));
        let shot = HudState { session_id: Some("s1".into()), ..state(Phase::Done, Some("image"), None) };
        assert!(!opens_by_itself(&shot, true));
    }

    #[test]
    fn fewer_preview_lines_make_a_shorter_control() {
        let talk = Some("audio");
        assert_eq!(live_size(4), WIDE);
        assert_eq!(size_for(&state(Phase::Recording, talk, None), 1, false, false), (WIDE.0, 82.0));
        assert_eq!(size_for(&state(Phase::Transcribing, talk, None), 2, false, false), (WIDE.0, 102.0));
        assert_eq!(size_for(&state(Phase::Recording, talk, None), 0, false, false), BAR);
        assert_eq!(size_for(&state(Phase::Failed, talk, Some("no mic")), 0, false, false), super::MINI_SIZE);
    }

    #[test]
    fn a_result_stays_on_screen_even_with_the_pill_put_away() {
        assert!(is_active(&Phase::Done));
        // A paste right after Stop's hand-back waits out the rest of the settle.
        assert_eq!(settle_left(std::time::Duration::ZERO), Some(FOCUS_SETTLE));
        assert_eq!(settle_left(std::time::Duration::from_millis(100)), Some(std::time::Duration::from_millis(50)));
        assert_eq!(settle_left(FOCUS_SETTLE), None);
        assert!(is_active(&Phase::Failed));
        assert!(!is_active(&Phase::Idle));
    }

    #[test]
    fn resting_saved_and_video_stay_a_small_pill() {
        assert_eq!(size_for(&HudState::idle(), 4, false, false), DEFAULT_SIZE);
        assert_eq!(size_for(&state(Phase::Saved, Some("audio"), None), 4, false, false), super::MINI_SIZE);
        assert_eq!(size_for(&state(Phase::Transcribing, Some("video"), None), 4, false, false), super::MINI_SIZE);
        assert_eq!(size_for(&state(Phase::Done, Some("audio"), Some("  ")), 4, false, false), super::MINI_SIZE);
    }

    #[test]
    fn a_screen_recording_is_one_row_live_and_saved() {
        assert_eq!(size_for(&state(Phase::Recording, Some("video"), None), 4, false, false), VIDEO_LIVE);
        assert_eq!(VIDEO_LIVE, (400.0, 36.0));
        assert_eq!(size_for(&state(Phase::Done, Some("video"), None), 4, false, false), VIDEO_DONE);
        assert_eq!(VIDEO_DONE, (380.0, 36.0));
    }

    #[test]
    fn a_screenshot_makes_room_for_its_thumbnail() {
        assert_eq!(size_for(&state(Phase::Done, Some("image"), None), 4, false, false), SHOT);
    }

    #[test]
    fn the_dictation_options_open_under_a_recording_only() {
        let talk = state(Phase::Recording, Some("audio"), None);
        assert_eq!(size_for(&talk, 0, false, true), (BAR.0, OPTIONS_HEIGHT));
        assert_eq!(size_for(&talk, 2, false, true), (WIDE.0, OPTIONS_HEIGHT));
        assert_eq!(size_for(&state(Phase::Transcribing, Some("audio"), None), 0, false, true), BAR);
        assert_eq!(size_for(&state(Phase::Recording, Some("video"), None), 0, false, true), VIDEO_LIVE);
        assert_eq!(live_size(8), (WIDE.0, 222.0));
    }

    #[test]
    fn a_quiet_pill_only_comes_up_to_ask_or_to_say_what_went_wrong() {
        let quiet = Prefs { frame: None, meeting: None, hidden: true, quiet: true, lines: 0, preview: false, compact: false };
        assert!(!quiet.shows(&state(Phase::Recording, Some("audio"), None)));
        assert!(!quiet.shows(&state(Phase::Transcribing, Some("audio"), None)));
        assert!(!quiet.shows(&state(Phase::Done, Some("audio"), Some("words"))));
        assert!(!quiet.shows(&HudState::idle()));
        assert!(quiet.shows(&state(Phase::Prompt, None, Some("Design review"))));
        assert!(quiet.shows(&state(Phase::Failed, Some("audio"), Some("no mic"))));
        let unpasted = HudState { notice: Some("Allow Accessibility".into()), ..state(Phase::Done, Some("audio"), Some("words")) };
        assert!(quiet.shows(&unpasted));
        // Hidden only at rest: a capture and its result still show.
        let hidden = Prefs { quiet: false, ..quiet };
        assert!(hidden.shows(&state(Phase::Recording, Some("audio"), None)) && !hidden.shows(&HudState::idle()));
        let shown = Prefs { hidden: false, ..hidden };
        assert!(shown.shows(&HudState::idle()));
    }

    #[test]
    fn refitting_keeps_the_centre_and_the_top_edge() {
        assert_eq!(refit((458.0, 40.0, 300.0, 36.0), WIDE, false), (408.0, 40.0, 400.0, 142.0));
    }

    #[test]
    fn low_on_the_screen_refitting_keeps_the_bottom_edge() {
        assert_eq!(refit((458.0, 800.0, 300.0, 36.0), WIDE, true), (408.0, 694.0, 400.0, 142.0));
        assert_eq!(refit((408.0, 694.0, 400.0, 142.0), DEFAULT_SIZE, true), (458.0, 800.0, 300.0, 36.0));
    }

    #[test]
    fn in_cocoa_coordinates_the_top_edge_is_the_one_kept() {
        assert_eq!(refit_cocoa((458.0, 800.0, 300.0, 36.0), WIDE, false), (408.0, 694.0, 400.0, 142.0));
        assert_eq!(refit_cocoa((458.0, 100.0, 300.0, 36.0), WIDE, true), (408.0, 100.0, 400.0, 142.0));
    }

    #[test]
    fn only_the_resting_pill_is_ever_saved() {
        assert_eq!(resting((408.0, 24.0, 400.0, 142.0), false), HudFrame { x: 458.0, y: 24.0, width: 300.0, height: 36.0 });
        assert_eq!(resting((408.0, 694.0, 400.0, 142.0), true), HudFrame { x: 458.0, y: 800.0, width: 300.0, height: 36.0 });
        assert_eq!(resting((488.0, 24.0, 240.0, 40.0), false), HudFrame { x: 458.0, y: 24.0, width: 300.0, height: 36.0 });
    }

    #[test]
    fn command_bar_and_capture_menu_size_cleanly() {
        use super::{size_for_mode, CAPTURE_MENU_HEIGHT, COMMAND_BAR_SIZE};
        let idle = HudState::idle();
        assert_eq!(size_for_mode(&idle, 0, false, false, false, false), COMMAND_BAR_SIZE);
        assert_eq!(size_for_mode(&idle, 0, false, false, true, false), DEFAULT_SIZE);
        assert_eq!(size_for_mode(&idle, 0, false, false, false, true), (COMMAND_BAR_SIZE.0, CAPTURE_MENU_HEIGHT));
        // Recording ignores the idle capture menu.
        assert_eq!(size_for_mode(&state(Phase::Recording, Some("audio"), None), 0, false, false, true, true), BAR);
    }

    #[test]
    fn a_capture_happens_in_the_pill_whatever_the_bar_at_rest_is() {
        use super::{meeting_default, size_for_mode, COMMAND_BAR_SIZE, MINI_SIZE};
        assert_eq!(meeting_default(false), MEETING);
        assert_eq!(meeting_default(true), MEETING);
        assert_eq!(size_for_mode(&HudState::idle(), 0, false, false, false, false), COMMAND_BAR_SIZE);
        let talk = Some("audio");
        // Rest, recording, writing, the receipt and saved are one pill: nothing jumps sideways.
        for (phase, message) in [(Phase::Recording, None), (Phase::Transcribing, None), (Phase::Done, Some("hello there")), (Phase::Saved, None), (Phase::Failed, Some("No speech was heard"))] {
            for compact in [false, true] {
                assert_eq!(size_for_mode(&state(phase.clone(), talk, message), 0, false, false, compact, false), MINI_SIZE);
            }
        }
        // What opens under the row is the same with either bar at rest.
        for compact in [false, true] {
            assert_eq!(size_for_mode(&state(Phase::Done, talk, Some("hello there")), 0, true, false, compact, false), RESULT);
            assert_eq!(size_for_mode(&state(Phase::Done, Some("image"), None), 0, false, false, compact, false), SHOT);
        }
        // A failure too long for the pill's line gets the room to be read.
        let long = "The microphone stopped answering part way through, so nothing after the first minute was saved.";
        assert_eq!(size_for_mode(&state(Phase::Failed, talk, Some(long)), 0, false, false, false, false), WIDE);
    }
}
