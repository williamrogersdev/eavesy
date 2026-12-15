//! Local formatting and explicit handoff to the launcher's context editor.
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VoiceMode {
    #[default]
    Dictate,
    Clean,
    Prompt,
    Developer,
    ShowAndTell,
    Recall,
}

// Freeze the choice at capture start. Changing a preference while a
// transcript is pending must never start a screenshot or bypass a review.
struct Session {
    id: String,
    generation: u64,
    mode: VoiceMode,
    pid: Option<i32>,
    stopped: Option<std::time::Instant>,
}

impl Session {
    fn expired(&self, now: std::time::Instant) -> bool {
        self.stopped.is_some_and(|stop| {
            now.saturating_duration_since(stop) >= crate::dictation::DELIVER_WINDOW
        })
    }
}

static SESSIONS: std::sync::Mutex<Vec<Session>> = std::sync::Mutex::new(Vec::new());

fn sessions() -> std::sync::MutexGuard<'static, Vec<Session>> {
    SESSIONS.lock().unwrap_or_else(|e| e.into_inner())
}

/// Owned by the audio session, including on cancellation and early errors.
/// An active recording can last arbitrarily long. Dropping its owner without
/// a normal stop releases the choice instead of relying on a time limit.
pub struct CaptureLease(u64);

impl Drop for CaptureLease {
    fn drop(&mut self) {
        sessions().retain(|s| s.generation != self.0 || s.stopped.is_some());
    }
}

#[must_use]
pub fn begin(id: &str, mode: VoiceMode) -> CaptureLease {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let generation = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut pending = sessions();
    // A pending transcript owns its choice until delivery or disarm.
    // A burst of other captures cannot evict an active review.
    let now = std::time::Instant::now();
    pending.retain(|s| {
        if s.expired(now) {
            tracing::warn!("expired abandoned Voice delivery");
            return false;
        }
        s.id != id
    });
    pending.push(Session {
        id: id.to_owned(),
        generation,
        mode,
        pid: None,
        stopped: None,
    });
    CaptureLease(generation)
}

pub fn mode_for(id: &str) -> VoiceMode {
    let mut pending = sessions();
    let now = std::time::Instant::now();
    pending.retain(|s| !s.expired(now));
    pending
        .iter()
        .find(|s| s.id == id)
        .map(|s| s.mode)
        .unwrap_or_default()
}

pub fn owns_delivery(id: &str) -> bool {
    mode_for(id) != VoiceMode::Dictate
}

pub fn at_stop(id: &str) {
    // A design canvas may have no text field, so use its app independently
    // of the normal paste target. Never capture a different app after a wait.
    let pid = if mode_for(id) == VoiceMode::ShowAndTell {
        crate::app_menu::frontmost().map(|(pid, _)| pid)
    } else {
        None
    };
    if let Some(s) = sessions().iter_mut().find(|s| s.id == id) {
        s.pid = pid;
        s.stopped = Some(std::time::Instant::now());
    }
}

// Allow the 30s file close, 20s Whisper fallback and scheduling headroom.
const DELIVERY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);

fn claim_timeout(id: &str, generation: u64) -> bool {
    let mut pending = sessions();
    let Some(i) = pending
        .iter()
        .position(|s| s.id == id && s.generation == generation && s.stopped.is_some())
    else {
        return false;
    };
    pending.swap_remove(i);
    true
}

/// All dictations get a backstop. The regular delivery and timer compete for
/// one entry. The losing timer leaves an already delivered result untouched.
pub fn watch_delivery(app: &AppHandle, id: &str) {
    let Some(generation) = sessions().iter().find(|s| s.id == id).map(|s| s.generation) else {
        return;
    };
    let (app, id) = (app.clone(), id.to_owned());
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(DELIVERY_TIMEOUT).await;
        if claim_timeout(&id, generation) {
            crate::dictation::reject_late(&app, &id);
        }
    });
}

pub fn finish(id: &str) -> Option<(VoiceMode, Option<i32>)> {
    let mut pending = sessions();
    let i = pending.iter().position(|s| s.id == id)?;
    let s = pending.swap_remove(i);
    (!s.expired(std::time::Instant::now())).then_some((s.mode, s.pid))
}

impl VoiceMode {
    pub fn review(self) -> bool {
        matches!(self, Self::Recall | Self::ShowAndTell)
    }

