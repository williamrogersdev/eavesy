use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Target {
    pid: i32,
}

#[cfg(target_os = "macos")]
static STOP_FIELD: Mutex<Option<(String, crate::paste_learning::Target)>> = Mutex::new(None);

struct LastDelivery {
    id: String,
    words: String,
    destination: Option<String>,
    inserted: bool,
}

static LAST_DELIVERY: Mutex<Option<LastDelivery>> = Mutex::new(None);

pub fn forget_delivery(id: &str) {
    let mut last = LAST_DELIVERY.lock().unwrap_or_else(|e| e.into_inner());
    if last.as_ref().is_some_and(|d| d.id == id) { *last = None; }
}

pub fn destination(id: &str) -> Option<String> {
    LAST_DELIVERY.lock().unwrap_or_else(|e| e.into_inner()).as_ref()
        .filter(|d| d.id == id).and_then(|d| d.destination.clone())
}

pub fn recover(app: &AppHandle, undo: bool) {
    let app = app.clone();
    std::thread::spawn(move || {
        let result = recover_inner(&app, undo);
        let (title, body) = match result {
            Ok(()) => return,
            Err(why) if undo => ("Couldn’t undo dictation", why),
            Err(why) => ("Couldn’t paste dictation", why),
        };
        let _ = app.notification().builder().title(title).body(body).show();
    });
}

fn recover_inner(app: &AppHandle, undo: bool) -> Result<(), String> {
    let (id, words, inserted) = LAST_DELIVERY.lock().unwrap_or_else(|e| e.into_inner()).as_ref()
        .map(|d| (d.id.clone(), d.words.clone(), d.inserted))
        .ok_or("No dictation yet in this session. Open a voice note in Library to copy it.")?;
    if undo {
        if !inserted { return Err("The last dictation wasn’t inserted into another app.".into()); }
        crate::paste_learning::replace(app, &words, "")?;
        let mut pasted = PASTED.lock().unwrap_or_else(|e| e.into_inner());
        if pasted.as_ref().is_some_and(|(key, _, _)| key == &id) { *pasted = None; }
    } else {
        if front_app().is_none() || !accessibility_trusted() {
            crate::commands::copy_to_clipboard(app, &words)?;
            return Err("Copied instead. Focus a text field and paste.".into());
        }
        crate::commands::paste_text(app, &words)?;
    }
    if let Some(last) = LAST_DELIVERY.lock().unwrap_or_else(|e| e.into_inner()).as_mut().filter(|d| d.id == id) {
        last.inserted = !undo;
    }
    Ok(())
}

static PRESSED: Mutex<Option<(Instant, Target)>> = Mutex::new(None);
static PENDING: Mutex<Option<(String, Instant, Target)>> = Mutex::new(None);
/// The project a recording belongs to, read as it stops: the window the user
/// was dictating into, not whichever is in front once the words are back.
/// The lookup runs on its own thread; its answer arrives on the receiver.
static PROJECT_AT_STOP: Mutex<Option<(String, std::sync::mpsc::Receiver<Option<String>>)>> = Mutex::new(None);
/// How long a delivery waits for the project lookup started at stop.
const PROJECT_WAIT: Duration = Duration::from_secs(1);

/// The last dictation's words as they went into the user's app (session,
/// words, project), so a tone change can swap them for its rewrite.
static PASTED: Mutex<Option<(String, String, Option<String>)>> = Mutex::new(None);
/// The tone the last dictation's words were written in, when the server
/// said: the HUD's tone row shows it as what is picked. Keyed by session so
/// that a late delivery for an older session, which overwrites it, can never
/// be read as the current one's ([`written_as`] filters by id); it is set
/// right before the Done state that carries it to the HUD.
static WRITTEN: Mutex<Option<(String, crate::transcribe::Written)>> = Mutex::new(None);

const PRESS_WINDOW: Duration = Duration::from_secs(5);
pub(crate) const DELIVER_WINDOW: Duration = Duration::from_secs(15 * 60);

pub fn note_shortcut_press() {
    let target = front_app();
    *PRESSED.lock().unwrap_or_else(|e| e.into_inner()) = target.map(|t| (Instant::now(), t));
}

pub fn arm(session_id: &str) {
    let pressed = PRESSED.lock().unwrap_or_else(|e| e.into_inner()).take();
    let target = pick_target(pressed, front_app);
    *PENDING.lock().unwrap_or_else(|e| e.into_inner()) = target.map(|t| (session_id.to_string(), Instant::now(), t));
}

/// Points a recording's paste at the app in front as it stops (see
/// `front_app`): a meeting can run long after the app it started in, and the
/// paste follows the user. With no such app it keeps the one it started in.
/// Either way the paste window runs from now.
pub fn rearm_at_stop(session_id: &str) {
    rearm_after_captions(session_id, || {});
}

#[cfg(any(target_os = "macos", test))]
fn field_at_stop<T>(early: bool, wait: impl FnOnce(), capture: impl Fn() -> Option<T>) -> Option<T> {
    let field = if early { capture() } else { None };
    wait();
    // If the field was unavailable, retain the original post-wait check.
    field.or_else(capture)
}

/// Read the Clean destination while the recognizer finishes. Publish it
/// only after the wait, and still require the same field at delivery.
pub fn rearm_after_captions(session_id: &str, wait: impl FnOnce()) {
    #[cfg(not(target_os = "macos"))]
    wait();
    #[cfg(target_os = "macos")]
    {
        let early = crate::voice_mode::mode_for(session_id) == crate::voice_mode::VoiceMode::Clean
            && !crate::hud::editor_settling();
        let field = field_at_stop(early, wait, crate::paste_learning::capture);
        *STOP_FIELD.lock().unwrap_or_else(|e| e.into_inner()) = field.map(|f| (session_id.to_owned(), f));
    }
    let pressed = PRESSED.lock().unwrap_or_else(|e| e.into_inner()).take();
    let now = pick_target(pressed, front_app);
    let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    let started_in = pending
        .as_ref()
        .filter(|(id, _, _)| id == session_id)
        .map(|(_, _, target)| *target);
    *pending = now.or(started_in).map(|t| (session_id.to_string(), Instant::now(), t));
    let armed = pending.is_some();
    drop(pending);
    if armed {
        // Reading the front window can take a moment: keep it off the stop path.
        let (sender, receiver) = std::sync::mpsc::channel();
        *PROJECT_AT_STOP.lock().unwrap_or_else(|e| e.into_inner()) = Some((session_id.to_string(), receiver));
        std::thread::spawn(move || {
            let _ = sender.send(crate::projects::current_project());
        });
    }
}

