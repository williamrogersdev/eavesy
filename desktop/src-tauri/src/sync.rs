use anyhow::{anyhow, Context, Result};
use reqwest::{Client, StatusCode};
use serde::Deserialize;
use std::path::Path;
use std::time::Duration;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;
use tauri::{AppHandle, Emitter, Runtime};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::time::sleep;

use crate::{fs_writer, settings, sqlite};

/// State-file helpers shared by `cloud_pull` and `capture_sync`.
#[path = "sync_state.rs"]
pub(crate) mod sync_state;

const PART_SIZE: usize = 8 * 1024 * 1024;

pub(crate) fn api_base() -> String {
    crate::base_url::api_base()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionResponse {
    meeting_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PartResponse {
    next_part_number: Option<i64>,
}

#[derive(Clone, Deserialize)]
pub(crate) struct ResultSegment {
    #[serde(rename = "rawText", default)]
    raw_text: Option<String>,
    #[serde(rename = "startMs")]
    start_ms: i64,
    text: String,
    #[serde(default)]
    speaker: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResultSummary {
    tldr: String,
    decisions_json: String,
    action_items_json: String,
    follow_ups_json: String,
    open_questions_json: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResultResponse {
    status: String,
    pub(crate) title: String,
    pub(crate) transcript: Vec<ResultSegment>,
    pub(crate) summary: Option<ResultSummary>,
    pub(crate) summary_override_md: Option<String>,
    pub(crate) transcript_override_md: Option<String>,
    #[serde(default)]
    pub(crate) notes_md: String,
    /// Every uploaded part is transcribed, so the transcript is final even
    /// while the summary is still being written. Older servers don't send it.
    #[serde(default)]
    transcript_ready: bool,
}

const POLL_INTERVAL_MS: i64 = 10_000;
/// Right after a recording stops the transcript is seconds away: poll this
/// often for the first `FAST_POLL_WINDOW_MS`, then fall back to the slow pace.
const FAST_POLL_INTERVAL_MS: i64 = 1_000;
const FAST_POLL_WINDOW_MS: i64 = 60_000;

/// How long to wait before polling a session's result again.
fn poll_interval_ms(status: &str, ended_at: Option<i64>, now: i64) -> i64 {
    match ended_at {
        Some(ended) if status == "processing" && ended > 0 && now - ended < FAST_POLL_WINDOW_MS => FAST_POLL_INTERVAL_MS,
        _ => POLL_INTERVAL_MS,
    }
}

/// Until when the loop idles in short steps, so a fast poll is not held up by
/// the usual idle pause. Shared by every session on purpose: the loop serves
/// them all, so one recording that just stopped speeds up the whole loop for a
/// couple of seconds; each fast poll pushes it forward, and it lapses on its own.
static FAST_UNTIL_MS: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

fn idle_pause() -> Duration {
    if chrono::Utc::now().timestamp_millis() < FAST_UNTIL_MS.load(Ordering::Relaxed) {
        Duration::from_millis(250)
    } else {
        Duration::from_secs(2)
    }
}
const ERROR_BACKOFF_MS: i64 = 15_000;
/// How often meetings recorded on the user's other devices are looked for.
const CLOUD_PULL_INTERVAL: Duration = Duration::from_secs(30);
/// The longest one pull may hold up uploads.
const CLOUD_PULL_LIMIT: Duration = Duration::from_secs(90);
/// Retry interval while the server does not support segments-only finalize yet.
const SEGMENTS_ONLY_RETRY_MS: i64 = 10 * 60 * 1_000;

#[derive(Debug)]
struct Permanent(String);
impl std::fmt::Display for Permanent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Permanent {}

/// The server rejected the device credential. Nothing is counted against the
/// upload: sync pauses until the user signs in again.
#[derive(Debug)]
pub(crate) struct Unauthorized(String);
impl std::fmt::Display for Unauthorized {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Unauthorized {}

pub(crate) fn is_unauthorized(error: &anyhow::Error) -> bool {
    error.downcast_ref::<Unauthorized>().is_some()
}

/// How long a rejected credential is left alone before sync probes it again.
const SIGNED_OUT_RETRY: Duration = Duration::from_secs(5 * 60);

static WAKE: tokio::sync::Notify = tokio::sync::Notify::const_new();

/// Ends the sync loop's current pause early: call when new work was queued (a
/// segment was sealed, a capture stopped, the device was paired).
pub fn wake() {
    WAKE.notify_one();
}

/// Sleeps for `duration` or until `wake` is called, whichever comes first.
async fn idle(duration: Duration) {
    tokio::select! {
        () = sleep(duration) => {}
        () = WAKE.notified() => {}
    }
}

static SIGNED_OUT: AtomicBool = AtomicBool::new(false);

/// True while uploads are paused because the server rejected this Mac's credential.
pub fn signed_out() -> bool {
    SIGNED_OUT.load(Ordering::SeqCst)
}

fn set_signed_out<R: Runtime>(app: &AppHandle<R>, signed_out: bool) {
    if SIGNED_OUT.swap(signed_out, Ordering::SeqCst) == signed_out {
        return;
    }
    if let Err(error) = app.emit("sync:status", serde_json::json!({ "signedOut": signed_out })) {
        tracing::warn!("desktop ingest: could not announce sign-in state: {error}");
    }
    if !signed_out {
        return;
    }
    crate::telemetry::capture("recording upload paused", "device credential rejected");
    if let Some(app) = crate::ui::wry(app) {
        let message = crate::wording::per_os("Eavesy is signed out. Recordings are kept on this Mac and will upload after you reconnect your account.", "Eavesy is signed out. Recordings are kept on this computer and will upload after you reconnect your account.");
        // Only over a control with nothing on it (`signed_out_may_replace`).
        // The notification below and `sync:status` carry the message either way.
        crate::hud::set_state_if(
            app,
            crate::hud::HudState {
                phase: crate::hud::Phase::Failed,
                session_id: None,
                mode: None,
                started_at_ms: None,
                message: Some(message.to_string()),
                notice: None,
            },
            signed_out_may_replace,
        );
        use tauri_plugin_notification::NotificationExt;
        if let Err(error) = app.notification().builder().title("Sign in to keep syncing").body(message).show() {
            tracing::warn!("desktop ingest: could not show sign-in notice: {error}");
        }
    }
}

/// Whether the signed-out notice may take the control's place: only at rest,
/// never over a recording, words being read, or another failure's message.
/// Best effort: a notice that can't show then isn't shown later, as the
/// system notification and `sync:status` already carry it.
fn signed_out_may_replace(now: &crate::hud::HudState) -> bool {
    use crate::hud::Phase;
    // Every phase named, so a new one has to decide.
    match now.phase {
        Phase::Idle => true,
        Phase::Saved | Phase::Recording | Phase::Transcribing | Phase::Done | Phase::Failed | Phase::Prompt => false,
    }
}

pub(crate) fn is_permanent(error: &anyhow::Error) -> bool {
    error.downcast_ref::<Permanent>().is_some()
        || error
            .downcast_ref::<std::io::Error>()
            .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound)
}

fn build_client() -> Result<Client> {
    Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .build()
        .context("build ingest HTTP client")
}

/// The app's HTTP client, shared so its connections and TLS sessions are
/// reused. Requests that need a different limit set their own `timeout`.
#[cfg(not(test))]
pub(crate) fn http_client() -> Result<Client> {
    static CLIENT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = build_client()?;
    Ok(CLIENT.get_or_init(|| client).clone())
}

/// Each test runs its own runtime, which a pooled connection must not outlive.
#[cfg(test)]
pub(crate) fn http_client() -> Result<Client> {
    build_client()
}

/// Where and how the sync loop talks to the server.
#[derive(Clone)]
pub(crate) struct Api {
    pub(crate) client: Client,
    base: String,
}

impl Api {
    pub(crate) fn new(base: String) -> Result<Self> {
        Ok(Self { client: http_client()?, base })
    }

    /// Keeps `slot` pointing at `base`, rebuilding the client when the server changed.
    /// A long-lived client must never keep talking to a server its credential was not
    /// issued for.
    pub(crate) fn ensure<'a>(slot: &'a mut Option<Api>, base: &str) -> Result<&'a Api> {
        if slot.as_ref().is_none_or(|api| api.base != base) {
            *slot = Some(Api::new(base.to_string())?);
        }
        Ok(slot.as_ref().expect("just set"))
    }

    pub(crate) fn url(&self, path: &str) -> String {
        crate::base_url::join(&self.base, path)
    }

    /// Cloud transcript changes since `since`.
    pub(crate) async fn transcript_delta(
        &self,
        token: &str,
        remote_id: &str,
        since: i64,
    ) -> Result<crate::live_transcript::Fetched> {
        use crate::live_transcript::Fetched;
        let response = self
            .client
            .get(self.url(&format!("/api/sessions/{remote_id}/transcript?since={since}")))
            .bearer_auth(token)
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .context("fetch live transcript")?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            let body = response.text().await.unwrap_or_default();
            return Ok(crate::live_transcript::not_found(&body));
        }
        if !response.status().is_success() {
            return Err(http_error("fetch live transcript", response).await);
        }
        Ok(Fetched::Delta(response.json().await.context("decode live transcript")?))
    }
}

/// What one pass of the sync loop did.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Pass {
    /// Nothing was due.
    Idle,
    /// Work was done or attempted; run again soon.
    Busy,
    /// The server rejected the device credential.
    SignedOut,
}

/// How often captures whose recovery was deferred are tried again.
const RECOVERY_RETRY: Duration = Duration::from_secs(5 * 60);

static RECOVERY_PAUSED: AtomicBool = AtomicBool::new(false);
/// Any successful readiness waiter ends the pause episode, including local workers.
pub(crate) fn clear_recovery_pause() {
    RECOVERY_PAUSED.store(false, Ordering::Release);
}

pub(crate) fn report_recovery_wait<R:Runtime>(app:&AppHandle<R>,error:&str) {
    if RECOVERY_PAUSED.swap(true,Ordering::AcqRel) {return;}
    // One report per pause episode, shared by sync and local processing workers.
    crate::telemetry::capture("filesystem.recovery.wait",error);
    if let Some(app)=crate::ui::wry(app) {
        use tauri_plugin_notification::NotificationExt;
        let _=app.notification().builder().title("Sync is waiting for local files")
            .body(crate::wording::per_os("Recordings are safe on this Mac. Choose your recordings folder again in Settings, or restart Eavesy if syncing stays paused.", "Recordings are safe on this computer. Choose your recordings folder again in Settings, or restart Eavesy if syncing stays paused."))
            .show();
    }
}

