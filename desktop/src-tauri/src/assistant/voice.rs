//! Talking to Eavesy out loud (docs/plans/assistant.md B4–B7). The Talk to Eavesy
//! shortcut records exactly like dictation; when it stops, the words go to the thread
//! instead of the cursor, and Eavesy answers on the pill and out loud, in a sentence
//! or two. Esc, the shortcut, or starting any dictation stops it talking.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Shortcut, ShortcutState};

use crate::hud::{self, HudState, Phase};

/// The HUD mode for a recording that goes to Eavesy.
pub const MODE: &str = "assistant";

/// Longest line said out loud; the rest is on screen (B4).
const SPOKEN_CHARS: usize = 220;
/// How long the answer stays on the pill once Eavesy has finished saying it.
const ANSWER_STAYS: Duration = Duration::from_secs(8);
/// Far longer than any spoken line takes: past it, speech is stopped and Esc given back.
const LONGEST_SPEECH: Duration = Duration::from_secs(120);

/// The next recording to open is for Eavesy (set between the key press and the mic opening).
static STARTING: AtomicBool = AtomicBool::new(false);
/// Recordings whose words go to Eavesy.
static SESSIONS: Mutex<Option<HashSet<String>>> = Mutex::new(None);
/// One past the last answer said out loud.
static SAID: AtomicU64 = AtomicU64::new(0);
/// Eavesy has Esc while it's talking.
static HOLDS_ESC: AtomicBool = AtomicBool::new(false);

fn sessions<T>(f: impl FnOnce(&mut HashSet<String>) -> T) -> T {
    let mut guard = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    f(guard.get_or_insert_with(HashSet::new))
}

/// A Talk to Eavesy press is opening the mic.
pub fn begin() {
    STARTING.store(true, Ordering::SeqCst);
}

/// Whether the recording opening now is for Eavesy, so the pill says so from the start.
pub fn starting() -> bool {
    STARTING.load(Ordering::SeqCst)
}

/// The mic is open: this recording's words go to Eavesy.
pub fn bind(session_id: &str) {
    STARTING.store(false, Ordering::SeqCst);
    sessions(|all| all.insert(session_id.to_string()));
}

/// The mic didn't open.
pub fn cancel() {
    STARTING.store(false, Ordering::SeqCst);
}

/// Whether this recording's words are still waiting to go to Eavesy.
pub fn is_for(session_id: &str) -> bool {
    sessions(|all| all.contains(session_id))
}

/// Whether this recording was for Eavesy. Taken once, with its words or without.
pub fn take(session_id: &str) -> bool {
    sessions(|all| all.remove(session_id))
}

/// The message you're saying right now, as far as Eavesy has it.
struct Talk {
    session_id: String,
    sent: String,
    /// You stopped Eavesy while saying it. `sent` was all you'd said by then, so none of that starts it again.
    stopped: bool,
    /// Nothing more has been said since that stop.
    quiet_since: bool,
    /// When its recording was first seen to be over.
    over: Option<Instant>,
    /// The cards that were up before Eavesy started on it.
    cards: Vec<String>,
}

static TALK: Mutex<Option<Talk>> = Mutex::new(None);
/// Longest an answer is held for the last words of a recording that's over. Later ones are a message of their own.
const WORDS_LOST: Duration = Duration::from_secs(5);

fn talk() -> std::sync::MutexGuard<'static, Option<Talk>> {
    TALK.lock().unwrap_or_else(|e| e.into_inner())
}

/// What `now` adds to `before`, or nothing when it isn't the same words with more after them.
fn added<'a>(before: &str, now: &'a str) -> Option<&'a str> {
    let mut letters = before.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).peekable();
    let mut rest = now.char_indices();
    while letters.peek().is_some() {
        let (_, c) = rest.next()?;
        if c.is_alphanumeric() && !c.to_lowercase().all(|c| letters.next() == Some(c)) {
            return None;
        }
    }
    let rest = rest.as_str();
    // "open note" isn't the start of "open notes".
    if !before.is_empty() && rest.starts_with(char::is_alphanumeric) {
        return None;
    }
    Some(rest.trim_start_matches(|c: char| !c.is_alphanumeric()).trim_end())
}

