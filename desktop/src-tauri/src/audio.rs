use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::captions::{Caption, CaptionLog, CaptionStatus, CaptionsDone, Paste};
use crate::fs_writer;
use crate::store::{self, StoredRecording};

const START_TIMEOUT: Duration = Duration::from_secs(150);
const STOP_TIMEOUT: Duration = Duration::from_secs(30);
const NO_ACTIVE_CAPTURE: &str = "no active capture with that id";

#[derive(Default)]
pub struct Captures(pub Mutex<HashMap<String, Session>>, pub AtomicUsize);

impl Captures {
    pub fn is_busy(&self) -> bool {
        self.is_starting() || self.0.lock().map(|m| !m.is_empty()).unwrap_or(false)
    }

    /// Whether a capture is on its way up but not running yet.
    pub fn is_starting(&self) -> bool {
        self.1.load(Ordering::SeqCst) > 0
    }

    /// Claims the right to start a capture. Only one runs at a time: a second
    /// hotkey press, the HUD and the launcher can all ask at once, and two
    /// engines would fight over the mic and leave one recording orphaned.
    fn claim_start(&self) -> Result<Starting<'_>, String> {
        let running = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if !running.is_empty() || self.1.fetch_add(1, Ordering::SeqCst) > 0 {
            if running.is_empty() {
                self.1.fetch_sub(1, Ordering::SeqCst);
            }
            return Err(ALREADY_CAPTURING.to_string());
        }
        Ok(Starting(&self.1))
    }
}

const ALREADY_CAPTURING: &str = "A recording is already running. Stop it before starting another.";

/// A start in progress; it ends when this is dropped, whether or not it worked.
struct Starting<'a>(&'a AtomicUsize);

impl Drop for Starting<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Default)]
struct CaptureCaptions {
    log: Mutex<CaptionLog>,
    settled: std::sync::Condvar,
}

impl CaptureCaptions {
    fn finish(&self, done: CaptionsDone) {
        self.log.lock().unwrap_or_else(|e| e.into_inner()).finish(done);
        self.settled.notify_all();
    }

    fn wait_for_finals(&self, deadline: Instant) {
        let log = self.log.lock().unwrap_or_else(|e| e.into_inner());
        let remaining = deadline.saturating_duration_since(Instant::now());
        drop(self.settled.wait_timeout_while(log, remaining, |log| !log.is_done())
            .unwrap_or_else(|e| e.into_inner()));
    }
}

pub struct Session {
    child: Child,
    stdin: ChildStdin,
    events: mpsc::Receiver<CaptureEvent>,
    out_path: PathBuf,
    started_at_ms: i64,
    /// When the engine said its first audio arrived: offset zero for Snapshots and screenshots.
    live_at_ms: i64,
    mode: String,
    source: String,
    /// Settled on-device captions, when the engine was asked for them.
    captions: Arc<CaptureCaptions>,
    /// Dictation pastes its on-device text as soon as it stops; the recording
    /// still uploads like any other and the cloud transcript is its record.
    dictation: bool,
    voice_lease: Option<crate::voice_mode::CaptureLease>,
    /// A screen recording the user paused: nothing is kept until it resumes.
    paused: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct CaptureSession {
    pub session_id: String,
    pub started_at_ms: i64,
    pub mode: String,
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case", tag = "state")]
pub enum CaptureState {
    Idle,
    Recording { count: usize },
}

#[derive(Debug, Default, Deserialize)]
struct CaptureEvent {
    event: String,
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default, rename = "durationSec")]
    duration_sec: Option<f64>,
    #[serde(default)]
    index: Option<i64>,
    #[serde(default, rename = "startMs")]
    start_ms: Option<i64>,
    #[serde(default, rename = "durationMs")]
    duration_ms: Option<i64>,
    #[serde(default)]
    bytes: Option<i64>,
    #[serde(default)]
    track: Option<String>,
    #[serde(default, rename = "peakRms")]
    peak_rms: Option<f64>,
    #[serde(default)]
    rms: Option<f64>,
    #[serde(default, rename = "activeMs")]
    active_ms: Option<i64>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default, rename = "final")]
    is_final: Option<bool>,
    #[serde(default)]
    preview: Option<bool>,
    #[serde(default, rename = "endMs")]
    end_ms: Option<i64>,
    #[serde(default, rename = "epochMs")]
    epoch_ms: Option<i64>,
    #[serde(default, rename = "displayX")]
    display_x: Option<f64>,
    #[serde(default, rename = "displayY")]
    display_y: Option<f64>,
    #[serde(default, rename = "displayWidth")]
    display_width: Option<f64>,
    #[serde(default, rename = "displayHeight")]
    display_height: Option<f64>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    engine: Option<String>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    dropped: Option<i64>,
    #[serde(default, rename = "timedOut")]
    timed_out: Option<bool>,
    #[serde(default)]
    failed: Option<bool>,
    #[serde(default, rename = "firstBufferMs")]
    first_buffer_ms: Option<i64>,
    #[serde(default, rename = "audioFromMs")]
    audio_from_ms: Option<i64>,
}

impl CaptureEvent {
    fn caption(&self, session_id: &str) -> Option<Caption> {
        (self.event == "caption").then_some(())?;
        Some(Caption {
            session_id: session_id.to_string(),
            track: self.track.clone().unwrap_or_else(|| "mic".to_string()),
            text: self.text.clone()?,
            is_final: self.is_final.unwrap_or(false),
            start_ms: self.start_ms.unwrap_or(0),
            end_ms: self.end_ms.or(self.start_ms).unwrap_or(0),
            preview: self.preview.unwrap_or(false),
        })
    }

    fn caption_status(&self, session_id: &str) -> Option<CaptionStatus> {
        (self.event == "captions_status").then_some(())?;
        let live = self.status.as_deref() == Some("live");
        Some(CaptionStatus {
            session_id: session_id.to_string(),
            track: self.track.clone().unwrap_or_else(|| "mic".to_string()),
            live,
            detail: if live {
                self.engine.clone()
            } else {
                self.reason.clone()
            },
        })
    }

    /// Audio a recognizer lost while the recording was still going.
    fn captions_dropped(&self) -> Option<i64> {
        (self.event == "captions_dropped").then_some(())?;
        Some(self.dropped.unwrap_or(1))
    }

    fn captions_done(&self) -> Option<CaptionsDone> {
        (self.event == "captions_done").then_some(())?;
        Some(CaptionsDone {
            dropped: self.dropped.unwrap_or(0),
            timed_out: self.timed_out.unwrap_or(false),
            failed: self.failed.unwrap_or(false),
        })
    }
}

/// The capture engine, beside the app. Each system has its own, speaking the
/// same protocol: `desktop/swift-audio` and `desktop/linux-audio`.
pub(crate) const ENGINE: &str = if cfg!(target_os = "linux") { "eavesy-capture" } else { "SwiftAudio" };

pub(crate) fn capture_bin(app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    if let Ok(p) = std::env::var("EAVESY_CAPTURE_BIN") {
        let path = PathBuf::from(p);
        if path.exists() {
            return Ok(path);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(sidecar) = exe.parent().map(|d| d.join(ENGINE)) {
            if sidecar.exists() {
                crate::sidecar_trust::check(&sidecar)?;
                return Ok(sidecar);
            }
        }
    }
    if let Ok(resource) = app
        .path()
        .resolve(ENGINE, tauri::path::BaseDirectory::Resource)
    {
        if resource.exists() {
            crate::sidecar_trust::check(&resource)?;
            return Ok(resource);
        }
    }
    Err(
        "capture engine not found — build it and set EAVESY_CAPTURE_BIN, \
         or reinstall the app"
            .to_string(),
    )
}

fn captures_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("no app data dir: {e}"))?
        .join("captures");
    std::fs::create_dir_all(&dir).map_err(|e| format!("could not create captures dir: {e}"))?;
    Ok(dir)
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Permissions {
    pub mic: bool,
    pub mic_asked: bool,
    pub screen: bool,
    pub accessibility: bool,
    /// Speech Recognition, for live captions and the dictation paste.
    #[serde(default)]
    pub speech: bool,
    /// Input Monitoring, for the Fn / Globe shortcut.
    #[serde(default)]
    pub input_monitoring: bool,
    #[serde(default)]
    pub notifications: bool,
    /// What this macOS calls the list `accessibility` is about (`permissions::ControlList`).
    #[serde(default)]
    pub control_list: String,
    /// Each permission's status, telling "never asked" apart from "denied".
    #[serde(default)]
    pub status: crate::permissions::PermissionStatuses,
}

#[tauri::command(async)]
pub fn check_permissions(
    app: AppHandle,
    need_screen: Option<bool>,
    prompt: Option<bool>,
    need_speech: Option<bool>,
) -> Result<Permissions, String> {
    let result = check_permissions_inner(
        app,
        need_screen.unwrap_or(true),
        prompt.unwrap_or(true),
        need_speech.unwrap_or(false),
    );
    if let Err(error) = &result {
        crate::telemetry::capture("capture.permissions", error);
    }
    result
}

fn check_permissions_inner(
    app: AppHandle,
    need_screen: bool,
    prompt: bool,
    need_speech: bool,
) -> Result<Permissions, String> {
    let bin = capture_bin(&app)?;
    let mut args = vec!["--preflight"];
    if need_speech && prompt {
        args.push("--need-speech");
    }
    if need_screen && prompt {
        args.push("--need-screen");
    }
    if !prompt {
        args.push("--no-prompt");
    }
    let _yielded = prompt.then(|| crate::panel::yield_for_system_prompt(&app));
    let (mut permissions, mut statuses) = run_preflight(&bin, &args)?;
    if !permissions.screen {
        std::thread::sleep(Duration::from_millis(700));
        if let Ok((again, again_statuses)) = run_preflight(&bin, &["--preflight", "--no-prompt"]) {
            permissions.screen = again.screen;
            permissions.mic |= again.mic;
            permissions.speech |= again.speech;
            statuses = again_statuses;
        }
    }
    crate::permissions::complete(
        &mut permissions,
        statuses.0.as_deref(),
        statuses.1.as_deref(),
    );
    Ok(permissions)
}

/// Asks for one permission alone, so only one macOS prompt is ever on screen.
pub fn request_permission(
    app: AppHandle,
    request: crate::permissions::Request,
) -> Result<Permissions, String> {
    let bin = capture_bin(&app)?;
    let result = {
        let _yielded = crate::panel::yield_for_system_prompt(&app);
        run_preflight(&bin, &["--preflight", "--request", request.sidecar_arg()])
    };
    let (mut permissions, statuses) =
        result.inspect_err(|error| crate::telemetry::capture("capture.permissions", error))?;
    crate::permissions::complete(
        &mut permissions,
        statuses.0.as_deref(),
        statuses.1.as_deref(),
    );
    Ok(permissions)
}

/// The sidecar's microphone and speech statuses, when it sends them.
type SidecarStatuses = (Option<String>, Option<String>);

