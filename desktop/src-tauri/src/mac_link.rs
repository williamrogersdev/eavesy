//! The Mac link: a cloud agent on your Eavesy connection (a Claude project, say)
//! asks for something, and this Mac picks it up over its own signed-in
//! connection (docs/plans/agent-architecture.md, "Mac link authentication").
//!
//! Off until you turn on cloud access in Settings. The live socket (live.rs)
//! only says that something is waiting; what it is comes from the server,
//! which hands each request to one Mac, once. An agent can ask whether this Mac
//! answers, and for one of your apps. That puts up the same card as a local
//! agent's request (Do/MacTask.swift): it gets an app only by your yes.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::AppHandle;
use tokio::sync::Notify;
use uuid::Uuid;

use crate::settings::{self, Credential};

/// How often waiting requests are asked for without a wake-up, in case one was missed.
const FALLBACK: Duration = Duration::from_secs(5 * 60);
/// The wait after a failed try.
const ERROR_PAUSE: Duration = Duration::from_secs(15);
const REQUEST_LIMIT: Duration = Duration::from_secs(10);
/// The server takes 1.5 MB, and a picture of a window is well under it.
const ANSWER_LIMIT: usize = 1_400_000;
const ERROR_CHARS: usize = 1000;
/// How many app tasks are remembered. Four can be open at once; the rest ended
/// without this Mac being asked about them since, and the server says to forget
/// those after two hours. Past this, no new ones start.
const JOBS_KEPT: usize = 64;
/// The app tools a cloud agent can call here. Shells, secrets and the rest of
/// what a local agent has aren't among them.
const APP_TOOLS: [&str; 11] =
    ["mac_propose", "mac_status", "mac_wait", "mac_look", "mac_scroll", "mac_act", "mac_picture", "mac_click", "mac_key", "mac_point", "mac_stop"];

static WAKE: LazyLock<Notify> = LazyLock::new(Notify::new);
/// The server may think cloud access is on here: it asked, you just changed it,
/// or the app just started and an earlier "off" may never have got through.
static TELL: AtomicBool = AtomicBool::new(true);
/// The app tasks cloud agents started since Eavesy opened, oldest first. They
/// end when cloud access is turned off or their connection is revoked.
static JOBS: LazyLock<Mutex<Vec<Uuid>>> = LazyLock::new(Mutex::default);

#[derive(Debug, Deserialize)]
struct Pickup {
    requests: Vec<Request>,
    /// Tasks whose connection can't reach this Mac any more.
    #[serde(default)]
    ended: Vec<Uuid>,
}

#[derive(Debug, Deserialize)]
struct Request {
    id: Uuid,
    operation: String,
    /// The connection's name, as the server has it.
    #[serde(default)]
    source: String,
    #[serde(default)]
    args: Value,
}

/// A cloud agent asked for something.
pub fn asked() {
    TELL.store(true, Ordering::SeqCst);
    WAKE.notify_one();
}

/// The live connection is up: pick up anything that came while it wasn't. One
/// small request per connection, and reconnecting already slows down.
pub fn connected() {
    WAKE.notify_one();
}

/// Turning it on tells the server this Mac can be reached; turning it off, that it can't.
#[tauri::command]
pub fn set_cloud_access(app: AppHandle, enabled: bool) -> Result<(), String> {
    settings::update(&app, |config| config.cloud_access = Some(enabled))?;
    asked();
    Ok(())
}

/// Answers cloud agents for as long as the app runs. One pass at a time, so
/// turning cloud access on and off quickly ends as you left it.
pub async fn run(app: AppHandle) {
    // Agents ask about a Mac, so other computers never answer.
    if !cfg!(target_os = "macos") {
        return;
    }
    let mut wait = Duration::ZERO;
    loop {
        let _ = tokio::time::timeout(wait, WAKE.notified()).await;
        wait = match pass(&app).await {
            Ok(()) => FALLBACK,
            Err(error) => {
                tracing::debug!("mac link: {error}");
                ERROR_PAUSE
            }
        };
    }
}

async fn pass(app: &AppHandle) -> Result<(), String> {
    let told = TELL.swap(false, Ordering::SeqCst);
    let Some(credential) = settings::device_credential(app) else { return Ok(()) };
    let on = settings::load(app).cloud_access();
    if !on {
        end(app, jobs()).await;
    }
    if !on && !told {
        return Ok(());
    }
    let result = if on { pick_up(app, &credential).await } else { send(&credential, reqwest::Method::DELETE, "/api/agents/mac", None).await.map(drop) };
    if result.is_err() && told {
        TELL.store(true, Ordering::SeqCst);
    }
    result
}