/// What Eavesy, which has `before`, still has to hear of `now`: the rest of it, or all of
/// it when a word it already has turned out to be another. `cut` is what you'd said by the
/// time you pressed Stop, which isn't repeated.
fn news(before: &str, stopped: bool, cut: Option<&str>, now: &str) -> Option<String> {
    let since = cut.filter(|_| stopped).and_then(|cut| added(cut, now));
    match added(before, now) {
        Some(more) => (!more.is_empty()).then(|| more.to_string()),
        // Only the settled part of the same words, while you talk on.
        None if added(now, before).is_some() => None,
        None if since.is_some() => since.filter(|since| !since.is_empty()).map(|since| format!("To be exact, I said: {since}")),
        // The words you stopped, heard a little differently.
        None if stopped && now.split_whitespace().count() <= before.split_whitespace().count() => None,
        None if stopped => Some(format!("I pressed Stop partway through this. Do only what I ask for after that, if anything: {now}")),
        None => Some(format!("To be exact, I said: {now}")),
    }
}

/// Eavesy was stopped, by the button or by saying so. The mic may still be open.
pub fn stopped() {
    if let Some(talk) = talk().as_mut() {
        talk.stopped = true;
        talk.quiet_since = true;
        if let Some(heard) = super::listening::stopped(&talk.session_id) {
            talk.sent = heard;
        }
    }
}

/// What you've said so far, while you're still saying it: Eavesy starts on it. Later parts
/// go to the answer it's already working on.
pub fn hear(app: &AppHandle, session_id: &str, so_far: &str) {
    // These words open an editor of their own once you're done.
    if prompt_request(so_far) {
        return;
    }
    let cut = super::listening::before_stop(session_id);
    let cards = super::conversation_cards(app);
    let more = {
        let mut talk = talk();
        if let Some(talk) = talk.as_mut().filter(|talk| talk.session_id == session_id && talk.quiet_since) {
            // The recognizer may still be settling what you said before the stop.
            if let Some(before) = &cut {
                talk.sent = before.clone();
            }
        }
        let (before, stopped) = talk.as_ref().filter(|talk| talk.session_id == session_id).map_or(("", false), |talk| (talk.sent.as_str(), talk.stopped));
        let Some(more) = news(before, stopped, cut.as_deref(), so_far) else { return };
        let cards = talk.as_ref().filter(|talk| talk.session_id == session_id).map_or(cards, |talk| talk.cards.clone());
        *talk = Some(Talk { session_id: session_id.into(), sent: so_far.into(), stopped, quiet_since: false, over: None, cards });
        more
    };
    if super::thread::add(app, &more) {
        return;
    }
    // Claimed here, so whoever waits for this answer can't look before it has begun.
    match super::thread::claim_send(app, more.clone()) {
        Ok((text, guard)) => {
            let app = app.clone();
            std::thread::spawn(move || super::thread::run_claimed(&app, text, true, guard));
        }
        // Something else got in first: this goes with it.
        Err(error) => {
            if !super::thread::add(app, &more) {
                tracing::warn!(%error, "assistant: couldn't start on what you were saying");
            }
        }
    }
}

/// The recording Eavesy has started on, while you may still be talking in it.
pub fn hearing() -> Option<String> {
    talk().as_ref().map(|talk| talk.session_id.clone())
}

/// Whether more of what you're saying may be on its way.
pub fn still_talking(app: &AppHandle) -> bool {
    let mut talk = talk();
    let Some(now) = talk.as_mut() else { return false };
    if crate::dictate::is_dictating(app, &now.session_id) {
        return true;
    }
    if now.over.get_or_insert_with(Instant::now).elapsed() < WORDS_LOST {
        return true;
    }
    *talk = None;
    false
}