fn run_preflight(
    bin: &std::path::Path,
    args: &[&str],
) -> Result<(Permissions, SidecarStatuses), String> {
    let output = Command::new(bin)
        .args(args)
        .output()
        .map_err(|e| format!("could not run the permission check: {e}"))?;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Line {
        event: String,
        #[serde(default)]
        mic: bool,
        #[serde(default)]
        mic_asked: bool,
        #[serde(default)]
        screen: bool,
        #[serde(default)]
        speech: bool,
        mic_status: Option<String>,
        speech_status: Option<String>,
    }

    for line in String::from_utf8_lossy(&output.stdout).lines() {
        if let Ok(parsed) = serde_json::from_str::<Line>(line) {
            if parsed.event == "permissions" {
                let permissions = Permissions {
                    mic: parsed.mic,
                    mic_asked: parsed.mic_asked,
                    screen: parsed.screen,
                    accessibility: false,
                    speech: parsed.speech,
                    input_monitoring: false,
                    notifications: false,
                    control_list: String::new(),
                    status: Default::default(),
                };
                return Ok((permissions, (parsed.mic_status, parsed.speech_status)));
            }
        }
    }
    Err(format!(
        "permission check exited with {} and produced no result: {}",
        output.status,
        String::from_utf8_lossy(&output.stderr).trim()
    ))
}

/// What the user said about a recording before it started.
#[derive(Clone, Copy, Default)]
struct SessionContext<'a> {
    blurb: Option<&'a str>,
    project_id: Option<&'a str>,
}

#[tauri::command(async)]
pub fn start_capture(
    app: AppHandle,
    state: State<'_, Captures>,
    source: Option<String>,
    context_blurb: Option<String>,
    dictation: Option<bool>,
    project_id: Option<String>,
) -> Result<CaptureSession, String> {
    start_audio_capture(
        &app,
        &state,
        source,
        context_blurb,
        dictation,
        project_id,
        Instant::now(),
    )
}

/// `asked_at`: when the user asked (the hotkey press), which the time to the
/// first audio is measured from.
pub fn start_audio_capture(
    app: &AppHandle,
    state: &State<'_, Captures>,
    source: Option<String>,
    context_blurb: Option<String>,
    dictation: Option<bool>,
    project_id: Option<String>,
    asked_at: Instant,
) -> Result<CaptureSession, String> {
    let source = source.unwrap_or_else(|| "mixed".to_string());
    let dictation = dictation.unwrap_or(false) && source == "mic";
    let context = SessionContext {
        blurb: context_blurb.as_deref(),
        project_id: project_id.as_deref(),
    };
    let result = spawn_capture(
        app, state, "audio", &source, false, context, dictation, asked_at,
    );
    match &result {
        Ok(_) => crate::telemetry::track(
            "recording_started",
            serde_json::json!({ "kind": if dictation { "dictation" } else { "audio" } }),
        ),
        Err(error) => crate::telemetry::capture("capture.start_audio", error),
    }
    result
}

/// What the capture control calls a capture that is starting.
fn control_mode<'a>(mode: &'a str, source: &str, for_eavesy: bool) -> &'a str {
    match (mode, source) {
        ("screen", _) => "video",
        ("audio", "mic") if for_eavesy => crate::assistant::voice::MODE,
        // Both sides of a call: the control says it is a meeting, not a dictation to paste.
        ("audio", "mixed") => crate::hud::MEETING_MODE,
        (other, _) => other,
    }
}

/// How long the control counts down before a screen recording starts: time to
/// put the pointer where the recording should begin.
const SCREEN_COUNTDOWN: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, PartialEq)]
enum Countdown {
    Running,
    StartNow,
    Cancelled,
}

/// The countdown before a screen recording, while one is on the control.
static COUNTDOWN: Mutex<Option<Countdown>> = Mutex::new(None);

fn countdown() -> std::sync::MutexGuard<'static, Option<Countdown>> {
    COUNTDOWN.lock().unwrap_or_else(|e| e.into_inner())
}

/// Ends a running countdown early: `StartNow` records at once, `Cancelled`
/// puts the control back. Returns whether one was running.
fn end_countdown(with: Countdown) -> bool {
    let mut now = countdown();
    let running = *now == Some(Countdown::Running);
    if running {
        *now = Some(with);
    }
    running
}

/// Start now on the countdown: the recording begins without the rest of it.
#[tauri::command]
pub fn skip_screen_countdown() {
    end_countdown(Countdown::StartNow);
}

/// Cancel on the countdown: nothing is recorded.
#[tauri::command]
pub fn cancel_screen_countdown() {
    end_countdown(Countdown::Cancelled);
}

/// A screen recording that was asked for and is not live yet: counting down
/// (`ends_at_ms`), or opening the engine after it.
fn starting_video(ends_at_ms: Option<i64>) -> crate::hud::HudState {
    crate::hud::HudState {
        phase: crate::hud::Phase::Recording,
        session_id: None,
        mode: Some("video".to_string()),
        started_at_ms: ends_at_ms,
        message: None,
        // More than one display: the control says which one is recorded.
        notice: (ends_at_ms.is_some() && crate::moments::display_count() > 1)
            .then(|| "Records the screen your pointer is on".to_string()),
    }
}

fn is_starting_video(now: &crate::hud::HudState) -> bool {
    now.phase == crate::hud::Phase::Recording && now.session_id.is_none() && now.mode.as_deref() == Some("video")
}

/// What a countdown does next, from what was asked of it and what the control shows.
fn countdown_step(asked: Option<Countdown>, still_shown: bool, time_up: bool) -> Option<bool> {
    match asked {
        Some(Countdown::Cancelled) => Some(false),
        // Another capture or a meeting prompt took the control: stand down.
        _ if !still_shown => Some(false),
        Some(Countdown::StartNow) => Some(true),
        _ if time_up => Some(true),
        _ => None,
    }
}

/// Counts down on the control. Returns whether to record: not when it was
/// cancelled or something else took the control meanwhile.
fn count_down(app: &AppHandle, state: &State<'_, Captures>) -> Result<bool, String> {
    if state.is_busy() {
        return Err(ALREADY_CAPTURING.to_string());
    }
    // A control kept off screen has nowhere to count: record at once, as before.
    if !crate::hud::shows_recordings(app) {
        return Ok(true);
    }
    {
        let mut now = countdown();
        if now.is_some() {
            return Err(ALREADY_CAPTURING.to_string());
        }
        *now = Some(Countdown::Running);
    }
    // Whatever ends this, the next recording can count down again.
    struct Counting;
    impl Drop for Counting {
        fn drop(&mut self) {
            *countdown() = None;
        }
    }
    let _counting = Counting;
    crate::hud::set_state(app, starting_video(Some(now_ms() + SCREEN_COUNTDOWN.as_millis() as i64)));
    let deadline = Instant::now() + SCREEN_COUNTDOWN;
    let record = loop {
        let asked = *countdown();
        if let Some(record) = countdown_step(asked, is_starting_video(&crate::hud::current()), Instant::now() >= deadline) {
            break record;
        }
        std::thread::sleep(Duration::from_millis(40));
    };
    // A Cancel that landed after the last look still counts.
    let record = record && countdown().take() != Some(Countdown::Cancelled);
    if record {
        // "Starting…" while the engine opens the screen and the mic.
        Ok(crate::hud::set_state_if(app, starting_video(None), is_starting_video))
    } else {
        crate::hud::set_state_if(app, crate::hud::HudState::idle(), is_starting_video);
        Ok(false)
    }
}

/// Starts a screen recording after a short countdown on the control. `None`
/// when the countdown was cancelled.
#[tauri::command(async)]
pub fn start_screen_capture(
    app: AppHandle,
    state: State<'_, Captures>,
    mic: Option<bool>,
) -> Result<Option<CaptureSession>, String> {
    if !count_down(&app, &state)? {
        return Ok(None);
    }
    let result = spawn_capture(
        &app,
        &state,
        "screen",
        "system",
        mic.unwrap_or(false),
        SessionContext::default(),
        false,
        Instant::now(),
    );
    match &result {
        Ok(_) => {
            crate::telemetry::track("recording_started", serde_json::json!({ "kind": "screen" }))
        }
        Err(error) => {
            // Never leave the control on "Starting…" for a recording that isn't coming.
            crate::hud::set_state_if(&app, crate::hud::HudState::idle(), is_starting_video);
            crate::telemetry::capture("capture.start_screen", error);
        }
    }
    result.map(Some)
}

/// Screen Recording and Microphone, asked for before the countdown so it
/// never counts down to a refusal. A check that could not run is left to the
/// engine, which says what is wrong.
fn screen_recording_allowed(app: &AppHandle) -> Result<(), String> {
    match check_permissions_inner(app.clone(), true, true, false) {
        Ok(permissions) if !permissions.mic => Err("Microphone access is off. Turn it on in System Settings → Privacy & Security → Microphone.".into()),
        Ok(permissions) if !permissions.screen => Err("Screen Recording access is off. Turn it on in System Settings → Privacy & Security → Screen & System Audio Recording.".into()),
        _ => Ok(()),
    }
}

/// The Record screen shortcut: starts a screen recording with the mic, or
/// stops the one running. Another capture in progress is left alone.
pub fn toggle_screen_recording(app: &AppHandle) {
    // A press during the countdown, whoever started it, records now.
    if end_countdown(Countdown::StartNow) {
        return;
    }
    // One press at a time: a second press while the first is still starting
    // or stopping is dropped, not raced.
    static BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if BUSY.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let press = screen_press(&crate::hud::current());
        let result = match &press {
            ScreenPress::Stop(session_id) => stop_capture(app.clone(), app.state::<Captures>(), session_id.clone()).map(|_| ()),
            ScreenPress::Start => screen_recording_allowed(&app)
                .and_then(|()| start_screen_capture(app.clone(), app.state::<Captures>(), Some(true)))
                .map(|_| ()),
            ScreenPress::Nothing => Ok(()),
        };
        BUSY.store(false, std::sync::atomic::Ordering::SeqCst);
        if let Err(error) = result {
            crate::commands::show_notice(app, if press == ScreenPress::Start { "Eavesy couldn't start recording" } else { "Eavesy couldn't stop the recording" }.into(), error);
        }
    });
}

/// Record meeting shortcut: press to start a meeting (mic and computer audio),
/// press again to stop the meeting that is running, however it was started.
pub fn toggle_meeting(app: &AppHandle) {
    toggle_audio(app, AudioKey::Meeting);
}

/// Record voice note shortcut: press to start a voice note (mic only, kept in
/// history, not pasted), press again to stop the one this shortcut started.
pub fn toggle_voice_note(app: &AppHandle) {
    toggle_audio(app, AudioKey::VoiceNote);
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum AudioKey {
    Meeting,
    VoiceNote,
}

/// The voice note the shortcut started, so its next press stops that one and
/// never a dictation that happens to be running.
static VOICE_NOTE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

fn toggle_audio(app: &AppHandle, key: AudioKey) {
    // One press at a time, as with Record screen.
    static BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if BUSY.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let ours = VOICE_NOTE.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
        let press = audio_press(&crate::hud::current(), key, ours.as_deref());
        let source = if key == AudioKey::Meeting { "mixed" } else { "mic" };
        let result = match &press {
            AudioPress::Stop(session_id) => stop_capture(app.clone(), app.state::<Captures>(), session_id.clone()).map(|_| {
                // Forgotten only once it has stopped, so a failed stop can be retried with the key.
                if key == AudioKey::VoiceNote { *VOICE_NOTE.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = None; }
            }),
            AudioPress::Start => start_audio_capture(&app, &app.state::<Captures>(), Some(source.into()), None, Some(false), None, Instant::now()).map(|session| {
                if key == AudioKey::VoiceNote { *VOICE_NOTE.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(session.session_id); }
            }),
            AudioPress::Nothing => Ok(()),
        };
        BUSY.store(false, std::sync::atomic::Ordering::SeqCst);
        if let Err(error) = result {
            let what = if key == AudioKey::Meeting { "the meeting" } else { "the voice note" };
            let title = if press == AudioPress::Start { format!("Eavesy couldn't start {what}") } else { format!("Eavesy couldn't stop {what}") };
            crate::commands::show_notice(app, title, error);
        }
    });
}