/// The project read at stop, waiting briefly if that lookup is still going
/// rather than doing it a second time. Never on the stop path.
fn project_for(session_id: &str, wait: Duration) -> Option<String> {
    let pending = {
        let mut stopped = PROJECT_AT_STOP.lock().unwrap_or_else(|e| e.into_inner());
        match stopped.take() {
            Some((id, receiver)) if id == session_id => Some(receiver),
            other => {
                *stopped = other;
                None
            }
        }
    };
    match pending {
        Some(receiver) => receiver.recv_timeout(wait).unwrap_or_default(),
        // Not read at stop: the window in front now is the best guess.
        None if wait < PROJECT_WAIT => None,
        None => crate::projects::current_project(),
    }
}

fn pick_target(pressed: Option<(Instant, Target)>, now: impl FnOnce() -> Option<Target>) -> Option<Target> {
    pressed
        .filter(|(at, _)| at.elapsed() < PRESS_WINDOW)
        .map(|(_, target)| target)
        .or_else(now)
}

/// Whether this recording will paste into the app the user was in.
pub fn is_armed(session_id: &str) -> bool {
    PENDING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .is_some_and(|(id, armed, _)| id == session_id && armed.elapsed() < DELIVER_WINDOW)
}

fn take_pending(session_id: &str) -> Option<Target> {
    let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    match pending.as_ref() {
        Some((id, _, _)) if id == session_id => pending
            .take()
            .filter(|(_, armed, _)| armed.elapsed() < DELIVER_WINDOW)
            .map(|(_, _, target)| target),
        _ => None,
    }
}

/// This recording will paste nothing: drops its paste target so a transcript
/// that arrives later does not paste either.
pub fn disarm(session_id: &str) {
    take_pending(session_id);
    let _ = crate::voice_mode::finish(session_id);
    crate::live_typing::cancel(session_id);
}

/// A timeout or expired claim must not route late words to an agent or field.
/// cancel also releases any Return held for this session. Only advance a
/// matching unfinished HUD, preserving a newer recording or completed result.
pub(crate) fn reject_late(app: &AppHandle, id: &str) {
    take_pending(id);
    let _ = crate::performance::take_stop(id);
    let _ = crate::agents::take_answer(id);
    crate::assistant::voice::take(id);
    crate::assistant::voice::heard_out(id);
    crate::live_typing::cancel(id);
    crate::hud::advance_from(app, id, &[crate::hud::Phase::Transcribing], crate::hud::HudState {
        phase: crate::hud::Phase::Failed,
        session_id: Some(id.to_owned()),
        mode: None, started_at_ms: None,
        message: Some("The transcript arrived too late to deliver. Check your Library.".into()),
        notice: None,
    });
}

/// Why this dictation's words never go into the app in front, if they
/// don't: cheap enough to ask before every live-typed update.
pub fn words_go_elsewhere(session_id: &str) -> Option<&'static str> {
    if crate::assistant::voice::is_for(session_id) {
        Some("the words are for Eavesy")
    } else if crate::agents::is_answer(session_id) {
        Some("the words answer a Claude Code card")
    } else if PANEL_WANTS_DICTATION.load(std::sync::atomic::Ordering::SeqCst) {
        Some("Eavesy's own box takes these words")
    } else {
        None
    }
}

/// Whether "Type as I talk" may type this dictation's words now: Ok(true)
/// when the app it pastes into is in front, Ok(false) while it isn't (ask
/// again later), and an error when its words never go into an app at all.
pub fn live_typing_target(session_id: &str) -> Result<bool, String> {
    if let Some(why) = words_go_elsewhere(session_id) {
        return Err(why.into());
    }
    if !accessibility_trusted() {
        return Err("Accessibility permission is off".into());
    }
    let target = PENDING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .filter(|(id, _, _)| id == session_id)
        .map(|(_, _, target)| *target)
        .ok_or("no app to type into")?;
    Ok(front_app() == Some(target))
}

pub fn deliver(app: &AppHandle, session_id: &str, text: &str) {
    deliver_then(app, session_id, text, false);
}

/// `deliver` for a recording that just stopped, which skipped the launcher to
/// leave focus in the user's app: if the paste falls back to the clipboard, the
/// launcher opens after all, so the recording is not left with neither.
pub fn deliver_at_stop(app: &AppHandle, session_id: &str, text: &str) {
    deliver_then(app, session_id, text, true);
}

/// Hides the launcher if it is open and not pinned, so the paste lands in the
/// app under it. Waits for focus to move back only when it actually hid.
fn get_launcher_out_of_the_way(app: &AppHandle) {
    if crate::panel::is_pinned() {
        return;
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let visible = crate::panel::is_visible(&handle);
        if visible {
            let _ = crate::panel::hide(&handle);
        }
        let _ = tx.send(visible);
    });
    if rx.recv_timeout(Duration::from_millis(500)).unwrap_or(false) {
        std::thread::sleep(Duration::from_millis(80));
    }
}

/// How a dictation's text reached the user.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Delivery {
    Pasted,
    /// Typed into Eavesy's own panel (the setup's practice box), which has focus.
    InEavesy,
    /// On the clipboard: Eavesy may not paste (no Accessibility permission).
    CopiedNoAccessibility,
    /// On the clipboard: no app to paste into was noted at the start, or
    /// another app is in front now.
    CopiedNoTextBox,
    /// The words typed as heard stayed in the field, because they could not
    /// be replaced; the finished ones are on the clipboard.
    DraftKept,
}

impl Delivery {
    fn event(self) -> &'static str {
        match self {
            Delivery::Pasted | Delivery::InEavesy => "dictation_pasted",
            Delivery::CopiedNoAccessibility | Delivery::CopiedNoTextBox | Delivery::DraftKept => "dictation_copied",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Delivery::Pasted => "pasted",
            Delivery::InEavesy => "in_eavesy",
            Delivery::CopiedNoAccessibility => "no_accessibility",
            Delivery::CopiedNoTextBox => "no_text_box",
            Delivery::DraftKept => "draft_kept",
        }
    }

    /// What the HUD says, or None to show the words themselves.
    pub fn notice(self) -> Option<&'static str> {
        match self {
            Delivery::Pasted | Delivery::InEavesy => None,
            Delivery::CopiedNoAccessibility => Some(crate::wording::per_os("Copied — allow Accessibility to paste automatically", "Copied — allow Eavesy to paste automatically")),
            Delivery::CopiedNoTextBox => Some(crate::wording::per_os("Copied — press ⌘V to paste", "Copied — press Ctrl+V to paste")),
            Delivery::DraftKept => Some("Left as typed — the tidied version is on the clipboard"),
        }
    }
}