/// How long the loop must have run for a restart to count as a fresh start.
const HEALTHY_RUN: Duration = Duration::from_secs(10 * 60);
/// The longest one screenshot and image sync may run in the background.
const CAPTURE_SYNC_LIMIT: Duration = Duration::from_secs(30 * 60);
/// The shortest gap between a capture pass and one asked for by
/// `capture_sync::nudge`: however often the launcher opens, nudges add at most
/// one pass per gap. Each is one small list request each way when nothing is
/// new; and after a failed pass nudges wait for the usual retry.
const CAPTURE_NUDGE_GAP: Duration = Duration::from_secs(10);
/// The same for `capture_sync::nudge_now`: a capture saved here, or one the
/// server says was saved on another device, is not kept waiting. Short, but
/// not zero, so a burst of saves shares a pass. Uploads still keep the
/// server's 429 pause.
const CAPTURE_URGENT_GAP: Duration = Duration::from_millis(500);

/// Runs the sync loop for the life of the app. A loop that fails or panics
/// is started again after a pause, so uploads never stop until a relaunch.
pub async fn run(app: AppHandle) -> Result<()> {
    let mut restarts = 0_u32;
    loop {
        let started = Instant::now();
        let reason = match tokio::spawn(run_loop(app.clone())).await {
            Ok(Ok(never)) => match never {},
            Ok(Err(error)) => format!("{error:#}"),
            Err(error) if error.is_panic() => panic_message(error.into_panic()),
            // Cancelled: the runtime is shutting down.
            Err(_) => return Ok(()),
        };
        if started.elapsed() >= HEALTHY_RUN {
            restarts = 0;
        }
        let pause = restart_pause(restarts);
        restarts = restarts.saturating_add(1);
        tracing::error!(restarts, pause_s = pause.as_secs(), "desktop ingest: the sync loop stopped ({reason}); starting it again");
        crate::telemetry::capture("sync loop restarted", &reason);
        sleep(pause).await;
    }
}

/// 5 s after the first stop, doubling, at most 5 minutes.
fn restart_pause(restarts: u32) -> Duration {
    Duration::from_secs(5_u64 << restarts.min(6)).min(Duration::from_secs(300))
}

fn panic_message(payload: Box<dyn std::any::Any + Send>) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|message| (*message).to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .map_or_else(|| "panicked".to_string(), |message| format!("panicked: {message}"))
}

/// Screenshot and image sync, run beside the loop so a large upload never
/// holds up meetings or dictation.
/// Whether a nudged capture pass may start now, ahead of the usual schedule:
/// never right after a failed pass (that waits out its retry pause), and never
/// within `CAPTURE_NUDGE_GAP` of the last pass, or `CAPTURE_URGENT_GAP` when
/// the pass was asked for with `nudge_now`.
fn nudge_due(nudged: bool, urgent: bool, failed: bool, finished: Option<Instant>, now: Instant) -> bool {
    let gap = if urgent { CAPTURE_URGENT_GAP } else { CAPTURE_NUDGE_GAP };
    nudged && !failed && finished.is_none_or(|at| now.saturating_duration_since(at) >= gap)
}

fn urgent_gap_running(urgent: bool, running: bool, failed: bool, finished: Option<Instant>, now: Instant) -> bool {
    urgent && !running && !failed && finished.is_some_and(|at| now.saturating_duration_since(at) < CAPTURE_URGENT_GAP)
}

#[derive(Default)]
struct CaptureTask {
    running: Option<(String, tokio::task::JoinHandle<Result<usize>>)>,
    next: Option<(String, Instant)>,
    finished: Option<Instant>,
    /// The last pass failed: nudges wait for `next` like any other pass.
    failed: bool,
}

/// A loop that stopped takes its capture pass with it, so a restarted loop
/// never runs two at once.
impl Drop for CaptureTask {
    fn drop(&mut self) {
        if let Some((_, handle)) = self.running.take() {
            handle.abort();
        }
    }
}

impl CaptureTask {
    /// Takes the result of a finished run. Returns the token it ran with
    /// when the server rejected that credential.
    async fn collect(&mut self) -> Option<String> {
        if !self.running.as_ref().is_some_and(|(_, handle)| handle.is_finished()) {
            return None;
        }
        let (token, handle) = self.running.take()?;
        let mut wait = CLOUD_PULL_INTERVAL;
        let mut rejected = None;
        let mut failed = true;
        match handle.await {
            // More may be waiting: come back sooner.
            Ok(Ok(moved)) if moved > 0 => (wait, failed) = (Duration::from_secs(2), false),
            Ok(Ok(_)) => failed = false,
            Ok(Err(error)) if is_unauthorized(&error) => rejected = Some(token.clone()),
            Ok(Err(error)) => tracing::warn!("capture sync: {error:#}"),
            Err(error) => tracing::error!("capture sync stopped: {error}"),
        }
        self.next = Some((token, Instant::now() + wait));
        self.finished = Some(Instant::now());
        self.failed = failed;
        rejected
    }

    /// Whether a pass was asked for and may start before `next`: not while
    /// the server asked this Mac to slow down.
    fn nudge_due(&self, app: &AppHandle) -> bool {
        nudge_due(crate::capture_sync::nudged(), crate::capture_sync::urgent(), self.failed, self.finished, Instant::now()) && !crate::capture_sync::paused(app)
    }

    /// Whether a pass asked for with `nudge_now` is held back only by
    /// `CAPTURE_URGENT_GAP`, so the loop should look again when it ends. Not
    /// while a pass runs, after a failed one, or once the gap is over (then
    /// something else holds it back, such as the server's 429 pause): those
    /// wait at the loop's usual pace.
    fn urgent_gap_running(&self) -> bool {
        urgent_gap_running(crate::capture_sync::urgent(), self.running.is_some(), self.failed, self.finished, Instant::now())
    }

    fn start_if_due(&mut self, app: &AppHandle, api: &Api, token: &str) {
        // A nudge that arrives mid-pass stays set, so another pass follows this one.
        if self.running.is_some() {
            return;
        }
        let nudged = self.nudge_due(app);
        if !nudged && self.next.as_ref().is_some_and(|(last, at)| last == token && Instant::now() < *at) {
            return;
        }
        let root = match crate::fs_writer::recordings_root(app) {
            Ok(root) => root,
            Err(error) => {
                tracing::warn!("capture sync: {error}");
                // A capture waiting to go up is tried again soon, not a full interval later.
                let retry = if crate::capture_sync::nudged() { CAPTURE_NUDGE_GAP } else { CLOUD_PULL_INTERVAL };
                self.next = Some((token.to_string(), Instant::now() + retry));
                // The nudge stays set for that try, which waits for `next`.
                self.failed = true;
                return;
            }
        };
        // Cleared only once a pass really starts: a nudge is never lost.
        if nudged {
            crate::capture_sync::take_nudge();
        }
        let (app, api, task_token) = (app.clone(), api.clone(), token.to_string());
        let handle = tokio::spawn(async move {
            match tokio::time::timeout(CAPTURE_SYNC_LIMIT, crate::capture_sync::run(&app, &api, &task_token, &root)).await {
                Ok(result) => result,
                Err(_) => Err(anyhow!("gave up after {}s", CAPTURE_SYNC_LIMIT.as_secs())),
            }
        });
        self.running = Some((token.to_string(), handle));
    }
}

async fn run_loop(app: AppHandle) -> Result<std::convert::Infallible> {
    let mut api_slot: Option<Api> = None;
    let mut rejected: Option<(String, Instant)> = None;
    let mut recovery_retried = Instant::now();
    let mut next_pull: Option<(String, Instant)> = None;
    let mut capture = CaptureTask::default();

    loop {
        if let Err(error)=crate::fs_watcher::wait_until_ready(&app).await {
            report_recovery_wait(&app,&error.to_string());
            idle(Duration::from_secs(5)).await;
            continue;
        }
        if recovery_retried.elapsed() >= RECOVERY_RETRY {
            recovery_retried = Instant::now();
            let app = app.clone();
            if let Err(error) = tokio::task::spawn_blocking(move || crate::recovery::retry_deferred(&app)).await {
                tracing::warn!("desktop ingest: deferred recovery stopped: {error}");
            }
        }
        if let Some(rejected_token) = capture.collect().await {
            set_signed_out(&app, true);
            rejected = Some((rejected_token, Instant::now()));
        }
        let Some(credential) = settings::device_credential(&app) else {
            idle(Duration::from_secs(5)).await;
            continue;
        };
        let token = credential.token;
        // The token only goes to the server that issued it: rebuild the client when
        // the configured server (and with it the credential) changes while running.
        let api = Api::ensure(&mut api_slot, &credential.base)?.clone();
        if let Some((rejected_token, since)) = &rejected {
            if *rejected_token == token && since.elapsed() < SIGNED_OUT_RETRY {
                idle(Duration::from_secs(5)).await;
                continue;
            }
        }
        match pass(&app, &api, &token).await {
            Pass::SignedOut => {
                set_signed_out(&app, true);
                rejected = Some((token, Instant::now()));
            }
            outcome => {
                if rejected.take().is_some() {
                    set_signed_out(&app, false);
                }
                if outcome == Pass::Idle {
                    let due = next_pull.as_ref().is_none_or(|(pulled_token, at)| *pulled_token != token || Instant::now() >= *at);
                    if due {
                        let mut wait = CLOUD_PULL_INTERVAL;
                        match crate::fs_writer::recordings_root(&app) {
                            Ok(root) => match tokio::time::timeout(CLOUD_PULL_LIMIT, crate::cloud_pull::pull(&app, &api, &token, &root)).await {
                                // More may be waiting: come back sooner.
                                Ok(Ok(arrived)) if arrived > 0 => wait = Duration::from_secs(2),
                                Ok(Ok(_)) => match tokio::time::timeout(CLOUD_PULL_LIMIT, crate::cloud_pull::refresh(&app, &api, &token)).await {
                                    Ok(Ok(changed)) if changed > 0 => wait = Duration::from_secs(2),
                                    Ok(Ok(_)) => {}
                                    Ok(Err(error)) if is_unauthorized(&error) => {
                                        set_signed_out(&app, true);
                                        rejected = Some((token.clone(), Instant::now()));
                                    }
                                    Ok(Err(error)) => tracing::warn!("cloud pull: {error:#}"),
                                    Err(_) => tracing::warn!("cloud pull: gave up on changes after {}s", CLOUD_PULL_LIMIT.as_secs()),
                                },
                                Ok(Err(error)) if is_unauthorized(&error) => {
                                    set_signed_out(&app, true);
                                    rejected = Some((token.clone(), Instant::now()));
                                }
                                Ok(Err(error)) => tracing::warn!("cloud pull: {error:#}"),
                                // Dropping the pull mid-flight can leave a save running on
                                // the blocking pool; save() is safe alongside the next pull.
                                Err(_) => tracing::warn!("cloud pull: gave up after {}s", CLOUD_PULL_LIMIT.as_secs()),
                            },
                            Err(error) => tracing::warn!("cloud pull: {error}"),
                        }
                        next_pull = Some((token.clone(), Instant::now() + wait));
                    }
                    // Screenshots and images go both ways in their own task, started
                    // only while nothing more urgent is waiting.
                    if rejected.is_none() {
                        capture.start_if_due(&app, &api, &token);
                    }
                    // A pass asked for with `nudge_now` that is waiting out its gap
                    // starts as soon as the gap is over.
                    let pause = if capture.urgent_gap_running() { CAPTURE_URGENT_GAP.min(idle_pause()) } else { idle_pause() };
                    idle(pause).await;
                } else {
                    // A note or image just saved, or the launcher just opened,
                    // should not wait for a long meeting upload to finish.
                    // start_if_due decides when: now for a nudge, or at `next` after a failure.
                    if rejected.is_none() && crate::capture_sync::nudged() {
                        capture.start_if_due(&app, &api, &token);
                    }
                    sleep(Duration::from_millis(250)).await;
                }
            }
        }
    }
}

