//! Screenshots, pasted images and notes, shared between the user's Macs.
//!
//! Meetings travel through `/api/sessions` (see `sync` and `cloud_pull`), but
//! these never did: a screenshot taken or a note written on one Mac stayed in
//! that Mac's history. This uploads this Mac's images and notes to
//! `/api/devices/captures` and brings the ones from the user's other devices
//! into the history here, filed under the id the original Mac gave them so
//! they are never doubled.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::Digest;
use tauri::{AppHandle, Emitter, Runtime};

use crate::store::StoredRecording;
use crate::sync::sync_state::{deep_walk_due, ListWalk, RetryGate, StateFile, DAY_MS};
use crate::sync::Api;
use crate::{fs_writer, store};

/// Captures one pass uploads or downloads, so a long history moves over a few
/// passes instead of holding up meeting uploads.
const PER_PASS: usize = 10;
/// Captures asked for per page of the cloud list, and how many pages one pull reads.
const PAGE: usize = 50;
const MAX_PAGES: usize = 20;
/// History rows looked at per pass for captures added since the last pass.
const HISTORY_PAGE: usize = 500;
/// The server's limits.
const MAX_IMAGE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_NOTE_BYTES: u64 = 1024 * 1024;
const NOTE_TYPE: &str = "text/markdown";
/// What one pass uploads before it leaves the rest to the next pass. The
/// first capture of a pass always goes, whatever its size.
const PASS_BYTES: u64 = 64 * 1024 * 1024;
const PASS_TIME: Duration = Duration::from_secs(120);
/// How long a capture that could not be downloaded is left alone, and how
/// long an upload that was started is left alone if its outcome was lost.
const FAILED_RETRY: Duration = Duration::from_secs(60 * 60);
/// An upload that keeps failing is tried this many times, a minute after the
/// first failure and twice as long after each one (at most a day), then given up on.
const UPLOAD_MAX_ATTEMPTS: u32 = 10;
/// How long uploads pause after a 429 that gave no usable Retry-After.
const RATE_PAUSE_MS: i64 = 60 * 60 * 1_000;
/// A device the server will not take captures from (403) asks again when its
/// credential changes, or after this long.
const REFUSED_RECHECK_MS: i64 = DAY_MS;
/// Notes changed on other devices asked for per check.
const CHANGES_PAGE: usize = 50;
/// On the first check for edits made elsewhere, only notes changed this recently are looked at.
const FIRST_CHANGES_WINDOW_MS: i64 = 3 * DAY_MS;

static STATE: StateFile = StateFile::new("capture_sync.json");
static FAILED: RetryGate = RetryGate::new(FAILED_RETRY);
/// Set when the launcher opened: the next pass runs soon instead of after the
/// usual pause between passes.
static NUDGED: AtomicBool = AtomicBool::new(false);
/// Set when a capture was just saved or edited here, or the server said one
/// was on another device: the next pass runs now.
static URGENT: AtomicBool = AtomicBool::new(false);

/// Asks for a pass soon: opening the launcher brings in what the user's other
/// Macs saved, in case the live connection (`live`) missed it.
pub fn nudge() {
    NUDGED.store(true, Ordering::SeqCst);
    crate::sync::wake();
}

/// Asks for a pass now: a note or image saved on this Mac goes up at once, and
/// one the server says was saved elsewhere comes down at once.
pub fn nudge_now() {
    URGENT.store(true, Ordering::SeqCst);
    nudge();
}

/// Whether a pass was asked for since the last one started.
pub(crate) fn nudged() -> bool {
    NUDGED.load(Ordering::SeqCst)
}

/// Whether that pass was asked for with `nudge_now`.
pub(crate) fn urgent() -> bool {
    URGENT.load(Ordering::SeqCst)
}

/// Whether the server asked this Mac to slow down (429) and that pause still runs.
pub(crate) fn paused<R: Runtime>(app: &AppHandle<R>) -> bool {
    load_state(app).is_ok_and(|state| state.paused_until.is_some_and(|until| now_ms() < until))
}

/// Clears the request, as a pass is starting.
pub(crate) fn take_nudge() {
    URGENT.store(false, Ordering::SeqCst);
    NUDGED.store(false, Ordering::SeqCst);
}

#[derive(Default, Serialize, Deserialize)]
struct SyncState {
    /// This Mac's captures the server has.
    #[serde(default)]
    uploaded: BTreeSet<String>,
    /// This Mac's captures the server will never take (unsupported format, too large).
    #[serde(default)]
    unsendable: BTreeSet<String>,
    /// Captures brought in from other devices, by local id.
    #[serde(default)]
    pulled: BTreeSet<String>,
    /// Pulled captures the user deleted on this Mac: never brought back.
    #[serde(default)]
    dismissed: BTreeSet<String>,
    /// The device each pulled capture came from.
    #[serde(default)]
    origins: BTreeMap<String, String>,
    /// The agent that wrote each pulled note, by the name of its connection.
    #[serde(default)]
    saved_by: BTreeMap<String, String>,
    /// When each note last changed in the cloud, so the library can say an old note is in use.
    #[serde(default)]
    note_updates: BTreeMap<String, i64>,
    /// Where the last pull stopped reading the cloud list.
    #[serde(default)]
    scan_offset: usize,
    /// When a pull last read the cloud list to its end.
    #[serde(default)]
    walked_at: Option<i64>,
    /// Every capture at or before this history row has been looked at for upload.
    #[serde(default)]
    upload_mark: i64,
    /// Uploads that failed, and when each is tried again.
    #[serde(default)]
    upload_retry: BTreeMap<String, UploadRetry>,
    /// When the whole history was last checked for captures the mark passed by.
    #[serde(default)]
    swept_at: Option<i64>,
    /// No uploads before this time: the server asked to slow down (429).
    #[serde(default)]
    paused_until: Option<i64>,
    /// The server refused captures from this device (403).
    #[serde(default)]
    refused: Option<Refusal>,
    /// The folder of each capture being pulled, used again if its save was cut short.
    #[serde(default)]
    saving: BTreeMap<String, PathBuf>,
    /// Notes edited on this Mac whose new text may not be on the server yet.
    #[serde(default)]
    edited: BTreeSet<String>,
    /// A hash of each shared note's text as last sent or brought in, so an
    /// edit goes up once and one brought in is not sent back. A note missing
    /// here was last synced as its `note.md`.
    #[serde(default)]
    note_hashes: BTreeMap<String, String>,
    /// Edits the server refused for good (no such note, too large, not a note),
    /// by the hash of the refused text: not sent again unless the text changes.
    /// The hash is never recorded as synced, so the edit is never overwritten.
    #[serde(default)]
    unsent_edits: BTreeMap<String, String>,
    /// A note whose edit here met a newer one elsewhere, by the hash of this
    /// Mac's text, once that text is safe in a note of its own: a pass cut short
    /// before the note took the newer text does not copy it twice.
    #[serde(default)]
    conflict_copies: BTreeMap<String, String>,
    /// When every shared note was last checked for an edit not yet sent.
    #[serde(default)]
    edits_swept_at: Option<i64>,
    /// The newest change to a note brought in from the cloud, and its cloud
    /// id for notes changed at the same moment. `None` until the first check.
    #[serde(default)]
    note_changes_since: Option<i64>,
    #[serde(default)]
    note_changes_after: Option<String>,
    /// Notes whose synced mark may be false: builds before the server took
    /// edits to notes made elsewhere recorded a refused edit as synced. Each is
    /// sent once with a base that matches nothing, so the server answers either
    /// `unchanged` or with its own text, and the Mac's text is never overwritten.
    #[serde(default)]
    recheck: BTreeSet<String>,
    /// The one-time pass that fills `recheck` has run.
    #[serde(default)]
    rechecked_refused_edits: bool,
}

#[derive(Clone, Serialize, Deserialize)]
struct UploadRetry {
    at: i64,
    attempts: u32,
}

#[derive(Clone, Serialize, Deserialize)]
struct Refusal {
    /// A hash of the refused credential, never the credential itself.
    credential: String,
    at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudCapture {
    id: String,
    #[serde(default)]
    client_capture_id: Option<String>,
    title: String,
    content_type: String,
    #[serde(default)]
    transcript: Option<String>,
    created_at: i64,
    #[serde(default)]
    device_name: Option<String>,
    /// Set on a note an agent saved: the name of its connection.
    #[serde(default)]
    saved_by: Option<String>,
}

impl CloudCapture {
    /// The id it has in every Mac's history: the one the Mac that took it gave
    /// it, or the cloud id for one from the web.
    fn local_id(&self) -> String {
        local_id(self.client_capture_id.as_deref(), &self.id)
    }
}

fn local_id(client_capture_id: Option<&str>, cloud_id: &str) -> String {
    client_capture_id
        .filter(|id| uuid::Uuid::parse_str(id).is_ok())
        .unwrap_or(cloud_id)
        .to_string()
}

/// A note changed on any of the user's devices, oldest change first.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudNoteChange {
    id: String,
    #[serde(default)]
    client_capture_id: Option<String>,
    /// Missing from a server that has no change feed yet.
    #[serde(default)]
    updated_at: Option<i64>,
}

#[derive(Deserialize)]
struct CloudNoteChanges {
    items: Vec<CloudNoteChange>,
}

#[derive(Deserialize)]
struct CloudCaptures {
    items: Vec<CloudCapture>,
}

fn load_state<R: Runtime>(app: &AppHandle<R>) -> Result<SyncState, String> {
    STATE.load(app)
}