/// Why the words typed as heard were not replaced, as one of a few fixed
/// names: the full reason goes to the log, never to telemetry.
fn not_replaced_because(why: &str) -> &'static str {
    const NAMES: [(&str, &str); 11] = [
        ("caret moved", "caret_moved"),
        ("didn't take", "not_taken"),
        ("no longer has the keyboard", "focus_moved"),
        ("lost the keyboard", "focus_moved"),
        ("couldn't be read back", "unreadable"),
        ("edited", "text_changed"),
        ("changed", "text_changed"),
        ("select", "selection_refused"),
        ("didn't show", "not_shown"),
        ("didn't finish", "typing_unfinished"),
        ("stopped", "typing_unfinished"),
    ];
    NAMES.iter().find(|(part, _)| why.contains(part)).map_or("other", |(_, name)| name)
}

fn delivery(trusted: bool, target: Option<Target>, front: Option<Target>) -> Delivery {
    match (trusted, target) {
        (false, _) => Delivery::CopiedNoAccessibility,
        // The same app is still in front, its focus not plainly elsewhere
        // than text (see `front_app`): paste.
        (true, Some(target)) if front == Some(target) => Delivery::Pasted,
        _ => Delivery::CopiedNoTextBox,
    }
}

/// Delivers a dictation the moment it has text, tidied first: pasted at the
/// cursor when the app it was dictated in is still in front, otherwise put
/// on the clipboard. Never opens the launcher, and the HUD says which
/// happened. Called once per dictation: it takes the paste target, so the
/// cloud transcript that follows does not paste a second time.
pub fn deliver_dictation(app: &AppHandle, session_id: &str, text: &str) {
    let target = take_pending(session_id);
    let Some((voice, review_pid)) = crate::voice_mode::finish(session_id) else {
        reject_late(app, session_id);
        return;
    };
    // Taken even with no words, so the claim ends with its dictation.
    let stopped = crate::performance::take_stop(session_id).map(|stop| (stop, stop.short_clean(voice)));
    let answering = crate::agents::take_answer(session_id);
    // Return was pressed to end it: held until this delivery is over, and
    // pressed again only once the finished words are in place.
    let send = crate::live_typing::send_hold(session_id);
    let text = text.trim().to_string();
    if text.is_empty() {
        crate::telemetry::track("dictation_empty", serde_json::json!({ "card_answer": answering.is_some() }));
        // Left marked for Eavesy, so words only the cloud transcript catches still go to it.
        return;
    }
    let for_eavesy = crate::assistant::voice::take(session_id);
    let app = app.clone();
    let session_id = session_id.to_string();
    // Talk to Eavesy: the words are a message to it, as said, never pasted.
    if for_eavesy {
        crate::live_typing::cancel(&session_id);
        std::thread::spawn(move || crate::assistant::voice::deliver(&app, &session_id, &text));
        return;
    }
    // An answer to the Claude Code reply card goes there, never into an app.
    if let Some(claim) = answering {
        crate::telemetry::track("dictation_answered_card", serde_json::json!({ "words": text.split_whitespace().count() }));
        crate::live_typing::cancel(&session_id);
        std::thread::spawn(move || crate::agents::answer(&app, &session_id, claim, &text));
        return;
    }
    std::thread::spawn(move || {
        let started = Instant::now();
        // Words typed as they were heard are replaced with the finished ones.
        let live = crate::live_typing::finish(&session_id);
        use crate::performance::Mode;
        let settings = crate::settings::load(&app);
        use crate::voice_mode::VoiceMode;
        let mode = if voice == VoiceMode::Dictate { settings.delivery_mode.unwrap_or_default() } else { Mode::Instant };
        let project = project_for(&session_id, match mode {
            Mode::Instant => Duration::ZERO,
            Mode::Balanced => Duration::from_millis(75),
            Mode::Polished => PROJECT_WAIT,
        });
        // Should the transcript box still have the keyboard, the paste (and
        // the focus check before it) must see the user's app, not Eavesy.
        crate::hud::release_editor_and_wait(&app);
        // Deliberate live corrections already express the user's wording. Keep
        // the untouched remainder as heard too: polishing the whole sentence
        // could rewrite a correction or make its source offsets ambiguous.
        // Words the user fixed in the field while they were typed stand as
        // they left them: only the words heard after go in, tidied but not
        // polished, so a tone rewrite can't undo their fix.
        let snippets = crate::snippets::cached(&app);
        let kept = match &live {
            // The field counts words after spelling. Reuse that snapshot before
            // skipping the edited prefix, even if preferences changed meanwhile.
            crate::live_typing::Typed::Field(field, speller) if voice == VoiceMode::Developer => {
                field.keep_edits(&speller.spell(&text), |tail| crate::snippets::expand(tail, &snippets))
            }
            crate::live_typing::Typed::Field(field, _) => field.keep_edits(&text, |tail| {
                crate::snippets::expand(&crate::vocabulary::fix_built_in_terms(&crate::transcribe::drop_fillers(tail)), &snippets)
            }),
            _ => None,
        };
        // The user's own edits stay as they left them: only words heard after them are expanded, above.
        let expand_all = kept.is_none();
        let corrected = if kept.is_some() { None } else { crate::live_edit::corrected(&session_id, &text) };
        let source_text = corrected.as_ref().map(|_| text.clone());
        // Fillers still go: nobody types "um", corrected or not.
        let (text, written) = match (kept, corrected) {
            (Some(kept), _) => (kept, None),
            (None, Some(corrected)) => (crate::vocabulary::fix_built_in_terms(&crate::transcribe::drop_fillers(&corrected)), None),
            (None, None) => {
                let input = if settings.writing.spoken { crate::writing::spoken(&text) } else { text.clone() };
                if voice == VoiceMode::Developer {
                    let spelled = match &live {
                        crate::live_typing::Typed::Field(_, speller) => speller.spell(&input),
                        _ => crate::vocabulary::Speller::developer(
                            settings.writing.fixes(), crate::vocabulary::cached_corrections(&app),
                        ).spell(&input),
                    };
                    (spelled, None)
                } else {
                    let style = if voice == VoiceMode::Dictate { settings.writing.current_style() } else { None };
                    let mut polished = crate::transcribe::polish_dictation(&app, &input, project.as_deref(), mode, style, || send.command().is_some());
                    let fixes = settings.writing.fixes();
                    if !fixes.is_empty() {
                        polished.text = crate::vocabulary::apply_corrections(&polished.text, &fixes);
                    }
                    // The server spells the app's name too, but not when it couldn't help.
                    (crate::vocabulary::fix_built_in_terms(&polished.text), polished.written)
                }
            }
        };
        // Snippet phrases become their text.
        let text = if expand_all { crate::snippets::expand(&text, &snippets) } else { text };
        // Nothing but "um"s: nothing to paste, and Done with no words would
        // say otherwise.
        if text.trim().is_empty() {
            // The "um"s typed live go too, while they are still as typed.
            if let crate::live_typing::Typed::Field(live, _) = live {
                let _ = live.take_back();
            }
            crate::audio::paste_nothing(&app, &session_id, "only fillers were heard");
            return;
        }
        let words = text;
        let text = if expand_all && source_text.is_none() { voice.format(&words) } else { words.clone() };
        if voice.review() {
            // Even if a typist is introduced by a future capture path,
            // review always wins over paste or a held Return.
            // Review never starts a live typist. If a later change breaks
            // that invariant, keep the review and warn about remaining text.
            let notice = match live {
                crate::live_typing::Typed::Field(live, _) => match live.take_back() {
                    Ok(()) => "Review in Eavesy",
                    Err(_) => "Review in Eavesy. Check the previous field for typed words.",
                },
                crate::live_typing::Typed::Unknown => "Review in Eavesy. Check the previous field for typed words.",
                crate::live_typing::Typed::Nothing => "Review in Eavesy",
            };
            drop(send);
            let same_target = voice == VoiceMode::ShowAndTell && review_pid.is_some()
                && review_pid == crate::app_menu::frontmost().map(|(pid, _)| pid);
            crate::voice_mode::review(&app, &session_id, voice, &text, &words, same_target);
            if crate::hud::current().session_id.as_deref() == Some(&session_id) {
                crate::hud::set_state(&app, crate::hud::HudState {
                    phase: crate::hud::Phase::Done, session_id: Some(session_id),
                    mode: Some("audio".into()), started_at_ms: None,
                    message: Some(text), notice: Some(notice.into()),
                });
            }
            return;
        }
        let in_eavesy = panel_wants_it(&app);
        // The launcher goes first, so the front app read here is the one
        // the ⌘V below reaches.
        if !in_eavesy && target.is_some() {
            get_launcher_out_of_the_way(&app);
        }
        let (front, role) = target.and_then(|_| front_app_and_role()).map_or((None, None), |(front, role)| (Some(front), role));
        let mut how = if in_eavesy { Delivery::InEavesy } else { delivery(accessibility_trusted(), target, front) };
        let mut reason = None;
        #[cfg(target_os = "macos")]
        if how == Delivery::Pasted {
            let field = {
                let mut pending = STOP_FIELD.lock().unwrap_or_else(|e| e.into_inner());
                pending.take_if(|(id, _)| id == &session_id)
            };
            if field.is_some_and(|(_, field)| crate::paste_learning::has_focus(&field) != Some(true)) {
                how = Delivery::CopiedNoTextBox;
                reason = Some("field_changed");
            }
        }
        let destination = match how {
            Delivery::Pasted => crate::app_menu::frontmost().filter(|(pid, _)| Some(*pid) == front.map(|t| t.pid)).and_then(|(_, name)| name),
            Delivery::InEavesy => Some("Eavesy".to_owned()),
            _ => None,
        };
        match how {
            // The box acknowledges delivery; otherwise the clipboard remains available.
            Delivery::InEavesy if !hand_to_panel(&app, &session_id, &text) => {
                how = Delivery::CopiedNoTextBox;
            }
            Delivery::InEavesy => {}
            Delivery::Pasted => {
                use crate::live_typing::Typed;
                let typed_live = !matches!(live, Typed::Nothing);
                // Typed words become the finished ones in place: only the
                // words that differ change, so they don't flash, and nothing
                // is pasted beside them. Should that fail part way, the copy
                // below is the one delivery, as it is for a failed paste.
                let delivered = match live {
                    Typed::Field(mut live, _) => live
                        .finish(&text, |part| crate::commands::paste_text(&app, part))
                        .inspect_err(|why| tracing::info!(session_id = %session_id, "live-typed words not replaced: {why}"))
                        .map(|()| {
                            // Fixes to them are learned, and a tone change
                            // replaces them, as for pasted words.
                            #[cfg(target_os = "macos")]
                            crate::paste_learning::observe(app.clone(), crate::paste_learning::capture(), text.clone(), stopped);
                            Some(live)
                        }),
                    Typed::Unknown => Err("live typing didn't finish".to_string()),
                    Typed::Nothing => crate::commands::paste_text_with_learning(&app, &text, true, stopped).map(|()| None),
                };
                let not_replaced = delivered.as_ref().err().map(|why| not_replaced_because(why));
                if typed_live {
                    crate::telemetry::track("dictation_typed_live", serde_json::json!({ "replaced": delivered.is_ok(), "reason": not_replaced }));
                }
                // Only once the field reads the finished words in place of the
                // typed ones: a send never goes out with the draft or a
                // doubled paste. Otherwise the draft waits for the user's Return.
                match (send.command(), &delivered) {
                    (Some(command), Ok(Some(live))) => {
                        if !live.shows(&text, SEND_CONFIRM) {
                            tracing::info!(session_id = %session_id, "held Return not pressed: the finished words didn't show in the field");
                        } else if let Err(why) = press_return(command) {
                            tracing::warn!(session_id = %session_id, "could not press the held Return: {why}");
                        } else {
                            tracing::info!(session_id = %session_id, "dictation sent with the held Return");
                        }
                    }
                    (Some(_), Ok(None)) => tracing::info!(session_id = %session_id, "held Return not pressed: no typed words to check the finished ones against"),
                    (Some(_), Err(why)) => tracing::info!(session_id = %session_id, "held Return not pressed: the finished words didn't go in ({why})"),
                    (None, _) => {}
                }
                let delivered = delivered.map(|_| ());
                if delivered.is_ok() {
                    *PASTED.lock().unwrap_or_else(|e| e.into_inner()) = Some((session_id.clone(), text.clone(), project.clone()));
                } else {
                    // Say what actually stopped it: the permission, or anything else.
                    how = match (accessibility_trusted(), typed_live) {
                        (false, _) => Delivery::CopiedNoAccessibility,
                        (true, true) => Delivery::DraftKept,
                        (true, false) => Delivery::CopiedNoTextBox,
                    };
                    reason = not_replaced;
                }
            }
            _ => {}
        }
        if matches!(how, Delivery::CopiedNoAccessibility | Delivery::CopiedNoTextBox | Delivery::DraftKept) {
            // A failed paste may have left the text on the clipboard already;
            // writing it again makes sure it is there whatever step failed,
            // and that no pending restore takes it away again.
            if let Err(error) = crate::commands::copy_to_clipboard(&app, &text) {
                eprintln!("dictation: could not copy the text: {error}");
            }
        }
        if let Some((stop, short_clean)) = stopped {
            tracing::info!(?mode, short_clean,
                stop_to_delivery_ms = stop.at.elapsed().as_millis() as u64, "dictation delivery finished");
        }
        let delivery_ms = started.elapsed().as_millis() as u64;
        // A paste into a focus that didn't say it takes text may have gone
        // nowhere: count those apart, so the trade-off in `front_app` shows.
        let label = if how == Delivery::Pasted && !says_text(role.as_deref()) { "pasted_unverified" } else { how.label() };
        tracing::info!(
            session_id = %session_id, delivery = label, delivery_ms, corrected = source_text.is_some(),
            target_pid = target.map(|t| t.pid), front_pid = front.map(|t| t.pid), focused_role = role.as_deref(), reason,
            "dictation delivered"
        );
        crate::telemetry::track(how.event(), serde_json::json!({ "delivery": label, "delivery_ms": delivery_ms, "reason": reason }));
        let fallback = !matches!(how, Delivery::Pasted | Delivery::InEavesy);
        *LAST_DELIVERY.lock().unwrap_or_else(|e| e.into_inner()) = Some(LastDelivery {
            id: session_id.clone(), words: text.clone(), inserted: how == Delivery::Pasted,
            destination: if fallback { None } else { destination },
        });
        if fallback || label == "pasted_unverified" {
            // Persist even when history has yet to insert this session.
            if let Err(error) = crate::store::save_draft(&app, &session_id, &text) {
                tracing::warn!(%error, "could not save dictation draft");
            }
        }
        // Never over a newer recording that is running or being written down.
        let current = crate::hud::current();
        let busy_elsewhere = matches!(current.phase, crate::hud::Phase::Recording | crate::hud::Phase::Transcribing)
            && current.session_id.as_deref() != Some(session_id.as_str());
        if !busy_elsewhere {
            // Before the state, which carries it to the HUD (`hud::shown`). A
            // delivery skipped above leaves an older session's entry here, which
            // is harmless: `written_as` answers only for its own session id.
            *WRITTEN.lock().unwrap_or_else(|e| e.into_inner()) = written.map(|written| (session_id.clone(), written));
            crate::hud::set_state(&app, crate::hud::HudState {
                phase: crate::hud::Phase::Done,
                session_id: Some(session_id),
                mode: Some("audio".to_string()),
                started_at_ms: None,
                message: Some(source_text.unwrap_or(text)),
                notice: how.notice().map(str::to_string),
            });
        }
    });
}