#[derive(Debug, PartialEq)]
enum AudioPress {
    Start,
    Stop(String),
    Nothing,
}

/// What a press of Record meeting or Record voice note does: start when
/// nothing is being captured; stop the meeting that is running (Record
/// meeting) or the voice note this shortcut started (Record voice note); and
/// nothing during any other capture or one that is still starting.
fn audio_press(now: &crate::hud::HudState, key: AudioKey, voice_note: Option<&str>) -> AudioPress {
    if now.phase != crate::hud::Phase::Recording {
        return AudioPress::Start;
    }
    match (key, now.mode.as_deref(), now.session_id.as_deref()) {
        (AudioKey::Meeting, Some(crate::hud::MEETING_MODE), Some(id)) => AudioPress::Stop(id.to_string()),
        (AudioKey::VoiceNote, _, Some(id)) if voice_note == Some(id) => AudioPress::Stop(id.to_string()),
        _ => AudioPress::Nothing,
    }
}

#[derive(Debug, PartialEq)]
enum ScreenPress {
    Start,
    Stop(String),
    Nothing,
}

/// What a press of Record screen does: stop the screen recording that is
/// running, however it was started; start one when nothing is being
/// captured; and nothing during a dictation, a meeting or a capture that is
/// still starting.
fn screen_press(now: &crate::hud::HudState) -> ScreenPress {
    if now.phase != crate::hud::Phase::Recording {
        return ScreenPress::Start;
    }
    match (now.mode.as_deref(), &now.session_id) {
        (Some("video"), Some(session_id)) => ScreenPress::Stop(session_id.clone()),
        _ => ScreenPress::Nothing,
    }
}

#[allow(clippy::too_many_arguments)]
fn spawn_capture(
    app: &AppHandle,
    state: &State<'_, Captures>,
    mode: &str,
    source: &str,
    mic: bool,
    context: SessionContext<'_>,
    dictation: bool,
    asked_at: Instant,
) -> Result<CaptureSession, String> {
    let _starting = state.claim_start()?;
    let bin = capture_bin(app)?;
    let id = uuid::Uuid::new_v4().to_string();
    let started_at_ms = now_ms();
    let title = default_title(source, mode == "screen");
    let out_path = if mode == "screen" {
        captures_dir(app)?.join(format!("{id}.mp4"))
    } else {
        let started = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(started_at_ms)
            .unwrap_or_else(chrono::Utc::now);
        let folder = fs_writer::allocate_recording_folder(
            &fs_writer::recordings_root(app)?,
            &title,
            started,
        )?;
        folder.join("audio.m4a")
    };
    let segment_dir = captures_dir(app)?.join(&id).join("segments");
    let discard = || {
        let _ = std::fs::remove_file(&out_path);
        if mode == "audio" {
            if let Some(folder) = out_path.parent() {
                let _ = std::fs::remove_dir(folder);
            }
        }
        if let Some(queue) = segment_dir.parent() {
            let _ = std::fs::remove_dir_all(queue);
        }
    };

    let mut args: Vec<OsString> = vec![
        "--mode".into(),
        mode.into(),
        "--out".into(),
        out_path.clone().into(),
    ];
    if mode == "screen" {
        args.extend(["--mic".into(), if mic { "true" } else { "false" }.into()]);
    } else {
        let preferences = crate::settings::load(app);
        // Captions run in the account's transcription language, or with
        // `auto` start in the system's and follow what is spoken. Dictation
        // always runs them for its paste; meetings and voice notes only with
        // the Live captions setting.
        if dictation {
            // `--dictation` also spells the account's words with a second recognizer.
            args.extend(["--captions".into(), "mic".into(), "--dictation".into()]);
        } else if preferences.live_captions() {
            args.extend(["--captions".into(), "all".into()]);
        }
        if let Some(language) = crate::vocabulary::cached_language(app) {
            args.extend(["--language".into(), language.into()]);
        }
        if let Err(e) = std::fs::create_dir_all(&segment_dir) {
            discard();
            return Err(format!("could not create segment queue: {e}"));
        }
        args.extend([
            "--source".into(),
            source.into(),
            "--segment-dir".into(),
            segment_dir.clone().into(),
            "--segment-sec".into(),
            preferences.segment_sec().to_string().into(),
        ]);
        // The words on disk, not a fetch: a capture never waits on the network.
        // The refresh below lands for the next one, so the first capture after
        // pairing, or after the words change on the web, runs without them.
        // Meetings keep Snapshots of the shared screen in their own folder. The
        // engine checks Screen Recording itself and does nothing without it.
        if let Some(folder) = snapshots_folder(source, dictation, &out_path, &preferences) {
            args.extend(["--snapshots-dir".into(), folder.into()]);
        }
        let mut vocabulary = crate::vocabulary::cached(app);
        vocabulary.extend(crate::settings::load(app).writing.fixes().into_iter().map(|entry| entry.to));
        if let Some(words) = crate::vocabulary::sidecar_arg(&vocabulary) {
            args.extend(["--vocabulary".into(), words.into()]);
        }
        // Read per capture, spare engine included: it gets these args only
        // when it takes the capture.
        if !preferences.fast_live_words() {
            args.push("--no-preview".into());
        }
        crate::vocabulary::refresh(app);
    }

    let cold = || -> Result<crate::standby::Started, String> {
        let mut child = Command::new(&bin)
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(capture_log(app))
            .spawn()
            .map_err(|e| format!("could not start capture engine: {e}"))?;
        let stdin = child.stdin.take().ok_or("capture stdin unavailable")?;
        let stdout = child.stdout.take().ok_or("capture stdout unavailable")?;
        Ok((child, stdin, stdout))
    };

    // Audio captures go to the spare engine when there is one; anything that
    // goes wrong handing it over falls back to a cold start.
    let spare = (mode == "audio")
        .then(crate::standby::take)
        .flatten()
        .and_then(|engine| {
            engine
                .start(&args)
                .map_err(|error| tracing::warn!("{error}; starting the capture engine cold"))
                .ok()
        });
    let mut warm = spare.is_some();
    let mut started = match spare.map_or_else(cold, Ok) {
        Ok(started) => started,
        Err(error) => {
            discard();
            return Err(error);
        }
    };

    // On Linux the desktop asks which screen to record before it starts.
    let yielded = (cfg!(target_os = "linux") && mode == "screen").then(|| crate::panel::yield_for_system_prompt(app));
    let (mut child, stdin, reader, first_video) = loop {
        let (mut child, stdin, stdout) = started;
        let not_ready = match await_ready(BufReader::new(stdout), START_TIMEOUT) {
            Ok((reader, ready, first_video)) => {
                log_start_latency(&id, warm, asked_at.elapsed(), &ready);
                break (child, stdin, reader, first_video);
            }
            Err(not_ready) => not_ready,
        };
        let timed_out = not_ready == NotReady::TimedOut;
        let msg = not_ready.message();
        let mut msg = match child.try_wait() {
            Ok(Some(status)) => format!("{msg} (capture engine exit status: {status})"),
            _ => msg,
        };
        let _ = child.kill();
        let _ = child.wait();
        // A spare that failed after taking the capture gets one cold retry. A
        // start that timed out (a prompt left unanswered) would only time out again.
        if warm && !timed_out {
            tracing::warn!("spare capture engine failed: {msg}; starting the capture engine cold");
            warm = false;
            match cold() {
                Ok(retry) => {
                    started = retry;
                    continue;
                }
                Err(error) => msg = format!("{msg}; starting it cold failed too: {error}"),
            }
        }
        discard();
        if mode == "audio" {
            prepare_standby(app);
        }
        return Err(msg);
    };
    drop(yielded);

    if mode == "audio" {
        if let Err(error) = crate::sqlite::begin_recording(
            app,
            &id,
            &out_path,
            &segment_dir,
            source,
            &title,
            context.blurb,
            started_at_ms,
        ) {
            let _ = child.kill();
            let _ = child.wait();
            discard();
            return Err(error);
        }
        // The project is a convenience: a recording without one is still a recording.
        if let Some(project_id) = context.project_id {
            if let Err(error) = crate::sqlite::set_session_project(app, &id, project_id) {
                eprintln!("{error}");
            }
        }
    }
    if let Err(error) = crate::sqlite::with_open(app, |conn| {
        crate::live_transcript::begin_metrics(conn, &id, now_ms())
    })
    .and_then(|r| r)
    {
        eprintln!("{error}");
    }
    let captions = Arc::new(CaptureCaptions::default());
    // Before the event reader starts, so the first frame's timing has a session to land in.
    if mode == "screen" {
        crate::moments::begin(app, &id, started_at_ms);
        if let Some(video) = first_video {
            register_video_start(&id, &video);
        }
    }
    let voice_lease = dictation.then(|| crate::voice_mode::begin(&id, crate::settings::load(app).writing.voice));
    let events = stream_events(app.clone(), id.clone(), reader, captions.clone());
    state.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(
        id.clone(),
        Session {
            child,
            stdin,
            events,
            out_path,
            started_at_ms,
            live_at_ms: now_ms(),
            mode: mode.to_string(),
            source: source.to_string(),
            captions,
            dictation,
            voice_lease,
            paused: false,
        },
    );

    // A voice note pastes back into the box it started in. Meetings and screen
    // recordings run too long for that: they target the box focused at stop.
    if mode == "audio" && source == "mic" {
        crate::dictation::arm(&id);
    }
    if dictation {
        crate::live_typing::start(app, &id);
    }

    crate::hud::set_state(
        app,
        crate::hud::HudState {
            phase: crate::hud::Phase::Recording,
            session_id: Some(id.clone()),
            mode: Some(control_mode(mode, source, crate::assistant::voice::starting()).to_string()),
            // The timer counts from the mic going live, not from the key press.
            started_at_ms: Some(now_ms()),
            message: None,
            notice: None,
        },
    );

    Ok(CaptureSession {
        session_id: id,
        started_at_ms,
        mode: mode.to_string(),
        source: source.to_string(),
    })
}

/// Where a capture's Snapshots go: only Meeting recordings (the `mixed`
/// source) take them, and only with the setting on.
fn snapshots_folder(
    source: &str,
    dictation: bool,
    out_path: &std::path::Path,
    settings: &crate::settings::Settings,
) -> Option<PathBuf> {
    (source == "mixed" && !dictation && settings.snapshots())
        .then(|| out_path.parent().map(|folder| folder.join(crate::meeting_attachments::SNAPSHOTS_DIR)))
        .flatten()
}

/// The Meeting recording running now, which screenshots are added to.
pub fn meeting_in_progress(app: &AppHandle) -> Option<crate::meeting_attachments::Recording> {
    let captures = app.state::<Captures>();
    let running = captures.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    running.iter().find(|(_, session)| session.mode == "audio" && session.source == "mixed").and_then(|(id, session)| {
        Some(crate::meeting_attachments::Recording {
            session_id: id.clone(),
            folder: session.out_path.parent()?.to_path_buf(),
            live_at_ms: session.live_at_ms,
        })
    })
}

/// The engine's stderr: the capture log, rotated before it grows too large.
pub(crate) fn capture_log(app: &AppHandle) -> Stdio {
    captures_dir(app)
        .ok()
        .and_then(|dir| {
            rotate_log(&dir.join("capture.log"));
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("capture.log"))
                .ok()
        })
        .map_or_else(Stdio::null, Stdio::from)
}