async fn pick_up(app: &AppHandle, credential: &Credential) -> Result<(), String> {
    let asks = json!({ "apps": true, "jobs": jobs() });
    let response = send(credential, reqwest::Method::POST, "/api/agents/mac", Some(asks)).await?;
    let pickup: Pickup = response.json().await.map_err(|error| error.without_url().to_string())?;
    end(app, pickup.ended).await;
    // Side by side: one that waits for a change mustn't hold up the rest.
    for request in pickup.requests {
        tauri::async_runtime::spawn(serve(app.clone(), credential.clone(), request));
    }
    Ok(())
}

async fn serve(app: AppHandle, credential: Credential, request: Request) {
    let on = || settings::load(&app).cloud_access();
    let mut result = match refusal(&request, on(), &jobs()) {
        Some(why) => Err(why.to_owned()),
        None if request.operation == "check" => Ok(Value::Null),
        None => {
            let asks = request.operation == "mac_propose";
            // Before it asks, so turning cloud access off ends this one too.
            if asks && !remember(request.id) {
                Err("Too many app requests were left unfinished. End yours with mac_stop, or ask again later.".to_owned())
            } else {
                let result = use_app(&app, &request).await;
                let task = if asks { Some(request.id) } else { job(&request) };
                if let Some(id) = task.filter(|_| over(asks, &result)) {
                    forget(id);
                }
                result
            }
        }
    };
    // Turned off meanwhile: nothing more leaves this Mac, and the task ends.
    if !on() {
        end(&app, jobs()).await;
        result = Err(OFF.to_owned());
    }
    let path = format!("/api/agents/mac/{}", request.id);
    if let Err(error) = send(&credential, reqwest::Method::POST, &path, Some(answer(result))).await {
        // The agent stopped waiting, or the network went. Never tried again.
        tracing::debug!("mac link: answer: {error}");
    }
}

/// What Do says about a task it doesn't have (MacTask.swift).
const UNKNOWN: &str = "Unknown or expired task.";
const OFF: &str = "Cloud access was turned off on the Mac.";

/// Why this Mac won't do it. Anything it doesn't know is refused, never guessed at.
fn refusal(request: &Request, on: bool, jobs: &[Uuid]) -> Option<&'static str> {
    if !on {
        return Some(OFF);
    }
    match request.operation.as_str() {
        "check" | "mac_propose" => None,
        // Only tasks that came this way: never a local agent's.
        name if APP_TOOLS.contains(&name) => {
            job(request).is_none_or(|id| !jobs.contains(&id)).then_some(UNKNOWN)
        }
        _ => Some("This Mac doesn't know how to do that. Its Eavesy may need an update."),
    }
}

/// The task a call is about.
fn job(request: &Request) -> Option<Uuid> {
    request.args["job"].as_str().and_then(|id| Uuid::parse_str(id).ok())
}

/// Whether there's no task after this answer: it was refused, or it ended.
fn over(asks: bool, result: &Result<Value, String>) -> bool {
    match result {
        // MacTask.swift names the app of an open task, and only says how a closed one ended.
        Ok(result) => !asks && result["state"].is_string() && result["app"].is_null(),
        // A call that failed leaves the task as it was, unless Do no longer has it.
        Err(error) => asks || error == UNKNOWN,
    }
}

/// What goes back to the server.
fn answer(result: Result<Value, String>) -> Value {
    let error = match result {
        Ok(Value::Null) => return json!({ "status": "done" }),
        Ok(result) if result.to_string().len() <= ANSWER_LIMIT => return json!({ "status": "done", "result": result }),
        Ok(_) => "That's too much to send. Use mac_look with find for part of it.".to_owned(),
        Err(error) => error,
    };
    json!({ "status": "failed", "error": error.chars().take(ERROR_CHARS).collect::<String>() })
}

