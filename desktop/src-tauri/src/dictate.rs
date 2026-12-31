//! The dictation hotkey, owned here rather than by the launcher webview: one
//! place decides whether a press starts or stops a capture, and nothing on the
//! way opens the launcher or takes focus from the app being typed into.
//!
//! A tap toggles: press to start, press again to stop. Holding the key past
//! `HOLD_TO_TALK` turns the press into push-to-talk: letting go stops it.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use crate::audio::Captures;

/// A press held at least this long is push-to-talk; a shorter one is a tap.
const HOLD_TO_TALK: Duration = Duration::from_millis(350);

#[derive(Debug, Default)]
struct Press {
    /// When the press that started the current dictation went down.
    started_by: Option<Instant>,
    /// The key came up during a hold while the capture was still starting:
    /// stop it as soon as it is running.
    stop_when_ready: bool,
}

/// The hotkey is down. A held key can repeat its press; only the first counts.
static KEY_DOWN: AtomicBool = AtomicBool::new(false);
/// The same for the Talk to Eavesy shortcut, which records the same way.
static TALK_KEY_DOWN: AtomicBool = AtomicBool::new(false);
/// When each shortcut last went down (ms since `epoch()`), to tell a key repeat from
/// a fresh press after a release that never arrived.
static KEY_DOWN_AT: AtomicU64 = AtomicU64::new(0);
static TALK_KEY_DOWN_AT: AtomicU64 = AtomicU64::new(0);
/// Key-downs within this of the last press acted on may be the key repeating while
/// held. Set above the slowest "Delay until repeat" in Keyboard settings (an
/// estimate of about 2 s, not a documented figure), so a held key's first repeat
/// never looks like a fresh press.
const REPEAT_GAP_MS: u64 = 2_500;

static PRESS: Mutex<Press> = Mutex::new(Press { started_by: None, stop_when_ready: false });

fn press() -> std::sync::MutexGuard<'static, Press> {
    PRESS.lock().unwrap_or_else(|e| e.into_inner())
}

/// What a key press should do, given what is capturing now.
#[derive(Debug, PartialEq, Eq)]
enum OnPress {
    Start,
    Stop(String),
    /// A capture is starting: a second press must not start another.
    Ignore,
}

fn on_press(active: Option<String>, starting: bool) -> OnPress {
    match (active, starting) {
        (Some(id), _) => OnPress::Stop(id),
        (None, true) => OnPress::Ignore,
        (None, false) => OnPress::Start,
    }
}

/// Whether letting go of the key ends the dictation that press started.
fn release_stops(started_by: Option<Instant>, now: Instant) -> bool {
    started_by.is_some_and(|at| now.duration_since(at) >= HOLD_TO_TALK)
}

/// What letting go of the key does.
#[derive(Debug, PartialEq, Eq)]
enum OnRelease {
    Nothing,
    Stop(String),
    /// Held, but the capture is still starting: stop it once it runs.
    StopWhenReady,
}

fn on_release(started_by: Option<Instant>, now: Instant, active: Option<String>, starting: bool) -> OnRelease {
    if !release_stops(started_by, now) {
        return OnRelease::Nothing;
    }
    match active {
        Some(id) => OnRelease::Stop(id),
        None if starting => OnRelease::StopWhenReady,
        None => OnRelease::Nothing,
    }
}

#[cfg(target_os = "macos")]
pub fn holding_shortcut() -> bool {
    KEY_DOWN.load(Ordering::SeqCst) || TALK_KEY_DOWN.load(Ordering::SeqCst)
}

/// Forgets a key that is down: the shortcut was re-registered or suspended,
/// so its release may never arrive and must not leave the hotkey stuck.
pub fn reset_key() {
    KEY_DOWN.store(false, Ordering::SeqCst);
    TALK_KEY_DOWN.store(false, Ordering::SeqCst);
    *press() = Press::default();
}

#[cfg(target_os = "macos")]
pub fn capture_busy(app: &AppHandle) -> bool {
    let (active, starting) = active_session(app);
    active.is_some() || starting
}

fn active_session(app: &AppHandle) -> (Option<String>, bool) {
    let captures = app.state::<Captures>();
    let active = captures.0.lock().unwrap_or_else(|e| e.into_inner()).keys().next().cloned();
    (active, captures.is_starting())
}

/// Whether `session_id` is the capture being recorded right now.
pub fn is_dictating(app: &AppHandle, session_id: &str) -> bool {
    active_session(app).0.as_deref() == Some(session_id)
}