/// Makes sure a spare engine is waiting for the next capture. In the
/// background: launching one is quick, but never worth holding up a caller.
pub fn prepare_standby(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let made = crate::standby::refill(|| {
            let mut cmd = Command::new(capture_bin(&app)?);
            cmd.arg("--standby").stderr(capture_log(&app));
            Ok(cmd)
        });
        if let Err(error) = made {
            tracing::warn!("{error}");
        }
    });
}

/// Gets Apple's on-device speech model ready in the background at launch:
/// reserved for Eavesy and downloaded if missing. Without it every recording
/// falls back to the older recognizer, whose captions lag by ~30 s.
pub fn prepare_speech_model(app: &AppHandle) {
    let Ok(bin) = capture_bin(app) else { return };
    let language = crate::vocabulary::cached_language(app);
    std::thread::spawn(move || {
        let mut command = Command::new(bin);
        command.arg("--prepare-speech");
        if let Some(language) = language {
            command.args(["--language", language.as_str()]);
        }
        match command.output() {
            Ok(output) => {
                let line = String::from_utf8_lossy(&output.stdout);
                let state = serde_json::from_str::<serde_json::Value>(
                    line.trim().lines().last().unwrap_or(""),
                )
                .ok()
                .and_then(|value| {
                    Some((
                        value.get("locale")?.as_str()?.to_string(),
                        value.get("state")?.as_str()?.to_string(),
                    ))
                });
                match state {
                    Some((locale, state)) => {
                        tracing::info!(locale, state, "speech model for {locale}: {state}")
                    }
                    None => tracing::warn!("speech model check gave no answer"),
                }
            }
            Err(error) => tracing::warn!("speech model check did not run: {error}"),
        }
    });
}

/// How long the press waited for its first audio, in the app log (which goes
/// into copied diagnostics). `audio_from_ms` is when that audio begins, from
/// the engine's own start: anything said before it was never recorded.
fn log_start_latency(session_id: &str, warm: bool, waited: Duration, ready: &CaptureEvent) {
    let first_audio_ms = waited.as_millis() as u64;
    let engine = if warm { "spare" } else { "cold" };
    tracing::info!(
        session_id,
        engine,
        first_audio_ms,
        engine_first_buffer_ms = ready.first_buffer_ms,
        engine_audio_from_ms = ready.audio_from_ms,
        "first audio {first_audio_ms} ms after the press ({engine} engine)"
    );
}

/// Why an engine never said `ready`.
#[derive(Debug, PartialEq)]
enum NotReady {
    /// Nothing within the start timeout: most likely a permission prompt
    /// left unanswered.
    TimedOut,
    /// The engine reported an error or exited.
    Failed(String),
}

impl NotReady {
    fn message(self) -> String {
        match self {
            NotReady::TimedOut => "timed out starting the recording — the microphone/screen permission prompt \
                                   may not have been answered. Grant access in System Settings and try again."
                .to_string(),
            NotReady::Failed(msg) => msg,
        }
    }
}

/// Waits for the engine's `ready`, which it sends with its first audio buffer.
/// Preserve the first-frame event, which precedes `ready` for narrated video.
/// Dropping it leaves marking permanently stuck in the starting state.
fn read_ready<R: BufRead>(reader: &mut R) -> Result<(CaptureEvent, Option<CaptureEvent>), String> {
    let mut first_video = None;
    loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => return Err("capture engine exited before it was ready (check permissions)".into()),
            Ok(_) => {
                if let Ok(ev) = serde_json::from_str::<CaptureEvent>(line.trim()) {
                    match ev.event.as_str() {
                        "ready" => return Ok((ev, first_video)),
                        "video_start" => { first_video.get_or_insert(ev); }
                        "error" => return Err(ev.message.unwrap_or_else(|| "capture failed".into())),
                        _ => {}
                    }
                }
            }
            Err(e) => return Err(format!("capture engine read failed: {e}")),
        }
    }
}

fn register_video_start(session_id: &str, ev: &CaptureEvent) {
    if let (Some(epoch_ms), Some(x), Some(y), Some(width), Some(height)) =
        (ev.epoch_ms, ev.display_x, ev.display_y, ev.display_width, ev.display_height)
    {
        crate::moments::video_started(session_id, epoch_ms, crate::moments::Rect { x, y, width, height });
    }
}

fn await_ready(
    reader: BufReader<ChildStdout>,
    timeout: Duration,
) -> Result<(BufReader<ChildStdout>, CaptureEvent, Option<CaptureEvent>), NotReady> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut reader = reader;
        let result = read_ready(&mut reader);
        let _ = tx.send(result.map(|(ready, video)| (reader, ready, video)));
    });
    match rx.recv_timeout(timeout) {
        Ok(Ok(ready)) => Ok(ready),
        Ok(Err(msg)) => Err(NotReady::Failed(msg)),
        Err(_) => Err(NotReady::TimedOut),
    }
}

fn stream_events(
    app: AppHandle,
    session_id: String,
    mut reader: BufReader<ChildStdout>,
    captions: Arc<CaptureCaptions>,
) -> mpsc::Receiver<CaptureEvent> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut warning: Option<String> = None;
        let writer = crate::live_transcript::CaptionWriter::spawn(app.clone());
        let mut captioned = false;
        loop {
            let mut line = String::new();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    let Ok(ev) = serde_json::from_str::<CaptureEvent>(line.trim()) else {
                        continue;
                    };
                    if ev.event == "level" {
                        let rms = ev.rms.unwrap_or(0.0);
                        captions.log.lock().unwrap_or_else(|e| e.into_inner()).note_level(rms);
                        crate::assistant::listening::level(&session_id, rms);
                        // Only the control draws the level: ten a second
                        // is not worth waking every other window for.
                        let _ = app.emit_to(
                            "hud",
                            "recording:level",
                            serde_json::json!({"sessionId":session_id,"rms":rms}),
                        );
                        continue;
                    }
                    if ev.event == "video_start" {
                        register_video_start(&session_id, &ev);
                        continue;
                    }
                    if ev.event == "segment" {
                        if let (
                            Some(path),
                            Some(index),
                            Some(start_ms),
                            Some(duration_ms),
                            Some(bytes),
                        ) = (
                            ev.path.clone(),
                            ev.index,
                            ev.start_ms,
                            ev.duration_ms,
                            ev.bytes,
                        ) {
                            let segment = crate::sqlite::SegmentManifest {
                                path,
                                index,
                                track: ev.track.clone().unwrap_or_else(|| "mixed".to_string()),
                                start_ms,
                                duration_ms,
                                bytes,
                                peak_rms: ev.peak_rms,
                                active_ms: ev.active_ms,
                            };
                            if let Err(error) =
                                crate::sqlite::record_segment(&app, &session_id, &segment)
                            {
                                eprintln!("could not queue segment {index}: {error}");
                            } else {
                                crate::sync::wake();
                                let _ = app.emit("recording:segment", index);
                            }
                        }
                        continue;
                    }
                    if let Some(caption) = ev.caption(&session_id) {
                        if !captioned {
                            captioned = true;
                            // Off this thread: it must never wait on the database.
                            let (app, session_id) = (app.clone(), session_id.clone());
                            std::thread::spawn(move || {
                                crate::live_transcript::report_first(
                                    &app,
                                    &session_id,
                                    crate::live_transcript::Milestone::Caption,
                                );
                            });
                        }
                        captions.log
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .record(&caption);
                        if caption.is_final
                            && !caption.preview
                            && !writer.push(caption.clone())
                            && writer.dropped() == 1
                        {
                            eprintln!("live captions: storing is behind; dropping finals until it catches up");
                        }
                        crate::live_typing::caption(&caption);
                        crate::assistant::listening::caption(&caption);
                        let _ = app.emit("recording:caption", &caption);
                        continue;
                    }
                    if let Some(status) = ev.caption_status(&session_id) {
                        if !status.live {
                            tracing::warn!(session_id = %session_id, reason = status.detail.as_deref().unwrap_or("unavailable"), "live captions off");
                        }
                        captions.log
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .note_status(&status);
                        let _ = app.emit("recording:captions_status", &status);
                        continue;
                    }
                    if let Some(count) = ev.captions_dropped() {
                        captions.log
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .note_dropped(count);
                        continue;
                    }
                    if let Some(done) = ev.captions_done() {
                        captions.finish(done);
                        continue;
                    }
                    if ev.event == "segment_error" {
                        let message = ev
                            .message
                            .unwrap_or_else(|| "segment finalization failed".to_string());
                        eprintln!("segment could not be written: {message}");
                        crate::telemetry::capture("capture.segment_failed", &message);
                        continue;
                    }
                    if ev.event == "mic_route" {
                        use tauri_plugin_notification::NotificationExt;
                        if let Some(message) = ev.message {
                            let _ = app.notification().builder().title("Recording microphone").body(message).show();
                        }
                        continue;
                    }
                    if ev.event == "warning" {
                        let message = ev.message.unwrap_or_else(|| "capture stopped".to_string());
                        tracing::warn!(session_id = %session_id, "capture engine: {message}");
                        crate::telemetry::capture("capture.stopped_early", &message);
                        warning = Some(message);
                        continue;
                    }
                    if matches!(ev.event.as_str(), "done" | "error") {
                        let _ = tx.send(ev);
                        break;
                    }
                }
                Err(error) => {
                    let _ = tx.send(CaptureEvent {
                        event: "error".to_string(),
                        message: Some(format!("capture engine read failed: {error}")),
                        ..Default::default()
                    });
                    break;
                }
            }
        }
        drop(tx);
        stopped_on_its_own(&app, &session_id, warning);
    });
    rx
}

/// Tells a recording's capture engine what language the cloud heard last, so
/// captions set to follow the spoken language can move to it. True once the
/// engine has the line. The write never waits: if the engine has stopped
/// reading, the hint fails and the poller sends it again next time. It runs
/// under the captures lock, so it never overlaps the "stop" line, which is
/// only written once the session has left the map.
#[cfg(not(unix))]
pub fn hint_caption_language(_app: &AppHandle, _session_id: &str, _language: &str) -> bool {
    false
}

#[cfg(unix)]
pub fn hint_caption_language(app: &AppHandle, session_id: &str, language: &str) -> bool {
    use std::os::fd::AsRawFd;
    let Some(language) = crate::vocabulary::clean_language(language) else {
        return false;
    };
    let line = format!("{}\n", serde_json::json!({ "language": language }));
    let captures = app.state::<Captures>();
    let sessions = captures.0.lock().unwrap_or_else(|e| e.into_inner());
    let Some(session) = sessions.get(session_id) else {
        return false;
    };
    write_without_waiting(session.stdin.as_raw_fd(), line.as_bytes())
}

/// Pauses a screen recording, or carries it on. While paused the engine keeps
/// nothing (no picture, no sound), and the saved video runs straight from the
/// moment before the pause to the moment after it. Asking for the state it is
/// already in does nothing.
#[tauri::command(async)]
pub fn set_screen_recording_paused(app: AppHandle, session_id: String, paused: bool) -> Result<(), String> {
    // One at a time, so a pause and its resume reach the engine, the click
    // log and the control in the same order.
    static IN_ORDER: Mutex<()> = Mutex::new(());
    let _in_order = IN_ORDER.lock().unwrap_or_else(|e| e.into_inner());
    {
        let captures = app.state::<Captures>();
        let mut sessions = captures.0.lock().unwrap_or_else(|e| e.into_inner());
        let session = sessions.get_mut(&session_id).ok_or(NO_ACTIVE_CAPTURE)?;
        if session.mode != "screen" {
            return Err("Only screen recordings can be paused".into());
        }
        if session.paused == paused {
            return Ok(());
        }
        if !tell_engine(session, if paused { "pause\n" } else { "resume\n" }) {
            return Err(if paused { "Couldn't pause the recording. Try again?" } else { "Couldn't resume the recording. Try again?" }.into());
        }
        session.paused = paused;
    }
    let at_ms = now_ms();
    crate::moments::set_paused(&app, &session_id, paused, at_ms);
    crate::hud::set_paused(&app, &session_id, paused, at_ms);
    Ok(())
}

