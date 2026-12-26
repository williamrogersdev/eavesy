//! The Mac link: a cloud agent on your Eavesy connection (a Claude project, say)
//! asks for something, and this Mac picks it up over its own signed-in
//! connection (docs/plans/agent-architecture.md, "Mac link authentication").
//!
//! Off until you turn on cloud access in Settings. The live socket (live.rs)
//! only says that something is waiting; what it is comes from the server,
//! which hands each request to one Mac, once. The only thing an agent can ask
//! for today is whether this Mac answers.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::LazyLock;
use std::time::Duration;

use serde::Deserialize;
use tauri::AppHandle;
use tokio::sync::Notify;

use crate::settings::{self, Credential};

/// How often waiting requests are asked for without a wake-up, in case one was missed.
const FALLBACK: Duration = Duration::from_secs(5 * 60);
/// The wait after a failed try.
const ERROR_PAUSE: Duration = Duration::from_secs(15);
const REQUEST_LIMIT: Duration = Duration::from_secs(10);

static WAKE: LazyLock<Notify> = LazyLock::new(Notify::new);
/// The server may think cloud access is on here: it asked, you just changed it,
/// or the app just started and an earlier "off" may never have got through.
static TELL: AtomicBool = AtomicBool::new(true);

#[derive(Debug, Deserialize)]
struct Pickup {
    requests: Vec<Request>,
}

#[derive(Debug, Deserialize)]
struct Request {
    id: String,
    operation: String,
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
    let response = send(credential, reqwest::Method::POST, "/api/agents/mac", None).await?;
    let pickup: Pickup = response.json().await.map_err(|error| error.without_url().to_string())?;
    for request in pickup.requests {
        // Checked again for each: turned off meanwhile, nothing more is answered.
        let status = outcome(&request.operation, settings::load(app).cloud_access());
        let path = format!("/api/agents/mac/{}", request.id);
        if let Err(error) = send(credential, reqwest::Method::POST, &path, Some(serde_json::json!({ "status": status }))).await {
            // The agent stopped waiting, or the network went. Never tried again.
            tracing::debug!("mac link: answer: {error}");
        }
    }
    Ok(())
}

/// What this Mac answers. Anything it doesn't know is refused, never guessed at.
fn outcome(operation: &str, on: bool) -> &'static str {
    if on && operation == "check" {
        "done"
    } else {
        "failed"
    }
}

async fn send(credential: &Credential, method: reqwest::Method, path: &str, body: Option<serde_json::Value>) -> Result<reqwest::Response, String> {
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

    #[test]
    fn only_a_check_is_answered_and_only_while_on() {
        assert_eq!(outcome("check", true), "done");
        assert_eq!(outcome("check", false), "failed");
        assert_eq!(outcome("mac_propose", true), "failed");
        assert_eq!(outcome("", true), "failed");
    }

    #[test]
    fn cloud_access_is_off_until_turned_on() {
        assert!(!settings::Settings::default().cloud_access());
    }

    #[test]
    fn a_newer_servers_request_still_reads() {
        let pickup: Pickup = serde_json::from_str(r#"{"requests":[{"id":"r1","operation":"later","source":"Claude","extra":1}]}"#).unwrap();
        assert_eq!(outcome(&pickup.requests[0].operation, true), "failed");
    }
}