/// No more words are coming from this recording. What Eavesy already has stands.
pub fn heard_out(session_id: &str) {
    talk().take_if(|talk| talk.session_id == session_id);
}

/// You threw this recording away: Eavesy stops working on what it heard of it.
pub fn thrown_away(app: &AppHandle, session_id: &str) {
    if talk().take_if(|talk| talk.session_id == session_id).is_some() {
        super::thread::stop_answering(app);
    }
}

/// Puts the pill on a failure that names what happened to your words.
fn fail(app: &AppHandle, session_id: &str, message: String) {
    report("failed");
    let failed = HudState {
        phase: Phase::Failed,
        session_id: Some(session_id.to_string()),
        mode: None,
        started_at_ms: None,
        message: Some(message),
        notice: None,
    };
    hud::advance_from(app, session_id, &[Phase::Recording, Phase::Transcribing], failed);
}

/// Sends what you said to the thread, then shows and says the answer. Blocking.
/// How a Talk to Eavesy ended, for analytics: never the words or the reply.
fn report(outcome: &'static str) {
    crate::telemetry::track("assistant_voice_reply", serde_json::json!({ "outcome": outcome }));
}

// A narrow spoken shortcut to review, only in Talk to Eavesy. Ordinary
// dictation and unrelated requests keep their original destination.
fn prompt_request(text: &str) -> bool {
    let lower = text.to_lowercase().replace('’', "'");
    let words: Vec<_> = lower.split(|c: char| !c.is_alphanumeric() && c != '\'').filter(|s| !s.is_empty()).collect();
    let has = |options: &[&str]| words.iter().any(|word| options.contains(word));
    // This opens the editor with the request alone. Reading local sources
    // requires a separate click, even for a clear creation request.
    // Allow a trailing length qualifier, never a negated instruction.
    let intent = words.strip_suffix(&["not", "too", "long"]).unwrap_or(&words);
    if intent.iter().any(|word| matches!(*word, "don't" | "dont" | "not" | "never" | "no" | "without" | "avoid" | "stop" | "cancel")) {
        return false;
    }
    let lead = intent.iter().take_while(|word| matches!(**word, "ok" | "okay" | "hey" | "eavesy" | "please" | "um")).count();
    let start = &intent[lead..];
    let start = match start {
        ["can" | "could" | "would", "you", rest @ ..] => rest.strip_prefix(&["please"]).unwrap_or(rest),
        _ => start,
    };
    if !matches!(start.first().copied(), Some("take" | "make" | "create" | "turn" | "build" | "prepare" | "write" | "use" | "generate" | "combine")) {
        return false;
    }
    has(&["copied", "clipboard"]) && (has(&["screenshot", "image"]) || words.windows(2).any(|pair| pair == ["screen", "shot"]))
        && has(&["three", "3"]) && (has(&["dictations", "dictation", "dictated"]) || words.windows(2).any(|pair| pair == ["voice", "notes"]))
        && has(&["prompt"])
}