/// One line to a capture's engine, without waiting on a full pipe. Runs under
/// the captures lock, like [`hint_caption_language`].
#[cfg(unix)]
fn tell_engine(session: &Session, line: &str) -> bool {
    use std::os::fd::AsRawFd;
    write_without_waiting(session.stdin.as_raw_fd(), line.as_bytes())
}

#[cfg(not(unix))]
fn tell_engine(_session: &Session, _line: &str) -> bool {
    false
}

/// One write to a pipe that may be full: all of `bytes` or nothing. Lines this
/// short are under PIPE_BUF, so the write is atomic. The flags belong to the
/// engine's stdin, so they are put back before returning; callers keep every
/// other write to it from running meanwhile.
#[cfg(unix)]
fn write_without_waiting(fd: std::os::fd::RawFd, bytes: &[u8]) -> bool {
    // SAFETY: `fd` is an open descriptor owned by the caller for this call.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags < 0 || libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
            return false;
        }
        let written = loop {
            let written = libc::write(fd, bytes.as_ptr().cast(), bytes.len());
            if written >= 0
                || std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted
            {
                break written;
            }
        };
        libc::fcntl(fd, libc::F_SETFL, flags);
        usize::try_from(written).is_ok_and(|written| written == bytes.len())
    }
}

fn stopped_on_its_own(app: &AppHandle, session_id: &str, warning: Option<String>) {
    let captures = app.state::<Captures>();
    if !captures.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).contains_key(session_id) {
        return;
    }
    let reason = warning.unwrap_or_else(|| "the capture engine stopped unexpectedly".to_string());
    let (title, body) = match stop_capture_inner(app.clone(), captures, session_id.to_string()) {
        Ok(_) => (
            "Recording stopped early",
            format!("Everything up to that point was saved. Reason: {reason}"),
        ),
        Err(error) if error == NO_ACTIVE_CAPTURE => return,
        Err(error) => {
            crate::dictation::disarm(session_id);
            show_stop_failed(app, session_id, &error);
            ("Recording failed", error)
        }
    };
    use tauri_plugin_notification::NotificationExt;
    let _ = app.notification().builder().title(title).body(body).show();
}

fn await_done(
    events: mpsc::Receiver<CaptureEvent>,
    timeout: Duration,
) -> Result<(f64, Option<String>), String> {
    match events.recv_timeout(timeout) {
        Ok(ev) if ev.event == "done" => Ok((ev.duration_sec.unwrap_or(0.0), ev.path)),
        Ok(ev) => Err(ev.message.unwrap_or_else(|| "capture failed".to_string())),
        Err(mpsc::RecvTimeoutError::Timeout) => Err(format!(
            "the capture engine did not finish saving within {}s",
            timeout.as_secs()
        )),
        Err(mpsc::RecvTimeoutError::Disconnected) => Ok((0.0, None)),
    }
}

#[tauri::command(async)]
pub fn stop_capture(
    app: AppHandle,
    state: State<'_, Captures>,
    session_id: String,
) -> Result<StoredRecording, String> {
    let result = stop_capture_inner(app.clone(), state, session_id.clone());
    if let Err(error) = &result {
        crate::telemetry::capture("capture.stop", error);
        if error != NO_ACTIVE_CAPTURE {
            crate::dictation::disarm(&session_id);
            if !show_stop_failed(&app, &session_id, error) {
                // The words were already pasted (Done), or the user moved on:
                // say what went wrong without taking that back. Whether the
                // words reached the paste is the HUD's story, not this one's;
                // the engine's own words stay in the log and Copy Diagnostics.
                use tauri_plugin_notification::NotificationExt;
                let _ = app
                    .notification()
                    .builder()
                    .title("Recording not fully saved")
                    .body("The audio file couldn't be finished. Copy Diagnostics has the details.")
                    .show();
            }
        } else if !Stopping::in_flight_or_just_finished(&session_id) {
            // Shown as stopping by the key press, but something else stopped
            // it first, and nothing is still finishing it, nor finished it a
            // moment ago (its words may still be on their way to the paste).
            let idle = crate::hud::HudState { session_id: Some(session_id.clone()), ..crate::hud::HudState::idle() };
            crate::hud::advance_from(&app, &session_id, &[crate::hud::Phase::Transcribing], idle);
        }
    }
    result
}

/// Ends a capture and throws it away: nothing is saved, pasted, uploaded or
/// kept in History, and the cloud meeting its live segments made is deleted
/// by the sync loop.
#[tauri::command(async)]
pub fn cancel_capture(
    app: AppHandle,
    state: State<'_, Captures>,
    session_id: String,
) -> Result<(), String> {
    let (session, _stopping) = {
        let mut captures = state.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let audio = captures.get(&session_id).ok_or(NO_ACTIVE_CAPTURE)?.mode == "audio";
        // Marked discarded before anything is thrown away: a cancel that can't
        // say so leaves the capture running, rather than a row that launch
        // recovery or the upload queue would bring back without its files.
        if audio {
            crate::sqlite::discard_recording(&app, &session_id)
                .map_err(|error| format!("Couldn’t cancel the recording: {error}"))?;
        }
        let session = captures.remove(&session_id).ok_or(NO_ACTIVE_CAPTURE)?;
        // Out of the map and marked as stopping together, so neither the
        // engine exiting nor a racing Stop reports it as stopped early.
        (session, Stopping::start(&session_id))
    };
    let Session { mut child, stdin, events, out_path, mode, .. } = session;
    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
    // The reader drops its sender once it has read the engine's last line.
    let deadline = Instant::now() + STOP_TIMEOUT;
    while let Some(left) = deadline.checked_duration_since(Instant::now()) {
        if events.recv_timeout(left).is_err() {
            break;
        }
    }

    crate::moments::end(&app, &session_id);
    crate::dictation::disarm(&session_id);
    crate::assistant::voice::take(&session_id);
    crate::assistant::voice::thrown_away(&app, &session_id);
    crate::agents::take_answer(&session_id);
    if mode == "audio" {
        // Again, for segments the reader queued while the engine was dying.
        if let Err(error) = crate::sqlite::discard_recording(&app, &session_id) {
            crate::telemetry::capture("capture.cancel", &error);
        }
        crate::sync::wake();
        prepare_standby(&app);
    }
    remove_cancelled_files(
        fs_writer::recordings_root(&app).ok().as_deref(),
        captures_dir(&app).ok().as_deref(),
        &session_id,
        &out_path,
        &mode,
    );
    crate::telemetry::track("recording_cancelled", serde_json::json!({ "kind": mode }));
    crate::hud::advance_from(
        &app,
        &session_id,
        &[crate::hud::Phase::Recording, crate::hud::Phase::Transcribing],
        crate::hud::HudState { session_id: Some(session_id.clone()), ..crate::hud::HudState::idle() },
    );
    crate::agents::dictation_ended(&app);
    Ok(())
}

/// What a cancelled capture wrote: its folder in the recordings folder (only
/// ever one made for it), or its video and stats, and its segment queue.
fn remove_cancelled_files(
    recordings_root: Option<&std::path::Path>,
    captures_dir: Option<&std::path::Path>,
    session_id: &str,
    out_path: &std::path::Path,
    mode: &str,
) {
    let remove = |result: std::io::Result<()>, what: &str| match result {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            tracing::warn!(%session_id, "could not remove a cancelled recording's {what}: {error}");
        }
        _ => {}
    };
    if mode == "audio" {
        let root = recordings_root.and_then(|root| root.canonicalize().ok());
        let folder = out_path.parent().and_then(|folder| folder.canonicalize().ok());
        match (folder, root) {
            (Some(folder), Some(root)) if folder != root && folder.starts_with(&root) => {
                remove(std::fs::remove_dir_all(&folder), "folder");
            }
            _ => remove(std::fs::remove_file(out_path), "audio"),
        }
    } else {
        remove(std::fs::remove_file(out_path), "video");
        remove(std::fs::remove_file(format!("{}.capture.json", out_path.display())), "stats");
    }
    if let Some(dir) = captures_dir {
        remove(std::fs::remove_dir_all(dir.join(session_id)), "segments");
    }
}

/// The sessions some stop is finishing right now, and the ones a stop just
/// finished, so a second stop racing either (and finding no capture) leaves
/// the HUD to the first: its words may still be on their way to the paste.
static STOPPING: Mutex<Vec<String>> = Mutex::new(Vec::new());
static JUST_STOPPED: Mutex<Vec<(String, Instant)>> = Mutex::new(Vec::new());
/// How long after a stop finishes a duplicate stop is still told to stand
/// down: as long as `show_stopping` gives a stop to end in Saved, Done or
/// Failed before it drops a stuck pill to Idle itself, so standing down can
/// never leave the control saying it is writing for longer than that.
const JUST_STOPPED_FOR: Duration = crate::hud::STOPPING_TIMEOUT;

struct Stopping(String);

impl Stopping {
    fn start(session_id: &str) -> Self {
        STOPPING.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push(session_id.to_string());
        Stopping(session_id.to_string())
    }

    fn in_flight_or_just_finished(session_id: &str) -> bool {
        if STOPPING.lock().unwrap_or_else(std::sync::PoisonError::into_inner).iter().any(|id| id == session_id) {
            return true;
        }
        let mut recent = JUST_STOPPED.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        recent.retain(|(_, at)| at.elapsed() < JUST_STOPPED_FOR);
        recent.iter().any(|(id, _)| id == session_id)
    }
}

impl Drop for Stopping {
    fn drop(&mut self) {
        // Moved from "stopping" to "just stopped" under the first lock, so no
        // check lands in between and sees neither.
        let mut stopping = STOPPING.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(index) = stopping.iter().position(|id| *id == self.0) {
            stopping.remove(index);
        }
        let mut recent = JUST_STOPPED.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        recent.retain(|(_, at)| at.elapsed() < JUST_STOPPED_FOR);
        recent.push((self.0.clone(), Instant::now()));
    }
}

#[cfg(test)]
mod cancel_tests {
    use super::remove_cancelled_files;

    #[test]
    fn a_cancelled_capture_removes_its_own_folder_and_nothing_outside_the_recordings_folder() {
        let base = std::env::temp_dir().join(format!("eavesy-cancel-{}", uuid::Uuid::new_v4()));
        let root = base.join("Recordings");
        let captures = base.join("captures");
        let folder = root.join("2026-10-25 Talk");
        let queue = captures.join("session").join("segments");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::create_dir_all(&queue).unwrap();
        std::fs::write(folder.join("audio.m4a"), b"audio").unwrap();
        std::fs::write(folder.join("audio.m4a.capture.json"), b"{}").unwrap();

        remove_cancelled_files(Some(&root), Some(&captures), "session", &folder.join("audio.m4a"), "audio");
        assert!(!folder.exists() && !captures.join("session").exists());
        assert!(root.exists() && captures.exists());

        // A capture whose folder isn't inside the recordings folder loses only its audio.
        let elsewhere = base.join("Elsewhere");
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::write(elsewhere.join("audio.m4a"), b"audio").unwrap();
        std::fs::write(elsewhere.join("keep.txt"), b"mine").unwrap();
        remove_cancelled_files(Some(&root), Some(&captures), "other", &elsewhere.join("audio.m4a"), "audio");
        assert!(!elsewhere.join("audio.m4a").exists());
        assert!(elsewhere.join("keep.txt").exists());

        let _ = std::fs::remove_dir_all(&base);
    }
}