    pub fn format(self, input: &str) -> String {
        if matches!(self, Self::Developer | Self::Dictate) || input.trim().is_empty() {
            return input.to_owned();
        }
        let text = refine(input);
        if self == Self::Clean {
            return text;
        }
        // Preserve sentence order and quoted text. Only break at explicit
        // boundaries, never infer requirements or split filenames at dots.
        let mut task = String::from("## Task\n");
        for line in text.lines().filter(|l| !l.trim().is_empty()) {
            for sentence in line.split_inclusive(". ") {
                task.push_str("- ");
                task.push_str(sentence.trim());
                task.push('\n');
            }
        }
        task.trim_end().to_owned()
    }
}

fn refine(input: &str) -> String {
    use std::sync::LazyLock;
    // Restrict cancellation to a complete, unquoted utterance with a shared
    // object. A mention in a longer sentence must not become an instruction.
    static REPAIR: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?i)^(?:delete|remove|move|copy|rename|open|close) (the (?:file|folder|document|tab|window|branch|photo|spreadsheet|diagram|workbook|prototype|transcript|storyboard|sketch|schedule|receipt|illustration|attachment|podcast|outline|draft|report|recording|note|image|video|slide|presentation|ticket|page|invoice|project|archive))(?:[, ]+|[.] +)actually(?:[, ]+|[.] +)no(?:[, ]+|[.] +)(rename|open|close|copy|move|keep|save|archive) it[.!]?$").unwrap()
    });
    static RECIPIENT: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?i)^send it to [a-z]+[,.] +no[,.] +send it to ([a-z]+)[.!]?$").unwrap()
    });
    const N: &str = "(?:[0-9]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)";
    static AMOUNT: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(&format!(
            r"(?i)^we need {N}[,.] +sorry[,.] +({N}) ([a-z]+)[.!]?$"
        )).unwrap()
    });
    static QUANTITY: LazyLock<regex::Regex> = LazyLock::new(|| {
        // Only repeatable, single-word units. Restrict to common nouns to avoid
        // interpreting identifiers, currency or free-form text as quantities.
        const UNIT: &str = "(?:rooms|flights|seats|tickets|tables|printers|markers|cabins|monitors|towels|binders|pillows|candles|laptops|vans|pens|sandwiches|chairs|copies|desks|boxes|badges|labels|notebooks|screens|keyboards|headsets|passes|licenses)";
        regex::Regex::new(&format!(
            r"(?i)^(book|buy|reserve|order|bring|request|prepare) {N} ({UNIT})[,.] +sorry[,.] +({N}) ({UNIT})[.!]?$"
        )).unwrap()
    });
    let mut text = REPAIR.replace(input, "$2 $1").into_owned();
    if let Some(m) = RECIPIENT.captures(input) {
        text = format!("Send it to {}", &m[1]);
    } else if let Some(m) = AMOUNT.captures(input) {
        text = format!("We need {} {}", &m[1], &m[2]);
    } else if let Some(m) = QUANTITY.captures(input) {
        // Different units may be two separate requests.
        if m[2].eq_ignore_ascii_case(&m[4]) {
            text = format!("{} {} {}", &m[1], m[3].to_ascii_lowercase(), &m[4]);
        }
    }
    // A few unambiguous English agreement repairs. Leave quotations, code,
    // subordinate clauses and other languages alone.
    for (from, to) in [
        ("We was ", "We were "),
        ("They was ", "They were "),
        ("She have ", "She has "),
        ("He have ", "He has "),
    ] {
        if let Some(tail) = text.strip_prefix(from) {
            text = format!("{to}{tail}");
            break;
        }
    }
    if let Some(first) = text.get_mut(..1) {
        if first.as_bytes()[0].is_ascii_lowercase()
            && (REPAIR.is_match(input) || !crate::transcribe::preserve_initial_case(input))
        {
            first.make_ascii_uppercase();
        }
    }
    if text.ends_with(char::is_alphanumeric) {
        text.push('.');
    }
    text
}