/// The dictation hotkey went down.
pub fn key_down(app: &AppHandle) {
    if !take_press(app, &KEY_DOWN, &KEY_DOWN_AT) {
        return;
    }
    pressed(app, true, Purpose::Words);
}

/// The Talk to Eavesy shortcut went down: like dictation, but the words go to Eavesy.
pub fn talk_key_down(app: &AppHandle) {
    if !take_press(app, &TALK_KEY_DOWN, &TALK_KEY_DOWN_AT) {
        return;
    }
    pressed(app, true, Purpose::Eavesy);
}

/// Whether this key-down is a press to act on, marking the key down and, if so, when.
fn take_press(app: &AppHandle, down: &AtomicBool, accepted_at: &AtomicU64) -> bool {
    static EPOCH: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    let now = EPOCH.get_or_init(Instant::now).elapsed().as_millis() as u64 + REPEAT_GAP_MS + 1;
    let was_down = down.swap(true, Ordering::SeqCst);
    let gap = now.saturating_sub(accepted_at.load(Ordering::SeqCst));
    let busy = was_down && {
        let (active, starting) = active_session(app);
        active.is_some() || starting
    };
    let take = accept_press(was_down, gap, busy);
    if take {
        if was_down {
            tracing::info!("shortcut pressed again without a release; treating it as a new press");
        }
        accepted_at.store(now, Ordering::SeqCst);
    }
    take
}

/// A key-down while the key is still marked down is either the key repeating while
/// it's held or a release that never arrived (say another app grabbed the same
/// combo). Ignoring the latter left the shortcut dead, so it's taken as a new press
/// once nothing is recording or opening and the last press acted on (not the last
/// repeat, so steady tapping still gets through) is longer ago than a held key takes
/// to start repeating.
fn accept_press(was_down: bool, gap_since_accepted_ms: u64, busy: bool) -> bool {
    !was_down || (gap_since_accepted_ms > REPEAT_GAP_MS && !busy)
}

/// The Talk to Eavesy shortcut came up.
pub fn talk_key_up(app: &AppHandle) {
    TALK_KEY_DOWN.store(false, Ordering::SeqCst);
    released(app);
    #[cfg(target_os = "macos")]
    crate::hotkeys::request_profile_refresh();
}

/// The dictation hotkey came up.
pub fn key_up(app: &AppHandle) {
    KEY_DOWN.store(false, Ordering::SeqCst);
    released(app);
    #[cfg(target_os = "macos")]
    crate::hotkeys::request_profile_refresh();
}

/// What a recording is for, if this press starts one.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Purpose {
    /// Words for the app in front, or for a question Eavesy just read out.
    Words,
    /// A message to Eavesy.
    Eavesy,
    /// An answer to this item on the bar.
    Answer(u64),
}

/// `can_hold`: a real key press, whose release can end a push-to-talk.
fn pressed(app: &AppHandle, can_hold: bool, purpose: Purpose) {
    let at = Instant::now();
    let app = app.clone();
    std::thread::spawn(move || {
        let (active, starting) = active_session(&app);
        match on_press(active, starting) {
            // A second tap while the mic is still opening: stop as soon as it is open.
            OnPress::Ignore => press().stop_when_ready = true,
            OnPress::Stop(id) => {
                *press() = Press::default();
                crate::hud::show_stopping(&app, &id);
                note_press_in_background();
                stop(&app, id);
            }
            OnPress::Start => {
                *press() = Press { started_by: can_hold.then_some(at), stop_when_ready: false };
                start(&app, at, purpose, can_hold);
            }
        }
    });
}

/// Ends a push-to-talk dictation; a tap leaves it running.
fn released(app: &AppHandle) {
    let released_at = Instant::now();
    let mut state = press();
    let started_by = state.started_by.take();
    let (active, starting) = active_session(app);
    match on_release(started_by, Instant::now(), active, starting) {
        OnRelease::Nothing => {}
        OnRelease::StopWhenReady => state.stop_when_ready = true,
        OnRelease::Stop(id) => {
            crate::performance::released(&id, started_by, released_at);
            drop(state);
            let app = app.clone();
            std::thread::spawn(move || {
                crate::hud::show_stopping(&app, &id);
                note_press_in_background();
                stop(&app, id);
            });
        }
    }
}

