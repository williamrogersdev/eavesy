//! Follows what you're telling Eavesy, so it gets to work while you're still talking and
//! doesn't need a press on Stop when you're done. Goes by the words recognized on this Mac and the mic's level. With no
//! words recognized here, Stop or the shortcut ends it, as before.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::AppHandle;

use crate::captions::{Caption, ACTIVE_RMS};

/// Quiet for this long is enough to start on what you've said, while you go on.
const PAUSE: Duration = Duration::from_millis(600);
/// Quiet for this long after your last word is the end.
const DONE: Duration = Duration::from_millis(1_200);
/// The same when the words stop in the middle: "open Linear and…".
const MID_SENTENCE: Duration = Duration::from_millis(3_000);
/// No new words for this long is the end in a room that never goes quiet.
const NOISY: Duration = Duration::from_millis(4_000);
/// How much longer the mic stays open after you press Stop on what Eavesy is doing.
const AFTER_STOP: Duration = Duration::from_secs(4);
/// How long after your last word the mic stays open while Eavesy works on it, so you can
/// say "stop" or change your mind. It closes sooner, once Eavesy is done.
const WHILE_IT_WORKS: Duration = Duration::from_secs(30);
const CHECK_EVERY: Duration = Duration::from_millis(100);

/// Words nobody ends a request on.
const LEADS_ON: [&str; 37] = [
    "a", "an", "and", "the", "to", "of", "in", "on", "at", "for", "from", "with", "into", "or", "but", "so", "then", "if", "when", "because", "my", "your", "his", "her", "their", "our", "is",
    "are", "called", "named", "saying", "says", "by", "about", "um", "uh", "also",
];

struct Ear {
    session_id: String,
    phrases: Vec<Caption>,
    last_word: Instant,
    last_sound: Instant,
    started: Instant,
    /// Set by a Stop.
    stop: Option<Stop>,
}

/// What you'd said when you pressed Stop.
struct Stop {
    /// Into the recording. Phrases that end by then were said before it, whenever the recognizer settles them.
    at_ms: i64,
    phrases: Vec<Caption>,
}

/// Puts a phrase in, or the recognizer's new version of it. True when the words are new.
fn put(phrases: &mut Vec<Caption>, caption: &Caption) -> bool {
    let Some(phrase) = phrases.iter_mut().find(|phrase| crate::captions::same_phrase(phrase, caption)) else {
        phrases.push(caption.clone());
        return true;
    };
    let new = words(&phrase.text) != words(&caption.text);
    // A quick draft doesn't replace what the accurate recognizer heard.
    if phrase.preview || !caption.preview {
        *phrase = caption.clone();
    }
    new
}

fn joined(mut phrases: Vec<&Caption>) -> String {
    phrases.sort_by_key(|phrase| (phrase.start_ms, phrase.end_ms));
    phrases.iter().map(|phrase| phrase.text.trim()).collect::<Vec<_>>().join(" ")
}

static EAR: Mutex<Option<Ear>> = Mutex::new(None);

fn ear() -> std::sync::MutexGuard<'static, Option<Ear>> {
    EAR.lock().unwrap_or_else(|e| e.into_inner())
}

fn words(text: &str) -> Vec<String> {
    text.to_lowercase().split(|c: char| !c.is_alphanumeric() && c != '\'').filter(|word| !word.is_empty()).map(str::to_string).collect()
}

/// Whether more has to follow this.
fn leads_on(text: &str) -> bool {
    if text.trim_end().ends_with([',', ':', '…', '-']) {
        return true;
    }
    let mut words = words(text);
    // "Open Notes, please" is done. "Please" that starts a sentence isn't.
    if words.last().is_some_and(|word| word == "please") {
        words.pop();
        let sentence = text.trim_end().trim_end_matches(|c: char| !c.is_alphanumeric());
        let before = sentence.rsplit_once(char::is_whitespace).map_or("", |(before, _)| before.trim_end());
        if before.is_empty() || before.ends_with(['.', '!', '?']) {
            return true;
        }
    }
    words.last().is_some_and(|word| LEADS_ON.contains(&word.as_str()))
}

impl Ear {
    fn new(session_id: &str, now: Instant) -> Self {
        Ear { session_id: session_id.into(), phrases: Vec::new(), last_word: now, last_sound: now, started: now, stop: None }
    }

    /// New words, or a change to the ones already heard. The recognizer settling a phrase
    /// with the same words in it isn't you talking.
    fn heard(&mut self, caption: &Caption, now: Instant) {
        if caption.session_id != self.session_id || caption.track != "mic" || words(&caption.text).is_empty() {
            return;
        }
        let old = self.stop.as_mut().filter(|stop| caption.end_ms <= stop.at_ms).map(|stop| put(&mut stop.phrases, caption)).is_some();
        // Words from before a Stop, settling after it, aren't you talking again.
        if put(&mut self.phrases, caption) && !old {
            self.last_word = now;
        }
    }

    fn finished(&self, now: Instant) -> bool {
        let Some(last) = self.phrases.iter().max_by_key(|phrase| phrase.start_ms) else { return false };
        now.duration_since(self.last_word) >= NOISY || self.quiet(now) >= if leads_on(&last.text) { MID_SENTENCE } else { DONE }
    }