/// The tone a dictation's words were written in, while it is the last one
/// the HUD was given (a delivery skipped for a busier HUD doesn't count) and
/// the server said which. None for any other session, however late its
/// delivery was.
pub fn written_as(session_id: &str) -> Option<crate::transcribe::Written> {
    WRITTEN.lock().unwrap_or_else(|e| e.into_inner()).as_ref().filter(|(id, _)| id == session_id).map(|(_, written)| written.clone())
}

/// The project a dictation was written for, while it is the last one pasted:
/// a tone change keeps its words and spellings.
pub fn pasted_project(session_id: &str) -> Option<String> {
    PASTED.lock().unwrap_or_else(|e| e.into_inner()).as_ref().filter(|(id, _, _)| id == session_id).and_then(|(_, _, project)| project.clone())
}

/// Puts a dictation's rewrite where its words went: in place of the pasted
/// words when they are still there exactly as pasted, otherwise on the
/// clipboard. Says which: "replaced" or "copied". Never on the main thread.
pub fn deliver_rewrite(app: &AppHandle, session_id: &str, text: &str) -> Result<&'static str, String> {
    // Clicking in the transcript box may have taken the keyboard: hand it back first.
    crate::hud::release_editor_and_wait(app);
    let pasted = PASTED.lock().unwrap_or_else(|e| e.into_inner()).clone().filter(|(id, _, _)| id == session_id);
    if let Some((_, previous, project)) = pasted {
        match crate::paste_learning::replace(app, &previous, text) {
            Ok(()) => {
                *PASTED.lock().unwrap_or_else(|e| e.into_inner()) = Some((session_id.to_string(), text.to_string(), project));
                if let Some(last) = LAST_DELIVERY.lock().unwrap_or_else(|e| e.into_inner()).as_mut().filter(|d| d.id == session_id) {
                    last.words = text.to_owned();
                }
                return Ok("replaced");
            }
            Err(why) => tracing::info!(session_id, "rewrite copied instead of replaced: {why}"),
        }
    }
    crate::commands::copy_to_clipboard(app, text).map_err(|e| format!("could not copy the rewrite: {e}"))?;
    Ok("copied")
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DictationText {
    session_id: String,
    text: String,
}