/// One turn of the loop: an external file edit, else one step of the most urgent
/// recording session. Every state change it makes is persisted before it returns.
pub(crate) async fn pass<R: Runtime>(app: &AppHandle<R>, api: &Api, token: &str) -> Pass {
    match sync_file_edit(app, api, token).await {
        Ok(true) => return Pass::Busy,
        Ok(false) => {}
        Err(error) if is_unauthorized(&error) => return Pass::SignedOut,
        Err(error) => tracing::warn!("desktop file edit sync: {error:#}"),
    }
    let next = {
        let app = app.clone();
        blocking(move || sqlite::next_session(&app)).await
    };
    let session = match next {
        Ok(Some(session)) => session,
        Ok(None) => return Pass::Idle,
        Err(error) => {
            tracing::warn!("desktop ingest: {error}");
            return Pass::Idle;
        }
    };

    let outcome = sync_session(app, api, token, session.clone()).await;
    let recorded = match outcome {
        Ok(Step::Progressed) => Ok(()),
        Ok(Step::Soon(delay_ms)) => {
            FAST_UNTIL_MS.fetch_max(chrono::Utc::now().timestamp_millis() + delay_ms * 2, Ordering::Relaxed);
            sqlite::defer_session(app, &session.id, delay_ms, None)
        }
        Ok(Step::Waiting) => {
            let now = chrono::Utc::now().timestamp_millis();
            let interval = poll_interval_ms(&session.status, session.ended_at, now);
            if interval < POLL_INTERVAL_MS {
                FAST_UNTIL_MS.fetch_max(now + interval * 2, Ordering::Relaxed);
            }
            sqlite::defer_session(app, &session.id, interval, None)
        }
        Err(error) if is_unauthorized(&error) => return Pass::SignedOut,
        Err(error) if is_permanent(&error) => {
            tracing::warn!("desktop ingest: giving up on {}: {error:#}", session.id);
            crate::telemetry::capture("recording upload gave up", &format!("{error:#}"));
            sqlite::mark_session_failed(app, &session.id, &format!("{error:#}"))
                .and_then(|()| crate::store::set_status(app, &session.id, "transcript_failed"))
                .map(|()| {
                    if let Err(error) = app.emit("recordings:updated", ()) {
                        tracing::warn!("desktop ingest: could not announce failed upload: {error}");
                    }
                })
        }
        Err(error) => {
            tracing::warn!("desktop ingest paused for {}: {error:#}", session.id);
            sqlite::defer_session(app, &session.id, ERROR_BACKOFF_MS, Some(&format!("{error:#}")))
        }
    };
    if let Err(error) = recorded {
        // The session stays where it was and is retried; say so instead of hiding it.
        tracing::warn!("desktop ingest: could not record the outcome for {}: {error}", session.id);
        crate::telemetry::capture("recording sync state not saved", &error);
        return Pass::Idle;
    }
    Pass::Busy
}

/// How long an edit waits for its recording's cloud meeting to be created.
const FILE_EDIT_WAIT_MS: i64 = 30_000;

/// Sends the oldest due edit made to a recording's files. Returns whether
/// there was one to handle.
async fn sync_file_edit<R: Runtime>(app: &AppHandle<R>, api: &Api, token: &str) -> Result<bool> {
    let Some(edit) = sqlite::next_file_edit(app).map_err(|error| anyhow!(error))? else {
        return Ok(false);
    };
    let home = sqlite::session_cloud_home(app, &edit.local_session_id).map_err(|error| anyhow!(error))?;
    let remote_id = match home {
        Some((Some(remote_id), _)) => remote_id,
        // Its cloud meeting is still to be created: ask again in a while.
        Some((None, status)) if status != "failed" => {
            sqlite::defer_operation(app, &edit.operation_id, FILE_EDIT_WAIT_MS).map_err(|error| anyhow!(error))?;
            return Ok(true);
        }
        _ if crate::cloud_pull::is_pulled(app, &edit.local_session_id) => edit.local_session_id.clone(),
        _ => {
            tracing::info!(id = %edit.local_session_id, role = %edit.role, "desktop file edit sync: no cloud copy of this recording; keeping the edit on this Mac");
            sqlite::abandon_operation(app, &edit.operation_id, "this recording has no copy in the cloud")
                .map_err(|error| anyhow!(error))?;
            return Ok(true);
        }
    };
    match upload_file_edit(api, token, &remote_id, &edit).await {
        // Adopted before the edit is marked done: if that fails, the
        // edit is sent again (the upload is idempotent) and retried.
        Ok(()) => {
            sqlite::adopt_uploaded_edit(app, &edit.local_session_id, &edit.role, &edit.content_hash)
                .map_err(|error| anyhow!(error))?;
            sqlite::mark_operation_done(app, &edit.operation_id).map_err(|error| anyhow!(error))?;
        }
        // Signed out: not counted against the edit.
        Err(error) if is_unauthorized(&error) => return Err(error),
        Err(error) if is_permanent(&error) => {
            tracing::warn!(id = %edit.local_session_id, role = %edit.role, "desktop file edit sync: the cloud will not take this edit: {error:#}");
            crate::telemetry::capture("file edit sync gave up", &format!("{error:#}"));
            sqlite::abandon_operation(app, &edit.operation_id, &format!("{error:#}")).map_err(|error| anyhow!(error))?;
        }
        Err(error) => {
            sqlite::mark_operation_failed(app, &edit.operation_id, &format!("{error:#}"))
                .map_err(|db_error| anyhow!(db_error))?;
            return Err(error);
        }
    }
    Ok(true)
}

enum Step {
    Progressed,
    Waiting,
    /// Try again after this many milliseconds.
    Soon(i64),
}

/// How long a new cloud session waits, at a time, for its project to be known.
const PROJECT_WAIT_MS: i64 = 250;

fn session_body(session: &sqlite::PendingSession) -> serde_json::Value {
    let mut body = serde_json::json!({
        "clientSessionId": session.id,
        "title": session.title,
        "contextBlurb": session.context_blurb.as_deref().unwrap_or(""),
        "startedAt": session.started_at,
    });
    // A Meeting recording is linked to the calendar event it falls in, and named after it.
    if session.source == "mixed" {
        body["kind"] = serde_json::Value::from("meeting");
    }
    if let Some(project_id) = session.project_id.as_deref().filter(|id| !id.is_empty()) {
        body["projectId"] = serde_json::Value::from(project_id);
    }
    body
}

async fn sync_session<R: Runtime>(
    app: &AppHandle<R>,
    api: &Api,
    token: &str,
    mut session: sqlite::PendingSession,
) -> Result<Step> {
    if session.discarded {
        return discard_session(app, api, token, &session).await;
    }
    if session.remote_meeting_id.is_none() {
        // A dictation's project is read from the app in front just after it
        // starts, and a cloud session cannot change project later: wait for it.
        if session.project_id.is_none() && crate::projects::resolving(&session.id) {
            return Ok(Step::Soon(PROJECT_WAIT_MS));
        }
        let response = api
            .client
            .post(api.url("/api/sessions"))
            .bearer_auth(token)
            .json(&session_body(&session))
            .send()
            .await
            .context("create cloud recording session")?;
        if !response.status().is_success() {
            return Err(http_error("create cloud recording session", response).await);
        }
        let body: SessionResponse = response.json().await.context("decode session response")?;
        sqlite::attach_remote(app, &session.id, &body.meeting_id).map_err(|e| anyhow!(e))?;
        session.remote_meeting_id = Some(body.meeting_id);
    }
    let remote_id = session
        .remote_meeting_id
        .clone()
        .ok_or_else(|| anyhow!("cloud session id missing after creation"))?;

    if session.status == "processing" {
        let ended = session.ended_at.unwrap_or(0);
        if ended > 0 && chrono::Utc::now().timestamp_millis() - ended > sqlite::PROCESSING_GIVE_UP_MS {
            return Err(anyhow!(Permanent(
                "the transcript was not ready a day after the recording ended".to_string()
            )));
        }
        // A picture taken just before the stop, or one that failed earlier, goes
        // while the transcript is written.
        if upload_attachment(app, api, token, &remote_id, &session).await? {
            return Ok(Step::Progressed);
        }
        poll_result(app, api, token, &remote_id, &session).await?;
        return Ok(Step::Waiting);
    }

    if let Some(segment) = sqlite::next_segment(app, &session.id).map_err(|e| anyhow!(e))? {
        match upload_segment(api, token, &remote_id, &segment).await {
            Ok(()) => sqlite::mark_segment_uploaded(app, &segment).map_err(|e| anyhow!(e))?,
            Err(error) if is_permanent(&error) => {
                tracing::warn!("desktop ingest: skipping segment {}: {error:#}", segment.idx);
                crate::telemetry::capture("segment upload gave up", &format!("{error:#}"));
                sqlite::give_up_segment(app, &segment, &format!("{error:#}"))
                    .map_err(|e| anyhow!(e))?;
            }
            Err(error) if is_unauthorized(&error) => return Err(error),
            Err(error) => {
                sqlite::mark_segment_failed(app, &segment, &format!("{error:#}"))
                    .map_err(|e| anyhow!(e))?;
                return Err(error);
            }
        }
        return Ok(Step::Progressed);
    }

    // Snapshots and screenshots go once the transcript's audio is up, one per
    // pass, while the meeting records and before it is finished.
    if upload_attachment(app, api, token, &remote_id, &session).await? {
        return Ok(Step::Progressed);
    }

    if session.status == "recording" {
        poll_result(app, api, token, &remote_id, &session).await?;
        return Ok(Step::Waiting);
    }
    if !sqlite::all_segments_uploaded(app, &session.id).map_err(|e| anyhow!(e))? {
        return Ok(Step::Waiting);
    }

    if !session.archive_missing && !crate::recovery::archive_is_playable(&session.archive_path) {
        tracing::warn!(
            "desktop ingest: archive for {} is missing or unfinished; finishing from segments",
            session.id
        );
        sqlite::mark_archive_missing(app, &session.id).map_err(|e| anyhow!(e))?;
        session.archive_missing = true;
    }
    if session.archive_missing {
        finalize_from_segments(app, api, token, &remote_id, &session).await?;
    } else {
        upload_archive(app, api, token, &remote_id, &session).await?;
    }
    Ok(Step::Progressed)
}

