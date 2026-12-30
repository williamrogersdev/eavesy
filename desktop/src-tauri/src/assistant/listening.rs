//! Knows when you've finished telling Eavesy something, so it gets to work without a
//! press on Stop. Goes by the words recognized on this Mac and the mic's level. With no
//! words recognized here, Stop or the shortcut ends it, as before.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::AppHandle;

use crate::captions::{Caption, ACTIVE_RMS};

/// Quiet for this long after your last word is the end.
const DONE: Duration = Duration::from_millis(1_200);
/// The same when the words stop in the middle: "open Linear and…".
const MID_SENTENCE: Duration = Duration::from_millis(3_000);
/// No new words for this long is the end in a room that never goes quiet.
const NOISY: Duration = Duration::from_millis(4_000);
const CHECK_EVERY: Duration = Duration::from_millis(100);

/// Words nobody ends a request on.
const LEADS_ON: [&str; 38] = [
    "a", "an", "and", "the", "to", "of", "in", "on", "at", "for", "from", "with", "into", "or", "but", "so", "then", "if", "when", "because", "my", "your", "his", "her", "their", "our", "is",
    "are", "called", "named", "saying", "says", "by", "about", "um", "uh", "please", "also",
];

struct Ear {
    session_id: String,
    phrases: Vec<Caption>,
    last_word: Instant,
    last_sound: Instant,
}

static EAR: Mutex<Option<Ear>> = Mutex::new(None);

fn ear() -> std::sync::MutexGuard<'static, Option<Ear>> {
    EAR.lock().unwrap_or_else(|e| e.into_inner())
}

fn words(text: &str) -> Vec<String> {
    text.to_lowercase().split(|c: char| !c.is_alphanumeric() && c != '\'').filter(|word| !word.is_empty()).map(str::to_string).collect()
}

impl Ear {
    fn new(session_id: &str, now: Instant) -> Self {
        Ear { session_id: session_id.into(), phrases: Vec::new(), last_word: now, last_sound: now }
    }

    /// New words, or a change to the ones already heard. The recognizer settling a phrase
    /// with the same words in it isn't you talking.
    fn heard(&mut self, caption: &Caption, now: Instant) {
        if caption.session_id != self.session_id || caption.track != "mic" || words(&caption.text).is_empty() {
            return;
        }
        match self.phrases.iter_mut().find(|phrase| crate::captions::same_phrase(phrase, caption)) {
            Some(phrase) => {
                if words(&phrase.text) != words(&caption.text) {
                    self.last_word = now;
                }
                *phrase = caption.clone();
            }
            None => {
                self.phrases.push(caption.clone());
                self.last_word = now;
            }
        }
    }

    fn finished(&self, now: Instant) -> bool {
        let Some(last) = self.phrases.iter().max_by_key(|phrase| phrase.start_ms) else { return false };
        let ending = words(&last.text);
        let leads_on = last.text.trim_end().ends_with([',', ':', '…', '-']) || ending.last().is_some_and(|word| LEADS_ON.contains(&word.as_str()));
        let (silent, wordless) = (now.duration_since(self.last_sound), now.duration_since(self.last_word));
        wordless >= NOISY || silent.min(wordless) >= if leads_on { MID_SENTENCE } else { DONE }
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
        let finished = match ear().as_ref() {
            Some(ear) if ear.session_id == session_id => ear.finished(Instant::now()),
            _ => return,
        };
        // While the key is held, letting go is how it ends.
        if finished && crate::dictate::finish_talk(&app, &session_id) {
            ear().take_if(|ear| ear.session_id == session_id);
            return;
        }
    });
}

/// A caption from the capture engine. Quick: the engine's reader calls this.
pub fn caption(caption: &Caption) {
    if let Some(ear) = ear().as_mut() {
        ear.heard(caption, Instant::now());
    }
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
        for text in ["open Linear and", "make a note called", "add milk,", "Um"] {
            let mut ear = Ear::new("s", start);
            ear.heard(&said(text, 0, false), start);
            assert!(!after(&ear, start, 2_900), "{text}");
            assert!(after(&ear, start, 3_000), "{text}");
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
    fn only_your_own_voice_in_this_recording_counts() {
        let start = Instant::now();
        let mut ear = Ear::new("s", start);
        ear.heard(&Caption { session_id: "other".into(), ..said("hello", 0, false) }, start);
        ear.heard(&Caption { track: "system".into(), ..said("hello", 0, false) }, start);
        ear.heard(&said(" … ", 0, false), start);
        assert!(!after(&ear, start, 60_000));
    }
}
