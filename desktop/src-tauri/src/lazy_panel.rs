//! The handshake for a panel built on first use instead of at launch.
//!
//! A hidden panel's web view is its own process, tens of MB, so the clipboard
//! panel and the sessions drawer are built the first time they're asked for.
//! Until their page says it is listening, an open can't be shown (it would be
//! blank) or announced (the page would miss the event). The [`Gate`] holds
//! that open until then, and keeps only what the user last asked for.

use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long an open waits for its page. Past this the user has given up on
/// it, and a page that finally loads doesn't pop a panel up out of nowhere.
pub const PATIENCE: Duration = Duration::from_secs(10);

/// What a shortcut press or click should do with the panel.
#[derive(Debug, PartialEq, Eq)]
pub enum Open<T> {
    /// Its page is listening: show it now.
    Show(T),
    /// No panel yet: build it. The open waits for the page.
    Build,
    /// Built, but the page isn't listening yet: the open waits.
    Wait,
    /// The same open was already waiting: pressing again cancels it, as it
    /// would close an open panel.
    Cancelled,
}

struct State<T> {
    ready: bool,
    waiting: Option<(T, Instant)>,
}

pub struct Gate<T> {
    state: Mutex<State<T>>,
}

impl<T: PartialEq> Gate<T> {
    pub const fn new() -> Self {
        Gate { state: Mutex::new(State { ready: false, waiting: None }) }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State<T>> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// An open was asked for. `built` says whether the panel exists;
    /// `toggle` whether pressing it again should cancel a waiting open.
    pub fn open(&self, request: T, built: bool, toggle: bool, now: Instant) -> Open<T> {
        let mut state = self.state();
        if built && state.ready {
            state.waiting = None;
            return Open::Show(request);
        }
        if !built {
            // Nothing is listening for a panel that isn't there.
            state.ready = false;
        }
        let same = matches!(&state.waiting, Some((waiting, at)) if *waiting == request && now.duration_since(*at) < PATIENCE);
        if toggle && same {
            state.waiting = None;
            return Open::Cancelled;
        }
        state.waiting = Some((request, now));
        if built { Open::Wait } else { Open::Build }
    }

    /// Building the panel failed: the waiting open goes with it.
    pub fn failed(&self) {
        let mut state = self.state();
        state.ready = false;
        state.waiting = None;
    }

    /// The panel was closed, or asked to close: an open still waiting for
    /// its page is cancelled too.
    pub fn dismissed(&self) {
        self.state().waiting = None;
    }

    /// The page is listening. Returns the open to show now, if one is
    /// waiting and the user asked for it recently enough.
    pub fn ready(&self, now: Instant) -> Option<T> {
        let mut state = self.state();
        state.ready = true;
        let (request, at) = state.waiting.take()?;
        (now.duration_since(at) < PATIENCE).then_some(request)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn later(at: Instant, ms: u64) -> Instant {
        at + Duration::from_millis(ms)
    }

    #[test]
    fn the_first_open_builds_and_is_shown_when_the_page_is_ready() {
        let gate = Gate::new();
        let t = Instant::now();
        assert_eq!(gate.open("history", false, true, t), Open::Build);
        assert_eq!(gate.ready(later(t, 400)), Some("history"));
        assert_eq!(gate.open("history", true, true, later(t, 900)), Open::Show("history"));
    }

    #[test]
    fn a_second_open_before_the_page_is_ready_waits_and_the_last_one_wins() {
        let gate = Gate::new();
        let t = Instant::now();
        assert_eq!(gate.open("history", false, true, t), Open::Build);
        assert_eq!(gate.open("captures", true, true, later(t, 100)), Open::Wait);
        assert_eq!(gate.ready(later(t, 300)), Some("captures"));
        // Shown once: a later ready (a reload) shows nothing.
        assert_eq!(gate.ready(later(t, 600)), None);
    }

    #[test]
    fn pressing_the_same_shortcut_again_before_the_page_is_ready_cancels() {
        let gate = Gate::new();
        let t = Instant::now();
        assert_eq!(gate.open("history", false, true, t), Open::Build);
        assert_eq!(gate.open("history", true, true, later(t, 200)), Open::Cancelled);
        assert_eq!(gate.ready(later(t, 400)), None);
    }

    #[test]
    fn an_explicit_open_of_the_same_view_does_not_cancel() {
        let gate = Gate::new();
        let t = Instant::now();
        assert_eq!(gate.open("history", false, false, t), Open::Build);
        assert_eq!(gate.open("history", true, false, later(t, 200)), Open::Wait);
        assert_eq!(gate.ready(later(t, 400)), Some("history"));
    }

    #[test]
    fn a_dismiss_before_the_page_is_ready_cancels_the_open() {
        let gate = Gate::new();
        let t = Instant::now();
        gate.open("history", false, true, t);
        gate.dismissed();
        assert_eq!(gate.ready(later(t, 400)), None);
    }

    #[test]
    fn an_open_the_page_took_too_long_for_is_dropped() {
        let gate = Gate::new();
        let t = Instant::now();
        gate.open("history", false, true, t);
        assert_eq!(gate.ready(t + PATIENCE), None);
    }

    #[test]
    fn a_failed_build_drops_the_open_and_the_next_one_builds_again() {
        let gate = Gate::new();
        let t = Instant::now();
        gate.open("history", false, true, t);
        gate.failed();
        assert_eq!(gate.open("history", false, true, later(t, 100)), Open::Build);
        gate.failed();
        assert_eq!(gate.ready(later(t, 200)), None);
    }

    #[test]
    fn a_panel_that_is_gone_is_not_ready_any_more() {
        let gate = Gate::new();
        let t = Instant::now();
        gate.open((), false, true, t);
        assert_eq!(gate.ready(later(t, 100)), Some(()));
        // The window went away: the next open builds and waits again.
        assert_eq!(gate.open((), false, true, later(t, 200)), Open::Build);
        assert_eq!(gate.open((), true, false, later(t, 300)), Open::Wait);
    }
}