    /// Whether to close the mic.
    fn over(&self, now: Instant, working: bool) -> bool {
        self.finished(now) && !(working && now.duration_since(self.last_word) < WHILE_IT_WORKS)
    }

    fn stopped(&mut self, now: Instant) {
        self.last_word = now + AFTER_STOP;
        self.stop = Some(Stop { at_ms: now.duration_since(self.started).as_millis() as i64, phrases: self.phrases.clone() });
    }

    fn before_stop(&self) -> Option<String> {
        self.stop.as_ref().map(|stop| joined(stop.phrases.iter().collect()))
    }

    fn quiet(&self, now: Instant) -> Duration {
        now.duration_since(self.last_sound).min(now.duration_since(self.last_word))
    }

    /// What you've said that's enough to start on: all of it at a pause, or the sentences
    /// you've finished while you talk on.
    fn so_far(&self, now: Instant) -> Option<String> {
        let mut heard: Vec<&Caption> = self.phrases.iter().filter(|phrase| !phrase.preview).collect();
        heard.sort_by_key(|phrase| (phrase.start_ms, phrase.end_ms));
        if self.quiet(now) < PAUSE {
            let settled = heard.iter().take_while(|phrase| phrase.is_final).count();
            heard.truncate(settled);
            while heard.last().is_some_and(|phrase| !phrase.text.trim_end().ends_with(['.', '!', '?'])) {
                heard.pop();
            }
        }
        let text = joined(heard);
        // One word alone is "okay" more often than something to do.
        (words(&text).len() > 1 && !leads_on(&text)).then_some(text)
    }
}

/// The mic is open for a message to Eavesy: ends it when you've finished talking.
pub fn start(app: &AppHandle, session_id: &str) {
    *ear() = Some(Ear::new(session_id, Instant::now()));
    let (app, session_id) = (app.clone(), session_id.to_string());
    std::thread::spawn(move || loop {
        std::thread::sleep(CHECK_EVERY);
        // Stopped another way, or cancelled, or another recording took over.
        if !crate::dictate::is_dictating(&app, &session_id) {
            ear().take_if(|ear| ear.session_id == session_id);
            return;
        }
        let now = Instant::now();
        let working = super::voice::hearing().as_deref() == Some(session_id.as_str()) && super::thread::working(&app);
        let (over, so_far) = match ear().as_ref() {
            Some(ear) if ear.session_id == session_id => (ear.over(now, working), ear.so_far(now)),
            _ => return,
        };
        if let Some(so_far) = so_far {
            super::voice::hear(&app, &session_id, &so_far);
        }
        // While the key is held, letting go is how it ends.
        if over && crate::dictate::finish_talk(&app, &session_id) {
            ear().take_if(|ear| ear.session_id == session_id);
            return;
        }
    });
}

/// Whether you're in the middle of saying something to Eavesy: the mic can be open longer.
pub fn talking() -> bool {
    ear().as_ref().is_some_and(|ear| !ear.finished(Instant::now()))
}

/// A caption from the capture engine. Quick: the engine's reader calls this.
pub fn caption(caption: &Caption) {
    if let Some(ear) = ear().as_mut() {
        ear.heard(caption, Instant::now());
    }
}

/// You stopped what Eavesy was doing but the mic is still open: leaves you time to say
/// what you want instead. Answers with all it has heard, drafts too.
pub fn stopped(session_id: &str) -> Option<String> {
    let mut ear = ear();
    let ear = ear.as_mut().filter(|ear| ear.session_id == session_id)?;
    ear.stopped(Instant::now());
    ear.before_stop()
}

/// What you'd said when you pressed Stop, as the recognizer has it by now.
pub fn before_stop(session_id: &str) -> Option<String> {
    ear().as_ref().filter(|ear| ear.session_id == session_id)?.before_stop()
}