/// Return (⌘Return with `command`) went down. While the app in front holds
/// a dictation's words as they were typed live, that is the user sending
/// them, and the draft must not go out as heard: the key is held back
/// (true) to be pressed again once the finished words are in
/// (`dictation::deliver_dictation`). A hands-free dictation still being
/// heard stops here; a held push-to-talk goes on until the key is let go; one
/// already stopped just has its finished words waited for. Called from a key
/// tap, so it only reads state and hands the stop to a thread.
pub fn send_on_return(app: &AppHandle, command: bool) -> bool {
    let Some((front, _)) = crate::app_menu::frontmost() else { return false };
    // A Return already held there: this one must not send the draft either.
    if crate::live_typing::holding_for(front) {
        return true;
    }
    // Stopped, its finished words not in yet: this Return waits for them.
    if let Some(id) = crate::live_typing::finishing_in(front) {
        crate::live_typing::hold_send(&id, command, front);
        return true;
    }
    let Some(id) = crate::live_typing::typed_into_field() else { return false };
    if crate::dictation::target_pid(&id) != Some(front) || crate::dictation::words_go_elsewhere(&id).is_some() {
        return false;
    }
    if !crate::live_typing::hold_send(&id, command, front) {
        return true;
    }
    // Held push-to-talk: letting go of the key is how it ends.
    if press().started_by.is_some() {
        return true;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        // Already stopping (a Return while it is written down): it just waits.
        if active_session(&app).0.as_deref() != Some(id.as_str()) {
            return;
        }
        *press() = Press::default();
        crate::hud::show_stopping(&app, &id);
        stop(&app, id);
    });
    true
}

/// A press that toggles without a release (Fn tap, menu bar).
pub fn toggle(app: &AppHandle) {
    pressed(app, false, Purpose::Words);
}

/// The mic button on an agent's question: starts a dictation that answers it, or stops
/// the one that's open.
pub fn toggle_answer(app: &AppHandle, item: u64) {
    pressed(app, false, Purpose::Answer(item));
}

/// Talk to Eavesy as a toggle: the fn tap on macOS, and the Eavesy tab's mic button
/// on any platform.
pub fn toggle_talk(app: &AppHandle) {
    pressed(app, false, Purpose::Eavesy);
}

/// You've finished telling Eavesy something: ends the recording, as Stop does. False
/// while the key is still held, since letting go of it is how that ends.
pub fn finish_talk(app: &AppHandle, session_id: &str) -> bool {
    {
        let mut state = press();
        if state.started_by.is_some() {
            return false;
        }
        *state = Press::default();
    }
    if is_dictating(app, session_id) {
        crate::hud::show_stopping(app, session_id);
        stop(app, session_id.to_string());
    }
    true
}

/// Where the cursor is right now: the paste goes back there. Looking it up
/// can take a while in some apps, so it never holds up the mic or the stop;
/// whoever needs the target looks it up afresh if this hasn't finished.
fn note_press_in_background() {
    std::thread::spawn(crate::dictation::note_shortcut_press);
}