/// How long the panel has to confirm it put the words in its box.
const PANEL_ACK_TIMEOUT: Duration = Duration::from_millis(1500);

static PANEL_ACK: std::sync::Mutex<Option<(String, std::sync::mpsc::Sender<()>)>> = std::sync::Mutex::new(None);

/// Sends the words to the panel's box and waits for it to confirm it took them.
fn hand_to_panel(app: &AppHandle, session_id: &str, text: &str) -> bool {
    let (tx, rx) = std::sync::mpsc::channel();
    *PANEL_ACK.lock().unwrap_or_else(|e| e.into_inner()) = Some((session_id.to_string(), tx));
    let sent = app
        .emit_to("main", "dictation:text", DictationText { session_id: session_id.to_string(), text: text.to_string() })
        .is_ok();
    let taken = sent && rx.recv_timeout(PANEL_ACK_TIMEOUT).is_ok();
    let mut slot = PANEL_ACK.lock().unwrap_or_else(|e| e.into_inner());
    if slot.as_ref().is_some_and(|(id, _)| id == session_id) {
        *slot = None;
    }
    taken
}

/// The panel put a dictation's words in its box.
pub fn ack_panel_dictation(session_id: &str) {
    let slot = PANEL_ACK.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((id, tx)) = slot.as_ref() {
        if id == session_id {
            let _ = tx.send(());
        }
    }
}