fn history(app: &AppHandle, id: &str, text: &str) -> Vec<serde_json::Value> {
    let terms = crate::history::tokenize_assistant_query(text)
        .into_iter()
        .filter(|w| {
            w.len() >= 4
                && !matches!(
                    w.as_str(),
                    "yesterday"
                        | "please"
                        | "that"
                        | "this"
                        | "from"
                        | "what"
                        | "with"
                        | "about"
                        | "like"
                        | "make"
                        | "want"
                        | "change"
                        | "have"
                        | "don't"
                )
        })
        .take(8)
        .collect::<Vec<_>>()
        .join(" ");
    let yesterday = text
        .to_lowercase()
        .split_whitespace()
        .any(|w| w.trim_matches(|c: char| !c.is_alphabetic()) == "yesterday");
    let today = chrono::Local::now().date_naive();
    let midnight = |day: chrono::NaiveDate| {
        day.and_hms_opt(0, 0, 0)?
            .and_local_timezone(chrono::Local)
            .earliest()
            .map(|t| t.timestamp_millis())
    };
    let (since, until) = if yesterday {
        (
            today.pred_opt().and_then(midnight),
            midnight(today).map(|t| t - 1),
        )
    } else {
        (None, None)
    };
    if terms.is_empty() && !yesterday {
        return Vec::new();
    }
    let roots = [
        crate::fs_writer::recordings_root(app),
        crate::screen_context::captures_root_folder(app),
    ]
    .into_iter()
    .flatten()
    .filter_map(|p| p.canonicalize().ok())
    .collect::<Vec<_>>();
    let query = (!terms.is_empty()).then_some(terms.as_str());
    crate::store::query_for_assistant(app, query, since, until, &[], 6)
        .unwrap_or_default().into_iter().filter(|hit| hit.id != id).take(4)
        .map(|hit| {
            let screenshot = crate::store::get(app, &hit.id).ok().flatten()
                .and_then(|row| row.folder_path)
                .and_then(|dir| reference_image(std::path::Path::new(&dir), &roots));
            serde_json::json!({
                "title": hit.title, "date": hit.started_at_ms,
                "excerpt": hit.excerpt.or(hit.summary).unwrap_or_default().chars().take(400).collect::<String>(),
                "screenshot": screenshot,
            })
        }).collect()
}

fn reference_image(
    dir: &std::path::Path,
    roots: &[std::path::PathBuf],
) -> Option<std::path::PathBuf> {
    let dir = dir.canonicalize().ok()?;
    if !roots.iter().any(|root| dir.starts_with(root)) {
        return None;
    }
    ["screenshot.jpg", "screenshot.png", "image.png"]
        .into_iter()
        .filter_map(|name| dir.join(name).canonicalize().ok())
        .find(|path| path.starts_with(&dir) && path.is_file())
}