fn update_state<R: Runtime, T>(app: &AppHandle<R>, change: impl FnOnce(&mut SyncState) -> T) -> Result<T, String> {
    STATE.update(app, change)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Identifies a credential in the state file without storing it.
fn fingerprint(token: &str) -> String {
    hex::encode(sha2::Sha256::digest(token.as_bytes()))
}

/// The device each capture brought in from another device came from.
pub fn origins<R: Runtime>(app: &AppHandle<R>) -> BTreeMap<String, String> {
    load_state(app).map(|state| state.origins).unwrap_or_default()
}

/// The agent that wrote each note brought in from the cloud, when one did.
pub fn saved_by<R: Runtime>(app: &AppHandle<R>) -> BTreeMap<String, String> {
    load_state(app).map(|state| state.saved_by).unwrap_or_default()
}

/// When each note last changed in the cloud, by an agent or another device.
pub fn note_updates<R: Runtime>(app: &AppHandle<R>) -> BTreeMap<String, i64> {
    load_state(app).map(|state| state.note_updates).unwrap_or_default()
}

/// Notes whose latest edit here the server refused for good (deleted elsewhere,
/// too large, not a note): the text stays on this Mac only, and the library says so.
pub fn unsent_edits<R: Runtime>(app: &AppHandle<R>) -> BTreeSet<String> {
    load_state(app).map(|state| state.unsent_edits.into_keys().collect()).unwrap_or_else(|error| {
        tracing::warn!("capture sync: could not read which note edits were refused: {error}");
        BTreeSet::new()
    })
}

/// Tells the library to list captures again, so a note's sync mark shows at once.
fn announce<R: Runtime>(app: &AppHandle<R>) {
    if let Err(error) = app.emit("recordings:updated", ()) {
        tracing::warn!("capture sync: could not announce a sync mark change: {error}");
    }
}

/// Called when a note's text was edited on this Mac: the new text goes to the
/// user's other Macs on the next pass, which starts now.
pub fn note_edited<R: Runtime>(app: &AppHandle<R>, id: &str) {
    if let Err(error) = update_state(app, |state| state.edited.insert(id.to_string())) {
        tracing::warn!(%id, "capture sync: could not record a note edit: {error}");
    }
    nudge_now();
}

fn text_hash(text: &str) -> String {
    hex::encode(sha2::Sha256::digest(text.as_bytes()))
}

/// The note as first saved or brought in.
fn note_file_text(recording: &StoredRecording) -> Option<String> {
    let folder = recording.folder_path.as_deref()?;
    let bytes = std::fs::read(Path::new(folder).join("note.md")).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// A note's text as this Mac shows it: its history text, which edits change, else its file.
fn note_text(recording: &StoredRecording) -> Option<String> {
    recording.transcript.clone().filter(|text| !text.trim().is_empty()).or_else(|| note_file_text(recording))
}

/// The hash of the text the server last had from, or gave, this Mac.
fn synced_hash(state: &SyncState, recording: &StoredRecording) -> Option<String> {
    state.note_hashes.get(&recording.id).cloned().or_else(|| note_file_text(recording).map(|text| text_hash(&text)))
}

/// Called before a capture is deleted: a pulled capture stays deleted on this
/// Mac. Returns whether it was a pulled capture, for `undismiss`.
pub fn dismiss<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<bool, String> {
    if !load_state(app)?.pulled.contains(id) {
        return Ok(false);
    }
    update_state(app, |state| {
        state.pulled.remove(id);
        state.origins.remove(id);
        state.saved_by.remove(id);
        state.note_updates.remove(id);
        state.edited.remove(id);
        // unsent_edits is kept: undismiss restores the note, and a deleted note is not listed.
        state.dismissed.insert(id.to_string());
    })?;
    Ok(true)
}

/// Undoes `dismiss` when the delete did not go through.
pub fn undismiss<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<(), String> {
    update_state(app, |state| {
        state.dismissed.remove(id);
        state.pulled.insert(id.to_string());
    })
}

/// One pass each way. Returns how many captures moved, so the loop can come
/// back sooner when more are waiting.
pub(crate) async fn run<R: Runtime>(app: &AppHandle<R>, api: &Api, token: &str, root: &Path) -> Result<usize> {
    let sent = upload(app, api, token).await?;
    let edits_sent = send_edits(app, api, token, root).await?;
    let arrived = pull(app, api, token, root).await?;
    let edits_in = pull_edits(app, api, token).await?;
    Ok(sent + edits_sent + arrived + edits_in)
}

/// A note edited here, to send this pass.
struct EditItem {
    recording: StoredRecording,
    /// Its text now.
    text: String,
    /// The hash of the text the edit started from: what the server last had from, or gave, this Mac.
    base: Option<String>,
}

/// A base no text hashes to: the server then compares the text itself.
const NO_BASE_MATCH: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/// Once, after an upgrade: every note brought in by the server's id whose text
/// is marked synced is checked again, because builds before this one marked an
/// edit the server refused (400) as synced. Runs before the first pull of
/// changes, which would otherwise write the server's text over the lost edit.
fn mark_refused_edits_for_recheck(state: &mut SyncState) {
    if state.rechecked_refused_edits {
        return;
    }
    let suspect: Vec<String> = state
        .pulled
        .iter()
        .filter(|id| id.starts_with("cap_") && state.note_hashes.contains_key(*id))
        .cloned()
        .collect();
    for id in suspect {
        state.edited.insert(id.clone());
        state.recheck.insert(id);
    }
    state.rechecked_refused_edits = true;
}

/// Notes edited here to send this pass.
struct EditPlan {
    items: Vec<EditItem>,
}

/// The edited notes to send this pass, or `None` while the server asked us to
/// wait. Notes with nothing new to send leave the queue. Once per launch and
/// once a day every shared note is checked, for an edit whose mark was lost.
fn plan_edits<R: Runtime>(app: &AppHandle<R>, credential: &str, now: i64) -> Result<Option<EditPlan>, String> {
    let mut state = load_state(app)?;
    if !state.rechecked_refused_edits {
        update_state(app, mark_refused_edits_for_recheck)?;
        state = load_state(app)?;
    }
    if state.paused_until.is_some_and(|until| now < until) {
        return Ok(None);
    }
    if state.refused.as_ref().is_some_and(|refused| refused.credential == credential && now - refused.at < REFUSED_RECHECK_MS) {
        return Ok(None);
    }
    let sweep = deep_walk_due(state.edits_swept_at, now);
    let mut candidates: Vec<&String> = state.edited.iter().collect();
    if sweep {
        candidates.extend(state.uploaded.iter().chain(state.pulled.iter()).filter(|id| !state.edited.contains(*id)));
    }
    let mut items = Vec::new();
    let mut settled = Vec::new();
    let mut complete = true;
    for id in candidates {
        if items.len() >= PER_PASS {
            complete = false;
            break;
        }
        // Not on the server yet: it stays queued until its first upload.
        if !state.uploaded.contains(id) && !state.pulled.contains(id) {
            continue;
        }
        if FAILED.failed_recently(id) {
            continue;
        }
        let Some(recording) = store::get(app, id)?.filter(|recording| recording.source == "note") else {
            settled.push(id.clone());
            continue;
        };
        let text = note_text(&recording).filter(|text| !text.trim().is_empty() && text.len() as u64 <= MAX_NOTE_BYTES);
        let Some(text) = text else {
            settled.push(id.clone());
            continue;
        };
        let hash = text_hash(&text);
        // Its synced mark is not trusted: the server decides whether this text is new.
        if state.recheck.contains(id) {
            items.push(EditItem { recording, text, base: Some(NO_BASE_MATCH.to_string()) });
            continue;
        }
        let base = synced_hash(&state, &recording);
        if base.as_deref() == Some(hash.as_str()) {
            settled.push(id.clone());
            continue;
        }
        // Refused for good: kept here, sent again only once it changes.
        if state.unsent_edits.get(id) == Some(&hash) {
            settled.push(id.clone());
            continue;
        }
        items.push(EditItem { recording, text, base });
    }
    let swept = sweep && complete;
    if !settled.is_empty() || swept {
        update_state(app, |state| {
            for id in &settled {
                state.edited.remove(id);
                state.recheck.remove(id);
            }
            if swept {
                state.edits_swept_at = Some(now);
            }
        })?;
    }
    Ok(Some(EditPlan { items }))
}

/// Sends the new text of notes edited on this Mac. Returns how many went up.
///
/// A note's text is recorded as synced only when the server took it. An edit
/// that started from text the server no longer has (an agent added to the
/// note, or it was edited elsewhere) overwrites nothing: this Mac's text is
/// kept as a note of its own and the note takes the server's text.
async fn send_edits<R: Runtime>(app: &AppHandle<R>, api: &Api, token: &str, root: &Path) -> Result<usize> {
    let now = now_ms();
    let credential = fingerprint(token);
    let plan = {
        let app = app.clone();
        let credential = credential.clone();
        crate::sync::blocking(move || plan_edits(&app, &credential, now)).await?
    };
    let Some(plan) = plan else { return Ok(0) };
    let mut sent = 0;
    for item in plan.items {
        let id = item.recording.id.clone();
        let hash = text_hash(&item.text);
        match put_note(api, token, &id, &item.text, item.base.as_deref()).await {
            // The hash is recorded, not the queue cleared: an edit made since
            // this text was read is then sent next pass.
            Ok(PutOutcome::Taken) => {
                sent += 1;
                let handle = app.clone();
                let was_unsent = crate::sync::blocking(move || {
                    update_state(&handle, |state| {
                        let was_unsent = state.unsent_edits.remove(&id).is_some();
                        state.conflict_copies.remove(&id);
                        state.recheck.remove(&id);
                        state.note_hashes.insert(id, hash);
                        was_unsent
                    })
                })
                .await?;
                // Its "Not synced" mark goes now, not at the next unrelated refresh.
                if was_unsent {
                    announce(app);
                }
            }
            // The server has no such note (deleted elsewhere) or won't take this
            // text: not sent again unless it changes, and never taken as synced,
            // so nothing from elsewhere is written over it.
            Ok(PutOutcome::Refused) => {
                tracing::warn!(%id, "capture sync: the server refused a note edit; it stays on this Mac");
                let handle = app.clone();
                let newly = crate::sync::blocking(move || {
                    update_state(&handle, |state| {
                        state.recheck.remove(&id);
                        // A mark that says this very text is synced is false: dropped, so no change from elsewhere replaces it.
                        if state.note_hashes.get(&id) == Some(&hash) {
                            state.note_hashes.remove(&id);
                        }
                        state.unsent_edits.insert(id, hash).is_none()
                    })
                })
                .await?;
                if newly {
                    announce(app);
                }
            }
            Ok(PutOutcome::Conflict { text, sha256 }) => {
                let (app, root) = (app.clone(), root.to_path_buf());
                let recording = item.recording.clone();
                let mine = item.text.clone();
                let kept = crate::sync::blocking(move || keep_both(&app, &root, &recording, &mine, &hash, &text, &sha256)).await;
                match kept {
                    Ok(()) => sent += 1,
                    Err(error) => {
                        tracing::warn!(%id, "capture sync: could not keep both sides of a note edit: {error}");
                        FAILED.mark(&id);
                    }
                }
            }
            Err(error) if error.downcast_ref::<crate::sync::Unauthorized>().is_some() => return Err(error),
            Err(error) if error.downcast_ref::<RateLimited>().is_some() || error.downcast_ref::<Refused>().is_some() => {
                let pause = error.downcast_ref::<RateLimited>().map(|limited| limited.0);
                let app = app.clone();
                crate::sync::blocking(move || {
                    update_state(&app, |state| match pause {
                        Some(until) => state.paused_until = Some(until),
                        None => state.refused = Some(Refusal { credential, at: now }),
                    })
                })
                .await?;
                return Ok(sent);
            }
            Err(error) => {
                tracing::warn!(%id, "capture sync: could not send a note edit: {error:#}");
                FAILED.mark(&id);
            }
        }
    }
    Ok(sent)
}

/// What the server did with a note edit.
#[derive(Debug, PartialEq)]
enum PutOutcome {
    Taken,
    /// Never will take it: no such note, or not this text.
    Refused,
    /// The note changed since this Mac last had it: its text and hash now.
    Conflict { text: String, sha256: String },
}

#[derive(Deserialize)]
struct ConflictBody {
    text: String,
    sha256: String,
}

/// Replaces the note's text on the server, only if it is still `base`.
async fn put_note(api: &Api, token: &str, id: &str, text: &str, base: Option<&str>) -> Result<PutOutcome> {
    let mut request = api
        .client
        .put(api.url("/api/devices/captures"))
        .bearer_auth(token)
        .timeout(upload_timeout(text.len() as u64))
        .header("content-type", NOTE_TYPE)
        // The Mac's own id for a note it made, the server's for one it brought in.
        .header("x-client-capture-id", id);
    if let Some(base) = base {
        request = request.header("x-base-sha256", base);
    }
    let response = request.body(text.to_string()).send().await.context("send note edit")?;
    let status = response.status();
    if status.is_success() {
        return Ok(PutOutcome::Taken);
    }
    match status.as_u16() {
        400 | 404 | 413 | 415 => Ok(PutOutcome::Refused),
        // With the text that is there now. Without it the note was being edited at
        // that very moment: sent again next pass.
        409 => match response.json::<ConflictBody>().await {
            Ok(now) if text_hash(&now.text) == now.sha256 => Ok(PutOutcome::Conflict { text: now.text, sha256: now.sha256 }),
            _ => Err(anyhow!("the note was being changed elsewhere; trying again later")),
        },
        429 => Err(anyhow!(RateLimited(retry_after(&response, now_ms())))),
        403 => Err(anyhow!(Refused)),
        _ => Err(crate::sync::http_error("send note edit", response).await),
    }
}

/// This Mac's edit met a newer one elsewhere. Neither is written over: this
/// Mac's text becomes a note of its own, sent up like any new note, then the
/// note takes the server's text. Run again after a failure, it copies once.
fn keep_both<R: Runtime>(
    app: &AppHandle<R>,
    root: &Path,
    recording: &StoredRecording,
    mine: &str,
    mine_hash: &str,
    theirs: &str,
    theirs_hash: &str,
) -> Result<(), String> {
    let id = recording.id.as_str();
    // Typed into since the edit was sent: nothing is done now, and the next pass sends the newer text.
    let unchanged = || -> Result<bool, String> {
        let now = store::get(app, id)?.and_then(|recording| note_text(&recording));
        Ok(now.is_some_and(|text| text_hash(&text) == mine_hash))
    };
    if !unchanged()? {
        return Ok(());
    }
    let copied = load_state(app)?.conflict_copies.get(id).is_some_and(|hash| hash == mine_hash);
    // Everything this Mac has is already in the newer text (an agent appended to it): a copy would only hold older text.
    let covered = theirs.contains(mine.trim());
    if !copied && !covered && mine_hash != theirs_hash {
        let title = format!("{} (this Mac's version)", recording.title.trim());
        let copy = write_local_note(app, root, &title, mine)?;
        tracing::info!(%id, %copy, "capture sync: kept this Mac's edit as its own note; the note took the newer text");
        update_state(app, |state| state.conflict_copies.insert(id.to_string(), mine_hash.to_string()))?;
    }
    if !unchanged()? {
        return Ok(());
    }
    take_server_text(app, id, theirs, theirs_hash)?;
    update_state(app, |state| {
        state.conflict_copies.remove(id);
        state.unsent_edits.remove(id);
        state.recheck.remove(id);
    })?;
    if let Err(error) = app.emit("recordings:updated", ()) {
        tracing::warn!("capture sync: could not announce a kept edit: {error}");
    }
    Ok(())
}

/// Puts the server's text into the note here, recorded as synced first so the
/// save's own edit mark finds nothing to send back.
fn take_server_text<R: Runtime>(app: &AppHandle<R>, id: &str, text: &str, hash: &str) -> Result<(), String> {
    let before = update_state(app, |state| state.note_hashes.insert(id.to_string(), hash.to_string()))?;
    if let Err(error) = store::save_preview_transcript(app, id, text) {
        // Put back, or this Mac's older text would look like it was synced.
        update_state(app, |state| match before {
            Some(before) => state.note_hashes.insert(id.to_string(), before),
            None => state.note_hashes.remove(id),
        })?;
        return Err(error);
    }
    Ok(())
}

/// A new note in this Mac's history, as if typed here: it uploads on the next pass.
fn write_local_note<R: Runtime>(app: &AppHandle<R>, root: &Path, title: &str, text: &str) -> Result<String, String> {
    let now = chrono::Utc::now();
    let folder = fs_writer::allocate_recording_folder(root, title, now)?;
    let recording = StoredRecording {
        id: uuid::Uuid::new_v4().to_string(),
        title: title.to_string(),
        started_at_ms: now.timestamp_millis(),
        duration_sec: 0,
        source: "note".into(),
        status: "complete".into(),
        summary: None,
        transcript: Some(text.to_string()),
        notes: None,
        has_audio: false,
        has_video: false,
        folder_path: Some(folder.to_string_lossy().into_owned()),
    };
    let written = std::fs::write(folder.join("note.md"), text)
        .map_err(|error| error.to_string())
        .and_then(|()| serde_json::to_vec_pretty(&recording).map_err(|error| error.to_string()))
        .and_then(|json| std::fs::write(folder.join("capture.json"), json).map_err(|error| error.to_string()))
        .and_then(|()| store::append(app, recording.clone()));
    if let Err(error) = written {
        let _ = std::fs::remove_dir_all(&folder);
        return Err(error);
    }
    Ok(recording.id)
}

/// Brings in edits made on the user's other devices to notes this Mac has.
/// Returns how many notes changed here.
async fn pull_edits<R: Runtime>(app: &AppHandle<R>, api: &Api, token: &str) -> Result<usize> {
    let state = {
        let app = app.clone();
        crate::sync::blocking(move || load_state(&app)).await?
    };
    let since = state.note_changes_since.unwrap_or_else(|| now_ms() - FIRST_CHANGES_WINDOW_MS);
    let after = state.note_changes_after.clone().unwrap_or_default();
    let response = api
        .client
        .get(api.url(&format!(
            "/api/devices/captures?changedSince={since}&after={}&limit={CHANGES_PAGE}",
            percent_encode(&after)
        )))
        .bearer_auth(token)
        .send()
        .await
        .context("list note edits")?;
    if !response.status().is_success() {
        return Err(crate::sync::http_error("list note edits", response).await);
    }
    let listed: CloudNoteChanges = response.json().await.context("decode note edits")?;
    let mut cursor = (since, after.clone());
    let mut changed = 0;
    for change in listed.items {
        // A server without the change feed answers with the plain list.
        let Some(updated_at) = change.updated_at else { break };
        match apply_edit(app, api, token, &change).await {
            Ok(applied) => changed += usize::from(applied),
            Err(error) if error.downcast_ref::<crate::sync::Unauthorized>().is_some() => return Err(error),
            // Tried again from here next pass.
            Err(error) => {
                tracing::warn!(id = %change.id, "capture sync: could not bring in a note edit: {error:#}");
                break;
            }
        }
        cursor = (updated_at, change.id);
    }
    if cursor != (since, after) || state.note_changes_since.is_none() {
        let app = app.clone();
        crate::sync::blocking(move || {
            update_state(&app, |state| {
                state.note_changes_since = Some(cursor.0);
                state.note_changes_after = Some(cursor.1);
            })
        })
        .await?;
    }
    if changed > 0 {
        if let Err(error) = app.emit("recordings:updated", ()) {
            tracing::warn!("capture sync: could not announce note edits: {error}");
        }
    }
    Ok(changed)
}

/// Puts the cloud's text of one changed note into this Mac's history. False
/// when nothing changed here: the note is not on this Mac (the pull brings
/// its latest text), the text is the same, or this Mac has an edit of its own
/// not sent yet, which wins and goes up next.
async fn apply_edit<R: Runtime>(app: &AppHandle<R>, api: &Api, token: &str, change: &CloudNoteChange) -> Result<bool> {
    let id = local_id(change.client_capture_id.as_deref(), &change.id);
    let local = {
        let (app, id) = (app.clone(), id.clone());
        crate::sync::blocking(move || -> Result<Option<(String, Option<String>)>, String> {
            let state = load_state(&app)?;
            // Not yet checked against the server: its text may be an edit an older build lost track of.
            if state.dismissed.contains(&id) || state.recheck.contains(&id) {
                return Ok(None);
            }
            let Some(recording) = store::get(&app, &id)?.filter(|recording| recording.source == "note") else {
                return Ok(None);
            };
            let text = note_text(&recording).unwrap_or_default();
            Ok(Some((text_hash(&text), synced_hash(&state, &recording))))
        })
        .await?
    };
    let Some((local_hash, synced)) = local else { return Ok(false) };
    if synced.as_deref() != Some(local_hash.as_str()) {
        return Ok(false);
    }
    let body = download(api, token, &change.id).await?;
    let text = String::from_utf8_lossy(&body).into_owned();
    let hash = text_hash(&text);
    let app = app.clone();
    let updated_at = change.updated_at;
    let from_server = change.client_capture_id.is_none();
    crate::sync::blocking(move || -> Result<bool, String> {
        if hash == local_hash {
            update_state(&app, |state| {
                state.note_hashes.insert(id.clone(), hash);
                // The server's time for a note sent from a Mac starts as when it was uploaded, not
                // changed. A note made on the server, or one known to have changed, has a real one.
                if from_server || state.note_updates.contains_key(&id) {
                    state.note_updates.extend(updated_at.map(|at| (id.clone(), at)));
                }
            })?;
            return Ok(false);
        }
        take_server_text(&app, &id, &text, &hash)?;
        update_state(&app, |state| state.note_updates.extend(updated_at.map(|at| (id.clone(), at))))?;
        Ok(true)
    })
    .await
}

/// A history row the upload scan looked at.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Seen {
    /// Already sent, unsendable, pulled from elsewhere or queued for a retry.
    Settled,
    /// To upload this pass.
    Chosen,
    /// Tried moments ago with no outcome recorded: the mark must not pass it.
    Held,
}

struct Plan {
    /// The captures to upload, in order: due retries, new captures, then any the mark passed by.
    items: Vec<StoredRecording>,
    /// The rows after the mark, in order.
    scanned: Vec<(i64, String, Seen)>,
    mark: i64,
    /// Retries whose capture is gone from the history.
    gone: Vec<String>,
    /// Captures the sweep chose, when it found nothing else: the sweep is
    /// complete once these are handled.
    swept: Option<Vec<String>>,
}

/// What to upload this pass, or `None` while the server asked us to wait.
fn plan_uploads<R: Runtime>(app: &AppHandle<R>, credential: &str, now: i64) -> Result<Option<Plan>, String> {
    let state = load_state(app)?;
    if state.paused_until.is_some_and(|until| now < until) {
        return Ok(None);
    }
    if state.refused.as_ref().is_some_and(|refused| refused.credential == credential && now - refused.at < REFUSED_RECHECK_MS) {
        return Ok(None);
    }
    let settled = |id: &str| {
        state.uploaded.contains(id)
            || state.unsendable.contains(id)
            || state.pulled.contains(id)
            || state.upload_retry.contains_key(id)
    };
    let mut items = Vec::new();
    let mut chosen = HashSet::new();
    let mut gone = Vec::new();

    let mut due: Vec<(&String, &UploadRetry)> = state.upload_retry.iter().filter(|(_, retry)| retry.at <= now).collect();
    due.sort_by_key(|(_, retry)| retry.at);
    for (id, _) in due {
        if items.len() >= PER_PASS {
            break;
        }
        if FAILED.failed_recently(id) {
            continue;
        }
        match store::get(app, id)? {
            Some(recording) => {
                chosen.insert(id.clone());
                items.push(recording);
            }
            None => gone.push(id.clone()),
        }
    }

    // A history smaller than the mark was rebuilt: look at all of it again.
    let mark = if state.upload_mark > store::last_row(app)? { 0 } else { state.upload_mark };
    let mut scanned = Vec::new();
    if items.len() < PER_PASS {
        for (row, id) in store::shared_after(app, mark, HISTORY_PAGE)? {
            if items.len() >= PER_PASS {
                break;
            }
            let seen = if settled(&id) || chosen.contains(&id) {
                Seen::Settled
            } else if FAILED.failed_recently(&id) {
                Seen::Held
            } else if let Some(recording) = store::get(app, &id)? {
                chosen.insert(id.clone());
                items.push(recording);
                Seen::Chosen
            } else {
                Seen::Settled
            };
            scanned.push((row, id, seen));
        }
    }

    // Once per launch and once a day: captures the mark passed by, such as one
    // whose state was lost.
    let mut swept = None;
    if items.len() < PER_PASS && deep_walk_due(state.swept_at, now) {
        let mut left = store::shared_upto(app, mark)?
            .into_iter()
            .filter(|id| !settled(id) && !chosen.contains(id) && !FAILED.failed_recently(id));
        let mut taken = Vec::new();
        while items.len() < PER_PASS {
            let Some(id) = left.next() else { break };
            if let Some(recording) = store::get(app, &id)? {
                taken.push(id);
                items.push(recording);
            }
        }
        if left.next().is_none() {
            swept = Some(taken);
        }
    }
    Ok(Some(Plan { items, scanned, mark, gone, swept }))
}

/// The new mark: past every row that was settled or handled this pass, up to
/// the first that was not.
fn advance_mark(mark: i64, scanned: &[(i64, String, Seen)], handled: &HashSet<String>) -> i64 {
    let mut mark = mark;
    for (row, id, seen) in scanned {
        match seen {
            Seen::Settled => {}
            Seen::Chosen if handled.contains(id) => {}
            _ => break,
        }
        mark = *row;
    }
    mark
}

fn retry_delay_ms(attempts: u32) -> i64 {
    (60_000_i64 << attempts.saturating_sub(1).min(16)).min(DAY_MS)
}

enum Sent {
    /// Uploaded, or there already: its size, and its id in the cloud library.
    Uploaded { bytes: u64, id: Option<String> },
    /// The server will never take it.
    Unsendable,
}

enum Outcome {
    Uploaded,
    Unsendable,
    Retry,
}

/// The server asked to slow down until then (epoch ms).
#[derive(Debug)]
struct RateLimited(i64);
impl std::fmt::Display for RateLimited {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "upload capture: rate limited until {}", self.0)
    }
}
impl std::error::Error for RateLimited {}