static PANEL_WANTS_DICTATION: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The panel has a box of its own waiting for dictation (setup's practice
/// box). Dictation goes there directly, but only while the panel is open and
/// focused: a synthetic ⌘V can't be aimed at it.
pub fn set_panel_wants_dictation(wants: bool) {
    PANEL_WANTS_DICTATION.store(wants, std::sync::atomic::Ordering::SeqCst);
}

fn panel_wants_it(app: &AppHandle) -> bool {
    if !PANEL_WANTS_DICTATION.load(std::sync::atomic::Ordering::SeqCst) {
        return false;
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let focused = crate::panel::is_visible(&handle)
            && handle.get_webview_window("main").is_some_and(|window| window.is_focused().unwrap_or(false));
        let _ = tx.send(focused);
    });
    rx.recv_timeout(Duration::from_millis(300)).unwrap_or(false)
}

fn deliver_then(app: &AppHandle, session_id: &str, text: &str, launcher_on_fallback: bool) {
    // Words for Eavesy that only the cloud transcript caught go to it, never into an app.
    if crate::assistant::voice::take(session_id) {
        disarm(session_id);
        if !text.trim().is_empty() {
            let (app, session_id, text) = (app.clone(), session_id.to_string(), text.trim().to_string());
            std::thread::spawn(move || crate::assistant::voice::deliver(&app, &session_id, &text));
        }
        return;
    }
    // Only legacy recordings reach this function. Fail closed if a caller
    // ever routes a Voice capture here instead of deliver_dictation.
    if crate::voice_mode::owns_delivery(session_id) {
        tracing::warn!("refusing unformatted delivery of a pending Voice capture");
        disarm(session_id);
        return;
    }
    let Some(target) = take_pending(session_id) else { return };
    if text.trim().is_empty() {
        return;
    }
    let app = app.clone();
    let text = crate::live_edit::corrected(session_id, text).unwrap_or_else(|| text.trim().to_string());
    let text = crate::transcribe::drop_fillers(&text);
    std::thread::spawn(move || {
        crate::hud::release_editor_and_wait(&app);
        // Read after the launcher is out of the way, like the dictation path:
        // the app in front then is the one the ⌘V reaches.
        get_launcher_out_of_the_way(&app);
        if front_app() == Some(target) && crate::commands::paste_text(&app, &text).is_ok() {
            return;
        }
        if crate::commands::copy_to_clipboard(&app, &text).is_ok() {
            let _ = app
                .notification()
                .builder()
                .title("Transcript copied")
                .body("You switched apps before it was ready. Press ⌘V to paste it.")
                .show();
        }
        if launcher_on_fallback {
            crate::commands::show_launcher(app);
        }
    });
}

/// Whether a key pressed now reaches the app in front. macOS drops it without an error when it
/// doesn't, so this is asked before every paste.
pub(crate) fn accessibility_trusted() -> bool {
    #[cfg(target_os = "macos")]
    return crate::permissions::can_type_in_front_app();
    #[cfg(target_os = "linux")]
    return crate::linux::paste::allowed();
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    false
}

/// Presses ⌘V in whatever app is frontmost, straight through Quartz events:
/// no AppleScript process to launch, so the paste lands in milliseconds.
/// Needs the Accessibility permission, like any synthetic key press.
#[cfg(target_os = "macos")]
pub fn press_paste() -> Result<(), String> {
    const KEY_V: u16 = 9;
    press_key(KEY_V, true).map_err(|_| "could not create the paste key press".to_string())
}

/// How long the finished words get to show in the field before a held Return
/// is pressed after them.
const SEND_CONFIRM: Duration = Duration::from_millis(1500);

/// Presses Return (⌘Return with `command`) in whatever app is frontmost: the
/// Return a hands-free dictation held back while its words were finished.
#[cfg(target_os = "macos")]
pub fn press_return(command: bool) -> Result<(), String> {
    const KEY_RETURN: u16 = 36;
    press_key(KEY_RETURN, command)
}