/// Uploads one waiting picture of the meeting. A failure other than being
/// signed out never holds up the transcript: the picture is tried again on a
/// later pass, while the meeting records or is being written up.
async fn upload_attachment<R: Runtime>(
    app: &AppHandle<R>,
    api: &Api,
    token: &str,
    remote_id: &str,
    session: &sqlite::PendingSession,
) -> Result<bool> {
    let Some(folder) = session.archive_path.parent() else { return Ok(false) };
    match crate::meeting_attachments::upload_next(app, api, token, remote_id, &session.id, folder).await {
        Ok(sent) => Ok(sent),
        Err(error) if is_unauthorized(&error) => Err(error),
        Err(error) => {
            tracing::warn!(id = %session.id, "desktop ingest: meeting picture not sent this pass: {error:#}");
            Ok(false)
        }
    }
}

/// How long a cancelled recording whose cloud copy the server refused to
/// delete waits before asking again. Its row stays meanwhile, so the meeting
/// is never pulled back into History.
const DISCARD_REFUSED_RETRY_MS: i64 = 24 * 60 * 60 * 1_000;

/// A recording cancelled while capturing: deletes the cloud meeting its live
/// segments made, if they made one, then forgets it here. A meeting the
/// cloud no longer has is as gone as it will get.
async fn discard_session<R: Runtime>(
    app: &AppHandle<R>,
    api: &Api,
    token: &str,
    session: &sqlite::PendingSession,
) -> Result<Step> {
    // A live-transcript poll that was under way at the cancel can store lines
    // after the discard cleared them; they go on every pass, not only the last.
    sqlite::with_open(app, |conn| crate::live_transcript::forget(conn, &session.id))
        .and_then(|cleared| cleared)
        .map_err(|e| anyhow!(e))?;
    if let Some(remote_id) = &session.remote_meeting_id {
        let response = api
            .client
            .delete(api.url(&format!("/api/sessions/{remote_id}")))
            .bearer_auth(token)
            .send()
            .await
            .context("delete cancelled recording")?;
        if !response.status().is_success() && response.status() != StatusCode::NOT_FOUND {
            let error = http_error("delete cancelled recording", response).await;
            if is_unauthorized(&error) || !is_permanent(&error) {
                return Err(error);
            }
            tracing::warn!("desktop ingest: could not delete cancelled recording {}: {error:#}", session.id);
            crate::telemetry::capture("cancelled recording delete refused", &format!("{error:#}"));
            sqlite::defer_session(app, &session.id, DISCARD_REFUSED_RETRY_MS, Some(&format!("{error:#}")))
                .map_err(|e| anyhow!(e))?;
            return Ok(Step::Progressed);
        }
    }
    sqlite::forget_discarded(app, &session.id).map_err(|e| anyhow!(e))?;
    Ok(Step::Progressed)
}

async fn poll_result<R: Runtime>(
    app: &AppHandle<R>,
    api: &Api,
    token: &str,
    remote_id: &str,
    session: &sqlite::PendingSession,
) -> Result<()> {
    let response = api
        .client
        .get(api.url(&format!("/api/sessions/{remote_id}/result")))
        .bearer_auth(token)
        .send()
        .await
        .context("refresh local transcript")?;
    if !response.status().is_success() {
        return Err(http_error("refresh local transcript", response).await);
    }
    let result: ResultResponse = response.json().await.context("decode transcript result")?;
    let transcript = result
        .transcript_override_md
        .clone()
        .unwrap_or_else(|| render_transcript(&result.title, &result.transcript));
    let summary = result
        .summary_override_md
        .clone()
        .or_else(|| result.summary.as_ref().map(render_summary));
    let status = match result.status.as_str() {
        "complete" => "complete",
        "failed" => "transcript_failed",
        _ => "processing",
    };
    // A part that never reached the cloud is missing from its transcript, so
    // it is not final for this recording: it must say at least as much as the
    // on-device text before it replaces it.
    // Fails closed: if that cannot be read, treat the transcript as partial.
    let complete_upload = matches!(sqlite::has_abandoned_segments(app, &session.id), Ok(false));
    let transcript_final = (status == "complete" || result.transcript_ready) && complete_upload;
    // The registry and the recording folder are plain file IO: keep it off the
    // async runtime, and skip it entirely when the poll brought nothing new.
    let changed = blocking({
        let app = app.clone();
        let id = session.id.clone();
        let folder = session.archive_path.parent().map(std::path::PathBuf::from);
        let remote_id = remote_id.to_string();
        let title = result.title.clone();
        let transcript = transcript.clone();
        let raw_segments: Vec<_> = result.transcript.iter().cloned().map(|mut s| { s.text = s.raw_text.take().unwrap_or(s.text); s }).collect();
        let raw_transcript = render_transcript(&result.title, &raw_segments);
        let notes = result.notes_md.clone();
        move || -> Result<bool, String> {
            let Some((recording, changed)) =
                crate::store::set_result(&app, &id, &title, transcript, summary, Some(notes), status, transcript_final)?
            else {
                return Ok(false);
            };
            // The poll that completes the session always writes the folder, so a
            // write that failed on an earlier poll is not skipped forever.
            if !changed && status != "complete" {
                return Ok(false);
            }
            if let Some(folder) = folder {
                std::fs::write(folder.join("transcript.raw.md"), &raw_transcript).map_err(|e| e.to_string())?;
                fs_writer::persist_recording_artifacts(
                    Some(&app),
                    &folder,
                    &recording,
                    Some(&remote_id),
                    recording.notes.as_deref(),
                )?;
            }
            Ok(changed)
        }
    })
    .await?;
    if changed {
        if let Err(error) = app.emit("recordings:updated", ()) {
            tracing::warn!("desktop ingest: could not announce refreshed transcript: {error}");
        }
    }
    if transcript_final {
        if let Some(app) = crate::ui::wry(app) {
            // Paste the words alone: the markdown headings, timestamps and
            // speaker labels are for the transcript file, not a text box. A
            // transcript the user edited pastes their words, without its markdown.
            let spoken = match &result.transcript_override_md {
                Some(edited) => spoken_words(edited),
                None => result.transcript.iter().map(|segment| segment.text.trim()).collect::<Vec<_>>().join(" "),
            };
            // Both are no-ops once done: the paste is taken once, and the HUD
            // only moves on from a stopped recording that is not already Done.
            // Read before `deliver`, which takes the paste target.
            let armed = crate::dictation::is_armed(&session.id);
            // Words for Eavesy: it shows its own answer on the pill.
            let for_eavesy = crate::assistant::voice::is_for(&session.id);
            // Non-default Voice modes own their target through local recognition
            // or the bounded Whisper request. Sync still saves the transcript.
            // Their delivery takes the target, and every error disarms it.
            let voice_pending = !for_eavesy && crate::voice_mode::mode_for(&session.id) != crate::voice_mode::VoiceMode::Dictate;
            if voice_pending {
                tracing::debug!("synced transcript saved while Voice delivery is pending");
            } else {
                crate::dictation::deliver(app, &session.id, &spoken);
            }
            // Check-and-set under the HUD's own lock: a dismissal or a new
            // recording that lands in between must win.
            if !for_eavesy && !voice_pending {
                let finished = finished_state(&session.id, armed, &spoken);
                crate::hud::set_state_if(app, finished, |now| {
                    now.session_id.as_deref() == Some(session.id.as_str())
                        && now.phase == crate::hud::Phase::Transcribing
                        && now.mode.as_deref() != Some(crate::assistant::voice::MODE)
                });
            }
        }
    }
    if result.status == "complete" {
        sqlite::mark_complete(app, &session.id).map_err(|e| anyhow!(e))?;
        if let Ok(Some(latency)) = sqlite::with_open(app, |conn| crate::live_transcript::latency(conn, &session.id)) {
            tracing::info!(
                session_id = %session.id,
                first_caption_ms = ?latency.first_caption_ms,
                first_cloud_line_ms = ?latency.first_cloud_line_ms,
                "live transcription latency"
            );
        }
        if let Err(error) = sqlite::with_open(app, |conn| crate::live_transcript::forget(conn, &session.id)).and_then(|r| r) {
            tracing::warn!("desktop ingest: {error}");
        }
    } else if result.status == "failed" {
        return Err(anyhow!(Permanent("the cloud could not process this recording".to_string())));
    }
    Ok(())
}

/// What the HUD says a stopped recording became once its transcript is
/// final. Only while it is still writing this recording down: never over a
/// pill the user put away (Idle), a saved note, a failure or another
/// recording. A recording armed to paste is pasted; any other one is saved
/// to History, and the pill says that rather than "Pasted".
/// The state a pill still "writing it down" moves to once the cloud
/// transcript is in: Done with the words when a paste was armed, otherwise
/// Saved with a notice (never a "Pasted" stamp for words nobody pasted).
fn finished_state(session_id: &str, armed: bool, spoken: &str) -> crate::hud::HudState {
    let words = spoken.trim();
    crate::hud::HudState {
        phase: if armed { crate::hud::Phase::Done } else { crate::hud::Phase::Saved },
        session_id: Some(session_id.to_string()),
        mode: Some("audio".to_string()),
        started_at_ms: None,
        message: (armed && !words.is_empty()).then(|| words.to_string()),
        notice: (!armed).then(|| SAVED_NOT_PASTED.to_string()),
    }
}

/// [`finished_state`] gated the way `poll_result` gates it (through
/// `hud::advance_from`): only a pill still Transcribing this session moves on.
#[cfg(test)]
fn finished_hud(current: &crate::hud::HudState, session_id: &str, armed: bool, spoken: &str) -> Option<crate::hud::HudState> {
    (current.phase == crate::hud::Phase::Transcribing && current.session_id.as_deref() == Some(session_id))
        .then(|| finished_state(session_id, armed, spoken))
}

/// The notice of a recording whose words were saved but not pasted.
const SAVED_NOT_PASTED: &str = "Saved. The words are in History";