/// The server does not take captures from this device.
#[derive(Debug)]
struct Refused;
impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("upload capture: this device may not sync captures")
    }
}
impl std::error::Error for Refused {}

async fn upload<R: Runtime>(app: &AppHandle<R>, api: &Api, token: &str) -> Result<usize> {
    let now = now_ms();
    let credential = fingerprint(token);
    let plan = {
        let app = app.clone();
        let credential = credential.clone();
        crate::sync::blocking(move || plan_uploads(&app, &credential, now)).await?
    };
    let Some(plan) = plan else { return Ok(0) };
    let unchanged = plan.items.is_empty()
        && plan.gone.is_empty()
        && plan.swept.is_none()
        && advance_mark(plan.mark, &plan.scanned, &HashSet::new()) == plan.mark;
    if unchanged {
        return Ok(0);
    }

    let started = Instant::now();
    let mut bytes = 0_u64;
    let mut outcomes = Vec::new();
    let mut halt: Option<anyhow::Error> = None;
    for recording in &plan.items {
        if !outcomes.is_empty() && (bytes >= PASS_BYTES || started.elapsed() >= PASS_TIME) {
            break;
        }
        // Marked before it is sent: an upload cut short is not first in line again.
        FAILED.mark(&recording.id);
        let outcome = match upload_one(api, token, recording).await {
            Ok(Sent::Uploaded { bytes: size, .. }) => {
                bytes += size;
                Outcome::Uploaded
            }
            Ok(Sent::Unsendable) => Outcome::Unsendable,
            Err(error)
                if error.downcast_ref::<crate::sync::Unauthorized>().is_some()
                    || error.downcast_ref::<RateLimited>().is_some()
                    || error.downcast_ref::<Refused>().is_some() =>
            {
                // Nothing counts against this capture: the whole pass stops.
                FAILED.forget(&recording.id);
                halt = Some(error);
                break;
            }
            Err(error) if crate::sync::is_permanent(&error) => {
                tracing::warn!(id = %recording.id, "capture sync: the server will not take this capture: {error:#}");
                Outcome::Unsendable
            }
            Err(error) => {
                tracing::warn!(id = %recording.id, "capture sync: could not upload: {error:#}");
                Outcome::Retry
            }
        };
        outcomes.push((recording.id.clone(), outcome));
    }

    let sent = outcomes.iter().filter(|(_, outcome)| matches!(outcome, Outcome::Uploaded)).count();
    let handled: HashSet<String> = outcomes.iter().map(|(id, _)| id.clone()).collect();
    let mark = advance_mark(plan.mark, &plan.scanned, &handled);
    let swept = plan.swept.as_ref().is_some_and(|taken| taken.iter().all(|id| handled.contains(id)));
    let pause = halt.as_ref().and_then(|error| error.downcast_ref::<RateLimited>()).map(|limited| limited.0);
    let refused = halt.as_ref().is_some_and(|error| error.downcast_ref::<Refused>().is_some());
    let gone = plan.gone;
    // Written once per pass.
    let recorded = {
        let app = app.clone();
        crate::sync::blocking(move || {
            update_state(&app, |state| {
                for (id, outcome) in outcomes {
                    let attempts = state.upload_retry.remove(&id).map_or(0, |retry| retry.attempts) + 1;
                    match outcome {
                        Outcome::Uploaded => {
                            state.uploaded.insert(id);
                        }
                        Outcome::Unsendable => {
                            state.unsendable.insert(id);
                        }
                        Outcome::Retry if attempts >= UPLOAD_MAX_ATTEMPTS => {
                            state.unsendable.insert(id);
                        }
                        Outcome::Retry => {
                            state.upload_retry.insert(id, UploadRetry { at: now + retry_delay_ms(attempts), attempts });
                        }
                    }
                }
                for id in gone {
                    state.upload_retry.remove(&id);
                }
                state.upload_mark = mark;
                if swept {
                    state.swept_at = Some(now);
                }
                if sent > 0 {
                    state.refused = None;
                }
                if let Some(until) = pause {
                    state.paused_until = Some(until);
                }
                if refused {
                    state.refused = Some(Refusal { credential, at: now });
                }
            })
        })
        .await
    };
    match &recorded {
        // Recorded: the persisted schedule decides when each is tried again.
        Ok(()) => handled.iter().for_each(|id| FAILED.forget(id)),
        Err(error) => tracing::warn!("capture sync: could not record uploads: {error:#}"),
    }
    if let Some(until) = pause {
        tracing::info!(paused_for_s = (until - now) / 1_000, "capture sync: the server asked to slow down; uploads paused");
    }
    if refused {
        tracing::info!("capture sync: this device may not sync captures; uploads paused until the account changes");
    }
    match halt {
        Some(error) if error.downcast_ref::<crate::sync::Unauthorized>().is_some() => Err(error),
        _ => recorded.map(|()| sent),
    }
}