pub fn deliver(app: &AppHandle, session_id: &str, text: &str) {
    let early = talk().as_ref().filter(|talk| talk.session_id == session_id).map(|talk| (talk.sent.clone(), talk.stopped, talk.cards.clone()));
    if text.trim().is_empty() && early.is_none() {
        fail(app, session_id, "Didn't hear anything, so nothing was sent to Eavesy.".into());
        return;
    }
    if early.is_none() && prompt_request(text) {
        hud::advance_from(app, session_id, &[Phase::Recording, Phase::Transcribing],
            HudState { session_id: Some(session_id.to_string()), ..HudState::idle() });
        crate::spotlight::open_with(app, crate::spotlight::Opened {
            prompt: Some(crate::spotlight::Prompt { exclude: session_id.into(), instruction: text.into() }),
            ..Default::default()
        });
        report("prompt_review");
        return;
    }
    let thinking = HudState {
        phase: Phase::Transcribing,
        session_id: Some(session_id.to_string()),
        mode: Some(MODE.to_string()),
        started_at_ms: None,
        message: None,
        notice: None,
    };
    hud::advance_from(app, session_id, &[Phase::Recording, Phase::Transcribing], thinking);
    // It may have put a card up while you were still talking.
    let existing_cards = early.as_ref().map_or_else(|| super::conversation_cards(app), |(_, _, cards)| cards.clone());
    let rest = match &early {
        None => text.to_string(),
        Some(_) if text.trim().is_empty() => String::new(),
        // The words settled differently from what it started on.
        Some((sent, stopped, _)) => news(sent, *stopped, super::listening::before_stop(session_id).as_deref(), text).unwrap_or_default(),
    };
    // Added before the talk is closed, so an answer being held for you doesn't go out without it.
    let sent = rest.is_empty() || super::thread::add(app, &rest);
    heard_out(session_id);
    let sent = if sent { super::thread::wait_until_free(app); Ok(()) } else { super::thread::send(app, rest, true) };
    if let Err(error) = sent {
        // Not an answer: your words weren't sent, and the pill says so in its own voice.
        fail(app, session_id, format!("{error} What you said wasn't sent."));
        return;
    }
    let Some(super::thread::Reply { id: turn, text: reply, failed }) = super::thread::last_reply(app) else {
        hud::advance_from(app, session_id, &[Phase::Transcribing], HudState { session_id: Some(session_id.to_string()), ..HudState::idle() });
        report("no_reply");
        return;
    };
    // The model couldn't be reached: that's for the pill, never said as Eavesy's answer.
    if failed {
        fail(app, session_id, reply);
        return;
    }
    // With the conversation up in the search window, the answer and any card show there, so
    // neither the pill nor the panel repeats them.
    let in_search = crate::spotlight::shows_answers();
    let shown = if in_search {
        HudState { session_id: Some(session_id.to_string()), ..HudState::idle() }
    } else {
        HudState {
            phase: Phase::Done,
            session_id: Some(session_id.to_string()),
            mode: Some(MODE.to_string()),
            started_at_ms: None,
            message: Some(reply.clone()),
            notice: None,
        }
    };
    let on_pill = hud::advance_from(app, session_id, &[Phase::Transcribing], shown);
    report("answered");
    // A card waiting for your click is in the panel; open it there (voice can open a
    // card, never press it).
    if !in_search && super::conversation_cards(app).iter().any(|id| !existing_cards.contains(id)) {
        crate::hotkeys::show_launcher_and_emit(app, Some(super::EVENT_SHOW));
    }
    // Two messages can end in one answer. It's said once.
    let said = SAID.swap(turn + 1, Ordering::SeqCst) != turn + 1 && say(app, Some(turn), &reply).is_ok();
    if on_pill && !in_search {
        let app = app.clone();
        let session_id = session_id.to_string();
        std::thread::spawn(move || {
            if said {
                wait_until_quiet();
            }
            std::thread::sleep(ANSWER_STAYS);
            let idle = HudState { session_id: Some(session_id.clone()), ..HudState::idle() };
            hud::advance_from(&app, &session_id, &[Phase::Done], idle);
        });
    }
}

/// Says the start of `reply` out loud, unless you're dictating or recording (B5).
/// `Err` says why it didn't.
pub fn say(app: &AppHandle, turn: Option<u64>, reply: &str) -> Result<(), String> {
    if hud::current().is_live() {
        return Err("Eavesy doesn't talk while you're recording.".into());
    }
    let line = spoken_line(reply);
    if line.is_empty() {
        return Err("There's nothing to say.".into());
    }
    crate::agents::speak::say(&line);
    if let Some(turn) = turn {
        super::thread::mark_spoken(app, turn);
    }
    hold_esc(app);
    Ok(())
}

