//! The native menu opens Do. MCP can queue browser proposals for local
//! review, query their status or stop them. Only the native UI can approve.
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::mpsc::{sync_channel, SyncSender, TrySendError};
use std::sync::{LazyLock, Mutex};
use tokio::sync::oneshot;
use uuid::Uuid;

type Replies = HashMap<Uuid, oneshot::Sender<Value>>;
static REPLIES: LazyLock<Mutex<Replies>> = LazyLock::new(Mutex::default);

fn request(name: &str, args: &Value, request_id: Uuid) -> Result<String, String> {
    let mut message = json!({"request":request_id,"operation":name});
    match name {
        "browser_propose" => {
            let steps = args["steps"]
                .as_str()
                .filter(|s| !s.trim().is_empty() && s.len() <= 3000)
                .ok_or("Provide 1–3000 bytes of browser steps.")?;
            message["steps"] = json!(steps);
        }
        "browser_status" | "browser_stop" => {
            let job = args["job"]
                .as_str()
                .and_then(|s| Uuid::parse_str(s).ok())
                .ok_or("Invalid job ID.")?;
            message["job"] = json!(job);
        }
        _ => return Err("Unknown workspace operation.".into()),
    }
    Ok(format!("{message}\n"))
}

pub async fn browser(app: &AppHandle, name: &str, args: &Value) -> Result<Value, String> {
    let id = Uuid::new_v4();
    let line = request(name, args, id)?;
    let (tx, rx) = oneshot::channel();
    let app = app.clone();
    let result = tokio::time::timeout(std::time::Duration::from_secs(8), async move {
        REPLIES
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, tx);
        tokio::task::spawn_blocking(move || open(&app, &line))
            .await
            .map_err(|e| e.to_string())??;
        rx.await.map_err(|e| e.to_string())
    })
    .await;
    REPLIES
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
    let reply = result.map_err(|_| {
        if name == "browser_propose" {
            format!("Submission uncertain. Check browser_status for job {id} and the Do menu before retrying.")
        } else {
            "Do timed out. Check browser_status before retrying.".to_string()
        }
    })??;
    if let Some(error) = reply["error"].as_str() {
        return Err(error.to_owned());
    }
    Ok(reply["result"].clone())
}

use tauri::AppHandle;

struct Panel {
    generation: Uuid,
    sender: SyncSender<String>,
}
static PANEL: Mutex<Option<Panel>> = Mutex::new(None);

pub fn show(app: &AppHandle) {
    if crate::panel::is_visible(app) {
        let _ = crate::panel::hide(app);
    }
    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(error) = open(&app, "show\n") {
            use tauri_plugin_dialog::DialogExt;
            app.dialog().message(error).title("Eavesy Do").show(|_| {});
        }
    });
}

fn open(app: &AppHandle, line: &str) -> Result<(), String> {
    let mut panel = PANEL.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(current) = panel.as_ref() {
        match current.sender.try_send(line.to_owned()) {
            Ok(()) => return Ok(()),
            Err(TrySendError::Full(_)) => {
                return Err("Do is busy. Wait for the current requests.".into())
            }
            Err(TrySendError::Disconnected(_)) => {}
        }
    }
    let mut child = Command::new(crate::audio::capture_bin(app)?)
        .arg("--do-service")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| error.to_string())?;
    let mut pipe = child.stdin.take().ok_or("Do input unavailable")?;
    let (sender, receiver) = sync_channel::<String>(16);
    sender
        .try_send(line.to_owned())
        .map_err(|e| e.to_string())?;
    let generation = Uuid::new_v4();
    *panel = Some(Panel { generation, sender });
    drop(panel);
    std::thread::spawn(move || {
        for line in receiver {
            if pipe.write_all(line.as_bytes()).is_err() {
                break;
            }
        }
    });
    std::thread::spawn(move || {
        if let Some(events) = child.stdout.take() {
            for event in BufReader::new(events).lines().map_while(Result::ok) {
                // No app names, button contents or spoken instructions in Activity.
                let actor = if event.starts_with("agent.") {
                    "Local agent"
                } else {
                    "You"
                };
                let event = event.strip_prefix("agent.").unwrap_or(&event);
                if let Ok(reply) = serde_json::from_str::<Value>(event) {
                    if let Some(id) = reply["request"]
                        .as_str()
                        .and_then(|s| Uuid::parse_str(s).ok())
                    {
                        if let Some(tx) = REPLIES
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&id)
                        {
                            let _ = tx.send(reply);
                        }
                    }
                } else if event == "typed" {
                    super::log(
                        actor,
                        "desktop.type",
                        "Entered text in Eavesy Do",
                        "accepted",
                        None,
                    );
                } else if event == "pressed" {
                    super::log(
                        actor,
                        "desktop.press",
                        "Pressed a button in Eavesy Do",
                        "accepted",
                        None,
                    );
                }
            }
        }
        {
            let mut panel = PANEL.lock().unwrap_or_else(|e| e.into_inner());
            if panel.as_ref().is_some_and(|p| p.generation == generation) {
                *panel = None;
            }
        }
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_propose_status_and_stop_cross_the_pipe() {
        let id = Uuid::new_v4();
        let args = json!({"steps": "visit example.org\nshow", "approve":true,"profile":"Work"});
        let line = request("browser_propose", &args, id).unwrap();
        assert_eq!(line.lines().count(), 1);
        let message: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(
            message,
            json!({"request":id,"steps":args["steps"],"operation":"browser_propose"})
        );
        assert!(request("browser_approve", &args, id).is_err());
        assert!(request("browser_stop", &args, id).is_err());
        assert!(request("browser_status", &json!({"job":id}), id).is_ok());
    }
}