/// Header values are ASCII only; the server percent-decodes.
fn percent_encode(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (byte as char).to_string(),
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

/// Enough time for a slow connection (about 1 Mbit/s) to send `bytes`.
fn upload_timeout(bytes: u64) -> Duration {
    Duration::from_secs(30 + bytes / (128 * 1024))
}

/// When a 429 says to try again: its Retry-After in seconds, between a minute and a day.
fn retry_after(response: &reqwest::Response, now: i64) -> i64 {
    let seconds = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<i64>().ok());
    now + seconds.map_or(RATE_PAUSE_MS, |seconds| seconds.clamp(60, DAY_MS / 1_000) * 1_000)
}

/// The image file in a capture's folder.
fn image_file(folder: &Path) -> Option<PathBuf> {
    ["screenshot.png", "image.png"].iter().map(|name| folder.join(name)).find(|path| path.is_file()).or_else(|| {
        let mut entries: Vec<PathBuf> = std::fs::read_dir(folder).ok()?.filter_map(|entry| entry.ok().map(|entry| entry.path())).collect();
        entries.sort();
        entries.into_iter().find(|path| {
            matches!(path.file_stem().and_then(|stem| stem.to_str()), Some("image" | "screenshot"))
                && path.is_file()
                && content_type(path).is_some()
        })
    })
}

fn content_type(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "heic" => "image/heic",
        _ => return None,
    })
}

fn extension(content_type: &str) -> Option<&'static str> {
    Some(match content_type {
        NOTE_TYPE => "md",
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/heic" => "heic",
        _ => return None,
    })
}

/// The file a capture shares, its media type and the most the server takes.
fn shared_file(recording: &StoredRecording, folder: &Path) -> Option<(PathBuf, &'static str, u64)> {
    if recording.source == "note" {
        let path = folder.join("note.md");
        return path.is_file().then_some((path, NOTE_TYPE, MAX_NOTE_BYTES));
    }
    let path = image_file(folder)?;
    let kind = content_type(&path)?;
    Some((path, kind, MAX_IMAGE_BYTES))
}

/// Sends the capture straight from its file, never whole in memory.
async fn upload_one(api: &Api, token: &str, recording: &StoredRecording) -> Result<Sent> {
    let Some(folder) = recording.folder_path.as_deref().map(Path::new) else { return Ok(Sent::Unsendable) };
    let Some((path, kind, max_bytes)) = shared_file(recording, folder) else { return Ok(Sent::Unsendable) };
    send_file(api, token, &recording.id, &recording.title, recording.started_at_ms, &path, kind, max_bytes).await
}

#[allow(clippy::too_many_arguments)]
async fn send_file(api: &Api, token: &str, id: &str, title: &str, at_ms: i64, path: &Path, kind: &'static str, max_bytes: u64) -> Result<Sent> {
    let file = tokio::fs::File::open(path).await.with_context(|| format!("open {}", path.display()))?;
    let size = file.metadata().await.with_context(|| format!("stat {}", path.display()))?.len();
    if size == 0 || size > max_bytes {
        return Ok(Sent::Unsendable);
    }
    let response = api
        .client
        .post(api.url("/api/devices/captures"))
        .bearer_auth(token)
        .timeout(upload_timeout(size))
        .header("content-type", kind)
        // The server needs the size up front (411 without it); a streamed body has none of its own.
        .header("content-length", size)
        .header("x-client-capture-id", id)
        .header("x-title", percent_encode(title))
        .header("x-captured-at", at_ms.to_string())
        .body(reqwest::Body::from(file))
        .send()
        .await
        .context("upload capture")?;
    let status = response.status();
    if status.is_success() {
        let stored: Option<StoredCapture> = response.json().await.ok();
        return Ok(Sent::Uploaded { bytes: size, id: stored.map(|stored| stored.id) });
    }
    match status.as_u16() {
        413 | 415 => Ok(Sent::Unsendable),
        429 => Err(anyhow!(RateLimited(retry_after(&response, now_ms())))),
        403 => Err(anyhow!(Refused)),
        _ => {
            let error = crate::sync::http_error("upload capture", response).await;
            // The body was cut off on the way: not this capture's fault.
            if format!("{error}").contains("upload interrupted") {
                Err(anyhow!("{error}"))
            } else {
                Err(error)
            }
        }
    }
}

/// What the server answers an upload with.
#[derive(Deserialize)]
struct StoredCapture {
    id: String,
}

const NOT_SENT: &str = "Could not reach eavesy.com. Try again.";