fn jobs() -> Vec<Uuid> {
    JOBS.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// False when there's no room: a task that may be open is never dropped, or
/// nothing could end it.
fn remember(id: Uuid) -> bool {
    let mut jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    let room = jobs.len() < JOBS_KEPT;
    if room {
        jobs.push(id);
    }
    room
}

fn forget(id: Uuid) {
    JOBS.lock().unwrap_or_else(|e| e.into_inner()).retain(|job| *job != id);
}

/// Gives the apps back and forgets the tasks.
async fn end(app: &AppHandle, ended: Vec<Uuid>) {
    for id in ended {
        stop_app(app, id).await;
        forget(id);
    }
}

#[cfg(target_os = "macos")]
async fn use_app(app: &AppHandle, request: &Request) -> Result<Value, String> {
    crate::assistant::desktop_control::cloud(app, &request.operation, &request.args, request.id, request.source.clone()).await
}

#[cfg(not(target_os = "macos"))]
async fn use_app(_app: &AppHandle, _request: &Request) -> Result<Value, String> {
    Err("Only a Mac can do this.".to_owned())
}

#[cfg(target_os = "macos")]
async fn stop_app(app: &AppHandle, id: Uuid) {
    use crate::assistant::desktop_control;
    // Without Do running, its tasks are gone already.
    if desktop_control::running() {
        // One that's over already says so, which is fine.
        let _ = desktop_control::browser(app, "mac_stop", &json!({ "job": id })).await;
    }
}

#[cfg(not(target_os = "macos"))]
async fn stop_app(_app: &AppHandle, _id: Uuid) {}

async fn send(credential: &Credential, method: reqwest::Method, path: &str, body: Option<Value>) -> Result<reqwest::Response, String> {
    let client = crate::sync::http_client().map_err(|error| error.to_string())?;
    let mut request = client
        .request(method, crate::base_url::join(&credential.base, path))
        .timeout(REQUEST_LIMIT)
        .bearer_auth(&credential.token);
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.map_err(|error| error.without_url().to_string())?;
    if response.status().is_success() {
        Ok(response)
    } else {
        Err(format!("the server answered {}", response.status()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked_for(operation: &str, args: Value) -> Request {
        Request { id: Uuid::new_v4(), operation: operation.into(), source: "Claude".into(), args }
    }

    #[test]
    fn nothing_is_done_while_cloud_access_is_off() {
        for operation in ["check", "mac_propose", "mac_stop"] {
            assert_eq!(refusal(&asked_for(operation, json!({})), false, &[]), Some(OFF));
        }
        assert_eq!(refusal(&asked_for("check", Value::Null), true, &[]), None);
        assert_eq!(refusal(&asked_for("mac_propose", json!({})), true, &[]), None);
    }

    #[test]
    fn a_cloud_agent_reaches_only_tasks_that_came_from_the_cloud() {
        let (mine, local) = (Uuid::new_v4(), Uuid::new_v4());
        // Do writes job IDs in capitals.
        let own = json!({ "job": mine.to_string().to_uppercase() });
        assert_eq!(refusal(&asked_for("mac_act", own), true, &[mine]), None);
        assert!(refusal(&asked_for("mac_act", json!({ "job": local })), true, &[mine]).is_some());
        assert!(refusal(&asked_for("mac_look", json!({})), true, &[mine]).is_some());
    }

    #[test]
    fn a_task_that_may_be_open_is_never_dropped() {
        let kept: Vec<Uuid> = (0..JOBS_KEPT).map(|_| Uuid::new_v4()).collect();
        assert!(kept.iter().all(|id| remember(*id)));
        assert!(!remember(Uuid::new_v4()));
        assert_eq!(jobs(), kept);
        forget(kept[3]);
        assert!(remember(Uuid::new_v4()));
        jobs().into_iter().for_each(forget);
    }

    #[test]
    fn a_task_is_forgotten_once_it_ended() {
        for state in ["stopped", "stopped by the person", "declined", "given to another agent", "failed: no window"] {
            assert!(over(false, &Ok(json!({ "state": state }))));
        }
        for open in [json!({ "state": "ready", "app": "Linear" }), json!({ "state": "a new one", "app": "Linear" }), json!({ "cursor": "a", "unchanged": true })] {
            assert!(!over(false, &Ok(open)));
        }
        for asked in ["awaiting_user", "uncertain"] {
            assert!(!over(true, &Ok(json!({ "job": Uuid::new_v4(), "state": asked }))));
        }
        assert!(over(false, &Err(UNKNOWN.into())));
        // A refused call leaves the task as it was. A refused request never made one.
        assert!(!over(false, &Err("That view is out of date.".into())));
        assert!(over(true, &Err("No app with that name.".into())));
    }

    #[test]
    fn what_only_a_local_agent_has_is_refused() {
        let job = Uuid::new_v4();
        for operation in ["browser_propose", "virtual_mac_propose", "mac_approve", "mac_secret_copy", "mac_secret_paste", "later", ""] {
            assert!(refusal(&asked_for(operation, json!({ "job": job })), true, &[job]).is_some());
        }
    }

    #[test]
    fn an_answer_is_a_result_or_a_short_reason() {
        assert_eq!(answer(Ok(Value::Null)), json!({ "status": "done" }));
        assert_eq!(answer(Ok(json!({ "state": "ready" }))), json!({ "status": "done", "result": { "state": "ready" } }));
        assert_eq!(answer(Ok(json!("x".repeat(ANSWER_LIMIT))))["status"], "failed");
        let long = answer(Err("é".repeat(5000)));
        assert_eq!(long["error"].as_str().unwrap().chars().count(), ERROR_CHARS);
    }

    #[test]
    fn cloud_access_is_off_until_turned_on() {
        assert!(!settings::Settings::default().cloud_access());
    }

    #[test]
    fn a_newer_servers_request_still_reads() {
        let line = r#"{"requests":[{"id":"6f9b1c1e-6f0e-4b7e-9f55-0a4b0a1f2c3d","operation":"later","source":"Claude","extra":1}]}"#;
        let pickup: Pickup = serde_json::from_str(line).unwrap();
        assert!(pickup.ended.is_empty());
        assert!(refusal(&pickup.requests[0], true, &[]).is_some());
    }
}