pub fn review(
    app: &AppHandle,
    id: &str,
    mode: VoiceMode,
    note: &str,
    words: &str,
    same_target: bool,
) {
    use crate::screen_context::{capture_screen_context_inner, CaptureFlightGuard};
    let screen = cfg!(target_os = "macos") && mode == VoiceMode::ShowAndTell && same_target;
    let snapshot = screen
        .then(|| {
            let _guard = CaptureFlightGuard::try_acquire()?;
            capture_screen_context_inner(app).ok()
        })
        .flatten();
    let mut draft = snapshot.and_then(|snap| serde_json::to_value(snap).ok()).unwrap_or_else(|| {
        serde_json::json!({
            "id": uuid::Uuid::new_v4().to_string(),
            "captured_at_ms": chrono::Utc::now().timestamp_millis(),
            "app_name": "Eavesy Voice", "permissions": {"screen": false, "accessibility": false},
            "redacted": false, "voice_only": true
        })
    });
    draft["voice_note"] = note.into();
    draft["voice_mode"] = serde_json::json!(mode);
    draft["references"] = history(app, id, words).into();
    crate::hotkeys::show_launcher_and_emit_payload(
        app,
        crate::hotkeys::EVENT_SCREEN_CONTEXT,
        draft,
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_repairs_only() {
        assert_eq!(
            VoiceMode::Clean.format("delete the file, actually no, rename it"),
            "Rename the file."
        );
        assert_eq!(
            VoiceMode::Clean.format("do not delete the file, actually no, rename it"),
            "Do not delete the file, actually no, rename it."
        );
        assert_eq!(
            VoiceMode::Developer.format("useState src/a.ts --dry-run"),
            "useState src/a.ts --dry-run"
        );
        assert_eq!(
            VoiceMode::Prompt.format("edit src/a.ts. Don't change mobile."),
            "## Task\n- Edit src/a.ts.\n- Don't change mobile."
        );
        assert_eq!(VoiceMode::Prompt.format(""), "");
        assert_eq!(
            VoiceMode::Clean.format("Send it to Ella, no, send it to Theo"),
            "Send it to Theo."
        );
        assert_eq!(
            VoiceMode::Clean.format("We need six, sorry, seven passes"),
            "We need seven passes."
        );
        assert_eq!(
            VoiceMode::Clean.format("We need help, sorry, no thanks"),
            "We need help, sorry, no thanks."
        );
        assert_eq!(VoiceMode::Clean.format("We was ready"), "We were ready.");
        assert_eq!(
            VoiceMode::Clean.format("Delete the file, actually no, rename it."),
            "Rename the file."
        );
        assert_eq!(
            VoiceMode::Clean.format("They said “delete the file, actually no, rename it”"),
            "They said “delete the file, actually no, rename it”"
        );
    }
    #[test]
    fn local_cleanup_preserves_leading_code_after_fillers() {
        for (input, expected) in [
            ("um, useState is missing", "useState is missing."),
            ("handleSave failed", "handleSave failed."),
            ("uh, user_id is required", "user_id is required."),
            ("src/app.ts changed", "src/app.ts changed."),
            ("settings.json.", "settings.json."),
            ("iOS build failed", "iOS build failed."),
            ("Ship it. I mean, useEffect is ready.", "Ship it. useEffect is ready."),
            ("um, ready.", "Ready."),
            ("ready. Wait for iOS.", "Ready. Wait for iOS."),
            ("Ship it. I mean, today.", "Ship it. Today."),
        ] {
            let local = crate::transcribe::strip_fillers(input);
            assert_eq!(VoiceMode::Clean.format(&local), expected, "{input}");
            let task = format!("## Task\n- {}", expected.replace(". ", ".\n- "));
            for mode in [VoiceMode::Prompt, VoiceMode::Recall, VoiceMode::ShowAndTell] {
                assert_eq!(mode.format(&local), task, "{input}");
            }
        }
    }

    #[test]
    fn native_sentence_boundaries_preserve_the_final_instruction() {
        for (input, expected) in [
            ("Delete the document. Actually, no. Keep it.", "Keep the document."),
            ("Close the tab. Actually, no. Save it.", "Save the tab."),
            ("Send it to Casey. No, send it to Taylor.", "Send it to Taylor."),
            ("Order 3 headsets. Sorry. 5 headsets.", "Order 5 headsets."),
            ("Delete the recording. Actually, no. Keep it.", "Keep the recording."),
            ("Book 4 rooms. Sorry, 7 rooms.", "Book 7 rooms."),
            ("We need 13. Sorry, 16 windows.", "We need 16 windows."),
            ("Book two flights, sorry, three flights", "Book three flights."),
            ("Delete the photo. Actually no, archive it.", "Archive the photo."),
            ("Delete the file,actually,no,rename it", "Rename the file."),
        ] {
            let words = crate::transcribe::strip_fillers(input);
            assert_eq!(VoiceMode::Clean.format(&words), expected);
            for mode in [VoiceMode::ShowAndTell, VoiceMode::Recall, VoiceMode::Prompt] {
                assert_eq!(mode.format(&words), format!("## Task\n- {expected}"));
            }
            for mode in [VoiceMode::Developer, VoiceMode::Dictate] {
                assert_eq!(mode.format(input), input);
            }
        }
        for input in [
            "Order 3 headsets. Sorry. 5 keyboards.",
            "Order 3 headsets. Sorry. 5 headsets tomorrow.",
            "Order 3 dollars. Sorry. 5 dollars.",
            "Order 2 API_KEYS. Sorry. 5 API_KEYS.",
            "Do not order 2 laptops. Sorry. 4 laptops.",
            "Book 4 rooms. Sorry, 7 flights.",
            "Book 4 rooms. Sorry, 7 rooms for next week.",
            "Do not delete the document. Actually, no. Keep it.",
            "It says delete the account, actually no, keep it.",
            "Delete the photo. Actually, no. Keep it on mobile.",
            "They said “Delete the file. Actually, no. Rename it.”",
            "Send it to Sam. No, send it to Ari and Liv.",
            "We need 3.5. Sorry, 4 windows.",
        ] {
            assert_eq!(VoiceMode::Clean.format(input), input);
        }
    }

    #[test]
    fn replay_paired_corrections() {
        // Each synthetic correction has a related sentence that must stay intact.
        let rows: Vec<[String; 7]> =
            serde_json::from_str(include_str!("../../bench/voice/paired.json")).unwrap();
        assert_eq!(rows.len(), 48);
        let mut exact = [0; 3];
        let mut protected = 0;
        for [text, target, group, parakeet, whisper, p_expected, w_expected] in rows {
            if group == "protected" {
                protected += 1;
            }
            let variants = [(&text, &target), (&parakeet, &p_expected), (&whisper, &w_expected)];
            for (i, (source, expected)) in variants.into_iter().enumerate() {
                let words = crate::transcribe::strip_fillers(&crate::writing::spoken(source));
                let output = VoiceMode::Clean.format(&words);
                assert_eq!(&output, expected, "unexpected rewrite for {source}");
                if group != "protected" && output == target {
                    exact[i] += 1;
                }
            }
        }
        assert_eq!(protected, 24);
        assert_eq!(exact, [24, 22, 16]);
    }

    #[test]
    fn replay_native_speech_sample() {
        #[derive(serde::Deserialize)]
        struct Clip {
            id: usize,
            text: String,
            previous: String,
            clean: String,
        }
        let clips: Vec<Clip> =
            serde_json::from_str(include_str!("../../bench/voice/native/sample.json")).unwrap();
        let cases: Vec<(String, String, String)> =
            serde_json::from_str(include_str!("../../bench/voice/holdout.json")).unwrap();
        assert_eq!(clips.len(), cases.len());
        assert_eq!(clips.len(), 24);
        let mut before = 0;
        let mut after = 0;
        for (index, clip) in clips.iter().enumerate() {
            assert_eq!(clip.id, index);
            let input = crate::writing::spoken(&clip.text);
            let words = crate::transcribe::strip_fillers(&input);
            let actual = VoiceMode::Clean.format(&words);
            let target = &cases[index].1;
            assert_eq!(actual, clip.clean, "clip {index}");
            if &clip.previous == target {
                before += 1;
                assert_eq!(&actual, target, "lost a correct response at clip {index}");
            }
            if &actual == target {
                after += 1;
            }
        }
        assert_eq!(before, 9, "0.24.0 exact matches on native speech");
        assert_eq!(after, 12, "current Clean exact matches on native speech");
    }

    #[test]
    fn choices_are_bound_to_one_capture() {
        let _first = begin("first", VoiceMode::ShowAndTell);
        let _burst: Vec<_> = (0..64)
            .map(|n| begin(&format!("burst-{n}"), VoiceMode::Clean))
            .collect();
        for n in 0..64 {
            assert_eq!(finish(&format!("burst-{n}")).unwrap().0, VoiceMode::Clean);
        }
        let _second = begin("second", VoiceMode::Developer);
        assert!(mode_for("first").review());
        assert_ne!(mode_for("second"), VoiceMode::Dictate);
        assert_eq!(mode_for("unrelated"), VoiceMode::Dictate);
        assert_eq!(finish("second"), Some((VoiceMode::Developer, None)));
        assert_eq!(mode_for("second"), VoiceMode::Dictate);
        assert!(mode_for("first").review());
        assert_eq!(finish("first"), Some((VoiceMode::ShowAndTell, None)));
        assert_eq!(finish("first"), None);
    }
    #[test]
    fn sync_defers_until_delivery_or_disarm() {
        let id = "sync-waits";
        let _recall = begin(id, VoiceMode::Recall);
        at_stop(id);
        assert!(owns_delivery(id));
        crate::dictation::disarm(id);
        assert!(!owns_delivery(id));
        let _clean = begin(id, VoiceMode::Clean);
        at_stop(id);
        assert!(owns_delivery(id));
        assert_eq!(finish(id).unwrap().0, VoiceMode::Clean);
        assert!(!owns_delivery(id));
    }
    #[test]
    fn abandoned_and_expired_sessions_cannot_own_sync_or_claim_a_late_paste() {
        let id = "abandoned-review";
        drop(begin(id, VoiceMode::Recall));
        assert!(!owns_delivery(id));
        assert!(finish(id).is_none());
        let active = begin(id, VoiceMode::Prompt);
        at_stop(id);
        drop(active);
        assert!(owns_delivery(id));
        sessions().iter_mut().find(|s| s.id == id).unwrap().stopped =
            std::time::Instant::now().checked_sub(crate::dictation::DELIVER_WINDOW);
        assert!(!owns_delivery(id));
        assert!(finish(id).is_none());
    }
    #[test]
    fn timer_and_worker_compete_for_one_delivery() {
        let id = "timeout-worker";
        let old = begin(id, VoiceMode::Clean);
        let active = begin(id, VoiceMode::Recall);
        let old_generation = old.0;
        drop(old);
        assert!(owns_delivery(id));
        at_stop(id);
        assert!(!claim_timeout(id, old_generation));
        assert!(claim_timeout(id, active.0));
        assert!(finish(id).is_none());
        let normal = begin(id, VoiceMode::Dictate);
        at_stop(id);
        assert_eq!(finish(id), Some((VoiceMode::Dictate, None)));
        assert!(!claim_timeout(id, normal.0));
    }
    #[test]
    fn direct_claim_rejects_expired_default_dictation() {
        let id = "expired-default";
        let _lease = begin(id, VoiceMode::Dictate);
        at_stop(id);
        sessions().iter_mut().find(|s| s.id == id).unwrap().stopped =
            std::time::Instant::now().checked_sub(crate::dictation::DELIVER_WINDOW);
        assert_eq!(finish(id), None);
    }
    #[test]
    fn expiry_starts_only_when_capture_stops() {
        let mut session = Session {
            generation: 0,
            id: "long".into(),
            pid: None,
            mode: VoiceMode::Recall,
            stopped: None,
        };
        let now = std::time::Instant::now();
        let deadline = now + crate::dictation::DELIVER_WINDOW;
        assert!(!session.expired(deadline));
        session.stopped = Some(now);
        assert!(!session.expired(now));
        assert!(session.expired(deadline));
    }
    #[test]
    fn references_stay_in_capture_folders() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let allowed = root.join("captures");
        std::fs::create_dir_all(&allowed).unwrap();
        let allowed = allowed.canonicalize().unwrap();
        let roots = std::slice::from_ref(&allowed);
        let outside = root.join("image.png");
        std::fs::write(&outside, b"fixture").unwrap();
        assert_eq!(reference_image(&root, roots), None);
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, allowed.join("screenshot.jpg")).unwrap();
            assert_eq!(reference_image(&allowed, roots), None);
        }
        let inside = allowed.join("screenshot.png");
        std::fs::write(&inside, b"fixture").unwrap();
        assert_eq!(reference_image(&allowed, roots), Some(inside));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn defaults_and_review() {
        let prefs: crate::writing::Preferences = serde_json::from_str("{}").unwrap();
        assert_eq!(prefs.voice, VoiceMode::Dictate);
        assert!(VoiceMode::Recall.review() && VoiceMode::ShowAndTell.review());
        assert!(!VoiceMode::Prompt.review());
    }
}