async fn upload_file_edit(
    api: &Api,
    token: &str,
    remote_id: &str,
    edit: &sqlite::PendingFileEdit,
) -> Result<()> {
    let response = api
        .client
        .patch(api.url(&format!("/api/sessions/{remote_id}/files")))
        .bearer_auth(token)
        .json(&serde_json::json!({
            "role": edit.role,
            "contentMd": edit.content_md,
            "contentHash": edit.content_hash,
        }))
        .send()
        .await
        .context("sync external recording-file edit")?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(http_error("sync external recording-file edit", response).await)
    }
}

/// Runs blocking file or database work on tokio's blocking pool.
pub(crate) async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .context("local sync work stopped")?
        .map_err(|error| anyhow!(error))
}

/// The words of a transcript in the markdown `render_transcript` writes, for
/// pasting: no headings, timestamps or speaker labels.
fn spoken_words(markdown: &str) -> String {
    static PREFIX: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^(?:\*\*\[\d{2}:\d{2}:\d{2}\] [^\n]*?:\*\* |\[\d{2}:\d{2}:\d{2}\] )").unwrap()
    });
    static HEADING: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"^#{1,6}\s").unwrap());
    markdown
        .lines()
        .map(str::trim)
        // Markdown headings only: an edited line like "#1 priority" is words.
        .filter(|line| !line.is_empty() && !HEADING.is_match(line))
        .map(|line| PREFIX.replace(line, "").trim().to_string())
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn render_transcript(title: &str, segments: &[ResultSegment]) -> String {
    let mut output = format!("# {title}\n\n## Transcript\n\n");
    let mut previous: Option<&str> = None;
    for segment in segments {
        match segment.speaker.as_deref() {
            Some(speaker) if previous != Some(speaker) => output.push_str(&format!(
                "**[{}] {}:** {}\n\n",
                timestamp(segment.start_ms),
                speaker,
                segment.text.trim()
            )),
            Some(_) => {
                if output.ends_with("\n\n") {
                    output.truncate(output.len() - 2);
                }
                output.push_str(&format!(" {}\n\n", segment.text.trim()));
            }
            None => output.push_str(&format!("[{}] {}\n\n", timestamp(segment.start_ms), segment.text.trim())),
        }
        previous = segment.speaker.as_deref();
    }
    output
}

pub(crate) fn render_summary(summary: &ResultSummary) -> String {
    let mut output = format!("# Summary\n\n{}\n", summary.tldr.trim());
    append_json_items(&mut output, "Decisions", &summary.decisions_json);
    append_json_items(&mut output, "Action items", &summary.action_items_json);
    append_json_items(&mut output, "Follow-ups", &summary.follow_ups_json);
    append_json_items(&mut output, "Open questions", &summary.open_questions_json);
    output
}

fn append_json_items(output: &mut String, heading: &str, raw: &str) {
    let Ok(items) = serde_json::from_str::<Vec<serde_json::Value>>(raw) else { return };
    let texts = items
        .iter()
        .filter_map(|item| item.get("text").and_then(serde_json::Value::as_str))
        .filter(|text| !text.trim().is_empty())
        .collect::<Vec<_>>();
    if texts.is_empty() { return; }
    output.push_str(&format!("\n## {heading}\n\n"));
    for text in texts { output.push_str(&format!("- {}\n", text.trim())); }
}

fn timestamp(ms: i64) -> String {
    let total = ms.max(0) / 1_000;
    format!("{:02}:{:02}:{:02}", total / 3_600, (total / 60) % 60, total % 60)
}

async fn upload_segment(
    api: &Api,
    token: &str,
    remote_id: &str,
    segment: &sqlite::PendingSegment,
) -> Result<()> {
    let bytes = tokio::fs::read(&segment.file_path)
        .await
        .with_context(|| format!("read segment {}", segment.file_path.display()))?;
    let request = api
        .client
        .put(api.url(&format!("/api/sessions/{remote_id}/segments/{}", segment.idx)))
        .bearer_auth(token)
        .header("content-type", "audio/mp4")
        .header("x-segment-start-ms", segment.start_ms)
        .header("x-segment-duration-ms", segment.duration_ms)
        .header("x-segment-track", &segment.track)
        .body(bytes);
    let request = match segment.active_ms {
        Some(active_ms) => request.header("x-segment-active-ms", active_ms),
        None => request,
    };
    let response = request
        .send()
        .await
        .with_context(|| format!("upload transcript segment {} ({})", segment.idx, segment.track))?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(http_error("upload transcript segment", response).await)
    }
}

async fn finalize_from_segments<R: Runtime>(
    app: &AppHandle<R>,
    api: &Api,
    token: &str,
    remote_id: &str,
    session: &sqlite::PendingSession,
) -> Result<()> {
    if sqlite::uploaded_segment_count(app, &session.id).map_err(|e| anyhow!(e))? == 0 {
        return Err(anyhow!(Permanent(
            "the audio file could not be saved and no part of the recording reached the cloud".to_string()
        )));
    }
    let response = api
        .client
        .post(api.url(&format!("/api/sessions/{remote_id}/finalize?archive=none")))
        .bearer_auth(token)
        .send()
        .await
        .context("finish recording from its segments")?;
    if response.status() == StatusCode::BAD_REQUEST {
        // A server from before segments-only finalize rejects the empty body. That
        // is not this recording's fault: wait for the server to be updated rather
        // than failing it, so the desktop and server can ship in either order.
        let error = http_error("finish recording from its segments", response).await;
        tracing::warn!("desktop ingest: server cannot finish {} from segments yet: {error:#}", session.id);
        sqlite::defer_session(app, &session.id, SEGMENTS_ONLY_RETRY_MS, Some(&format!("{error:#}")))
            .map_err(|e| anyhow!(e))?;
        return Ok(());
    }
    if !response.status().is_success() {
        return Err(http_error("finish recording from its segments", response).await);
    }
    sqlite::mark_processing(app, &session.id).map_err(|e| anyhow!(e))?;
    Ok(())
}

async fn upload_archive<R: Runtime>(
    app: &AppHandle<R>,
    api: &Api,
    token: &str,
    remote_id: &str,
    session: &sqlite::PendingSession,
) -> Result<()> {
    let file_len = tokio::fs::metadata(&session.archive_path)
        .await
        .with_context(|| format!("stat archive {}", session.archive_path.display()))?
        .len() as i64;
    let offset = session.next_archive_offset;
    if offset < 0 || offset >= file_len {
        return Err(anyhow!("archive resume offset {offset} is invalid for {file_len} bytes"));
    }
    let remaining = file_len - offset;

    if remaining > PART_SIZE as i64 {
        let bytes = read_range(&session.archive_path, offset, PART_SIZE).await?;
        let response = api
            .client
            .put(api.url(&format!("/api/sessions/{remote_id}/parts/{}", session.next_part_number)))
            .bearer_auth(token)
            .header("content-type", "application/octet-stream")
            .body(bytes)
            .send()
            .await
            .context("upload archive part")?;
        if response.status() == StatusCode::CONFLICT {
            let body: serde_json::Value = response.json().await.unwrap_or_default();
            if let Some(next) = body.get("nextPartNumber").and_then(serde_json::Value::as_i64) {
                let next_offset = (next - 1) * PART_SIZE as i64;
                if next >= 1 && next_offset < file_len {
                    sqlite::advance_archive(app, &session.id, next, next_offset)
                        .map_err(|e| anyhow!(e))?;
                    return Ok(());
                }
            }
            return Err(anyhow!(Permanent(format!("upload archive part: server refused ({body})"))));
        }
        if !response.status().is_success() {
            return Err(http_error("upload archive part", response).await);
        }
        let body: PartResponse = response.json().await.context("decode archive part response")?;
        let next_part = body.next_part_number.unwrap_or(session.next_part_number + 1);
        sqlite::advance_archive(app, &session.id, next_part, offset + PART_SIZE as i64)
            .map_err(|e| anyhow!(e))?;
        return Ok(());
    }

    let bytes = read_range(&session.archive_path, offset, remaining as usize).await?;
    let response = api
        .client
        .post(api.url(&format!("/api/sessions/{remote_id}/finalize")))
        .bearer_auth(token)
        .header("content-type", "audio/mp4")
        .body(bytes)
        .send()
        .await
        .context("finalize archive upload")?;
    if !response.status().is_success() {
        return Err(http_error("finalize archive upload", response).await);
    }
    sqlite::mark_processing(app, &session.id).map_err(|e| anyhow!(e))?;
    Ok(())
}

async fn read_range(path: &Path, offset: i64, length: usize) -> Result<Vec<u8>> {
    let mut file = tokio::fs::File::open(path)
        .await
        .with_context(|| format!("open archive {}", path.display()))?;
    file.seek(std::io::SeekFrom::Start(offset as u64))
        .await
        .context("seek archive")?;
    let mut bytes = vec![0_u8; length];
    file.read_exact(&mut bytes).await.context("read archive range")?;
    Ok(bytes)
}