#[cfg(test)]
mod stopping_tests {
    use super::Stopping;

    #[test]
    fn a_stop_counts_while_running_and_for_a_while_after() {
        assert!(!Stopping::in_flight_or_just_finished("stop-test-a"));
        let guard = Stopping::start("stop-test-a");
        assert!(Stopping::in_flight_or_just_finished("stop-test-a"));
        drop(guard);
        assert!(Stopping::in_flight_or_just_finished("stop-test-a"));
        assert!(!Stopping::in_flight_or_just_finished("stop-test-b"));
    }
}

/// Shows a failed stop, but only over the recording itself or its "Writing
/// it down…": never over words already pasted (Done), a result the user
/// dismissed, or another capture. Returns whether it showed.
fn show_stop_failed(app: &AppHandle, session_id: &str, error: &str) -> bool {
    crate::hud::advance_from(
        app,
        session_id,
        &[crate::hud::Phase::Recording, crate::hud::Phase::Transcribing],
        crate::hud::HudState {
            phase: crate::hud::Phase::Failed,
            session_id: Some(session_id.to_string()),
            mode: None,
            started_at_ms: None,
            message: Some(error.to_string()),
            notice: None,
        },
    )
}

fn stop_capture_inner(
    app: AppHandle,
    state: State<'_, Captures>,
    session_id: String,
) -> Result<StoredRecording, String> {
    let (session, _stopping) = {
        let mut captures = state.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let session = captures.remove(&session_id).ok_or(NO_ACTIVE_CAPTURE)?;
        // Marked while the capture lock is still held, so a second stop that
        // finds no capture always sees this one in flight.
        (session, Stopping::start(&session_id))
    };
    // However it was stopped: the mic button, the shortcut, the pill or the engine.
    crate::agents::mic_closed(&app);
    let Session {
        mut child,
        mut stdin,
        events,
        out_path,
        started_at_ms,
        live_at_ms: _,
        mode,
        source,
        captions,
        dictation,
        voice_lease: _voice_lease,
        paused: _,
    } = session;

    let reserved_audio_folder = (mode == "audio")
        .then(|| out_path.parent().map(PathBuf::from))
        .flatten();

    let _ = writeln!(stdin, "stop");
    let _ = stdin.flush();
    let moments = crate::moments::end(&app, &session_id);
    crate::hud::show_stopping(&app, &session_id);

    // Dictation pastes now, while the engine is still sealing its files.
    let pasted_early =
        dictation && paste_dictation_now(&app, &session_id, &captions, started_at_ms);

    let result = match await_done(events, STOP_TIMEOUT) {
        Ok(done) => finish_stopped_capture(
            &app,
            &session_id,
            &mut child,
            done,
            out_path,
            started_at_ms,
            &mode,
            &source,
            reserved_audio_folder,
            &captions.log,
            dictation,
            pasted_early,
            moments,
        ),
        Err(msg) => {
            crate::telemetry::capture("capture failed to finalize", &msg);
            let _ = child.kill();
            let _ = child.wait();
            Err(msg)
        }
    };
    // The engine is done with the mic: line up the next one. Only audio
    // captures take a spare.
    if mode == "audio" {
        prepare_standby(&app);
    }
    match result {
        Err(error) if mode == "audio" => Err(salvage_after_failed_stop(&app, &session_id, error)),
        result => result,
    }
}

/// A stop that failed still leaves sealed segments, and sometimes a usable archive.
/// Keep whatever can be kept now instead of waiting for the next launch, and say
/// what happened in the error the HUD shows.
fn salvage_after_failed_stop(app: &AppHandle, session_id: &str, error: String) -> String {
    let message = match crate::recovery::recover_or_defer(app, session_id, &error).ok_or(()) {
        Ok(crate::recovery::Salvage::Archive) => {
            format!("{error}. The saved audio will still be uploaded and transcribed.")
        }
        Ok(crate::recovery::Salvage::Segments(_)) => format!(
            "{error}. The final audio file was lost, but the parts already recorded will be transcribed."
        ),
        Ok(crate::recovery::Salvage::Nothing) => {
            format!("{error}. No audio could be saved from this recording.")
        }
        Err(()) => format!("{error}. Eavesy will finish saving it as soon as it can."),
    };
    crate::sync::wake();
    if let Err(emit_error) = app.emit("recordings:updated", ()) {
        eprintln!("could not announce recovered recording: {emit_error}");
    }
    message
}

#[allow(clippy::too_many_arguments)]
fn finish_stopped_capture(
    app: &AppHandle,
    session_id: &str,
    child: &mut Child,
    (duration_sec, path_override): (f64, Option<String>),
    out_path: PathBuf,
    started_at_ms: i64,
    mode: &str,
    source: &str,
    reserved_audio_folder: Option<PathBuf>,
    captions: &Mutex<CaptionLog>,
    dictation: bool,
    pasted_early: bool,
    moments: Option<crate::moments::Moments>,
) -> Result<StoredRecording, String> {
    let app = app.clone();
    let session_id = session_id.to_string();
    let source = source.to_string();
    let final_src = path_override
        .map(PathBuf::from)
        .unwrap_or_else(|| out_path.clone());
    reap_child(child);

    let is_screen = mode == "screen";
    let title = default_title(&source, is_screen);
    let started = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(started_at_ms)
        .unwrap_or_else(chrono::Utc::now);
    let root = fs_writer::recordings_root(&app)?;
    let folder = if is_screen {
        fs_writer::allocate_recording_folder(&root, &title, started)?
    } else {
        reserved_audio_folder.ok_or("audio capture lost its reserved recording folder")?
    };

    let rec = StoredRecording {
        id: session_id.clone(),
        title,
        started_at_ms,
        duration_sec: duration_sec.round() as i64,
        source: if is_screen {
            "screen".to_string()
        } else {
            source.clone()
        },
        status: "processing".to_string(),
        summary: None,
        // What the Mac heard on device, so the recording is readable and
        // pasteable the moment it stops. The cloud transcript replaces it.
        transcript: captions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .transcript(),
        notes: None,
        has_audio: true,
        has_video: is_screen,
        folder_path: folder.to_str().map(|s| s.to_string()),
    };
    let audio_dest = finalize_recording_folder(Some(&app), &final_src, &folder, &rec)?;
    if is_screen {
        let original_stats = PathBuf::from(format!("{}.capture.json", out_path.display()));
        let stats = if original_stats.exists() {
            original_stats
        } else {
            PathBuf::from(format!("{}.capture.json", final_src.display()))
        };
        if stats.exists() {
            if let Err(error) = std::fs::rename(&stats, folder.join("microphone.json"))
                .or_else(|_| std::fs::copy(&stats, folder.join("microphone.json")).map(|_| ()))
            {
                // Verification metadata must never orphan already-finalized media.
                // A missing file is reported explicitly by walkthrough processing.
                eprintln!("Could not save microphone verification: {error}");
            }
        }
        if let Some(moments) = &moments {
            crate::moments::save(moments, &folder);
        }
    }

    if !is_screen && (dictation || source == "mic") {
        if let Some(text) = rec.transcript.as_deref() {
            let offsets = captions.lock().unwrap_or_else(|e| e.into_inner()).offsets(text);
            if let Err(error) = crate::performance::write_offsets(&folder, text, &offsets) {
                tracing::warn!("Could not save note timestamps: {error}");
            }
        }
    }
    store::append(&app, rec.clone())?;
    if let Some(text) = crate::live_edit::corrected(&rec.id, rec.transcript.as_deref().unwrap_or("")) {
        store::save_live_preview_transcript(&app, &rec.id, &text)?;
    }
    crate::telemetry::track(
        "recording_saved",
        serde_json::json!({
            "kind": if dictation { "dictation" } else if is_screen { "screen" } else { "audio" },
            "duration_sec": rec.duration_sec,
        }),
    );
    // Only a recording that was stored gets a paste target. Dictation chose
    // its target as it stopped, and may have pasted already.
    if !dictation {
        crate::dictation::rearm_at_stop(&rec.id);
    }
    let armed = crate::dictation::is_armed(&rec.id);
    // Plain text for the paste: speaker labels belong in the transcript, not
    // in whatever box the user is typing in.
    let on_device_paste = Some(
        captions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .spoken_text(),
    )
    .filter(|text| !text.is_empty());
    let _ = app.emit("recordings:updated", ());

    // A dictation that pasted already shows its words in the HUD; one still
    // waiting for its words stays on "Writing it down…" until they arrive.
    if !pasted_early && !dictation {
        crate::hud::set_state(
            &app,
            crate::hud::HudState {
                phase: if is_screen {
                    crate::hud::Phase::Done
                } else {
                    crate::hud::Phase::Saved
                },
                session_id: Some(rec.id.clone()),
                mode: Some(if is_screen { "video" } else { "audio" }.to_string()),
                started_at_ms: None,
                message: None,
                notice: None,
            },
        );
    }

    if is_screen {
        crate::walkthrough::spawn(app.clone(), rec.id.clone());
    } else {
        let archive_bytes = std::fs::metadata(&audio_dest)
            .map(|m| m.len() as i64)
            .unwrap_or(0);
        crate::sqlite::finish_recording(
            &app,
            &session_id,
            &audio_dest,
            (duration_sec * 1000.0).round() as i64,
            archive_bytes,
        )?;
        crate::sync::wake();
        if dictation && !pasted_early {
            paste_dictation(&app, &rec.id, audio_dest, captions);
        }
    }
    // Dictation chose its own text above. Anything else pastes what the Mac
    // heard on device now, and that paste is final: the better cloud transcript
    // replaces it in History, but pasting again minutes later would land in
    // whatever the user has moved on to. With no on-device text, the cloud
    // transcript pastes when it is ready instead.
    let pasting = pastes_at_stop(dictation, armed, on_device_paste.is_some());
    if !dictation {
        if let Some(text) = &on_device_paste {
            crate::dictation::deliver_at_stop(&app, &rec.id, text);
        }
    }
    if pasting || dictation || source == "mic" {
        // The text goes back into the app the user was in, and a voice note
        // lives in the HUD: don't take focus from the app the user is in.
        return Ok(rec);
    }

    crate::commands::show_launcher(app.clone());
    Ok(rec)
}

/// Whether a recording that just stopped pastes now, and so leaves the launcher
/// closed to keep focus in the user's app. It needs a text box to paste into,
/// and text: dictation always has some (on device or a quick Whisper pass);
/// anything else only if the Mac heard words on device.
fn pastes_at_stop(dictation: bool, armed: bool, on_device_text: bool) -> bool {
    armed && (dictation || on_device_text)
}

/// How long a stopping dictation waits for the recognizer's last finals
/// before it pastes what it has (finals plus the words still in progress).
const QUICK_PASTE_WAIT: Duration = Duration::from_millis(300);