/// The cloud id of a screenshot, image or note in this Mac's history, sent now if it was still waiting to go.
pub(crate) async fn library_id(app: &AppHandle, id: &str) -> Result<String, String> {
    // Brought in from the web or an agent: it is filed here under its cloud id.
    if id.starts_with("cap_") {
        return Ok(id.to_string());
    }
    let recording = {
        let (app, id) = (app.clone(), id.to_string());
        crate::sync::blocking(move || store::get(&app, &id)).await.map_err(|error| error.to_string())?
    }
    .ok_or("That is no longer in your library.")?;
    let credential = crate::settings::device_credential(app).ok_or("Sign in to use tickets.")?;
    let api = Api::new(credential.base.clone()).map_err(|_| NOT_SENT.to_string())?;
    stored_id(upload_one(&api, &credential.token, &recording).await)
}

/// Saves something from the clipboard history to the user's library, and returns its cloud id. Only ever
/// called for the one item the user picked: the history itself never leaves this Mac.
pub(crate) async fn save_to_library(app: &AppHandle, title: &str, path: &Path, image: bool) -> Result<String, String> {
    let credential = crate::settings::device_credential(app).ok_or("Sign in to use tickets.")?;
    let api = Api::new(credential.base.clone()).map_err(|_| NOT_SENT.to_string())?;
    let (kind, max_bytes) = if image { ("image/png", MAX_IMAGE_BYTES) } else { (NOTE_TYPE, MAX_NOTE_BYTES) };
    let id = uuid::Uuid::new_v4().to_string();
    stored_id(send_file(&api, &credential.token, &id, title, now_ms(), path, kind, max_bytes).await)
}

fn stored_id(sent: Result<Sent>) -> Result<String, String> {
    match sent {
        Ok(Sent::Uploaded { id: Some(id), .. }) => Ok(id),
        Ok(Sent::Unsendable) => Err("This can’t be added to a ticket.".into()),
        Ok(Sent::Uploaded { id: None, .. }) => Err(NOT_SENT.into()),
        Err(error) if error.downcast_ref::<RateLimited>().is_some() => Err("You have saved a lot today. Try again later.".into()),
        Err(error) => {
            tracing::warn!("ticket item: could not upload: {error:#}");
            Err(NOT_SENT.into())
        }
    }
}

/// Downloads a few images and notes from other devices. Returns how many arrived.
async fn pull<R: Runtime>(app: &AppHandle<R>, api: &Api, token: &str, root: &Path) -> Result<usize> {
    let state = {
        let app = app.clone();
        crate::sync::blocking(move || load_state(&app)).await?
    };
    let now = now_ms();
    let mut walk = ListWalk::new(state.scan_offset, deep_walk_due(state.walked_at, now), PAGE, MAX_PAGES);
    let mut wanted = Vec::new();
    // Notes brought in before the server named the agent that wrote them.
    let mut unnamed = Vec::new();
    while let Some(offset) = walk.next() {
        let response = api
            .client
            .get(api.url(&format!("/api/devices/captures?limit={PAGE}&offset={offset}")))
            .bearer_auth(token)
            .send()
            .await
            .context("list cloud captures")?;
        if !response.status().is_success() {
            return Err(crate::sync::http_error("list cloud captures", response).await);
        }
        let listed: CloudCaptures = response.json().await.context("decode cloud captures")?;
        let ids: Vec<String> = listed.items.iter().map(CloudCapture::local_id).collect();
        let present = {
            let app = app.clone();
            crate::sync::blocking(move || store::existing(&app, &ids)).await?
        };
        let len = listed.items.len();
        let mut any_new = false;
        for capture in listed.items {
            let id = capture.local_id();
            if let Some(agent) = &capture.saved_by {
                if state.pulled.contains(&id) && state.saved_by.get(&id) != Some(agent) {
                    unnamed.push((id.clone(), agent.clone()));
                }
            }
            if present.contains(&id)
                || state.dismissed.contains(&id)
                || extension(&capture.content_type).is_none()
                || FAILED.failed_recently(&id)
            {
                continue;
            }
            any_new = true;
            wanted.push(capture);
        }
        walk.record(len, any_new, wanted.len() >= PER_PASS);
    }
    if !unnamed.is_empty() {
        let app = app.clone();
        crate::sync::blocking(move || {
            update_state(&app, |state| {
                // One deleted here meanwhile is no longer pulled, and gets no name.
                unnamed.retain(|(id, _)| state.pulled.contains(id));
                state.saved_by.extend(unnamed);
            })?;
            announce(&app);
            Ok::<_, String>(())
        })
        .await?;
    }

    let mut arrived = 0;
    for capture in wanted.into_iter().take(PER_PASS) {
        let id = capture.local_id();
        let body = match download(api, token, &capture.id).await {
            Ok(body) => body,
            Err(error) if error.downcast_ref::<crate::sync::Unauthorized>().is_some() => return Err(error),
            Err(error) => {
                tracing::warn!(id = %capture.id, "capture sync: skipped: {error:#}");
                FAILED.mark(&id);
                continue;
            }
        };
        let saved = {
            let app = app.clone();
            let root = root.to_path_buf();
            crate::sync::blocking(move || save(&app, &root, &capture, &body)).await
        };
        match saved {
            Ok(true) => arrived += 1,
            Ok(false) => {}
            Err(error) => {
                tracing::warn!(%id, "capture sync: could not save: {error:#}");
                FAILED.mark(&id);
            }
        }
    }
    let (next_offset, wrapped) = (walk.next_scan_offset, walk.wrapped);
    if next_offset != state.scan_offset || wrapped {
        let app = app.clone();
        crate::sync::blocking(move || {
            update_state(&app, |state| {
                state.scan_offset = next_offset;
                if wrapped {
                    state.walked_at = Some(now);
                }
            })
        })
        .await?;
    }
    if arrived > 0 {
        if let Err(error) = app.emit("recordings:updated", ()) {
            tracing::warn!("capture sync: could not announce new captures: {error}");
        }
    }
    Ok(arrived)
}

async fn download(api: &Api, token: &str, id: &str) -> Result<Vec<u8>> {
    let response = api
        .client
        .get(api.url(&format!("/api/devices/captures/{}", percent_encode(id))))
        .bearer_auth(token)
        .send()
        .await
        .context("download capture")?;
    if !response.status().is_success() {
        return Err(crate::sync::http_error("download capture", response).await);
    }
    Ok(response.bytes().await.context("read capture")?.to_vec())
}