pub(crate) async fn http_error(operation: &str, response: reqwest::Response) -> anyhow::Error {
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if status == StatusCode::UNAUTHORIZED {
        return anyhow!(Unauthorized(format!("{operation}: {}", sqlite::UNAUTHORIZED_MARKER)));
    }
    let message = format!("{operation}: HTTP {status}: {}", body.chars().take(500).collect::<String>());
    let permanent = status.is_client_error() && !matches!(status.as_u16(), 408 | 425 | 429);
    if permanent { anyhow!(Permanent(message)) } else { anyhow!(message) }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_signed_out_notice_never_covers_a_recording_or_a_result() {
        use crate::hud::{HudState, Phase};
        for (phase, replaces) in [
            (Phase::Idle, true),
            (Phase::Failed, false),
            (Phase::Recording, false),
            (Phase::Transcribing, false),
            (Phase::Done, false),
            (Phase::Saved, false),
        ] {
            let now = HudState { phase: phase.clone(), ..HudState::idle() };
            assert_eq!(super::signed_out_may_replace(&now), replaces, "{phase:?}");
        }
    }

    #[test]
    fn an_edited_transcript_pastes_its_words_without_markdown() {
        let segments = [
            super::ResultSegment { raw_text: None, start_ms: 0, text: "Hi there.".into(), speaker: Some("You".into()) },
            super::ResultSegment { raw_text: None, start_ms: 1_000, text: "How are you?".into(), speaker: Some("You".into()) },
            super::ResultSegment { raw_text: None, start_ms: 3_000, text: "Good, thanks.".into(), speaker: Some("Them".into()) },
        ];
        let markdown = super::render_transcript("Standup", &segments);
        assert_eq!(super::spoken_words(&markdown), "Hi there. How are you? Good, thanks.");
        let unlabelled = "# Note\n\n## Transcript\n\n[00:00:05] Just me talking.\n\nAn added line.\n";
        assert_eq!(super::spoken_words(unlabelled), "Just me talking. An added line.");
        let hashes = "# Note\n\n#1 priority is shipping.\n\n#launch day\n";
        assert_eq!(super::spoken_words(hashes), "#1 priority is shipping. #launch day");
    }

    #[test]
    fn the_picked_project_goes_with_the_new_cloud_session() {
        let mut session = super::sqlite::PendingSession {
            id: "local".into(),
            remote_meeting_id: None,
            archive_path: std::path::PathBuf::from("/tmp/a.m4a"),
            title: "Memo".into(),
            context_blurb: None,
            source: "mic".into(),
            started_at: 1_700_000_000_000,
            project_id: Some("proj_1".into()),
            status: "recording".into(),
            next_part_number: 1,
            next_archive_offset: 0,
            ended_at: None,
            archive_missing: false,
            discarded: false,
        };
        assert_eq!(
            super::session_body(&session),
            serde_json::json!({ "clientSessionId": "local", "title": "Memo", "contextBlurb": "", "startedAt": 1_700_000_000_000_i64, "projectId": "proj_1" })
        );
        session.project_id = None;
        assert!(super::session_body(&session).get("projectId").is_none());
        session.source = "mixed".into();
        assert_eq!(super::session_body(&session)["kind"], "meeting");
    }

    #[test]
    fn results_are_polled_fast_right_after_stop_then_slowly() {
        let now = 1_000_000;
        assert_eq!(super::poll_interval_ms("processing", Some(now - 5_000), now), super::FAST_POLL_INTERVAL_MS);
        assert_eq!(super::poll_interval_ms("processing", Some(now - 61_000), now), super::POLL_INTERVAL_MS);
        // A meeting still recording only has live results to show: no rush.
        assert_eq!(super::poll_interval_ms("recording", Some(now), now), super::POLL_INTERVAL_MS);
        assert_eq!(super::poll_interval_ms("processing", None, now), super::POLL_INTERVAL_MS);
    }

    #[test]
    fn a_result_without_transcript_ready_is_not_final() {
        let old: super::ResultResponse = serde_json::from_str(
            r#"{"status":"processing","title":"T","transcript":[],"summary":null,"summaryOverrideMd":null,"transcriptOverrideMd":null}"#,
        )
        .unwrap();
        assert!(!old.transcript_ready);
        let ready: super::ResultResponse = serde_json::from_str(
            r#"{"status":"processing","title":"T","transcript":[],"summary":null,"summaryOverrideMd":null,"transcriptOverrideMd":null,"transcriptReady":true}"#,
        )
        .unwrap();
        assert!(ready.transcript_ready);
    }

    #[test]
    fn a_long_lived_client_follows_the_credentials_server() {
        let mut slot = None;
        let first = Api::ensure(&mut slot, "https://old.example").unwrap().base.clone();
        assert_eq!(first, "https://old.example");
        // Same base: kept. New base (re-paired elsewhere): rebuilt, never reused.
        assert_eq!(Api::ensure(&mut slot, "https://old.example").unwrap().base, "https://old.example");
        assert_eq!(Api::ensure(&mut slot, "https://new.example").unwrap().base, "https://new.example");
    }

    use super::*;

    fn line(start_ms: i64, speaker: Option<&str>, text: &str) -> ResultSegment {
        ResultSegment { raw_text: None, start_ms, text: text.to_string(), speaker: speaker.map(str::to_string) }
    }

    #[test]
    fn transcript_groups_turns_by_speaker() {
        let rendered = render_transcript(
            "Sync",
            &[
                line(1_000, Some("You"), "Morning."),
                line(3_000, Some("You"), "I can present first."),
                line(65_000, Some("Them"), "Go ahead."),
            ],
        );
        assert_eq!(
            rendered,
            "# Sync\n\n## Transcript\n\n**[00:00:01] You:** Morning. I can present first.\n\n**[00:01:05] Them:** Go ahead.\n\n"
        );
    }

    #[test]
    fn a_nudge_starts_a_pass_only_after_the_gap_and_never_after_a_failure() {
        let now = Instant::now();
        let recent = now.checked_sub(Duration::from_secs(1)).unwrap();
        let old = now.checked_sub(super::CAPTURE_NUDGE_GAP + Duration::from_secs(1)).unwrap();
        assert!(super::nudge_due(true, false, false, None, now));
        assert!(super::nudge_due(true, false, false, Some(old), now));
        assert!(super::nudge_due(true, false, false, Some(now.checked_sub(super::CAPTURE_NUDGE_GAP).unwrap()), now));
        assert!(!super::nudge_due(true, false, false, Some(recent), now));
        assert!(!super::nudge_due(false, false, false, Some(old), now));
        assert!(!super::nudge_due(true, false, true, Some(old), now));
        assert!(!super::nudge_due(true, false, true, None, now));
    }

    #[test]
    fn an_urgent_nudge_waits_only_the_short_gap() {
        let now = Instant::now();
        let recent = now.checked_sub(Duration::from_secs(1)).unwrap();
        assert!(super::nudge_due(true, true, false, Some(recent), now));
        assert!(super::nudge_due(true, true, false, None, now));
        assert!(!super::nudge_due(true, true, false, Some(now), now));
        assert!(!super::nudge_due(true, true, true, Some(recent), now));
        assert!(!super::nudge_due(false, true, false, Some(recent), now));
    }

    #[test]
    fn the_loop_hurries_only_while_an_urgent_pass_waits_out_its_gap() {
        let now = Instant::now();
        let long_ago = now.checked_sub(Duration::from_secs(60)).unwrap();
        assert!(super::urgent_gap_running(true, false, false, Some(now), now));
        // Held back by something else (the server's 429 pause): no hurry.
        assert!(!super::urgent_gap_running(true, false, false, Some(long_ago), now));
        assert!(!super::urgent_gap_running(true, false, false, None, now));
        assert!(!super::urgent_gap_running(true, true, false, Some(now), now));
        assert!(!super::urgent_gap_running(true, false, true, Some(now), now));
        assert!(!super::urgent_gap_running(false, false, false, Some(now), now));
    }

    #[tokio::test]
    async fn wake_ends_an_idle_pause_early() {
        let started = std::time::Instant::now();
        let waiter = tokio::spawn(idle(Duration::from_secs(30)));
        tokio::time::sleep(Duration::from_millis(20)).await;
        wake();
        tokio::time::timeout(Duration::from_secs(2), waiter).await.unwrap().unwrap();
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    mod state_machine {
        use super::super::*;
        use std::path::PathBuf;
        use tauri::test::MockRuntime;
        use wiremock::matchers::{body_bytes, method, path, query_param};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        const TOKEN: &str = "device-token";

        struct Harness {
            root: PathBuf,
            app: tauri::App<MockRuntime>,
            server: MockServer,
            api: Api,
        }

        impl Harness {
            async fn new() -> Self {
                let root = std::env::temp_dir().join(format!("eavesy-sync-{}", uuid::Uuid::new_v4()));
                std::fs::create_dir_all(&root).unwrap();
                let mut context = tauri::test::mock_context(tauri::test::noop_assets());
                context.config_mut().identifier = root.to_string_lossy().into_owned();
                let app = tauri::test::mock_builder().build(context).unwrap();
                sqlite::initialize(app.handle()).unwrap();
                let server = MockServer::start().await;
                let api = Api::new(server.uri()).unwrap();
                Self { root, app, server, api }
            }

            fn handle(&self) -> &AppHandle<MockRuntime> {
                self.app.handle()
            }

            /// A capture already attached to cloud meeting `remote-<id>`, with
            /// `segments` queued segments.
            fn session(&self, id: &str, status: &str, segments: i64) -> PathBuf {
                let folder = self.root.join(id);
                std::fs::create_dir_all(&folder).unwrap();
                let archive = folder.join("audio.m4a");
                sqlite::begin_recording(self.handle(), id, &archive, &folder, "mic", "Memo", None, 1).unwrap();
                sqlite::attach_remote(self.handle(), id, &format!("remote-{id}")).unwrap();
                for index in 0..segments {
                    let file = folder.join(format!("segment-{index}.m4a"));
                    std::fs::write(&file, b"segment").unwrap();
                    let manifest: sqlite::SegmentManifest = serde_json::from_value(serde_json::json!({
                        "path": file, "index": index, "startMs": index * 1_000, "durationMs": 1_000, "bytes": 7,
                    }))
                    .unwrap();
                    sqlite::record_segment(self.handle(), id, &manifest).unwrap();
                }
                if status != "recording" {
                    std::fs::write(&archive, crate::recovery::playable_m4a()).unwrap();
                    sqlite::finish_recording(self.handle(), id, &archive, segments * 1_000, 96).unwrap();
                }
                archive
            }

            fn row(&self, sql: &str, id: &str) -> (String, i64) {
                sqlite::with_conn(self.handle(), |conn| {
                    conn.query_row(sql, [id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap()
                })
            }

            fn session_state(&self, id: &str) -> (String, i64) {
                self.row("SELECT status, archive_missing FROM recording_sessions WHERE id=?1", id)
            }

            fn session_exists(&self, id: &str) -> bool {
                sqlite::with_conn(self.handle(), |conn| {
                    conn.query_row("SELECT count(*) FROM recording_sessions WHERE id=?1", [id], |row| row.get::<_, i64>(0))
                        .unwrap()
                        > 0
                })
            }

            fn segment_state(&self, id: &str) -> (String, i64) {
                self.row(
                    "SELECT status || ':' || gave_up, attempts FROM recording_segments WHERE session_id=?1 AND idx=0",
                    id,
                )
            }

            async fn pass(&self) -> Pass {
                pass(self.handle(), &self.api, TOKEN).await
            }

            fn queue_edit(&self, id: &str) {
                sqlite::with_conn(self.handle(), |conn| sqlite::enqueue_file_edit_in(conn, id, "notes", "Edited", "hash"))
                    .unwrap();
            }

            fn edit_row(&self, id: &str) -> (i64, i64) {
                sqlite::with_conn(self.handle(), |conn| {
                    conn.query_row(
                        "SELECT attempts, abandoned FROM pending_operations WHERE id=?1",
                        [format!("file-edit:{id}:notes")],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .unwrap()
                })
            }
        }

        impl Drop for Harness {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.root);
            }
        }

        fn result_body(status: &str) -> serde_json::Value {
            serde_json::json!({ "status": status, "title": "Memo", "transcript": [] })
        }

        #[tokio::test]
        async fn a_cancelled_recording_deletes_its_cloud_meeting_then_its_row() {
            let harness = Harness::new().await;
            harness.session("meeting", "recording", 1);
            sqlite::discard_recording(harness.handle(), "meeting").unwrap();
            Mock::given(method("DELETE"))
                .and(path("/api/sessions/remote-meeting"))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "ok": true })))
                .expect(1)
                .mount(&harness.server)
                .await;

            assert_eq!(harness.pass().await, Pass::Busy);
            assert!(!harness.session_exists("meeting"));
            assert_eq!(harness.pass().await, Pass::Idle);
        }

        #[tokio::test]
        async fn a_segment_queued_after_the_cancel_is_never_uploaded() {
            let harness = Harness::new().await;
            harness.session("meeting", "recording", 0);
            sqlite::discard_recording(harness.handle(), "meeting").unwrap();
            // As the engine dies: a late segment, and a second discard that didn't happen.
            let file = harness.root.join("meeting").join("late.m4a");
            std::fs::write(&file, b"segment").unwrap();
            let manifest: sqlite::SegmentManifest = serde_json::from_value(serde_json::json!({
                "path": file, "index": 0, "startMs": 0, "durationMs": 1_000, "bytes": 7,
            }))
            .unwrap();
            sqlite::record_segment(harness.handle(), "meeting", &manifest).unwrap();
            Mock::given(method("PUT")).respond_with(ResponseTemplate::new(202)).expect(0).mount(&harness.server).await;
            Mock::given(method("DELETE"))
                .and(path("/api/sessions/remote-meeting"))
                .respond_with(ResponseTemplate::new(200))
                .expect(1)
                .mount(&harness.server)
                .await;

            assert_eq!(harness.pass().await, Pass::Busy);
            assert!(!harness.session_exists("meeting"));
            let segments: i64 = sqlite::with_conn(harness.handle(), |conn| {
                conn.query_row("SELECT count(*) FROM recording_segments WHERE session_id='meeting'", [], |row| row.get(0))
                    .unwrap()
            });
            assert_eq!(segments, 0);
            assert_eq!(harness.pass().await, Pass::Idle);
        }

        #[tokio::test]
        async fn a_cancelled_recording_the_cloud_already_lost_is_forgotten() {
            let harness = Harness::new().await;
            harness.session("meeting", "recording", 0);
            sqlite::discard_recording(harness.handle(), "meeting").unwrap();
            Mock::given(method("DELETE"))
                .respond_with(ResponseTemplate::new(404))
                .expect(1)
                .mount(&harness.server)
                .await;

            assert_eq!(harness.pass().await, Pass::Busy);
            assert!(!harness.session_exists("meeting"));
        }

        #[tokio::test]
        async fn a_cancelled_recording_never_sent_is_forgotten_without_asking() {
            let harness = Harness::new().await;
            let folder = harness.root.join("new");
            std::fs::create_dir_all(&folder).unwrap();
            sqlite::begin_recording(harness.handle(), "new", &folder.join("audio.m4a"), &folder, "mic", "Memo", None, 1).unwrap();
            sqlite::discard_recording(harness.handle(), "new").unwrap();
            Mock::given(wiremock::matchers::any())
                .respond_with(ResponseTemplate::new(500))
                .expect(0)
                .mount(&harness.server)
                .await;

            assert_eq!(harness.pass().await, Pass::Busy);
            assert!(!harness.session_exists("new"));
        }

        #[tokio::test]
        async fn a_cancelled_recording_keeps_its_row_until_the_delete_goes_through() {
            let harness = Harness::new().await;
            harness.session("down", "recording", 0);
            harness.session("refused", "recording", 0);
            sqlite::discard_recording(harness.handle(), "down").unwrap();
            sqlite::discard_recording(harness.handle(), "refused").unwrap();
            Mock::given(method("DELETE"))
                .and(path("/api/sessions/remote-down"))
                .respond_with(ResponseTemplate::new(503))
                .mount(&harness.server)
                .await;
            Mock::given(method("DELETE"))
                .and(path("/api/sessions/remote-refused"))
                .respond_with(ResponseTemplate::new(403))
                .mount(&harness.server)
                .await;

            assert_eq!(harness.pass().await, Pass::Busy);
            assert_eq!(harness.pass().await, Pass::Busy);
            assert_eq!(harness.pass().await, Pass::Idle);
            // Both still shield their meeting from being pulled back.
            assert!(harness.session_exists("down") && harness.session_exists("refused"));
            let refused_at: i64 = sqlite::with_conn(harness.handle(), |conn| {
                conn.query_row("SELECT next_attempt_at FROM recording_sessions WHERE id='refused'", [], |row| row.get(0))
                    .unwrap()
            });
            assert!(refused_at > chrono::Utc::now().timestamp_millis() + 60 * 60 * 1_000);
        }

        #[tokio::test]
        async fn a_401_pauses_sync_without_spending_segment_attempts() {
            let harness = Harness::new().await;
            harness.session("meeting", "recording", 1);
            Mock::given(method("PUT"))
                .respond_with(ResponseTemplate::new(401))
                .mount(&harness.server)
                .await;

            for _ in 0..3 {
                assert_eq!(harness.pass().await, Pass::SignedOut);
            }

            assert_eq!(harness.segment_state("meeting"), ("pending:0".to_string(), 0));
            assert_eq!(harness.session_state("meeting").0, "recording");
        }

        #[tokio::test]
        async fn a_401_creating_the_cloud_session_does_not_fail_the_recording() {
            let harness = Harness::new().await;
            let folder = harness.root.join("new");
            std::fs::create_dir_all(&folder).unwrap();
            sqlite::begin_recording(harness.handle(), "new", &folder.join("audio.m4a"), &folder, "mic", "Memo", None, 1).unwrap();
            Mock::given(method("POST"))
                .and(path("/api/sessions"))
                .respond_with(ResponseTemplate::new(401))
                .mount(&harness.server)
                .await;

            assert_eq!(harness.pass().await, Pass::SignedOut);
            assert_eq!(harness.session_state("new").0, "recording");
        }

        #[tokio::test]
        async fn other_client_errors_still_give_up_on_a_segment() {
            let harness = Harness::new().await;
            harness.session("meeting", "recording", 1);
            Mock::given(method("PUT"))
                .respond_with(ResponseTemplate::new(413))
                .mount(&harness.server)
                .await;

            assert_eq!(harness.pass().await, Pass::Busy);
            assert_eq!(harness.segment_state("meeting"), ("failed:1".to_string(), 1));
        }

        #[tokio::test]
        async fn a_meetings_pictures_upload_once_each_after_its_audio_with_their_offsets() {
            use wiremock::matchers::header;
            let harness = Harness::new().await;
            let archive = harness.session("meeting", "recording", 1);
            let folder = archive.parent().unwrap();
            std::fs::create_dir_all(folder.join("snapshots")).unwrap();
            std::fs::create_dir_all(folder.join("screenshots")).unwrap();
            std::fs::write(folder.join("snapshots/snapshot-000005000.jpg"), b"jpeg").unwrap();
            std::fs::write(folder.join("screenshots/screenshot-000001000.png"), b"png").unwrap();
            Mock::given(method("PUT"))
                .and(path("/api/sessions/remote-meeting/segments/0"))
                .respond_with(ResponseTemplate::new(202))
                .expect(1)
                .mount(&harness.server)
                .await;
            Mock::given(method("PUT"))
                .and(path("/api/sessions/remote-meeting/attachments/screenshot-000001000"))
                .and(header("x-attachment-kind", "screenshot"))
                .and(header("x-attachment-offset-ms", "1000"))
                .and(header("content-type", "image/png"))
                .and(body_bytes(b"png".to_vec()))
                .respond_with(ResponseTemplate::new(200))
                .expect(1)
                .mount(&harness.server)
                .await;
            // The server will never take this one: it is given up on, not retried.
            Mock::given(method("PUT"))
                .and(path("/api/sessions/remote-meeting/attachments/snapshot-000005000"))
                .and(header("x-attachment-kind", "snapshot"))
                .and(header("x-attachment-offset-ms", "5000"))
                .respond_with(ResponseTemplate::new(415))
                .expect(1)
                .mount(&harness.server)
                .await;
            Mock::given(method("GET"))
                .and(path("/api/sessions/remote-meeting/result"))
                .respond_with(ResponseTemplate::new(200).set_body_json(result_body("recording")))
                .mount(&harness.server)
                .await;

            assert_eq!(harness.pass().await, Pass::Busy, "the transcript's audio first");
            assert_eq!(harness.segment_state("meeting").0, "uploaded:0");
            assert_eq!(harness.pass().await, Pass::Busy, "then the screenshot, taken first");
            assert_eq!(harness.pass().await, Pass::Busy, "then the snapshot");
            // Nothing left to send: the recording waits on its result.
            assert_eq!(harness.pass().await, Pass::Busy);
            let gave_up = sqlite::with_conn(harness.handle(), |conn| {
                conn.query_row(
                    "SELECT group_concat(name || ':' || gave_up) FROM (SELECT * FROM recording_attachments WHERE session_id='meeting' ORDER BY name)",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap()
            });
            assert_eq!(gave_up, "screenshot-000001000:0,snapshot-000005000:1");
        }

        #[tokio::test]
        async fn a_capture_without_its_archive_is_finished_from_segments() {
            let harness = Harness::new().await;
            harness.session("meeting", "recording", 1);
            sqlite::finish_from_segments(harness.handle(), "meeting", 1_000, "stop timed out").unwrap();
            Mock::given(method("PUT"))
                .and(path("/api/sessions/remote-meeting/segments/0"))
                .respond_with(ResponseTemplate::new(202))
                .expect(1)
                .mount(&harness.server)
                .await;
            Mock::given(method("POST"))
                .and(path("/api/sessions/remote-meeting/finalize"))
                .and(query_param("archive", "none"))
                .and(body_bytes(Vec::<u8>::new()))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "ok": true })))
                .expect(1)
                .mount(&harness.server)
                .await;

            assert_eq!(harness.pass().await, Pass::Busy);
            assert_eq!(harness.pass().await, Pass::Busy);

            assert_eq!(harness.session_state("meeting"), ("processing".to_string(), 1));
        }

        #[tokio::test]
        async fn an_older_server_refusing_segments_only_finalize_is_retried_later() {
            let harness = Harness::new().await;
            harness.session("meeting", "recording", 1);
            sqlite::finish_from_segments(harness.handle(), "meeting", 1_000, "stop timed out").unwrap();
            sqlite::with_conn(harness.handle(), |conn| {
                conn.execute("UPDATE recording_segments SET status='uploaded'", []).unwrap();
            });
            Mock::given(method("POST"))
                .and(path("/api/sessions/remote-meeting/finalize"))
                .respond_with(ResponseTemplate::new(400).set_body_json(serde_json::json!({ "error": "invalid_final_part" })))
                .expect(1)
                .mount(&harness.server)
                .await;

            assert_eq!(harness.pass().await, Pass::Busy);

            assert_eq!(harness.session_state("meeting"), ("uploading".to_string(), 1));
            let next_attempt_at: i64 = sqlite::with_conn(harness.handle(), |conn| {
                conn.query_row("SELECT next_attempt_at FROM recording_sessions WHERE id='meeting'", [], |row| row.get(0))
                    .unwrap()
            });
            assert!(next_attempt_at > chrono::Utc::now().timestamp_millis() + 5 * 60 * 1_000);
            assert_eq!(harness.pass().await, Pass::Idle);
        }

        #[tokio::test]
        async fn an_archive_deleted_before_upload_falls_back_to_segments() {
            let harness = Harness::new().await;
            let archive = harness.session("meeting", "uploading", 1);
            sqlite::with_conn(harness.handle(), |conn| {
                conn.execute("UPDATE recording_segments SET status='uploaded'", []).unwrap();
            });
            std::fs::remove_file(archive).unwrap();
            Mock::given(method("POST"))
                .and(path("/api/sessions/remote-meeting/finalize"))
                .and(query_param("archive", "none"))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "ok": true })))
                .expect(1)
                .mount(&harness.server)
                .await;

            assert_eq!(harness.pass().await, Pass::Busy);
            assert_eq!(harness.session_state("meeting"), ("processing".to_string(), 1));
        }

        #[tokio::test]
        async fn a_lost_archive_with_nothing_uploaded_fails_visibly() {
            let harness = Harness::new().await;
            harness.session("meeting", "recording", 1);
            sqlite::finish_from_segments(harness.handle(), "meeting", 1_000, "stop timed out").unwrap();
            sqlite::with_conn(harness.handle(), |conn| {
                conn.execute("UPDATE recording_segments SET status='failed', gave_up=1", []).unwrap();
            });

            assert_eq!(harness.pass().await, Pass::Busy);

            let error: String = sqlite::with_conn(harness.handle(), |conn| {
                conn.query_row("SELECT last_error FROM recording_sessions WHERE id='meeting'", [], |row| row.get(0))
                    .unwrap()
            });
            assert_eq!(harness.session_state("meeting").0, "failed");
            assert!(error.contains("no part of the recording reached the cloud"), "{error}");
        }

        #[tokio::test]
        async fn a_finished_session_uploads_its_archive_then_polls_to_complete() {
            let harness = Harness::new().await;
            harness.session("meeting", "uploading", 0);
            Mock::given(method("POST"))
                .and(path("/api/sessions/remote-meeting/finalize"))
                .and(body_bytes(crate::recovery::playable_m4a()))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "ok": true })))
                .expect(1)
                .mount(&harness.server)
                .await;
            Mock::given(method("GET"))
                .and(path("/api/sessions/remote-meeting/result"))
                .respond_with(ResponseTemplate::new(200).set_body_json(result_body("complete")))
                .mount(&harness.server)
                .await;

            assert_eq!(harness.pass().await, Pass::Busy);
            assert_eq!(harness.session_state("meeting").0, "processing");
            assert_eq!(harness.pass().await, Pass::Busy);
            assert_eq!(harness.session_state("meeting").0, "complete");
            assert_eq!(harness.pass().await, Pass::Idle);
        }

        #[tokio::test]
        async fn files_that_failed_to_write_are_written_when_the_session_completes() {
            let harness = Harness::new().await;
            harness.session("meeting", "uploading", 0);
            sqlite::mark_processing(harness.handle(), "meeting").unwrap();
            let folder = harness.root.join("meeting");
            crate::store::append(harness.handle(), crate::store::StoredRecording {
                id: "meeting".into(),
                title: "Memo".into(),
                started_at_ms: 1,
                duration_sec: 0,
                source: "mic".into(),
                status: "processing".into(),
                summary: None,
                transcript: None,
                notes: None,
                has_audio: true,
                has_video: false,
                folder_path: Some(folder.to_string_lossy().into_owned()),
            })
            .unwrap();
            Mock::given(method("GET"))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                    "status": "complete", "title": "Memo",
                    "transcript": [{ "startMs": 0, "text": "Hello." }],
                })))
                .mount(&harness.server)
                .await;
            let set_mode = |mode: u32| {
                let mut permissions = std::fs::metadata(&folder).unwrap().permissions();
                std::os::unix::fs::PermissionsExt::set_mode(&mut permissions, mode);
                std::fs::set_permissions(&folder, permissions).unwrap();
            };

            // The completing poll updates the registry, then cannot write the folder.
            set_mode(0o500);
            assert_eq!(harness.pass().await, Pass::Busy);
            set_mode(0o700);
            assert_eq!(harness.session_state("meeting").0, "processing", "not complete until written");
            assert!(!folder.join("transcript.md").exists());

            // The same result again: unchanged in the registry, but still written.
            sqlite::with_conn(harness.handle(), |conn| {
                conn.execute("UPDATE recording_sessions SET next_attempt_at=0", []).unwrap();
            });
            assert_eq!(harness.pass().await, Pass::Busy);

            assert_eq!(harness.session_state("meeting").0, "complete");
            let transcript = std::fs::read_to_string(folder.join("transcript.md")).unwrap();
            assert!(transcript.contains("Hello."), "{transcript}");
        }

        #[tokio::test]
        async fn an_edit_with_no_cloud_copy_is_given_up_without_holding_up_the_next() {
            let harness = Harness::new().await;
            // A screen recording: never an upload session, never pulled.
            harness.queue_edit("screen");
            std::thread::sleep(Duration::from_millis(2));
            harness.session("meeting", "uploading", 0);
            sqlite::mark_complete(harness.handle(), "meeting").unwrap();
            harness.queue_edit("meeting");
            Mock::given(method("PATCH"))
                .and(path("/api/sessions/remote-meeting/files"))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
                .expect(1)
                .mount(&harness.server)
                .await;

            assert_eq!(harness.pass().await, Pass::Busy);
            assert_eq!(harness.edit_row("screen"), (0, 1));
            assert_eq!(harness.pass().await, Pass::Busy);
            assert!(sqlite::next_file_edit(harness.handle()).unwrap().is_none());
        }

        #[tokio::test]
        async fn an_edit_the_cloud_refuses_is_given_up_and_a_401_is_not_counted() {
            let harness = Harness::new().await;
            harness.session("gone", "uploading", 0);
            sqlite::mark_complete(harness.handle(), "gone").unwrap();
            harness.queue_edit("gone");
            Mock::given(method("PATCH"))
                .respond_with(ResponseTemplate::new(401))
                .up_to_n_times(1)
                .mount(&harness.server)
                .await;
            Mock::given(method("PATCH"))
                .respond_with(ResponseTemplate::new(404).set_body_json(serde_json::json!({ "error": "not_found" })))
                .mount(&harness.server)
                .await;

            assert_eq!(harness.pass().await, Pass::SignedOut);
            assert_eq!(harness.edit_row("gone"), (0, 0), "signed out: nothing counted");
            assert_eq!(harness.pass().await, Pass::Busy);
            assert_eq!(harness.edit_row("gone"), (0, 1), "the meeting was deleted on the web");
            assert!(sqlite::next_file_edit(harness.handle()).unwrap().is_none());
        }

        #[tokio::test]
        async fn a_failing_edit_waits_before_it_is_sent_again() {
            let harness = Harness::new().await;
            harness.session("meeting", "uploading", 0);
            sqlite::mark_complete(harness.handle(), "meeting").unwrap();
            harness.queue_edit("meeting");
            Mock::given(method("PATCH"))
                .respond_with(ResponseTemplate::new(503))
                .expect(1)
                .mount(&harness.server)
                .await;

            harness.pass().await;
            assert_eq!(harness.edit_row("meeting"), (1, 0));
            assert!(sqlite::next_file_edit(harness.handle()).unwrap().is_none(), "backing off");
        }

        #[tokio::test]
        async fn a_server_error_defers_the_session_and_keeps_the_segment() {
            let harness = Harness::new().await;
            harness.session("meeting", "recording", 1);
            Mock::given(method("PUT"))
                .respond_with(ResponseTemplate::new(503))
                .mount(&harness.server)
                .await;

            assert_eq!(harness.pass().await, Pass::Busy);
            assert_eq!(harness.segment_state("meeting"), ("failed:0".to_string(), 1));
            // Deferred: nothing else is due until the backoff passes.
            assert_eq!(harness.pass().await, Pass::Idle);
        }
    }

    fn hud(phase: crate::hud::Phase, session_id: Option<&str>) -> crate::hud::HudState {
        crate::hud::HudState {
            phase,
            session_id: session_id.map(str::to_string),
            mode: None,
            started_at_ms: None,
            message: None,
            notice: None,
        }
    }

    #[test]
    fn a_final_transcript_only_finishes_a_pill_still_writing_it_down() {
        use crate::hud::Phase;
        // Put away (Idle), saved, failed, done, or another recording: left alone.
        for phase in [Phase::Idle, Phase::Saved, Phase::Failed, Phase::Done, Phase::Recording] {
            assert!(finished_hud(&hud(phase, Some("s")), "s", true, "Hello").is_none());
        }
        assert!(finished_hud(&hud(Phase::Transcribing, Some("other")), "s", true, "Hello").is_none());

        let pasted = finished_hud(&hud(Phase::Transcribing, Some("s")), "s", true, " Hello ").unwrap();
        assert!(pasted.phase == Phase::Done);
        assert_eq!(pasted.mode.as_deref(), Some("audio"));
        assert_eq!(pasted.message.as_deref(), Some("Hello"));
        assert!(pasted.notice.is_none());

        // Nothing was going to paste it: it says it is saved, never "Pasted".
        let saved = finished_hud(&hud(Phase::Transcribing, Some("s")), "s", false, "Hello").unwrap();
        assert!(saved.phase == Phase::Saved);
        assert_eq!(saved.mode.as_deref(), Some("audio"));
        assert_eq!(saved.notice.as_deref(), Some(SAVED_NOT_PASTED));
    }

    #[test]
    fn a_stopped_loop_restarts_sooner_then_later() {
        assert_eq!(restart_pause(0), Duration::from_secs(5));
        assert_eq!(restart_pause(1), Duration::from_secs(10));
        assert_eq!(restart_pause(20), Duration::from_secs(300));
        assert_eq!(panic_message(Box::new("boom")), "panicked: boom");
    }

    #[test]
    fn transcript_without_speakers_keeps_timestamps() {
        let rendered = render_transcript("Memo", &[line(0, None, "Buy milk.")]);
        assert_eq!(rendered, "# Memo\n\n## Transcript\n\n[00:00:00] Buy milk.\n\n");
    }
}