/// Waits briefly for the recognizer to settle, then pastes the on-device text
/// straight away, before the engine has sealed its files or anything is
/// stored. Returns false when there is nothing trustworthy to paste yet; the
/// clip then goes to Whisper once it is saved.
fn paste_dictation_now(
    app: &AppHandle,
    session_id: &str,
    captions: &CaptureCaptions,
    started_at_ms: i64,
) -> bool {
    // How long the clip is, measured as it stops: the wait below adds no audio.
    crate::voice_mode::at_stop(session_id);
    crate::voice_mode::watch_delivery(app, session_id);
    let clip_ms = now_ms() - started_at_ms;
    let deadline = Instant::now() + QUICK_PASTE_WAIT;
    crate::dictation::rearm_after_captions(session_id, || captions.wait_for_finals(deadline));
    let decision = captions.log
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .quick_paste(clip_ms);
    match decision {
        Paste::OnDevice(text) => {
            crate::dictation::deliver_dictation(app, session_id, &text);
            true
        }
        Paste::Silent(reason) => {
            paste_nothing(app, session_id, &reason);
            true
        }
        Paste::Whisper(reason) => {
            eprintln!("dictation: no quick paste ({reason}); waiting for the saved clip");
            false
        }
    }
}

/// A dictation of silence: paste nothing, and say so instead of "Writing it
/// down…". The clip is still saved; its cloud transcript must not paste later.
pub(crate) fn paste_nothing(app: &AppHandle, session_id: &str, reason: &str) {
    eprintln!("dictation: nothing to paste ({reason})");
    crate::dictation::disarm(session_id);
    let for_eavesy = crate::assistant::voice::take(session_id);
    crate::assistant::voice::heard_out(session_id);
    let failed = crate::hud::HudState {
        phase: crate::hud::Phase::Failed,
        session_id: Some(session_id.to_string()),
        mode: None,
        started_at_ms: None,
        message: Some(if for_eavesy { "Didn't hear anything, so nothing was sent to Eavesy." } else { "Didn't hear anything, so nothing was pasted." }.to_string()),
        notice: None,
    };
    crate::hud::advance_from(app, session_id, &[crate::hud::Phase::Transcribing], failed);
}

/// Pastes a dictation the moment it stops: the on-device text when it can be
/// trusted, otherwise a quick cloud Whisper pass on the clip. Either way the
/// recording is already queued to upload, and the cloud transcript stays its
/// record; if both of these fail, that transcript is pasted when it is ready.
fn paste_dictation(
    app: &AppHandle,
    session_id: &str,
    audio: PathBuf,
    captions: &Mutex<CaptionLog>,
) {
    let (decision, heard_on_device) = {
        let log = captions.lock().unwrap_or_else(|e| e.into_inner());
        (log.paste(), !log.heard_no_words())
    };
    match decision {
        Paste::OnDevice(text) => crate::dictation::deliver_dictation(app, session_id, &text),
        Paste::Silent(reason) => paste_nothing(app, session_id, &reason),
        Paste::Whisper(reason) => {
            eprintln!("dictation: using Whisper for the paste ({reason})");
            crate::transcribe::paste_with_whisper(app.clone(), session_id.to_string(), audio, heard_on_device);
        }
    }
}

fn finalize_recording_folder(
    app: Option<&AppHandle>,
    source: &std::path::Path,
    folder: &std::path::Path,
    recording: &StoredRecording,
) -> Result<PathBuf, String> {
    let audio_destination = folder.join("audio.m4a");
    let video_destination = folder.join("screen.mp4");

    if recording.has_video {
        let audio_source = source.with_extension("m4a");
        validate_media_file(source, "screen recording")?;
        validate_media_file(&audio_source, "screen recording audio")?;
        move_recording_file(source, &video_destination)?;
        move_recording_file(&audio_source, &audio_destination)?;
        validate_media_file(&video_destination, "saved screen recording")?;
    } else {
        validate_media_file(source, "recording audio")?;
        move_recording_file(source, &audio_destination)?;
    }
    validate_media_file(&audio_destination, "saved recording audio")?;
    fs_writer::persist_recording_artifacts(app, folder, recording, None, None)?;
    Ok(audio_destination)
}

fn validate_media_file(path: &std::path::Path, label: &str) -> Result<(), String> {
    let metadata = std::fs::metadata(path)
        .map_err(|error| format!("{label} is unavailable at {}: {error}", path.display()))?;
    if !metadata.is_file() || metadata.len() == 0 {
        return Err(format!(
            "{label} is empty or invalid at {} — the capture was not finalized",
            path.display()
        ));
    }
    Ok(())
}

fn move_recording_file(
    source: &std::path::Path,
    destination: &std::path::Path,
) -> Result<(), String> {
    let parent = destination
        .parent()
        .ok_or_else(|| format!("{} has no destination folder", destination.display()))?;
    std::fs::create_dir_all(parent).map_err(|error| {
        format!(
            "could not create recording folder {}: {error}",
            parent.display()
        )
    })?;

    if source == destination {
        return sync_file_and_parent(destination);
    }

    std::fs::File::open(source)
        .and_then(|file| file.sync_all())
        .map_err(|error| format!("could not flush recording {}: {error}", source.display()))?;

    if std::fs::rename(source, destination).is_ok() {
        sync_parent_directory(parent);
        return Ok(());
    }

    let temporary = parent.join(format!(
        ".{}.{}.tmp",
        destination
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("recording"),
        uuid::Uuid::new_v4()
    ));
    let result = (|| {
        std::fs::copy(source, &temporary).map_err(|error| {
            format!(
                "could not copy recording to {}: {error}",
                destination.display()
            )
        })?;
        std::fs::File::open(&temporary)
            .and_then(|file| file.sync_all())
            .map_err(|error| format!("could not flush recording copy: {error}"))?;
        std::fs::rename(&temporary, destination)
            .map_err(|error| format!("could not publish recording copy: {error}"))?;
        sync_parent_directory(parent);
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
        return result;
    }

    let _ = std::fs::remove_file(source);
    Ok(())
}

fn sync_file_and_parent(path: &std::path::Path) -> Result<(), String> {
    std::fs::File::open(path)
        .and_then(|file| file.sync_all())
        .map_err(|error| format!("could not flush recording {}: {error}", path.display()))?;
    if let Some(parent) = path.parent() {
        sync_parent_directory(parent);
    }
    Ok(())
}

fn sync_parent_directory(parent: &std::path::Path) {
    if let Ok(directory) = std::fs::File::open(parent) {
        let _ = directory.sync_all();
    }
}

#[tauri::command]
pub fn capture_state(state: State<'_, Captures>) -> CaptureState {
    let count = state.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).len();
    if count == 0 {
        CaptureState::Idle
    } else {
        CaptureState::Recording { count }
    }
}

/// The capture engine appends its stderr to capture.log for every recording; keep
/// one previous generation once it passes `CAPTURE_LOG_LIMIT` instead of growing forever.
const CAPTURE_LOG_LIMIT: u64 = 5 * 1024 * 1024;

fn rotate_log(path: &std::path::Path) {
    if std::fs::metadata(path).is_ok_and(|metadata| metadata.len() > CAPTURE_LOG_LIMIT) {
        if let Err(error) = std::fs::rename(path, path.with_extension("log.1")) {
            eprintln!("could not rotate {}: {error}", path.display());
        }
    }
}