#[cfg(test)]
#[test]
#[ignore = "writes the local Eavesy Bench report"]
fn export_voice_bench() {
    let cases: Vec<(String, String, String)> =
        serde_json::from_str(include_str!("../../bench/voice/cases.json")).unwrap();
    let holdout: Vec<(String, String, String)> =
        serde_json::from_str(include_str!("../../bench/voice/holdout.json")).unwrap();
    let rows: Vec<_> = cases
        .into_iter()
        .chain(holdout)
        .map(|(input, _, _)| {
            let start = std::time::Instant::now();
            let output = VoiceMode::Clean.format(&crate::transcribe::strip_fillers(
                &crate::writing::spoken(&input),
            ));
            (input, output, start.elapsed().as_secs_f64() * 1000.0)
        })
        .collect();
    use sha2::{Digest, Sha256};
    let mut digest = Sha256::new();
    for source in [
        include_str!("../../bench/voice/cases.json"),
        include_str!("../../bench/voice/holdout.json"),
        include_str!("voice_mode.rs"),
        include_str!("transcribe.rs"),
        include_str!("writing.rs"),
        include_str!("dictation.rs"),
        include_str!("vocabulary.rs"),
        include_str!("snippets.rs"),
    ] {
        digest.update(source.as_bytes());
    }
    let export = serde_json::json!({ "sha256": hex::encode(digest.finalize()), "rows": rows });
    std::fs::write(
        concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../bench/voice/desktop-results.json"
        ),
        serde_json::to_string_pretty(&export).unwrap(),
    )
    .unwrap();
}