/// Stops Eavesy mid-sentence.
pub fn hush(app: &AppHandle) {
    crate::agents::speak::stop();
    release_esc(app);
}

/// The pill's buttons on Eavesy's answer: say it again, or open the conversation.
#[tauri::command]
pub fn hud_assistant(app: AppHandle, window: WebviewWindow, action: String) -> Result<(), String> {
    if window.label() != "hud" {
        return Err("Only the pill can do that.".into());
    }
    match action.as_str() {
        "repeat" => match super::thread::last_reply(&app) {
            Some(reply) if !reply.failed => say(&app, Some(reply.id), &reply.text),
            _ => Err("There's nothing to repeat.".into()),
        },
        "open" => {
            crate::hotkeys::show_launcher_and_emit(&app, Some(super::EVENT_SHOW));
            Ok(())
        }
        other => Err(format!("unknown action '{other}'")),
    }
}

/// The mic button in the Eavesy tab, and Do it on the bar: starts a recording for Eavesy,
/// or stops the one that's open, exactly as tapping the Talk to Eavesy shortcut does.
#[tauri::command]
pub fn assistant_talk(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    if !on_bar(window.label()) {
        super::from_conversation(&window)?;
    }
    crate::dictate::toggle_talk(&app);
    Ok(())
}

/// The bar can start and end a Talk to Eavesy, as the shortcut can. It holds no
/// conversation: reading one, or pressing its cards, stays with `from_conversation`.
fn on_bar(label: &str) -> bool {
    label == "hud"
}

/// Opens the whole conversation in the panel, from the answer in the search window.
#[tauri::command]
pub fn assistant_open(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    super::from_conversation(&window)?;
    crate::hotkeys::show_launcher_and_emit(&app, Some(super::EVENT_SHOW));
    Ok(())
}