/// The mic's level, ten times a second.
pub fn level(session_id: &str, rms: f64) {
    if rms < ACTIVE_RMS {
        return;
    }
    if let Some(ear) = ear().as_mut().filter(|ear| ear.session_id == session_id) {
        ear.last_sound = Instant::now();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(text: &str, start_ms: i64, is_final: bool) -> Caption {
        Caption { session_id: "s".into(), track: "mic".into(), text: text.into(), is_final, start_ms, end_ms: start_ms + 1_000, preview: false }
    }

    fn after(ear: &Ear, start: Instant, ms: u64) -> bool {
        ear.finished(start + Duration::from_millis(ms))
    }

    #[test]
    fn ends_once_you_have_said_something_and_gone_quiet() {
        let start = Instant::now();
        let mut ear = Ear::new("s", start);
        // Still thinking what to say, however long that takes.
        assert!(!after(&ear, start, 60_000));
        ear.heard(&said("open Linear", 0, false), start);
        assert!(!after(&ear, start, 1_100));
        assert!(after(&ear, start, 1_200));
    }

    #[test]
    fn waits_longer_when_the_words_stop_in_the_middle() {
        let start = Instant::now();
        for text in ["open Linear and", "make a note called", "add milk,", "Um", "Please", "Open Notes. Please", "open Notes and please"] {
            let mut ear = Ear::new("s", start);
            ear.heard(&said(text, 0, false), start);
            assert!(!after(&ear, start, 2_900), "{text}");
            assert!(after(&ear, start, 3_000), "{text}");
        }
    }

    #[test]
    fn a_please_at_the_end_is_the_end() {
        let start = Instant::now();
        for text in ["Open the calculator please", "Open Notes, please."] {
            let mut ear = Ear::new("s", start);
            ear.heard(&said(text, 0, false), start);
            assert!(after(&ear, start, 1_200), "{text}");
        }
    }

    #[test]
    fn sound_holds_it_open_but_a_noisy_room_does_not_forever() {
        let start = Instant::now();
        let mut ear = Ear::new("s", start);
        ear.heard(&said("open Linear", 0, false), start);
        ear.last_sound = start + Duration::from_millis(3_500);
        assert!(!after(&ear, start, 3_600));
        assert!(after(&ear, start, 4_000));
    }

    #[test]
    fn settling_the_same_words_is_not_more_talking() {
        let start = Instant::now();
        let later = start + Duration::from_millis(1_000);
        let mut ear = Ear::new("s", start);
        ear.heard(&said("open linear", 0, false), start);
        ear.heard(&said("Open Linear.", 0, true), later);
        assert!(after(&ear, start, 1_200));
        ear.heard(&said("Open Linear today.", 0, true), later);
        assert!(!after(&ear, start, 2_100));
    }

    #[test]
    fn starts_at_a_pause_or_on_the_sentences_you_have_finished() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut ear = Ear::new("s", start);
        ear.heard(&said("Open Linear.", 0, true), start);
        // Still talking, and the first sentence is clear.
        ear.heard(&said("then find the", 2_000, false), at(100));
        assert_eq!(ear.so_far(at(200)).as_deref(), Some("Open Linear."));
        // A pause in the middle of a sentence isn't one to start on.
        assert_eq!(ear.so_far(at(900)), None);
        ear.heard(&said("then find the login bug", 2_000, false), at(1_000));
        assert_eq!(ear.so_far(at(1_600)).as_deref(), Some("Open Linear. then find the login bug"));
        // A draft from the quick recognizer waits for the accurate one.
        ear.heard(&Caption { preview: true, ..said("and closet", 5_000, false) }, at(1_700));
        assert_eq!(ear.so_far(at(2_400)).as_deref(), Some("Open Linear. then find the login bug"));

        let mut ear = Ear::new("s", start);
        ear.heard(&said("Okay.", 0, true), start);
        assert_eq!(ear.so_far(at(1_000)), None);
    }

    #[test]
    fn stays_open_while_eavesy_works_on_it() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut ear = Ear::new("s", start);
        ear.heard(&said("open Linear", 0, false), start);
        assert!(!ear.over(at(1_300), true));
        assert!(ear.over(at(1_300), false));
        // Not for good: a room goes on making noise.
        assert!(!ear.over(at(29_000), true));
        assert!(ear.over(at(30_000), true));
        ear.heard(&said("stop", 28_000, false), at(28_000));
        assert!(!ear.over(at(31_000), true));
    }

    #[test]
    fn a_stop_leaves_time_to_say_something_else() {
        let start = Instant::now();
        let mut ear = Ear::new("s", start);
        ear.heard(&said("Open Linear.", 0, true), start);
        ear.stopped(start);
        assert!(!after(&ear, start, 5_000));
        assert!(after(&ear, start, 5_200));
        ear.heard(&said("Open Notes.", 3_000, true), start + Duration::from_secs(3));
        assert!(after(&ear, start, 4_200));
    }

    #[test]
    fn words_from_before_a_stop_can_settle_after_it() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut ear = Ear::new("s", start);
        ear.heard(&Caption { preview: true, ..said("open lin", 0, false) }, at(900));
        ear.stopped(at(1_500));
        assert_eq!(ear.before_stop().as_deref(), Some("open lin"));
        // The accurate recognizer catches up: the same words, and not you talking again.
        ear.heard(&said("Open Linear today.", 0, true), at(1_700));
        assert_eq!(ear.before_stop().as_deref(), Some("Open Linear today."));
        assert!(!after(&ear, start, 5_500));
        // Said after it.
        ear.heard(&said("Open Notes.", 2_000, true), at(3_000));
        assert_eq!(ear.before_stop().as_deref(), Some("Open Linear today."));
        assert_eq!(ear.so_far(at(3_700)).as_deref(), Some("Open Linear today. Open Notes."));
        assert!(after(&ear, start, 4_200));
    }

    #[test]
    fn only_your_own_voice_in_this_recording_counts() {
        let start = Instant::now();
        let mut ear = Ear::new("s", start);
        ear.heard(&Caption { session_id: "other".into(), ..said("hello", 0, false) }, start);
        ear.heard(&Caption { track: "system".into(), ..said("hello", 0, false) }, start);
        ear.heard(&said(" … ", 0, false), start);
        assert!(!after(&ear, start, 60_000));
    }
}