fn default_title(source: &str, is_screen: bool) -> String {
    if is_screen {
        "Screen recording".to_string()
    } else {
        match source {
            "mic" => "Voice memo".to_string(),
            _ => "Meeting recording".to_string(),
        }
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn reap_child(child: &mut Child) {
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while std::time::Instant::now() < deadline {
        if child.try_wait().ok().flatten().is_some() {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_call_is_a_meeting_on_the_control_and_talk_is_not() {
        // `hud.tsx` reads the same word: `state.mode === 'meeting'`.
        assert_eq!(crate::hud::MEETING_MODE, "meeting");
        assert_eq!(control_mode("audio", "mixed", false), "meeting");
        assert_eq!(control_mode("audio", "mic", false), "audio");
        assert_eq!(control_mode("audio", "mic", true), crate::assistant::voice::MODE);
        assert_eq!(control_mode("screen", "mixed", false), "video");
    }

    #[test]
    fn startup_preserves_video_timing_before_microphone_ready() {
        let bytes = concat!(
            "{\"event\":\"level\",\"rms\":0.1}\n",
            "{\"event\":\"video_start\",\"epochMs\":1234,\"displayX\":-1440,\"displayY\":0,\"displayWidth\":1440,\"displayHeight\":900}\n",
            "{\"event\":\"video_start\",\"epochMs\":9999}\n",
            "{\"event\":\"ready\"}\n",
            "{\"event\":\"done\"}\n"
        );
        let mut reader = std::io::Cursor::new(bytes);
        let (ready, video) = super::read_ready(&mut reader).unwrap();
        assert_eq!(ready.event, "ready");
        let video = video.unwrap();
        assert_eq!(video.epoch_ms, Some(1234));
        assert_eq!(video.display_x, Some(-1440.0));
        let mut rest = String::new();
        std::io::Read::read_to_string(&mut reader, &mut rest).unwrap();
        assert!(rest.contains("done"));
    }

    #[test]
    fn startup_handles_audio_and_fails_before_ready() {
        assert!(super::read_ready(&mut std::io::Cursor::new("{\"event\":\"ready\"}\n")).unwrap().1.is_none());
        let error = super::read_ready(&mut std::io::Cursor::new("{\"event\":\"error\",\"message\":\"denied\"}\n")).err().unwrap();
        assert_eq!(error, "denied");
    }
    use super::*;

    #[test]
    fn record_screen_starts_when_idle_stops_a_screen_recording_and_leaves_other_captures() {
        use crate::hud::{HudState, Phase};
        let live = |mode: &str, session: Option<&str>| HudState { phase: Phase::Recording, mode: Some(mode.into()), session_id: session.map(Into::into), ..HudState::idle() };
        assert_eq!(screen_press(&HudState::idle()), ScreenPress::Start);
        assert_eq!(screen_press(&HudState { phase: Phase::Done, ..live("video", Some("s1")) }), ScreenPress::Start);
        assert_eq!(screen_press(&live("video", Some("s1"))), ScreenPress::Stop("s1".into()));
        assert_eq!(screen_press(&live("video", None)), ScreenPress::Nothing, "still starting");
        assert_eq!(screen_press(&live("audio", Some("s2"))), ScreenPress::Nothing, "a dictation or meeting");
        assert_eq!(audio_press(&HudState::idle(), AudioKey::Meeting, None), AudioPress::Start);
        assert_eq!(audio_press(&live("meeting", Some("m1")), AudioKey::Meeting, None), AudioPress::Stop("m1".into()));
        assert_eq!(audio_press(&live("meeting", None), AudioKey::Meeting, None), AudioPress::Nothing, "still starting");
        assert_eq!(audio_press(&live("video", Some("v1")), AudioKey::Meeting, None), AudioPress::Nothing, "a screen recording");
        assert_eq!(audio_press(&live("audio", Some("d1")), AudioKey::VoiceNote, None), AudioPress::Nothing, "a dictation it didn't start");
        assert_eq!(audio_press(&live("audio", Some("n1")), AudioKey::VoiceNote, Some("n1")), AudioPress::Stop("n1".into()));
        assert_eq!(audio_press(&live("meeting", Some("m1")), AudioKey::VoiceNote, Some("n1")), AudioPress::Nothing);
    }

    #[test]
    fn the_countdown_records_when_time_is_up_or_start_now_is_pressed() {
        assert_eq!(countdown_step(Some(Countdown::Running), true, false), None, "still counting");
        assert_eq!(countdown_step(Some(Countdown::Running), true, true), Some(true));
        assert_eq!(countdown_step(Some(Countdown::StartNow), true, false), Some(true));
    }

    #[test]
    fn the_countdown_records_nothing_when_cancelled_or_the_control_moved_on() {
        assert_eq!(countdown_step(Some(Countdown::Cancelled), true, true), Some(false), "cancel wins over time up");
        // A dictation or a meeting prompt took the control meanwhile.
        assert_eq!(countdown_step(Some(Countdown::Running), false, true), Some(false));
        assert_eq!(countdown_step(Some(Countdown::StartNow), false, false), Some(false));
    }

    #[test]
    fn only_a_screen_recording_that_is_not_live_yet_counts_as_starting() {
        use crate::hud::{HudState, Phase};
        assert!(is_starting_video(&starting_video(None)));
        assert!(is_starting_video(&HudState { started_at_ms: Some(1), ..starting_video(None) }));
        assert!(!is_starting_video(&HudState { session_id: Some("s1".into()), ..starting_video(None) }), "live");
        assert!(!is_starting_video(&HudState { mode: Some("audio".into()), ..starting_video(None) }), "a dictation opening");
        assert!(!is_starting_video(&HudState { phase: Phase::Done, ..starting_video(None) }));
        assert!(!is_starting_video(&HudState::idle()));
    }

    #[test]
    fn a_hint_to_an_engine_that_stopped_reading_fails_instead_of_waiting() {
        use std::os::fd::AsRawFd;
        let mut child = Command::new("/bin/sleep")
            .arg("5")
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let fd = stdin.as_raw_fd();
        assert!(write_without_waiting(fd, b"{\"language\":\"es\"}\n"));
        let chunk = [b'x'; 4096];
        let mut full = false;
        for _ in 0..1024 {
            if !write_without_waiting(fd, &chunk) {
                full = true;
                break;
            }
        }
        assert!(full, "the pipe filled without blocking");
        assert!(!write_without_waiting(fd, b"{\"language\":\"fr\"}\n"));
        // SAFETY: reading the flags of an open descriptor.
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        assert_eq!(
            flags & libc::O_NONBLOCK,
            0,
            "the engine's stdin is left blocking"
        );
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn capture_log_is_rotated_once_it_is_large() {
        let dir = std::env::temp_dir().join(format!("eavesy-log-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("capture.log");
        std::fs::write(&log, b"small").unwrap();
        rotate_log(&log);
        assert!(log.exists());
        std::fs::write(&log, vec![b'x'; CAPTURE_LOG_LIMIT as usize + 1]).unwrap();
        rotate_log(&log);
        assert!(!log.exists());
        assert!(dir.join("capture.log.1").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn caption_lines_from_the_engine_become_captions() {
        let line = r#"{"endMs":2050,"event":"caption","final":true,"startMs":1200,"text":"hello","track":"mic"}"#;
        let ev: CaptureEvent = serde_json::from_str(line).unwrap();
        assert_eq!(
            ev.caption("rec"),
            Some(Caption {
                session_id: "rec".into(),
                track: "mic".into(),
                text: "hello".into(),
                is_final: true,
                start_ms: 1200,
                end_ms: 2050,
                preview: false,
            })
        );
        assert_eq!(ev.caption_status("rec"), None);
        let partial: CaptureEvent = serde_json::from_str(
            r#"{"event":"caption","startMs":0,"text":"hel","track":"system"}"#,
        )
        .unwrap();
        let partial = partial.caption("rec").unwrap();
        assert!(!partial.is_final);
        assert!(!partial.preview);
        assert_eq!(partial.track, "system");
        let preview: CaptureEvent = serde_json::from_str(
            r#"{"event":"caption","final":false,"preview":true,"startMs":0,"text":"hel lo","track":"mic"}"#,
        )
        .unwrap();
        assert!(preview.caption("rec").unwrap().preview);
        let segment: CaptureEvent =
            serde_json::from_str(r#"{"event":"segment","index":1}"#).unwrap();
        assert_eq!(segment.caption("rec"), None);
    }

    #[test]
    fn captions_done_lines_say_how_captions_ended() {
        let ev: CaptureEvent = serde_json::from_str(
            r#"{"dropped":2,"event":"captions_done","failed":false,"timedOut":true,"track":"mic"}"#,
        )
        .unwrap();
        assert_eq!(
            ev.captions_done(),
            Some(CaptionsDone {
                dropped: 2,
                timed_out: true,
                failed: false
            })
        );
        assert_eq!(ev.caption("rec"), None);
    }

    #[test]
    fn caption_wait_handles_early_completion_timeout_and_late_failure() {
        let first = CaptureCaptions::default();
        let second = CaptureCaptions::default();
        first.finish(CaptionsDone { dropped: 0, timed_out: false, failed: false });
        first.wait_for_finals(Instant::now() + QUICK_PASTE_WAIT);
        assert!(first.log.lock().unwrap().heard_no_words());
        second.wait_for_finals(Instant::now());
        assert!(!second.log.lock().unwrap().is_done());
        std::thread::scope(|scope| {
            scope.spawn(|| second.finish(CaptionsDone { dropped: 0, timed_out: false, failed: true }));
            second.wait_for_finals(Instant::now() + Duration::from_secs(5));
            let log = second.log.lock().unwrap();
            assert!(log.is_done());
            assert!(matches!(log.quick_paste(500), Paste::Whisper(_)));
        });
    }

    #[test]
    fn caption_status_lines_say_whether_captions_run() {
        let live: CaptureEvent = serde_json::from_str(
            r#"{"engine":"speech-analyzer","event":"captions_status","status":"live","track":"mic"}"#,
        )
        .unwrap();
        let live = live.caption_status("rec").unwrap();
        assert!(live.live);
        assert_eq!(live.detail.as_deref(), Some("speech-analyzer"));
        let off: CaptureEvent = serde_json::from_str(
            r#"{"event":"captions_status","reason":"speech recognition not authorized","status":"unavailable","track":"mic"}"#,
        )
        .unwrap();
        let off = off.caption_status("rec").unwrap();
        assert!(!off.live);
        let mut log = CaptionLog::default();
        log.note_status(&off);
        log.finish(CaptionsDone {
            dropped: 0,
            timed_out: false,
            failed: false,
        });
        assert_eq!(
            log.paste(),
            Paste::Whisper("captions unavailable: speech recognition not authorized".into())
        );
    }

    #[test]
    fn only_a_recording_with_a_box_and_text_pastes_at_stop() {
        // Dictation always has text to paste, so a box is enough.
        assert!(pastes_at_stop(true, true, false));
        // A voice note, meeting or screen recording needs on-device words.
        assert!(pastes_at_stop(false, true, true));
        assert!(!pastes_at_stop(false, true, false));
        // With no text box to paste into, the launcher opens instead.
        assert!(!pastes_at_stop(true, false, true));
        assert!(!pastes_at_stop(false, false, true));
    }

    #[test]
    fn stop_timeout_is_an_error_not_an_empty_success() {
        let (_tx, rx) = mpsc::channel::<CaptureEvent>();
        let result = await_done(rx, Duration::from_millis(10));
        assert!(result.unwrap_err().contains("did not finish saving"));
    }

    fn sample_recording(folder: &std::path::Path, has_video: bool) -> StoredRecording {
        StoredRecording {
            id: "meeting-1".to_string(),
            title: "Design review".to_string(),
            started_at_ms: 1_751_808_600_000,
            duration_sec: 125,
            source: if has_video { "screen" } else { "mixed" }.to_string(),
            status: "processing".to_string(),
            summary: None,
            transcript: None,
            notes: None,
            has_audio: true,
            has_video,
            folder_path: Some(folder.to_string_lossy().into_owned()),
        }
    }

    #[test]
    fn only_meetings_with_the_setting_on_take_snapshots() {
        let out = std::path::Path::new("/r/2026-11-05 Weekly sync/audio.m4a");
        let mut settings = crate::settings::Settings::default();
        assert_eq!(
            super::snapshots_folder("mixed", false, out, &settings),
            Some(PathBuf::from("/r/2026-11-05 Weekly sync/snapshots"))
        );
        assert_eq!(super::snapshots_folder("mic", false, out, &settings), None, "voice notes");
        assert_eq!(super::snapshots_folder("mixed", true, out, &settings), None, "dictation");
        settings.snapshots = Some(false);
        assert_eq!(super::snapshots_folder("mixed", false, out, &settings), None, "turned off");
    }

    #[test]
    fn finalizes_audio_capture_as_a_complete_five_file_folder() {
        let root = std::env::temp_dir().join(format!("eavesy-finalize-{}", uuid::Uuid::new_v4()));
        let folder = root.join("recording");
        let source = folder.join("audio.m4a");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(&source, b"non-empty audio").unwrap();
        let recording = sample_recording(&folder, false);

        let audio = finalize_recording_folder(None, &source, &folder, &recording).unwrap();

        assert_eq!(audio, folder.join("audio.m4a"));
        for filename in [
            "audio.m4a",
            "transcript.md",
            "summary.md",
            "notes.md",
            "meeting.json",
        ] {
            assert!(folder.join(filename).is_file(), "missing {filename}");
        }
        let manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(folder.join("meeting.json")).unwrap()).unwrap();
        assert_eq!(manifest["files"]["audio"], "audio.m4a");
        assert!(manifest["files"]["video"].is_null());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn finalizes_screen_capture_only_after_video_and_audio_are_ready() {
        let root =
            std::env::temp_dir().join(format!("eavesy-screen-success-{}", uuid::Uuid::new_v4()));
        let source = root.join("capture.mp4");
        let audio_source = root.join("capture.m4a");
        let folder = root.join("recording");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(&source, b"non-empty video").unwrap();
        std::fs::write(&audio_source, b"non-empty audio").unwrap();
        let recording = sample_recording(&folder, true);

        finalize_recording_folder(None, &source, &folder, &recording).unwrap();

        assert!(!source.exists());
        assert!(!audio_source.exists());
        assert_eq!(
            std::fs::read(folder.join("screen.mp4")).unwrap(),
            b"non-empty video"
        );
        assert_eq!(
            std::fs::read(folder.join("audio.m4a")).unwrap(),
            b"non-empty audio"
        );
        let manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(folder.join("meeting.json")).unwrap()).unwrap();
        assert_eq!(manifest["files"]["audio"], "audio.m4a");
        assert_eq!(manifest["files"]["video"], "screen.mp4");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn validates_both_screen_media_files_before_moving_either() {
        let root =
            std::env::temp_dir().join(format!("eavesy-screen-finalize-{}", uuid::Uuid::new_v4()));
        let source = root.join("capture.mp4");
        let folder = root.join("recording");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(&source, b"non-empty video").unwrap();
        let recording = sample_recording(&folder, true);

        let error = finalize_recording_folder(None, &source, &folder, &recording).unwrap_err();

        assert!(error.contains("screen recording audio is unavailable"));
        assert!(source.is_file(), "the valid video must remain recoverable");
        assert!(!folder.join("screen.mp4").exists());
        assert!(!folder.join("meeting.json").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_an_empty_audio_capture_before_writing_a_manifest() {
        let root =
            std::env::temp_dir().join(format!("eavesy-empty-finalize-{}", uuid::Uuid::new_v4()));
        let source = root.join("capture.m4a");
        let folder = root.join("recording");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(&source, b"").unwrap();
        let recording = sample_recording(&folder, false);

        let error = finalize_recording_folder(None, &source, &folder, &recording).unwrap_err();

        assert!(error.contains("recording audio is empty or invalid"));
        assert!(source.is_file());
        assert!(!folder.join("meeting.json").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
}