/// Writes the capture's folder, marks it pulled, then adds it to the history.
/// Any failure removes the folder and the mark. Returns false when the user
/// deleted it on this Mac while the pull was running.
fn save<R: Runtime>(app: &AppHandle<R>, root: &Path, capture: &CloudCapture, body: &[u8]) -> Result<bool, String> {
    let id = capture.local_id();
    let ext = extension(&capture.content_type).ok_or("unsupported capture type")?;
    let note = capture.content_type == NOTE_TYPE;
    let (file, source, untitled) = if note { ("note.md".to_string(), "note", "Note") } else { (format!("image.{ext}"), "image", "Screenshot") };
    let started = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(capture.created_at).unwrap_or_else(chrono::Utc::now);
    let title = if capture.title.trim().is_empty() { untitled } else { capture.title.trim() };
    // A save cut short (the app quit) left its folder behind: use it again
    // rather than leave an orphan next to a second copy.
    let earlier = load_state(app)?
        .saving
        .get(&id)
        .filter(|folder| folder.parent() == Some(root) && folder.is_dir())
        .cloned();
    let folder = match earlier {
        Some(folder) => folder,
        None => {
            let folder = fs_writer::allocate_recording_folder(root, title, started)?;
            if let Err(error) = update_state(app, |state| state.saving.insert(id.clone(), folder.clone())) {
                let _ = std::fs::remove_dir_all(&folder);
                return Err(error);
            }
            folder
        }
    };
    let recording = StoredRecording {
        id: id.clone(),
        title: title.to_string(),
        started_at_ms: capture.created_at,
        duration_sec: 0,
        source: source.into(),
        status: "complete".into(),
        summary: None,
        // A note's text is its transcript, as for one written on this Mac.
        transcript: if note { Some(String::from_utf8_lossy(body).into_owned()) } else { capture.transcript.clone() }
            .filter(|text| !text.trim().is_empty()),
        notes: None,
        has_audio: false,
        has_video: false,
        folder_path: Some(folder.to_string_lossy().into_owned()),
    };
    let saved = std::fs::write(folder.join(file), body)
        .map_err(|error| error.to_string())
        .and_then(|()| serde_json::to_vec_pretty(&recording).map_err(|error| error.to_string()))
        .and_then(|json| std::fs::write(folder.join("capture.json"), json).map_err(|error| error.to_string()))
        // Checked again under the same lock as the mark: a delete may have landed meanwhile.
        .and_then(|()| {
            update_state(app, |state| {
                state.saving.remove(&id);
                if state.dismissed.contains(&id) {
                    return false;
                }
                state.pulled.insert(id.clone());
                if let Some(device) = &capture.device_name {
                    state.origins.insert(id.clone(), device.clone());
                }
                if let Some(agent) = &capture.saved_by {
                    state.saved_by.insert(id.clone(), agent.clone());
                }
                true
            })
        });
    let kept = match saved {
        Ok(true) => store::append(app, recording).map(|()| true).inspect_err(|_| {
            if let Err(error) = update_state(app, |state| {
                state.pulled.remove(&id);
                state.origins.remove(&id);
                state.saved_by.remove(&id);
            }) {
                tracing::warn!(%id, "capture sync: could not unmark after a failed save: {error}");
            }
        }),
        other => other,
    };
    if !matches!(kept, Ok(true)) {
        let _ = std::fs::remove_dir_all(&folder);
        if let Err(error) = update_state(app, |state| state.saving.remove(&id)) {
            tracing::warn!(%id, "capture sync: could not forget a removed folder: {error}");
        }
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::test::MockRuntime;
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    struct Scratch(PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn app() -> (tauri::App<MockRuntime>, Scratch) {
        let root = std::env::temp_dir().join(format!("eavesy-capture-sync-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().identifier = root.to_string_lossy().into_owned();
        let app = tauri::test::mock_builder().build(context).unwrap();
        crate::sqlite::initialize(app.handle()).unwrap();
        (app, Scratch(root))
    }

    fn screenshot(handle: &AppHandle<MockRuntime>, root: &Path, id: &str) {
        let folder = root.join(format!("Screenshot-{id}"));
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("screenshot.png"), b"png bytes").unwrap();
        store::append(handle, StoredRecording {
            id: id.into(),
            title: "Screenshot".into(),
            started_at_ms: 1_700_000_000_000,
            duration_sec: 0,
            source: "screenshot".into(),
            status: "complete".into(),
            summary: None,
            transcript: None,
            notes: None,
            has_audio: false,
            has_video: false,
            folder_path: Some(folder.to_string_lossy().into_owned()),
        })
        .unwrap();
    }

    fn note(handle: &AppHandle<MockRuntime>, root: &Path, id: &str, text: &str) {
        let folder = root.join(format!("Note-{id}"));
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("note.md"), text).unwrap();
        store::append(handle, StoredRecording {
            id: id.into(),
            title: "Note".into(),
            started_at_ms: 1_700_000_000_000,
            duration_sec: 0,
            source: "note".into(),
            status: "complete".into(),
            summary: None,
            transcript: Some(text.into()),
            notes: None,
            has_audio: false,
            has_video: false,
            folder_path: Some(folder.to_string_lossy().into_owned()),
        })
        .unwrap();
    }

    fn listing(items: serde_json::Value) -> ResponseTemplate {
        ResponseTemplate::new(200).set_body_json(serde_json::json!({ "items": items }))
    }

    #[tokio::test]
    async fn a_screenshot_is_uploaded_once_under_its_own_id() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let id = uuid::Uuid::new_v4().to_string();
        screenshot(handle, &root, &id);
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/devices/captures"))
            .and(header("x-client-capture-id", id.as_str()))
            .and(header("content-type", "image/png"))
            .respond_with(ResponseTemplate::new(201).set_body_json(serde_json::json!({ "id": "cap_1" })))
            .expect(1)
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        assert_eq!(upload(handle, &api, "token").await.unwrap(), 1);
        assert_eq!(upload(handle, &api, "token").await.unwrap(), 0, "already uploaded");
    }

    #[tokio::test]
    async fn a_note_is_uploaded_once_as_markdown() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let id = uuid::Uuid::new_v4().to_string();
        note(handle, &root, &id, "# Groceries\n\n- oat milk");
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/devices/captures"))
            .and(header("x-client-capture-id", id.as_str()))
            .and(header("content-type", "text/markdown"))
            .and(header("content-length", "23"))
            .and(header("x-title", "Note"))
            .respond_with(ResponseTemplate::new(201).set_body_json(serde_json::json!({ "id": "cap_1" })))
            .expect(1)
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        assert_eq!(upload(handle, &api, "token").await.unwrap(), 1);
        assert_eq!(upload(handle, &api, "token").await.unwrap(), 0, "already uploaded");
    }

    /// A note of this Mac's that the server already has.
    async fn uploaded_note(handle: &AppHandle<MockRuntime>, root: &Path, server: &MockServer, text: &str) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        note(handle, root, &id, text);
        let created = Mock::given(method("POST"))
            .and(path("/api/devices/captures"))
            .respond_with(ResponseTemplate::new(201).set_body_json(serde_json::json!({ "id": "cap_1" })))
            .expect(1)
            .mount_as_scoped(server)
            .await;
        assert_eq!(upload(handle, &Api::new(server.uri()).unwrap(), "token").await.unwrap(), 1);
        drop(created);
        id
    }

    fn change(id: &str, updated_at: i64) -> ResponseTemplate {
        listing(serde_json::json!([{ "id": "cap_1", "clientCaptureId": id, "title": "Note", "contentType": "text/markdown", "createdAt": 1_700_000_000_000_i64, "updatedAt": updated_at }]))
    }

    #[tokio::test]
    async fn an_edited_note_is_sent_once_with_its_new_text() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let server = MockServer::start().await;
        let id = uploaded_note(handle, &root, &server, "first").await;
        let api = Api::new(server.uri()).unwrap();
        assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 0, "nothing edited yet");

        store::save_preview_transcript(handle, &id, "first, then more").unwrap();
        assert!(load_state(handle).unwrap().edited.contains(&id));
        Mock::given(method("PUT"))
            .and(path("/api/devices/captures"))
            .and(header("x-client-capture-id", id.as_str()))
            .and(header("content-type", "text/markdown"))
            .and(wiremock::matchers::body_string("first, then more"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "id": "cap_1", "updatedAt": 1 })))
            .expect(1)
            .mount(&server)
            .await;

        assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 1);
        assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 0, "already sent");
        assert!(!load_state(handle).unwrap().edited.contains(&id));
    }

    #[tokio::test]
    async fn an_edit_from_another_mac_replaces_the_text_here_and_is_not_sent_back() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let server = MockServer::start().await;
        let id = uploaded_note(handle, &root, &server, "first").await;
        Mock::given(method("GET")).and(path("/api/devices/captures")).respond_with(change(&id, 1_700_000_500_000)).mount(&server).await;
        Mock::given(method("GET"))
            .and(path("/api/devices/captures/cap_1"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"edited on the laptop".to_vec()))
            .mount(&server)
            .await;
        Mock::given(method("PUT")).and(path("/api/devices/captures")).respond_with(ResponseTemplate::new(200)).expect(0).mount(&server).await;
        let api = Api::new(server.uri()).unwrap();

        assert_eq!(pull_edits(handle, &api, "token").await.unwrap(), 1);
        assert_eq!(store::get(handle, &id).unwrap().unwrap().transcript.as_deref(), Some("edited on the laptop"));
        let state = load_state(handle).unwrap();
        assert_eq!(state.note_changes_since, Some(1_700_000_500_000));
        assert_eq!(state.note_changes_after.as_deref(), Some("cap_1"));
        assert_eq!(note_updates(handle).get(&id), Some(&1_700_000_500_000), "the library can say when");
        assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 0, "not sent back");
        assert_eq!(pull_edits(handle, &api, "token").await.unwrap(), 0, "already here");
    }

    #[tokio::test]
    async fn a_note_only_uploaded_is_not_called_updated() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let server = MockServer::start().await;
        let id = uploaded_note(handle, &root, &server, "first").await;
        Mock::given(method("GET")).and(path("/api/devices/captures")).respond_with(change(&id, 1_700_000_500_000)).mount(&server).await;
        Mock::given(method("GET"))
            .and(path("/api/devices/captures/cap_1"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"first".to_vec()))
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        assert_eq!(pull_edits(handle, &api, "token").await.unwrap(), 0);
        assert_eq!(note_updates(handle).get(&id), None, "the server's time is when it was uploaded");
    }

    #[tokio::test]
    async fn an_edit_made_here_and_not_sent_yet_wins_over_one_from_elsewhere() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let server = MockServer::start().await;
        let id = uploaded_note(handle, &root, &server, "first").await;
        store::save_preview_transcript(handle, &id, "edited here").unwrap();
        Mock::given(method("GET")).and(path("/api/devices/captures")).respond_with(change(&id, 1_700_000_500_000)).mount(&server).await;
        Mock::given(method("GET")).and(path("/api/devices/captures/cap_1")).respond_with(ResponseTemplate::new(200)).expect(0).mount(&server).await;
        let api = Api::new(server.uri()).unwrap();

        assert_eq!(pull_edits(handle, &api, "token").await.unwrap(), 0);
        assert_eq!(store::get(handle, &id).unwrap().unwrap().transcript.as_deref(), Some("edited here"));
        assert!(load_state(handle).unwrap().edited.contains(&id), "still to send");
    }

    /// A note made on the server (by an agent, the web app or another Mac) and brought in here: no id of this Mac's own.
    fn server_note(handle: &AppHandle<MockRuntime>, root: &Path, id: &str, text: &str) {
        note(handle, root, id, text);
        update_state(handle, |state| state.pulled.insert(id.to_string())).unwrap();
    }

    fn sha(text: &str) -> String {
        text_hash(text)
    }

    fn notes_titled(handle: &AppHandle<MockRuntime>, title: &str) -> Vec<StoredRecording> {
        store::ids(handle).unwrap().into_iter().filter_map(|id| store::get(handle, &id).unwrap()).filter(|recording| recording.title == title).collect()
    }

    /// A server id of its own for each test: the retry gate is shared by tests running at once.
    fn server_id() -> String {
        format!("cap_{}", &uuid::Uuid::new_v4().simple().to_string().to_uppercase()[..26])
    }

    #[tokio::test]
    async fn an_edit_to_a_note_from_the_server_goes_up_by_its_server_id_from_the_text_it_started_from() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let server_id = server_id();
        server_note(handle, &root, server_id.as_str(), "from the agent");
        store::save_preview_transcript(handle, server_id.as_str(), "from the agent, then the Mac").unwrap();
        let server = MockServer::start().await;
        Mock::given(method("PUT"))
            .and(path("/api/devices/captures"))
            .and(header("x-client-capture-id", server_id.as_str()))
            .and(header("x-base-sha256", sha("from the agent").as_str()))
            .and(wiremock::matchers::body_string("from the agent, then the Mac"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "id": server_id, "updatedAt": 2 })))
            .expect(1)
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 1);
        assert_eq!(load_state(handle).unwrap().note_hashes.get(server_id.as_str()), Some(&sha("from the agent, then the Mac")));
        assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 0, "sent once");
    }

    #[tokio::test]
    async fn an_edit_the_server_refuses_is_never_taken_as_synced_or_written_over() {
        for status in [400_u16, 404, 413, 415] {
            let (app, scratch) = app();
            let handle = app.handle();
            let root = scratch.0.join("Recordings");
            let server_id = server_id();
            server_note(handle, &root, server_id.as_str(), "first");
            store::save_preview_transcript(handle, server_id.as_str(), "edited here").unwrap();
            let server = MockServer::start().await;
            Mock::given(method("PUT")).and(path("/api/devices/captures")).respond_with(ResponseTemplate::new(status)).expect(1).mount(&server).await;
            let api = Api::new(server.uri()).unwrap();

            assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 0, "{status}");
            let state = load_state(handle).unwrap();
            assert_ne!(state.note_hashes.get(server_id.as_str()), Some(&sha("edited here")), "{status}: not synced");
            assert_eq!(state.unsent_edits.get(server_id.as_str()), Some(&sha("edited here")), "{status}");
            // The library marks it, so it is not taken for synced.
            assert!(unsent_edits(handle).contains(server_id.as_str()), "{status}: shown as not synced");
            assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 0, "{status}: not sent again unchanged");

            // A change from elsewhere does not write over it.
            Mock::given(method("GET")).and(path("/api/devices/captures")).respond_with(listing(serde_json::json!([{ "id": server_id, "clientCaptureId": null, "title": "Note", "contentType": "text/markdown", "createdAt": 1_700_000_000_000_i64, "updatedAt": 1_700_000_900_000_i64 }]))).mount(&server).await;
            Mock::given(method("GET")).and(path(format!("/api/devices/captures/{server_id}"))).respond_with(ResponseTemplate::new(200).set_body_bytes(b"agent appended".to_vec())).mount(&server).await;
            assert_eq!(pull_edits(handle, &api, "token").await.unwrap(), 0, "{status}");
            assert_eq!(store::get(handle, server_id.as_str()).unwrap().unwrap().transcript.as_deref(), Some("edited here"), "{status}");

            // Changed again, it is sent again.
            store::save_preview_transcript(handle, server_id.as_str(), "edited here, twice").unwrap();
            server.reset().await;
            Mock::given(method("PUT")).and(path("/api/devices/captures")).respond_with(ResponseTemplate::new(200)).expect(1).mount(&server).await;
            assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 1, "{status}");
            assert!(load_state(handle).unwrap().unsent_edits.is_empty(), "{status}");
            assert!(unsent_edits(handle).is_empty(), "{status}: no longer marked");
        }
    }

    #[tokio::test]
    async fn an_edit_that_met_a_newer_one_keeps_both_and_copies_once() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let server_id = server_id();
        server_note(handle, &root, server_id.as_str(), "# Log\n\nFirst pass.");
        store::save_preview_transcript(handle, server_id.as_str(), "# Log\n\nFirst pass, corrected.").unwrap();
        let theirs = "# Log\n\nFirst pass.\n\nSecond pass.\n";
        let server = MockServer::start().await;
        Mock::given(method("PUT"))
            .and(path("/api/devices/captures"))
            .and(header("x-base-sha256", sha("# Log\n\nFirst pass.").as_str()))
            .respond_with(ResponseTemplate::new(409).set_body_json(serde_json::json!({ "error": "conflict", "text": theirs, "sha256": sha(theirs), "updatedAt": 5 })))
            .expect(1)
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 1);
        // The note holds the newer text, synced; this Mac's edit is a note of its own, still to upload.
        assert_eq!(store::get(handle, server_id.as_str()).unwrap().unwrap().transcript.as_deref(), Some(theirs));
        let state = load_state(handle).unwrap();
        assert_eq!(state.note_hashes.get(server_id.as_str()), Some(&sha(theirs)));
        assert!(state.conflict_copies.is_empty());
        let copies = notes_titled(handle, "Note (this Mac's version)");
        assert_eq!(copies.len(), 1);
        assert_eq!(copies[0].transcript.as_deref(), Some("# Log\n\nFirst pass, corrected."));
        let folder = PathBuf::from(copies[0].folder_path.as_deref().unwrap());
        assert_eq!(std::fs::read_to_string(folder.join("note.md")).unwrap(), "# Log\n\nFirst pass, corrected.");
        assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 0, "nothing more to send for the note");
    }

    #[tokio::test]
    async fn text_typed_while_a_conflicting_edit_was_in_flight_is_never_overwritten() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let server_id = server_id();
        server_note(handle, &root, server_id.as_str(), "base");
        store::save_preview_transcript(handle, server_id.as_str(), "mine").unwrap();
        let api = Api::new("http://unused".to_string()).unwrap();
        let plan = plan_edits(handle, &fingerprint("token"), now_ms()).unwrap().unwrap();
        assert_eq!(plan.items.len(), 1);
        // Typed into after the edit went up, before its 409 came back.
        store::save_preview_transcript(handle, server_id.as_str(), "mine, and more").unwrap();
        let recording = plan.items[0].recording.clone();
        keep_both(handle, &root, &recording, "mine", &sha("mine"), "theirs", &sha("theirs")).unwrap();

        assert_eq!(store::get(handle, server_id.as_str()).unwrap().unwrap().transcript.as_deref(), Some("mine, and more"));
        assert!(notes_titled(handle, "Note (this Mac's version)").is_empty(), "nothing copied yet: the next pass sends the newer text");
        let state = load_state(handle).unwrap();
        assert!(state.edited.contains(server_id.as_str()) && !state.note_hashes.contains_key(server_id.as_str()));
        drop(api);
    }

    /// What a build from before the server took edits by its id left behind: an
    /// edit the server refused (400), recorded as synced all the same.
    fn edit_an_older_build_lost(handle: &AppHandle<MockRuntime>, root: &Path, id: &str, pulled: &str, edited: &str) {
        server_note(handle, root, id, pulled);
        store::save_preview_transcript(handle, id, edited).unwrap();
        let (id, hash) = (id.to_string(), sha(edited));
        update_state(handle, move |state| {
            state.edited.remove(&id);
            state.rechecked_refused_edits = false;
            state.note_hashes.insert(id, hash)
        })
        .unwrap();
    }

    #[tokio::test]
    async fn after_an_upgrade_an_edit_an_older_build_wrongly_marked_synced_is_sent_and_kept() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let server_id = server_id();
        edit_an_older_build_lost(handle, &root, &server_id, "first", "first, edited on the Mac");
        let server = MockServer::start().await;
        // Edited on the web since: the server's text is newer than the Mac's.
        Mock::given(method("PUT"))
            .and(path("/api/devices/captures"))
            .and(header("x-client-capture-id", server_id.as_str()))
            .and(header("x-base-sha256", NO_BASE_MATCH))
            .respond_with(ResponseTemplate::new(409).set_body_json(serde_json::json!({ "text": "first, edited on the web", "sha256": sha("first, edited on the web") })))
            .expect(1)
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 1);
        assert_eq!(store::get(handle, &server_id).unwrap().unwrap().transcript.as_deref(), Some("first, edited on the web"));
        let copies = notes_titled(handle, "Note (this Mac's version)");
        assert_eq!(copies.len(), 1);
        assert_eq!(copies[0].transcript.as_deref(), Some("first, edited on the Mac"));
        let state = load_state(handle).unwrap();
        assert!(state.recheck.is_empty() && state.rechecked_refused_edits);
        // Checked once: the next pass sends nothing.
        assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn after_an_upgrade_a_note_the_server_already_has_is_left_alone() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let server_id = server_id();
        // Its mark was right: the text here is the server's.
        edit_an_older_build_lost(handle, &root, &server_id, "first", "first, edited on the web");
        let server = MockServer::start().await;
        Mock::given(method("PUT"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "id": server_id, "updatedAt": 2, "unchanged": true })))
            .expect(1)
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        send_edits(handle, &api, "token", &root).await.unwrap();
        assert!(notes_titled(handle, "Note (this Mac's version)").is_empty());
        assert_eq!(store::get(handle, &server_id).unwrap().unwrap().transcript.as_deref(), Some("first, edited on the web"));
        assert!(load_state(handle).unwrap().recheck.is_empty());
    }

    #[tokio::test]
    async fn after_an_upgrade_a_note_an_agent_only_added_to_takes_the_newer_text_without_a_copy() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let server_id = server_id();
        // The Mac was merely behind: its text is all in the server's.
        edit_an_older_build_lost(handle, &root, &server_id, "first", "first");
        let server = MockServer::start().await;
        Mock::given(method("PUT"))
            .respond_with(ResponseTemplate::new(409).set_body_json(serde_json::json!({ "text": "first\n\nadded by an agent", "sha256": sha("first\n\nadded by an agent") })))
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        send_edits(handle, &api, "token", &root).await.unwrap();
        assert!(notes_titled(handle, "Note (this Mac's version)").is_empty());
        assert_eq!(store::get(handle, &server_id).unwrap().unwrap().transcript.as_deref(), Some("first\n\nadded by an agent"));
    }

    #[tokio::test]
    async fn a_refused_recheck_drops_the_false_synced_mark_so_a_pull_never_overwrites_the_edit() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let server_id = server_id();
        edit_an_older_build_lost(handle, &root, &server_id, "first", "first, edited on the Mac");
        let server = MockServer::start().await;
        // A server that does not take edits by its id yet answers 400.
        Mock::given(method("PUT"))
            .respond_with(ResponseTemplate::new(400).set_body_json(serde_json::json!({ "error": "invalid x-client-capture-id" })))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(format!("/api/devices/captures/{server_id}")))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"first, edited on the web".to_vec()))
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        send_edits(handle, &api, "token", &root).await.unwrap();
        assert!(!load_state(handle).unwrap().note_hashes.contains_key(&server_id));
        let change = CloudNoteChange { id: server_id.clone(), client_capture_id: None, updated_at: Some(3) };
        assert!(!apply_edit(handle, &api, "token", &change).await.unwrap());
        assert_eq!(store::get(handle, &server_id).unwrap().unwrap().transcript.as_deref(), Some("first, edited on the Mac"));
    }

    #[tokio::test]
    async fn a_note_waiting_for_its_recheck_is_not_overwritten_by_a_pull() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let server_id = server_id();
        edit_an_older_build_lost(handle, &root, &server_id, "first", "first, edited on the Mac");
        update_state(handle, mark_refused_edits_for_recheck).unwrap();
        let change = CloudNoteChange { id: server_id.clone(), client_capture_id: None, updated_at: Some(2) };
        let api = Api::new("http://unused".to_string()).unwrap();
        assert!(!apply_edit(handle, &api, "token", &change).await.unwrap());
        assert_eq!(store::get(handle, &server_id).unwrap().unwrap().transcript.as_deref(), Some("first, edited on the Mac"));
    }

    #[test]
    fn the_recheck_covers_only_notes_brought_in_by_the_servers_id_and_runs_once() {
        let mut state = SyncState::default();
        for id in ["cap_01HZZZZZZZZZZZZZZZZZZZZZZZ", "0b6f1c1e-6a7e-4c2a-9a63-6c9f0b1d2e3f", "cap_01HYYYYYYYYYYYYYYYYYYYYYYY"] {
            state.pulled.insert(id.to_string());
        }
        state.note_hashes.insert("cap_01HZZZZZZZZZZZZZZZZZZZZZZZ".into(), sha("x"));
        state.note_hashes.insert("0b6f1c1e-6a7e-4c2a-9a63-6c9f0b1d2e3f".into(), sha("y"));
        mark_refused_edits_for_recheck(&mut state);
        assert_eq!(state.recheck.iter().map(String::as_str).collect::<Vec<_>>(), ["cap_01HZZZZZZZZZZZZZZZZZZZZZZZ"]);
        state.recheck.clear();
        mark_refused_edits_for_recheck(&mut state);
        assert!(state.recheck.is_empty());
    }

    #[tokio::test]
    async fn a_conflict_cut_short_after_the_copy_does_not_copy_twice() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let server_id = server_id();
        server_note(handle, &root, server_id.as_str(), "base");
        store::save_preview_transcript(handle, server_id.as_str(), "mine").unwrap();
        // The copy was made, then the app quit before the note took the newer text.
        write_local_note(handle, &root, "Note (this Mac's version)", "mine").unwrap();
        update_state(handle, |state| state.conflict_copies.insert(server_id.clone(), sha("mine"))).unwrap();
        let server = MockServer::start().await;
        Mock::given(method("PUT"))
            .respond_with(ResponseTemplate::new(409).set_body_json(serde_json::json!({ "text": "theirs", "sha256": sha("theirs") })))
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 1);
        assert_eq!(notes_titled(handle, "Note (this Mac's version)").len(), 1);
        assert_eq!(store::get(handle, server_id.as_str()).unwrap().unwrap().transcript.as_deref(), Some("theirs"));
    }

    #[tokio::test]
    async fn an_edit_that_could_not_go_up_stays_to_send_and_is_never_taken_as_synced() {
        let responses = [
            ResponseTemplate::new(409).set_body_json(serde_json::json!({ "error": "note is being edited elsewhere" })),
            // A conflict body that does not hash to its text is not trusted.
            ResponseTemplate::new(409).set_body_json(serde_json::json!({ "text": "theirs", "sha256": "0".repeat(64) })),
            ResponseTemplate::new(500),
            ResponseTemplate::new(429).insert_header("retry-after", "60"),
            ResponseTemplate::new(403),
        ];
        for (n, response) in responses.into_iter().enumerate() {
            let (app, scratch) = app();
            let handle = app.handle();
            let root = scratch.0.join("Recordings");
            let server_id = server_id();
            server_note(handle, &root, server_id.as_str(), "base");
            store::save_preview_transcript(handle, server_id.as_str(), "mine").unwrap();
            let server = MockServer::start().await;
            Mock::given(method("PUT")).respond_with(response).mount(&server).await;
            let api = Api::new(server.uri()).unwrap();

            assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 0, "case {n}");
            let state = load_state(handle).unwrap();
            assert!(state.edited.contains(server_id.as_str()), "case {n}: still to send");
            assert_eq!(state.note_hashes.get(server_id.as_str()), None, "case {n}: not synced");
            assert!(state.unsent_edits.is_empty() && state.conflict_copies.is_empty(), "case {n}");
            assert_eq!(store::get(handle, server_id.as_str()).unwrap().unwrap().transcript.as_deref(), Some("mine"), "case {n}");
            assert!(notes_titled(handle, "Note (this Mac's version)").is_empty(), "case {n}");
            FAILED.forget(server_id.as_str());
        }
    }

    #[tokio::test]
    async fn a_network_failure_leaves_the_edit_to_send() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let server_id = server_id();
        server_note(handle, &root, server_id.as_str(), "base");
        store::save_preview_transcript(handle, server_id.as_str(), "mine").unwrap();
        // Nothing listens there.
        let api = Api::new("http://127.0.0.1:9".to_string()).unwrap();
        assert_eq!(send_edits(handle, &api, "token", &root).await.unwrap(), 0);
        let state = load_state(handle).unwrap();
        assert!(state.edited.contains(server_id.as_str()) && !state.note_hashes.contains_key(server_id.as_str()));
        FAILED.forget(server_id.as_str());
    }

    #[tokio::test]
    async fn a_note_over_the_server_limit_is_never_sent() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let id = uuid::Uuid::new_v4().to_string();
        note(handle, &root, &id, &"x".repeat(MAX_NOTE_BYTES as usize + 1));
        let server = MockServer::start().await;
        Mock::given(method("POST")).and(path("/api/devices/captures")).respond_with(ResponseTemplate::new(201)).expect(0).mount(&server).await;
        let api = Api::new(server.uri()).unwrap();

        assert_eq!(upload(handle, &api, "token").await.unwrap(), 0);
        assert!(load_state(handle).unwrap().unsendable.contains(&id));
    }

    #[tokio::test]
    async fn an_upload_answers_with_the_library_id_whether_or_not_it_was_there() {
        let (_app, scratch) = app();
        let file = scratch.0.join("clip.md");
        std::fs::write(&file, "https://example.com").unwrap();
        for (status, body) in [(201, serde_json::json!({ "id": "cap_1" })), (200, serde_json::json!({ "id": "cap_1", "idempotent": true }))] {
            let server = MockServer::start().await;
            Mock::given(method("POST")).and(path("/api/devices/captures")).respond_with(ResponseTemplate::new(status).set_body_json(body)).mount(&server).await;
            let api = Api::new(server.uri()).unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            assert_eq!(stored_id(send_file(&api, "token", &id, "Link", 1, &file, NOTE_TYPE, MAX_NOTE_BYTES).await), Ok("cap_1".into()));
        }
        // An empty file is never sent.
        std::fs::write(&file, "").unwrap();
        let api = Api::new("http://127.0.0.1:9".to_string()).unwrap();
        assert!(stored_id(send_file(&api, "token", "id", "Link", 1, &file, NOTE_TYPE, MAX_NOTE_BYTES).await).is_err());
    }

    #[tokio::test]
    async fn a_note_from_another_mac_arrives_as_a_note() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let theirs = uuid::Uuid::new_v4().to_string();
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/devices/captures"))
            .respond_with(listing(serde_json::json!([
                { "id": "cap_note", "kind": "note", "clientCaptureId": theirs, "title": "Groceries", "contentType": "text/markdown", "bytes": 23, "createdAt": 1_700_000_100_000_i64, "deviceName": "MacBook Air" }
            ])))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/devices/captures/cap_note"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes("# Groceries\n\n- oat milk".as_bytes().to_vec()))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST")).and(path("/api/devices/captures")).respond_with(ResponseTemplate::new(201)).expect(0).mount(&server).await;
        let api = Api::new(server.uri()).unwrap();

        assert_eq!(run(handle, &api, "token", &root).await.unwrap(), 1);
        let pulled = store::get(handle, &theirs).unwrap().expect("in the history");
        assert_eq!(pulled.source, "note");
        assert_eq!(pulled.title, "Groceries");
        assert_eq!(pulled.transcript.as_deref(), Some("# Groceries\n\n- oat milk"));
        let folder = PathBuf::from(pulled.folder_path.unwrap());
        assert_eq!(std::fs::read_to_string(folder.join("note.md")).unwrap(), "# Groceries\n\n- oat milk");
        assert_eq!(origins(handle).get(&theirs).map(String::as_str), Some("MacBook Air"));
        assert_eq!(run(handle, &api, "token", &root).await.unwrap(), 0, "already here, and not sent back");
    }

    #[tokio::test]
    async fn a_note_an_agent_saved_keeps_the_agents_name() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/devices/captures"))
            .respond_with(listing(serde_json::json!([
                { "id": "cap_agent", "kind": "note", "title": "Handoff", "contentType": "text/markdown", "bytes": 4, "createdAt": 1_700_000_100_000_i64, "deviceName": null, "savedBy": "Claude Code" }
            ])))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/devices/captures/cap_agent"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"Done".to_vec()))
            .expect(1)
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();
        let name = || saved_by(handle).get("cap_agent").cloned();

        assert_eq!(pull(handle, &api, "token", &root).await.unwrap(), 1);
        assert_eq!(name().as_deref(), Some("Claude Code"));

        // One brought in by a build that did not keep the name gets it on the next pass.
        update_state(handle, |state| state.saved_by.clear()).unwrap();
        assert_eq!(pull(handle, &api, "token", &root).await.unwrap(), 0, "already here");
        assert_eq!(name().as_deref(), Some("Claude Code"));

        assert!(dismiss(handle, "cap_agent").unwrap());
        assert_eq!(name(), None);
    }

    #[tokio::test]
    async fn an_image_from_another_mac_arrives_once_with_its_device_and_stays_deleted() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let own = uuid::Uuid::new_v4().to_string();
        screenshot(handle, &root, &own);
        let theirs = uuid::Uuid::new_v4().to_string();
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/devices/captures"))
            .respond_with(listing(serde_json::json!([
                { "id": "cap_own", "clientCaptureId": own, "title": "Screenshot", "contentType": "image/png", "bytes": 9, "createdAt": 1_700_000_000_000_i64, "deviceName": "This Mac" },
                { "id": "cap_theirs", "clientCaptureId": theirs, "title": "Pasted image", "contentType": "image/png", "bytes": 3, "transcript": "Hello", "createdAt": 1_700_000_100_000_i64, "deviceName": "MacBook Air" }
            ])))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/devices/captures/cap_theirs"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"png".to_vec()))
            .expect(1)
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        assert_eq!(pull(handle, &api, "token", &root).await.unwrap(), 1);
        let pulled = store::get(handle, &theirs).unwrap().expect("in the history");
        assert_eq!(pulled.source, "image");
        assert_eq!(pulled.transcript.as_deref(), Some("Hello"));
        let folder = PathBuf::from(pulled.folder_path.unwrap());
        assert_eq!(std::fs::read(folder.join("image.png")).unwrap(), b"png");
        assert_eq!(origins(handle).get(&theirs).map(String::as_str), Some("MacBook Air"));

        assert_eq!(pull(handle, &api, "token", &root).await.unwrap(), 0, "already here");

        assert!(dismiss(handle, &theirs).unwrap());
        store::remove(handle, &theirs).unwrap();
        assert_eq!(pull(handle, &api, "token", &root).await.unwrap(), 0, "deleted on this Mac");
    }

    #[tokio::test]
    async fn a_pulled_image_is_not_uploaded_back() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let theirs = uuid::Uuid::new_v4().to_string();
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/devices/captures"))
            .respond_with(listing(serde_json::json!([
                { "id": "cap_theirs", "clientCaptureId": theirs, "title": "Screenshot", "contentType": "image/png", "bytes": 3, "createdAt": 1_700_000_100_000_i64 }
            ])))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/devices/captures/cap_theirs"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"png".to_vec()))
            .mount(&server)
            .await;
        Mock::given(method("POST")).and(path("/api/devices/captures")).respond_with(ResponseTemplate::new(201)).expect(0).mount(&server).await;
        let api = Api::new(server.uri()).unwrap();

        assert_eq!(run(handle, &api, "token", &root).await.unwrap(), 1);
        assert_eq!(run(handle, &api, "token", &root).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn an_image_the_server_cannot_take_is_not_retried() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let id = uuid::Uuid::new_v4().to_string();
        screenshot(handle, &root, &id);
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/devices/captures"))
            .respond_with(ResponseTemplate::new(415))
            .expect(1)
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        upload(handle, &api, "token").await.unwrap();
        upload(handle, &api, "token").await.unwrap();
        assert!(load_state(handle).unwrap().unsendable.contains(&id));
    }

    #[tokio::test]
    async fn a_429_pauses_uploads_for_as_long_as_the_server_asks() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let first = uuid::Uuid::new_v4().to_string();
        let second = uuid::Uuid::new_v4().to_string();
        screenshot(handle, &root, &first);
        screenshot(handle, &root, &second);
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/devices/captures"))
            .respond_with(ResponseTemplate::new(429).insert_header("retry-after", "120"))
            .expect(1)
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        let before = now_ms();
        assert_eq!(upload(handle, &api, "token").await.unwrap(), 0);
        let state = load_state(handle).unwrap();
        let until = state.paused_until.expect("paused");
        assert!(until >= before + 120_000 && until <= now_ms() + 120_000);
        assert!(state.upload_retry.is_empty(), "nothing counts against the images");
        assert_eq!(state.upload_mark, 0);
        assert_eq!(upload(handle, &api, "token").await.unwrap(), 0, "still paused: nothing sent");
    }

    #[tokio::test]
    async fn a_403_pauses_uploads_until_the_account_changes() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let id = uuid::Uuid::new_v4().to_string();
        screenshot(handle, &root, &id);
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/devices/captures"))
            .respond_with(ResponseTemplate::new(403))
            .expect(2)
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        assert_eq!(upload(handle, &api, "token").await.unwrap(), 0);
        assert_eq!(upload(handle, &api, "token").await.unwrap(), 0, "same account: not asked again");
        let state = load_state(handle).unwrap();
        let refused = state.refused.expect("refused");
        assert_ne!(refused.credential, "token", "only a hash of the token is kept");
        assert!(!std::fs::read_to_string(STATE.path(handle).unwrap()).unwrap().contains("\"token\""));
        assert_eq!(upload(handle, &api, "another-token").await.unwrap(), 0, "signed in again: tried again");
    }

    #[tokio::test]
    async fn the_mark_moves_past_uploaded_images_and_each_upload_says_its_size() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        for _ in 0..3 {
            screenshot(handle, &root, &uuid::Uuid::new_v4().to_string());
        }
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/devices/captures"))
            .and(header("content-length", "9"))
            .respond_with(ResponseTemplate::new(201).set_body_json(serde_json::json!({ "id": "cap" })))
            .expect(3)
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        assert_eq!(upload(handle, &api, "token").await.unwrap(), 3);
        assert_eq!(load_state(handle).unwrap().upload_mark, store::last_row(handle).unwrap());
        assert_eq!(upload(handle, &api, "token").await.unwrap(), 0);
    }

    #[tokio::test]
    async fn a_server_error_schedules_a_later_retry_without_holding_the_mark_back() {
        let (app, scratch) = app();
        let handle = app.handle();
        let root = scratch.0.join("Recordings");
        let id = uuid::Uuid::new_v4().to_string();
        screenshot(handle, &root, &id);
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/devices/captures"))
            .respond_with(ResponseTemplate::new(503))
            .expect(1)
            .mount(&server)
            .await;
        let api = Api::new(server.uri()).unwrap();

        let before = now_ms();
        assert_eq!(upload(handle, &api, "token").await.unwrap(), 0);
        let state = load_state(handle).unwrap();
        let retry = state.upload_retry.get(&id).expect("scheduled");
        assert_eq!(retry.attempts, 1);
        assert!(retry.at >= before + 60_000);
        assert_eq!(state.upload_mark, store::last_row(handle).unwrap());
        assert_eq!(upload(handle, &api, "token").await.unwrap(), 0, "not due yet");
        assert_eq!(retry_delay_ms(2), 120_000);
        assert_eq!(retry_delay_ms(40), DAY_MS);
    }
}