#[cfg(target_os = "macos")]
fn press_key(key: u16, command: bool) -> Result<(), String> {
    use crate::cf::CFTypeRef;
    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn CGEventSourceCreate(state: i32) -> CFTypeRef;
        fn CGEventCreateKeyboardEvent(source: CFTypeRef, key: u16, down: bool) -> CFTypeRef;
        fn CGEventSetFlags(event: CFTypeRef, flags: u64);
        fn CGEventPost(tap: u32, event: CFTypeRef);
    }
    const HID_SYSTEM_STATE: i32 = 1;
    const COMMAND: u64 = 1 << 20;
    const HID_EVENT_TAP: u32 = 0;
    if !accessibility_trusted() {
        return Err("Accessibility permission is off".to_string());
    }
    unsafe {
        let source = crate::cf::Owned(CGEventSourceCreate(HID_SYSTEM_STATE));
        for down in [true, false] {
            let event = CGEventCreateKeyboardEvent(source.0, key, down);
            if event.is_null() {
                return Err("could not create the key press".to_string());
            }
            let event = crate::cf::Owned(event);
            // Exactly ⌘ or nothing: modifiers still held from the hotkey must
            // not turn this into ⌘⇧V or similar.
            CGEventSetFlags(event.0, if command { COMMAND } else { 0 });
            CGEventPost(HID_EVENT_TAP, event.0);
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub fn press_paste() -> Result<(), String> {
    crate::linux::paste::paste()
}

#[cfg(target_os = "linux")]
pub fn press_return(with_ctrl: bool) -> Result<(), String> {
    crate::linux::paste::enter(with_ctrl)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn press_paste() -> Result<(), String> {
    Err("pasting is only supported on macOS".to_string())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn press_return(_command: bool) -> Result<(), String> {
    Err("sending is only supported on macOS".to_string())
}

/// The app this dictation will paste into, while it is still the one
/// waiting: Return there may end it (`dictate::send_on_return`).
pub fn target_pid(session_id: &str) -> Option<i32> {
    PENDING.lock().unwrap_or_else(|e| e.into_inner()).as_ref().filter(|(id, armed, _)| id == session_id && armed.elapsed() < DELIVER_WINDOW).map(|(_, _, target)| target.pid)
}

/// The app the user is dictating into: the frontmost one, never Eavesy.
///
/// It doesn't ask whether the focused element is a text box. Chat apps built
/// on web views (Claude, ChatGPT, Slack, Chrome) often report their message
/// box as a web area or a group, so requiring a text role made most
/// dictations fall back to the clipboard. A ⌘V where there is no text box
/// does nothing, and the words stay in the HUD to copy. Only a focus that
/// plainly isn't text (a file list, a button) rules the app out.
fn front_app() -> Option<Target> {
    front_app_and_role().map(|(target, _)| target)
}

/// `front_app`, with what its focused element calls itself (None when it
/// doesn't say), for the delivery log: a paste into an unrecognised role
/// that went nowhere shows up there.
#[cfg(target_os = "macos")]
fn front_app_and_role() -> Option<(Target, Option<String>)> {
    use ax::*;
    unsafe {
        if !AXIsProcessTrusted() {
            return None;
        }
        // Asked before the accessibility calls: Eavesy's own answers are only safe to read on the
        // main thread (see `paste_learning::focused_element`).
        if crate::app_menu::is_active() {
            tracing::info!("no paste target: Eavesy is in front");
            return None;
        }
        let system = Owned(AXUIElementCreateSystemWide());
        AXUIElementSetMessagingTimeout(system.0, 0.25);
        let (app, pid) = match copy_attribute(system.0, "AXFocusedApplication").map(Owned) {
            Some(app) => {
                let mut pid = 0;
                if AXUIElementGetPid(app.0, &mut pid) != 0 {
                    tracing::info!("no paste target: couldn't read the focused app's pid");
                    return None;
                }
                (app, pid)
            }
            None => {
                // Electron apps with a long transcript (Claude, Slack) can miss
                // the timeout. Without a target nothing is pasted, so fall back
                // to the frontmost app (read now from NSWorkspace, which needs
                // no accessibility call) and still check its focused element.
                let Some((pid, _)) = crate::app_menu::frontmost() else {
                    tracing::info!("no paste target: focused app unreadable and no other app in front");
                    return None;
                };
                tracing::info!(pid, "focused app unreadable; using the frontmost app");
                let app = AXUIElementCreateApplication(pid);
                if app.is_null() {
                    return None;
                }
                // The system-wide timeout is global per Apple's docs; set it here too
                // so a slow app can't stall delivery on the role read.
                AXUIElementSetMessagingTimeout(app, 0.25);
                (Owned(app), pid)
            }
        };
        if !is_other_app(true, pid) {
            tracing::info!(pid, "no paste target: the focused app is Eavesy");
            return None;
        }
        // Asked at the press, so the app's text fields can be read by the
        // time live typing, the paste check and paste learning look at them.
        expose_text_fields(app.0, pid);
        let role = copy_attribute(app.0, "AXFocusedUIElement")
            .map(Owned)
            .and_then(|element| copy_attribute(element.0, "AXRole").map(Owned))
            .and_then(|role| cf_string(role.0));
        if rules_out_text(role.as_deref()) {
            tracing::info!(pid, ?role, "no paste target: the focus isn't a text box");
            return None;
        }
        Some((Target { pid }, role))
    }
}

/// A real app that isn't Eavesy.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_other_app(read: bool, pid: i32) -> bool {
    read && pid > 0 && pid != std::process::id() as i32
}

/// Focus that says it takes typed words.
fn says_text(role: Option<&str>) -> bool {
    matches!(role, Some("AXTextField" | "AXTextArea" | "AXComboBox" | "AXSearchField"))
}

/// Focus that can't take typed words. Anything else, an unreadable role
/// included, could be a text box: web views often don't say.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn rules_out_text(role: Option<&str>) -> bool {
    matches!(
        role,
        Some(
            "AXButton" | "AXCheckBox" | "AXRadioButton" | "AXPopUpButton" | "AXMenuButton" | "AXList" | "AXOutline"
                | "AXTable" | "AXBrowser" | "AXImage" | "AXMenu" | "AXMenuBar" | "AXMenuItem" | "AXSlider" | "AXTabGroup"
                | "AXToolbar"
        )
    )
}

/// Chromium-based apps (Electron ones such as Claude, Slack and ChatGPT, and
/// Chrome itself) build their accessibility tree only once an assistive app
/// asks for it: until then their text boxes can't be read, so nothing can be
/// typed live or checked after a paste. Asks `app` (with process `pid`) once.
/// Apps that don't know the attribute ignore it.
#[cfg(target_os = "macos")]
pub(crate) unsafe fn expose_text_fields(app: ax::CFTypeRef, pid: i32) {
    use std::sync::Mutex;
    /// Processes already asked, newest last: pids are reused, so keep a few.
    static ASKED: Mutex<Vec<i32>> = Mutex::new(Vec::new());
    const KEEP: usize = 32;
    let mut asked = ASKED.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if asked.contains(&pid) {
        return;
    }
    let result = ax::set_true(app, "AXManualAccessibility");
    // A timeout says nothing: ask again next time.
    if result == ax::CANNOT_COMPLETE {
        return;
    }
    if asked.len() >= KEEP {
        asked.remove(0);
    }
    asked.push(pid);
    if result == 0 {
        tracing::info!(pid, "asked the app to expose its text fields");
    }
}

/// Nothing says what kind of box has the keyboard here, and on Wayland not
/// even which app does: a native window there is "some app", process 0.
#[cfg(target_os = "linux")]
fn front_app_and_role() -> Option<(Target, Option<String>)> {
    match crate::linux::windows::front() {
        Some(front) if !is_other_app(true, front.pid) => None,
        Some(front) => Some((Target { pid: front.pid }, None)),
        None => crate::linux::wayland().then_some((Target { pid: 0 }, None)),
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn front_app_and_role() -> Option<(Target, Option<String>)> {
    None
}

#[cfg(target_os = "macos")]
mod ax {
    pub use crate::cf::{cf_string, CFTypeRef, Owned};
    use crate::cf::cf_str;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        pub fn AXIsProcessTrusted() -> bool;
        pub fn AXUIElementCreateSystemWide() -> CFTypeRef;
        pub fn AXUIElementCreateApplication(pid: i32) -> CFTypeRef;
        fn AXUIElementCopyAttributeValue(element: CFTypeRef, attribute: CFTypeRef, value: *mut CFTypeRef) -> i32;
        pub fn AXUIElementGetPid(element: CFTypeRef, pid: *mut i32) -> i32;
        pub fn AXUIElementSetMessagingTimeout(element: CFTypeRef, seconds: f32) -> i32;
        fn AXUIElementSetAttributeValue(element: CFTypeRef, attribute: CFTypeRef, value: CFTypeRef) -> i32;
    }

    /// kAXErrorCannotComplete: the app didn't answer in time.
    pub const CANNOT_COMPLETE: i32 = -25204;

    pub unsafe fn set_true(element: CFTypeRef, name: &str) -> i32 {
        let attr = cf_str(name);
        AXUIElementSetAttributeValue(element, attr.0, crate::cf::kCFBooleanTrue)
    }

    pub unsafe fn copy_attribute(element: CFTypeRef, name: &str) -> Option<CFTypeRef> {
        let attr = cf_str(name);
        let mut value: CFTypeRef = std::ptr::null();
        (AXUIElementCopyAttributeValue(element, attr.0, &mut value) == 0 && !value.is_null()).then_some(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keep_the_stop_field_when_focus_moves_during_recognition() {
        use std::cell::Cell;
        for (early, initial, expected) in [
            (true, Some(1), Some(1)),
            (true, None, Some(2)),
            (false, Some(1), Some(2)),
        ] {
            let focus = Cell::new(initial);
            let field = field_at_stop(early, || focus.set(Some(2)), || focus.get());
            assert_eq!(field, expected);
            assert_eq!(focus.get(), Some(2));
        }
    }

    #[test]
    fn only_the_armed_recording_delivers() {
        *PENDING.lock().unwrap() = Some(("a".into(), Instant::now(), Target { pid: 42 }));
        assert_eq!(take_pending("b"), None);
        assert_eq!(take_pending("a"), Some(Target { pid: 42 }));
        assert_eq!(take_pending("a"), None);
        if let Some(old) = Instant::now().checked_sub(DELIVER_WINDOW) {
            *PENDING.lock().unwrap() = Some(("c".into(), old, Target { pid: 42 }));
            assert_eq!(take_pending("c"), None);
        }
    }

    #[test]
    fn a_dictation_pastes_into_the_app_it_was_in_and_otherwise_copies() {
        let box_a = Some(Target { pid: 7 });
        assert_eq!(delivery(true, box_a, box_a), Delivery::Pasted);
        assert_eq!(delivery(true, box_a, Some(Target { pid: 8 })), Delivery::CopiedNoTextBox);
        assert_eq!(delivery(true, None, None), Delivery::CopiedNoTextBox);
        // Without Accessibility there is no target and no way to paste.
        assert_eq!(delivery(false, None, None), Delivery::CopiedNoAccessibility);
        assert!(Delivery::CopiedNoAccessibility.notice().is_some_and(|notice| notice.starts_with("Copied — ")));
        assert_eq!(Delivery::Pasted.notice(), None);
    }

    #[test]
    fn a_draft_left_in_the_field_says_so_and_names_why() {
        assert_eq!(Delivery::DraftKept.label(), "draft_kept");
        assert_eq!(Delivery::DraftKept.event(), "dictation_copied");
        assert!(Delivery::DraftKept.notice().is_some_and(|notice| notice.starts_with("Left as typed")));
        assert_ne!(Delivery::DraftKept.notice(), Delivery::CopiedNoTextBox.notice());
        assert_eq!(not_replaced_because("the field no longer has the keyboard"), "focus_moved");
        assert_eq!(not_replaced_because("the typed words couldn't be read back"), "unreadable");
        assert_eq!(not_replaced_because("the text around the typed words was changed (at 3 units)"), "text_changed");
        assert_eq!(not_replaced_because("the user edited the words"), "text_changed");
        assert_eq!(not_replaced_because("the app didn't select the typed words"), "selection_refused");
        assert_eq!(not_replaced_because("live typing didn't finish"), "typing_unfinished");
        assert_eq!(not_replaced_because("the caret moved"), "caret_moved");
        assert_eq!(not_replaced_because("the app didn't take the typed words"), "not_taken");
        assert_eq!(not_replaced_because("something new"), "other");
    }

    #[test]
    fn only_another_app_whose_focus_could_be_text_is_a_target() {
        assert!(is_other_app(true, 42));
        assert!(!is_other_app(false, 42));
        assert!(!is_other_app(true, 0));
        assert!(!is_other_app(true, std::process::id() as i32));
        // Web views (Claude, Slack, Chrome) report groups or web areas, or nothing.
        for role in [None, Some("AXTextArea"), Some("AXWebArea"), Some("AXGroup")] {
            assert!(!rules_out_text(role), "{role:?}");
        }
        for role in ["AXOutline", "AXButton", "AXList"] {
            assert!(rules_out_text(Some(role)), "{role}");
        }
        // Pasted into those web-view roles is logged as unverified.
        assert!(says_text(Some("AXTextArea")));
        assert!(!says_text(Some("AXWebArea")) && !says_text(None));
    }

    #[test]
    fn recent_press_wins_and_stale_press_falls_back() {
        let fresh = Some((Instant::now(), Target { pid: 7 }));
        assert_eq!(pick_target(fresh, || Some(Target { pid: 9 })), Some(Target { pid: 7 }));
        if let Some(old) = Instant::now().checked_sub(PRESS_WINDOW + Duration::from_secs(1)) {
            assert_eq!(pick_target(Some((old, Target { pid: 7 })), || Some(Target { pid: 9 })), Some(Target { pid: 9 }));
        }
        assert_eq!(pick_target(None, || None), None);
    }
}