fn start(app: &AppHandle, pressed_at: Instant, purpose: Purpose, can_hold: bool) {
    let for_eavesy = purpose == Purpose::Eavesy;
    // Decided before Eavesy stops talking: a dictation that starts over (or
    // just after) a question it read out answers that question's card. Talking
    // to Eavesy is never an answer to a card.
    let answering = match purpose {
        Purpose::Eavesy => None,
        Purpose::Words => crate::agents::claim_dictation(None),
        Purpose::Answer(item) => crate::agents::claim_dictation(Some(item)),
    };
    // You're talking: Eavesy stops talking.
    crate::assistant::voice::hush(app);
    // However start ends, the next recording isn't taken for Eavesy's by mistake.
    struct Started;
    impl Drop for Started {
        fn drop(&mut self) {
            crate::assistant::voice::cancel();
        }
    }
    let _started = for_eavesy.then(|| {
        crate::assistant::voice::begin();
        Started
    });
    // Say "Starting…" at once: the engine takes a moment to open the mic. The
    // red state, the timer and the start sound wait until it really is open.
    crate::hud::set_state(app, crate::hud::HudState {
        phase: crate::hud::Phase::Recording,
        session_id: None,
        mode: Some(if for_eavesy { crate::assistant::voice::MODE } else { "audio" }.to_string()),
        started_at_ms: None,
        message: None,
        notice: None,
    });
    note_press_in_background();
    let result = crate::audio::start_audio_capture(
        app,
        &app.state::<Captures>(),
        Some("mic".to_string()),
        None,
        Some(true),
        None,
        pressed_at,
    );
    match result {
        Ok(session) => {
            if for_eavesy {
                crate::assistant::voice::bind(&session.session_id);
                crate::assistant::listening::start(app, &session.session_id);
                // Once the mic is open, so a failure stays on the pill, over the app you're in.
                crate::spotlight::open_to_talk(app);
            }
            if let Some(claim) = answering {
                crate::agents::answer_with(&session.session_id, claim);
                crate::agents::listening(app, claim);
                // Say so on the pill: these words go to the card, not the app in front.
                use tauri::Emitter;
                let _ = app.emit(
                    crate::hud::EVENT_ANSWERING,
                    serde_json::json!({ "sessionId": session.session_id, "name": crate::agents::answering_name(claim) }),
                );
            }
            // Which mode started, and how: Talk, Talk to Eavesy, or a Talk an agent's
            // card took as its answer. "key" can be held (push-to-talk); "tap" toggles.
            let mode = if for_eavesy { "eavesy" } else if answering.is_some() { "card_answer" } else { "talk" };
            crate::telemetry::track(
                "dictation_started",
                serde_json::json!({ "mode": mode, "input": if can_hold { "key" } else { "tap" } }),
            );
            crate::projects::assign_in_background(app, &session.session_id);
            let stop_now = std::mem::take(&mut press().stop_when_ready);
            if stop_now {
                stop(app, session.session_id);
            }
        }
        Err(error) => {
            crate::assistant::voice::cancel();
            *press() = Press::default();
            crate::hud::set_state(app, crate::hud::HudState {
                phase: crate::hud::Phase::Failed,
                session_id: None,
                mode: None,
                started_at_ms: None,
                message: Some(error),
                notice: None,
            });
        }
    }
}

fn stop(app: &AppHandle, session_id: String) {
    crate::performance::stopping(&session_id);
    // Failures are reported by the stop itself (HUD and telemetry).
    let _ = crate::audio::stop_capture(app.clone(), app.state::<Captures>(), session_id);
    crate::agents::dictation_ended(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lost_release_recovers_but_a_held_key_repeating_does_not() {
        // A normal press.
        assert!(accept_press(false, 0, false));
        // The key repeating while held, or anything while a recording is open or opening.
        assert!(!accept_press(true, 300, false));
        assert!(!accept_press(true, REPEAT_GAP_MS, false));
        assert!(!accept_press(true, 10_000, true));
        // Release lost: the next press after the repeat window gets through, and so
        // does each later tap, since the gap runs from the last press acted on.
        assert!(accept_press(true, REPEAT_GAP_MS + 1, false));
        assert!(accept_press(true, 2 * REPEAT_GAP_MS, false));
    }

    #[test]
    fn a_press_stops_what_runs_starts_otherwise_and_never_starts_twice() {
        assert_eq!(on_press(None, false), OnPress::Start);
        assert_eq!(on_press(Some("a".into()), false), OnPress::Stop("a".into()));
        assert_eq!(on_press(None, true), OnPress::Ignore);
        assert_eq!(on_press(Some("a".into()), true), OnPress::Stop("a".into()));
    }

    #[test]
    fn letting_go_after_a_hold_stops_now_or_once_the_capture_runs() {
        let now = Instant::now();
        let held = Some(now);
        let later = now + Duration::from_millis(800);
        assert_eq!(on_release(held, later, Some("a".into()), false), OnRelease::Stop("a".into()));
        assert_eq!(on_release(held, later, None, true), OnRelease::StopWhenReady);
        assert_eq!(on_release(held, later, None, false), OnRelease::Nothing);
        // A tap, or a toggle that never armed a hold, leaves it running.
        assert_eq!(on_release(held, now + Duration::from_millis(100), Some("a".into()), false), OnRelease::Nothing);
        assert_eq!(on_release(None, later, Some("a".into()), false), OnRelease::Nothing);
    }

    #[test]
    fn a_reset_unsticks_a_key_whose_release_was_lost() {
        KEY_DOWN.store(true, Ordering::SeqCst);
        reset_key();
        assert!(!KEY_DOWN.load(Ordering::SeqCst));
    }

    #[test]
    fn a_hold_stops_on_release_and_a_tap_does_not() {
        let now = Instant::now();
        assert!(!release_stops(None, now));
        assert!(!release_stops(Some(now), now + Duration::from_millis(120)));
        assert!(release_stops(Some(now), now + Duration::from_millis(600)));
    }
}