/// Waits for Eavesy to finish talking, stopping it should it ever run on.
fn wait_until_quiet() {
    let deadline = std::time::Instant::now() + LONGEST_SPEECH;
    while crate::agents::speak::status().0 {
        if std::time::Instant::now() > deadline {
            crate::agents::speak::stop();
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn escape() -> Shortcut {
    Shortcut::new(None, Code::Escape)
}

/// Esc stops Eavesy while it talks, and goes back to your apps once it's done.
fn hold_esc(app: &AppHandle) {
    let shortcut = escape();
    // A screen recording's marking tools may already have Esc; never take it from them.
    // They only take it during a screen recording, when Eavesy doesn't talk (B5), so
    // the check and the register below can't race with them.
    if HOLDS_ESC.load(Ordering::SeqCst) || app.global_shortcut().is_registered(shortcut) {
        return;
    }
    let registered = app.global_shortcut().on_shortcut(shortcut, |app, _, event| {
        if event.state == ShortcutState::Pressed {
            // Off the handler: hush unregisters Esc, and the plugin holds its lock
            // while a handler runs, so unregistering here would hang every shortcut.
            let app = app.clone();
            std::thread::spawn(move || hush(&app));
        }
    });
    if registered.is_err() {
        return;
    }
    HOLDS_ESC.store(true, Ordering::SeqCst);
    let app = app.clone();
    std::thread::spawn(move || {
        wait_until_quiet();
        release_esc(&app);
    });
}

fn release_esc(app: &AppHandle) {
    if HOLDS_ESC.swap(false, Ordering::SeqCst) {
        let _ = app.global_shortcut().unregister(escape());
    }
}

/// One or two sentences of `reply`, at most `SPOKEN_CHARS`, saying when there's more
/// on screen (B4). Lists, code, paths and links are left to the screen: a sentence
/// with any of them isn't said.
fn spoken_line(reply: &str) -> String {
    let prose = reply
        .lines()
        .map(str::trim)
        .take_while(|line| !line.starts_with("```"))
        .filter(|line| !line.is_empty() && !line.starts_with(['-', '*', '#', '|', '>']) && !line.starts_with(|c: char| c.is_ascii_digit()))
        .collect::<Vec<_>>()
        .join(" ");
    let sentences = sentences(&prose);
    let sayable: Vec<&str> = sentences.iter().copied().filter(|sentence| !has_code_or_path(sentence)).collect();
    let mut said = String::new();
    for sentence in sayable.iter().take(2) {
        let next = if said.is_empty() { sentence.to_string() } else { format!("{said} {sentence}") };
        if next.chars().count() > SPOKEN_CHARS {
            if said.is_empty() {
                // One long sentence: cut it at a word.
                let cut: String = sentence.chars().take(SPOKEN_CHARS).collect();
                said = format!("{}…", cut.rfind(' ').map_or(cut.as_str(), |space| &cut[..space]));
            }
            break;
        }
        said = next;
    }
    if said.is_empty() {
        return if reply.trim().is_empty() { String::new() } else { "It's on screen.".into() };
    }
    let all_of_it = said == reply.trim();
    if all_of_it { said } else { format!("{said} The rest is on screen.") }
}

/// `text` split after each `.`, `!` or `?` that ends a sentence.
fn sentences(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    for (i, c) in text.char_indices() {
        let end = i + c.len_utf8();
        if matches!(c, '.' | '!' | '?') && text[end..].starts_with(char::is_whitespace) {
            out.push(text[start..end].trim());
            start = end;
        }
    }
    let rest = text[start..].trim();
    if !rest.is_empty() {
        out.push(rest);
    }
    out
}

fn has_code_or_path(sentence: &str) -> bool {
    sentence.contains('`')
        || sentence.split_whitespace().any(|word| {
            let word = word.trim_start_matches(['(', '"', '\'']);
            let file = word.rsplit_once('/').is_some_and(|(_, name)| name.trim_end_matches(['.', ',', ';', ':', ')', '"', '\'']).contains('.'));
            word.contains("://") || word.starts_with(['/', '~']) || word.starts_with("./") || word.starts_with("../") || file
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_what_you_said_since_it_started() {
        assert_eq!(added("", "Open Linear."), Some("Open Linear."));
        assert_eq!(added("open linear", "Open Linear."), Some(""));
        assert_eq!(added("Open Linear.", "Open Linear, and find the log in bug."), Some("and find the log in bug."));
        assert_eq!(added("find the login", "Find the log in."), Some(""));
        // The words changed, or only looked finished.
        assert_eq!(added("ask Dana", "ask Dina about it"), None);
        assert_eq!(added("open note", "open notes"), None);
        assert_eq!(added("open Linear now", "open Linear"), None);
        assert_eq!(added("écris à Zoé", "Écris à Zoé demain"), Some("demain"));
    }

    #[test]
    fn a_word_heard_wrong_is_put_right_once() {
        let right = "Ask Dina about the deck.";
        assert_eq!(news("Ask Dana", false, None, right).as_deref(), Some("To be exact, I said: Ask Dina about the deck."));
        // That's what it has now, so it isn't told again.
        assert_eq!(news(right, false, None, right), None);
        assert_eq!(news(right, false, None, "Ask Dina about the deck. And Sam").as_deref(), Some("And Sam"));
        // You talk on, and only the first sentence is settled so far.
        assert_eq!(news("Open Linear. File a bug", false, None, "Open Linear."), None);
    }

    #[test]
    fn what_you_stopped_does_not_start_again() {
        assert_eq!(news("open linear and file a bug", true, None, "Open Linear and file a bug."), None);
        assert_eq!(news("open linear and vial a bug", true, None, "Open Linear and file a bug."), None);
        assert_eq!(news("open linear", true, None, "Open Linear. No, open Notes.").as_deref(), Some("No, open Notes."));
        assert!(news("open linnea", true, None, "Open Linear. No, open Notes.").unwrap().starts_with("I pressed Stop"));
        // Put right after the stop: only what came after it goes again, however short.
        let cut = Some("Open Notes");
        let first = "Open Notes The calculator, please";
        assert_eq!(news(first, true, cut, "Open Notes Open the calculator, please").as_deref(), Some("To be exact, I said: Open the calculator, please"));
        assert_eq!(news(first, true, cut, "Open Notes. Calculator").as_deref(), Some("To be exact, I said: Calculator"));
        assert_eq!(news("Open Notes the", true, cut, "Open Notes."), None);
    }

    #[test]
    fn the_bar_can_start_a_talk_but_holds_no_conversation() {
        assert!(on_bar("hud") && !crate::assistant::holds_conversation("hud"));
        for label in ["main", "settings", crate::spotlight::LABEL, "agent-card", ""] {
            assert!(!on_bar(label));
        }
    }

    #[test]
    fn copied_image_requests_open_review_only_for_a_specific_combination() {
        assert!(prompt_request("Take the screenshot I just copied and my last three dictated notes and turn them into a prompt for Codex."));
        assert!(prompt_request("Make a prompt from my clipboard image and 3 voice notes."));
        assert!(!prompt_request("Do not make a prompt from my clipboard image and 3 voice notes."));
        assert!(!prompt_request("Write a prompt about screenshots."));
        assert!(!prompt_request("Make a prompt from my clipboard image and 30 voice notes."));
        assert!(!prompt_request("Check my copied screenshot and three voice notes promptly."));
        assert!(!prompt_request("Imagine a clipboard prompt for 3 voice notes."));
        for prefix in ["Don't just make", "Do not even make", "Please never ever create", "Explain how to create", "Please don't make"] {
            assert!(!prompt_request(&format!("{prefix} a prompt from my copied image and 3 dictations.")));
        }
        assert!(prompt_request("Okay, hey Eavesy, take the copied screenshot and 3 dictations and make a prompt."));
        assert!(prompt_request("Could you please make a prompt from my copied image and 3 dictations?"));
        assert!(prompt_request("Make a prompt from my copied image and 3 dictations, not too long."));
    }

    #[test]
    fn says_two_sentences_and_points_at_the_rest() {
        let reply = "Six dev servers are running. Two are from sessions that ended. The vite one is on 5173.";
        assert_eq!(spoken_line(reply), "Six dev servers are running. Two are from sessions that ended. The rest is on screen.");
        assert_eq!(spoken_line("All clear."), "All clear.");
    }

    #[test]
    fn leaves_lists_and_code_to_the_screen() {
        let reply = "Here's what's left:\n- vite on 5173\n- bun test\n```\nkill 123\n```";
        assert_eq!(spoken_line(reply), "Here's what's left: The rest is on screen.");
        assert_eq!(spoken_line("- just a list"), "It's on screen.");
        assert_eq!(spoken_line("  "), "");
    }

    #[test]
    fn code_paths_and_links_are_left_to_the_screen() {
        let reply = "Run `bun test` in ~/Developer/eavesy or see https://eavesy.com/docs. It's quick.";
        assert_eq!(spoken_line(reply), "It's quick. The rest is on screen.");
        assert_eq!(spoken_line("It's in src/hud.rs. Done."), "Done. The rest is on screen.");
        // A slash in prose isn't a path.
        assert_eq!(spoken_line("Stop it and/or restart it. Done."), "Stop it and/or restart it. Done.");
    }

    #[test]
    fn a_long_sentence_is_cut_at_a_word() {
        let reply = "word ".repeat(100);
        let line = spoken_line(&reply);
        assert!(line.chars().count() <= SPOKEN_CHARS + " The rest is on screen.".len());
        assert!(line.contains("… The rest is on screen."));
        assert!(!line.contains("wor…"));
    }

    #[test]
    fn a_recording_is_for_eavesy_once() {
        begin();
        assert!(starting());
        bind("talk-1");
        assert!(!starting());
        assert!(take("talk-1"));
        assert!(!take("talk-1"));
        assert!(!take("dictation-1"));
    }
}
