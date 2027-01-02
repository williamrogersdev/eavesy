//! The native menu opens Do. MCP can queue workspace proposals for local
//! review, query their status or stop them. Only the native UI can approve.
use crate::workspace_mcp::Caller;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::os::fd::AsRawFd;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::{LazyLock, Mutex};
use tokio::sync::oneshot;
use uuid::Uuid;

type Replies = HashMap<Uuid, oneshot::Sender<Value>>;
static REPLIES: LazyLock<Mutex<Replies>> = LazyLock::new(Mutex::default);

/// How the answer starts when Do didn't confirm a request in time.
const UNCERTAIN: &str = "Submission uncertain";

/// The keys `mac_key` takes, as MacKey in MacScreen.swift spells them.
pub const KEYS: [&str; 12] = ["return", "escape", "tab", "up", "down", "left", "right", "page_up", "page_down", "home", "end", "delete"];
/// What a shortcut holds down.
pub const MODIFIERS: [&str; 4] = ["command", "shift", "option", "control"];

/// How Do can tell that you did what `mac_point` shows, as MacUntil in MacPointer.swift spells them.
pub const UNTIL: [&str; 4] = ["press", "filled", "copied", "done"];
/// The longest note beside the arrow.
pub const NOTE_CHARS: usize = 140;

/// What an agent hears when you move passwords and keys yourself.
const SECRETS_OFF: &str = "The user moves passwords and keys themselves. Show them where with mac_point: first what to copy, with until copied, then where it goes, with until filled.";

/// Moves a password or key, which you can turn off.
fn moves_secrets(name: &str) -> bool {
    matches!(name, "mac_secret_copy" | "mac_secret_paste")
}

/// A tool's result for an MCP client. A picture goes in its own block, so the
/// model sees it rather than reading its bytes as text.
pub fn tool_result(mut result: Value) -> Value {
    let picture = result.as_object_mut().and_then(|result| result.remove("untrustedPicture"));
    let mut blocks = Vec::new();
    if let Some(picture) = picture {
        result["picture"] = json!({"width": picture["width"], "height": picture["height"]});
        blocks.push(json!({"type": "image", "data": picture["data"], "mimeType": picture["mimeType"]}));
    }
    blocks.insert(0, json!({"type": "text", "text": result.to_string()}));
    json!({"content": blocks, "structuredContent": result})
}

/// An app you asked Eavesy itself to work in. `grant` is what your own words
/// already gave it, look or use, so its card needn't ask. Only Eavesy's conversation can
/// send this: nothing an agent passes in `args` reaches it.
fn own_app(app: &str, goal: &str, grant: Option<&str>, request_id: Uuid) -> Result<String, String> {
    let line = request("mac_propose", &json!({"app":app,"goal":goal}), request_id, true, None)?;
    let mut message: Value = serde_json::from_str(&line).map_err(|error| error.to_string())?;
    message["assistant"] = json!(true);
    if let Some(grant) = grant { message["grant"] = json!(grant); }
    Ok(format!("{message}\n"))
}

/// `agent` is who's asking, worked out from its process or its connection.
/// Nothing in `args` can set it.
fn request(name: &str, args: &Value, request_id: Uuid, assistant: bool, agent: Option<&Caller>) -> Result<String, String> {
    let mut message = json!({"request":request_id,"operation":name});
    match name {
        "browser_propose" | "virtual_mac_propose" => {
            let steps = args["steps"]
                .as_str()
                .filter(|s| !s.trim().is_empty() && s.len() <= 3000)
                .ok_or("Provide 1–3000 bytes of workflow steps.")?;
            message["steps"] = json!(steps);
            if assistant { message["assistant"] = json!(true); }
        }
        "mac_propose" => {
            for (key, limit) in [("app", 100), ("goal", 400)] {
                let text = args[key].as_str().map(str::trim).filter(|s| !s.is_empty() && s.chars().count() <= limit);
                message[key] = json!(text.ok_or_else(|| format!("Provide {key}, up to {limit} characters."))?);
            }
            if let Some(agent) = agent {
                message["agent"] = json!(agent.name);
                if let Some(folder) = &agent.folder { message["folder"] = json!(folder); }
                if agent.cloud { message["cloud"] = json!(true); }
                if let Some(trust) = agent.trust {
                    (message["level"], message["lasts"], message["stopped"]) = (json!(trust.level), json!(trust.lasts), json!(trust.stopped));
                }
            }
        }
        "mac_status" | "mac_wait" | "mac_look" | "mac_scroll" | "mac_picture" | "mac_click" | "mac_type" | "mac_drag" | "mac_key" | "mac_act" | "mac_stop" | "mac_point" | "mac_secret_copy" | "mac_secret_paste" => {
            let id = |key: &str| args[key].as_str().and_then(|s| Uuid::parse_str(s).ok());
            message["job"] = json!(id("job").ok_or("Invalid job ID.")?);
            if name == "mac_look" {
                if let Some(part) = args.get("part") {
                    message["part"] = json!(part.as_u64().filter(|n| (1..=5).contains(n)).ok_or("Part goes from 1 to 5.")?);
                }
                if let Some(find) = args.get("find") {
                    message["find"] = json!(find.as_str().map(str::trim).filter(|s| !s.is_empty() && s.chars().count() <= 100).ok_or("Say what to find, in up to 100 characters.")?);
                }
                if let Some(menus) = args.get("menus") {
                    message["menus"] = json!(menus.as_bool().ok_or("menus is true or false.")?);
                }
            }
            if name == "mac_scroll" {
                message["revision"] = json!(id("revision").ok_or("Missing window revision.")?);
                message["direction"] = json!(args["direction"].as_str().filter(|s| ["up", "down"].contains(s)).ok_or("Scroll up or down.")?);
                if let Some(index) = args.get("index") {
                    message["index"] = json!(index.as_u64().filter(|n| *n < 120).ok_or("Invalid control index.")?);
                }
            }
            if matches!(name, "mac_click" | "mac_type" | "mac_drag") {
                message["revision"] = json!(id("revision").ok_or("Missing window revision.")?);
                let ends: &[(&str, &str)] = if name == "mac_drag" { &[("x", "x"), ("y", "y"), ("to_x", "toX"), ("to_y", "toY")] } else { &[("x", "x"), ("y", "y")] };
                for (key, field) in ends {
                    message[*field] = json!(args[*key].as_u64().filter(|n| *n < 10_000).ok_or_else(|| format!("Give {key} in the picture's pixels."))?);
                }
            }
            if name == "mac_type" {
                message["value"] = json!(args["text"].as_str().filter(|s| !s.is_empty() && s.chars().count() <= 2000).ok_or("Give the text, up to 2,000 characters.")?);
            }
            if name == "mac_click" {
                if let Some(how) = args.get("how") {
                    message["how"] = json!(how.as_str().filter(|s| ["double", "right"].contains(s)).ok_or("how is double or right.")?);
                }
                if let Some(item) = args.get("item") {
                    if message["how"] != "right" {
                        return Err("item goes with how set to right.".into());
                    }
                    message["item"] = json!(item.as_str().filter(|s| !s.is_empty() && s.chars().count() <= 100).ok_or("Give the item as the menu showed it.")?);
                }
            }
            if name == "mac_key" {
                message["revision"] = json!(id("revision").ok_or("Missing window revision.")?);
                let with: Vec<&str> = match args.get("with") {
                    Some(with) => with.as_array().and_then(|with| with.iter().map(|one| one.as_str().filter(|s| MODIFIERS.contains(s))).collect()).ok_or("with takes command, shift, option and control.")?,
                    None => Vec::new(),
                };
                if with.iter().enumerate().any(|(i, one)| with[..i].contains(one)) {
                    return Err("with takes each key once.".into());
                }
                let sign = |s: &str| s.len() == 1 && s.bytes().all(|b| b.is_ascii_graphic());
                message["key"] = json!(args["key"].as_str().filter(|s| KEYS.contains(s) || (!with.is_empty() && sign(s))).ok_or("Unknown key.")?);
                if !with.is_empty() {
                    message["with"] = json!(with);
                }
                // Only Eavesy's own conversation knows which sites you named.
                if assistant {
                    if let Some(sites) = args.get("sites") {
                        message["sites"] = sites.clone();
                    }
                }
                if let Some(index) = args.get("index") {
                    message["index"] = json!(index.as_u64().filter(|n| *n < 120).ok_or("Invalid control index.")?);
                }
            }
            if name == "mac_act" {
                message["revision"] = json!(id("revision").ok_or("Missing window revision.")?);
                message["index"] = json!(args["index"].as_u64().filter(|n| *n < 120).ok_or("Invalid control index.")?);
                if args.get("value").is_some() {
                    message["value"] = json!(args["value"].as_str().filter(|s| !s.is_empty() && s.chars().count() <= 2000).ok_or("Invalid text.")?);
                }
                if let Some(select) = args.get("select") {
                    if message.get("value").is_some() {
                        return Err("Fill the field or select in it, not both at once.".into());
                    }
                    message["select"] = json!(select.as_str().filter(|s| !s.is_empty() && s.chars().count() <= 500).ok_or("Say which text to select, in up to 500 characters.")?);
                }
            }
            if name == "mac_point" || moves_secrets(name) {
                message["revision"] = json!(id("revision").ok_or("Missing window revision.")?);
                // Which one is where: a control, a secret, or a pixel in the picture.
                for (key, limit) in [("index", 120), ("secret", 20), ("x", 10_000), ("y", 10_000)] {
                    if let Some(value) = args.get(key).filter(|value| !value.is_null()) {
                        message[key] = json!(value.as_u64().filter(|n| *n < limit).ok_or_else(|| format!("Invalid {key}."))?);
                    }
                }
            }
            let given = |key: &str| message.get(key).is_some();
            if name == "mac_point" && (given("x") != given("y") || [given("index"), given("secret"), given("x")].iter().filter(|given| **given).count() != 1) {
                return Err("Point at one thing: a control's index, a secret's, or x and y in the picture.".into());
            }
            if name == "mac_secret_copy" && !given("secret") {
                return Err("Pass secret, its number in the view's secrets.".into());
            }
            if name == "mac_secret_paste" && given("index") == given("secret") {
                return Err("Say which field it goes in: secret, its number in the view's secrets, or a fill control's index.".into());
            }
            if name == "mac_point" {
                message["note"] = json!(args["note"].as_str().map(str::trim).filter(|s| !s.is_empty() && s.chars().count() <= NOTE_CHARS).ok_or("Say what to do there, in up to 140 characters.")?);
                if let Some(until) = args.get("until").filter(|until| !until.is_null()) {
                    message["until"] = json!(until.as_str().filter(|s| UNTIL.contains(s)).ok_or("until is press, filled, copied or done.")?);
                }
            }
            if name == "mac_secret_paste" {
                message["held"] = json!(id("held").ok_or("Pass held from mac_secret_copy.")?);
            }
            if name == "mac_wait" {
                message["after"] = json!(args["after"].as_str().filter(|s| s.len() <= 128).ok_or("Invalid cursor.")?);
            }
        }
        "browser_status" | "browser_stop" | "browser_wait" | "browser_act" | "browser_pause" | "browser_resume" | "browser_request_human" | "virtual_mac_status" | "virtual_mac_stop" => {
            let job = args["job"]
                .as_str()
                .and_then(|s| Uuid::parse_str(s).ok())
                .ok_or("Invalid job ID.")?;
            message["job"] = json!(job);
            if name == "browser_act" {
                let revision = args["revision"].as_str().and_then(|s| Uuid::parse_str(s).ok()).ok_or("Missing page revision.")?;
                let index = args["index"].as_u64().filter(|n| *n < 40).ok_or("Invalid control index.")?;
                message["revision"] = json!(revision);
                message["index"] = json!(index);
            }
            if name == "browser_request_human" || (name == "browser_act" && args.get("value").is_some()) {
                message["value"] = json!(args["value"].as_str().filter(|s| !s.is_empty() && s.len() <= 500).ok_or("Invalid text.")?);
            }
            if name == "browser_wait" {
                message["after"] = json!(args["after"].as_str().filter(|s| s.len() <= 128).ok_or("Invalid cursor.")?);
            }
        }
        _ => return Err("Unknown workspace operation.".into()),
    }
    Ok(format!("{message}\n"))
}

/// Whether asking again can't do anything twice.
pub fn only_reads(name: &str) -> bool {
    name.ends_with("_status") || name.ends_with("_wait") || name == "mac_look" || name == "mac_picture"
}

pub async fn browser(app: &AppHandle, name: &str, args: &Value) -> Result<Value, String> {
    dispatch(app, name, args, Uuid::new_v4(), false, None).await
}

/// One of the app tools, for an agent in the cloud. `id` becomes the job's.
pub async fn cloud(app: &AppHandle, name: &str, args: &Value, id: Uuid, source: String) -> Result<Value, String> {
    let agent = Caller { name: source, folder: None, cloud: true, trust: None };
    match dispatch(app, name, args, id, false, Some(agent)).await {
        // Its card may be up all the same, so the agent gets the job to ask about.
        Err(error) if error.starts_with(UNCERTAIN) => Ok(json!({"job": id, "state": "uncertain", "next": "Do not ask again. Use mac_status."})),
        result => result,
    }
}

/// The same, for a program on this Mac whose process Eavesy could look up.
pub async fn browser_for(app: &AppHandle, name: &str, args: &Value, agent: Option<Caller>) -> Result<Value, String> {
    dispatch(app, name, args, Uuid::new_v4(), false, agent).await
}

pub(super) async fn conversation(app: &AppHandle, name: &str, args: &Value) -> Result<Value, String> {
    dispatch(app, name, args, Uuid::new_v4(), true, None).await
}

/// The same, telling a request Do turned down, of which nothing has run, from one that
/// may have reached it.
pub(super) async fn conversation_or_refusal(app: &AppHandle, name: &str, args: &Value) -> Result<Result<Value, String>, String> {
    let id = Uuid::new_v4();
    let line = match request(name, args, id, true, None) {
        Ok(line) => line,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let reply = answer(app, name, id, line).await?;
    refused(&reply).map_or_else(|| result(reply).map(Ok), |refusal| Ok(Err(refusal)))
}

/// Asks for one of your apps for Eavesy itself.
pub(super) async fn propose_own(app: &AppHandle, wanted: &str, goal: &str, grant: Option<&str>) -> Result<Value, String> {
    let id = Uuid::new_v4();
    let line = own_app(wanted, goal, grant, id)?;
    send(app, "mac_propose", id, line).await
}

async fn dispatch(app: &AppHandle, name: &str, args: &Value, id: Uuid, assistant: bool, agent: Option<Caller>) -> Result<Value, String> {
    if moves_secrets(name) && !crate::settings::load(app).agent_secrets() {
        return Err(SECRETS_OFF.into());
    }
    let line = request(name, args, id, assistant, agent.as_ref())?;
    send(app, name, id, line).await
}

async fn send(app: &AppHandle, name: &str, id: Uuid, line: String) -> Result<Value, String> {
    result(answer(app, name, id, line).await?)
}

/// Why Do turned a proposal down, if it said that nothing was started.
fn refused(reply: &Value) -> Option<String> {
    (reply["started"] == json!(false)).then(|| reply["error"].as_str().map(str::to_owned)).flatten()
}

fn result(reply: Value) -> Result<Value, String> {
    match reply["error"].as_str() {
        Some(error) => Err(error.to_owned()),
        None => Ok(reply["result"].clone()),
    }
}

/// What Do said, or that nobody knows.
async fn answer(app: &AppHandle, name: &str, id: Uuid, line: String) -> Result<Value, String> {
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
    result.map_err(|_| {
        let status = if name.starts_with("virtual_mac_") {
            "virtual_mac_status"
        } else if name.starts_with("mac_") {
            "mac_status"
        } else {
            "browser_status"
        };
        if name.ends_with("_propose") {
            format!("{UNCERTAIN}. Do not resubmit. Check {status} for job {id} and inspect Do.")
        } else if !only_reads(name) {
            format!("Action uncertain. Do not repeat it. Check {status} for the original job and inspect Do.")
        } else {
            format!("Do timed out. Check {status} before retrying.")
        }
    })?
}

use tauri::AppHandle;

struct Panel {
    generation: Uuid,
    pipe: ChildStdin,
}
static PANEL: Mutex<Option<Panel>> = Mutex::new(None);

/// Whether Do is running, with any tasks agents have there.
pub fn running() -> bool {
    PANEL.lock().unwrap_or_else(|e| e.into_inner()).is_some()
}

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
    if let Some(current) = panel.as_mut() {
        match send_line(&mut current.pipe, line) {
            Ok(()) => return Ok(()),
            Err(std::io::ErrorKind::WouldBlock) => {
                return Err("Do is busy. Try again later.".into())
            }
            Err(_) => {
                *panel = None;
                return Err("Do input unavailable. Check the Do menu before retrying.".into());
            }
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
    let result = send_line(&mut pipe, line);
    let app = app.clone();
    let generation = Uuid::new_v4();
    if result.is_ok() {
        *panel = Some(Panel { generation, pipe });
    }
    drop(panel);
    std::thread::spawn(move || {
        // The tasks whose arrow asks you to copy something.
        let mut asking: Vec<String> = Vec::new();
        if let Some(events) = child.stdout.take() {
            for event in BufReader::new(events).lines().map_while(Result::ok) {
                // Which app an agent used goes in Activity, never what was in it.
                let (actor, event) = if let Some(event) = event.strip_prefix("agent.") {
                    ("Local agent", event)
                } else {
                    ("You", event.as_str())
                };
                if let Ok(reply) = serde_json::from_str::<Value>(event) {
                    #[cfg(target_os = "macos")]
                    if let (Some(job), Some(choice)) = (reply["job"].as_str(), reply["pressed"].as_str()) {
                        crate::workspace_mcp::pressed(&app, job, choice);
                    }
                    if let (Some(agent), Some(app), Some(step)) = (reply["agent"].as_str(), reply["app"].as_str(), reply["did"].as_str()) {
                        super::log(agent, "desktop.app", &format!("{step} in {app}"), "ran", None);
                    }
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
                } else if let Some(copying) = event.strip_prefix("copying.") {
                    if let Some((task, what)) = copying.split_once('.') {
                        asking.retain(|other| other != task);
                        if what == "start" {
                            asking.push(task.to_string());
                        }
                    }
                    crate::clipboard::asked_to_copy(&app, copying);
                } else if event == "access" {
                    crate::permissions::request_accessibility(app.clone());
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
        crate::clipboard::stopped_asking(&app, &asking);
        {
            let mut panel = PANEL.lock().unwrap_or_else(|e| e.into_inner());
            if panel.as_ref().is_some_and(|p| p.generation == generation) {
                *panel = None;
            }
        }
        let _ = child.wait();
    });
    result.map_err(|_| "Could not deliver the request to Do.".into())
}

// A full pipe must never queue a stale request for later delivery. Drop the
// connection on a partial frame so a subsequent request cannot complete it.
fn send_line(pipe: &mut ChildStdin, line: &str) -> Result<(), std::io::ErrorKind> {
    let fd = pipe.as_raw_fd();
    // SAFETY: the caller holds the only writer and the fd lives for this call.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags < 0 || libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
            return Err(std::io::ErrorKind::Other);
        }
    }
    match pipe.write(line.as_bytes()) {
        Ok(n) if n == line.len() => Ok(()),
        Ok(_) => Err(std::io::ErrorKind::WriteZero),
        Err(e) => Err(e.kind()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scoped_page_requests_cannot_forward_raw_commands() {
        let id = Uuid::new_v4();
        let args = json!({"job":id,"revision":id,"index":1,"value":"search","script":"ignored"});
        let line = request("browser_act",&args,id,false, None).unwrap();
        assert!(!line.contains("ignored"));
        for args in [json!({"job":id,"index":0}),json!({"job":id,"revision":id,"index":40})] {
            assert!(request("browser_act",&args,id,false, None).is_err());
        }
        assert!(request("browser_wait",&json!({"job":id}),id,false, None).is_err());
        assert!(request("browser_wait",&json!({"job":id,"after":"finished"}),id,false, None).is_ok());
    }

    #[test]
    fn app_requests_carry_only_what_they_need() {
        let id = Uuid::new_v4();
        let asks = json!({"app":" Linear ","goal":"Read my open issues","access":"use","approve":true});
        let message: Value = serde_json::from_str(&request("mac_propose", &asks, id, false, None).unwrap()).unwrap();
        assert_eq!(message, json!({"request":id,"operation":"mac_propose","app":"Linear","goal":"Read my open issues"}));
        for bad in [json!({"app":"Linear"}), json!({"goal":"Read"}), json!({"app":"","goal":"Read"}), json!({"app":"Linear","goal":"x".repeat(401)})] {
            assert!(request("mac_propose", &bad, id, false, None).is_err());
        }
        // The tool's limits count characters, so this does too.
        assert!(request("mac_propose", &json!({"app":"Linear","goal":"é".repeat(400)}), id, false, None).is_ok());
        let act = json!({"job":id,"revision":id,"index":3,"approved":true});
        assert!(!request("mac_act", &act, id, false, None).unwrap().contains("approved"));
        for bad in [json!({"job":id,"index":3}), json!({"job":id,"revision":id,"index":120}), json!({"job":id,"revision":id,"index":3,"value":""})] {
            assert!(request("mac_act", &bad, id, false, None).is_err());
        }
        assert!(request("mac_wait", &json!({"job":id}), id, false, None).is_err());
        // Only Eavesy's own conversation can say your words were the yes.
        let sly = json!({"app":"Linear","goal":"Read","grant":"use","assistant":true});
        let line = request("mac_propose", &sly, id, false, None).unwrap();
        assert!(!line.contains("grant") && !line.contains("assistant"));
        let own = |grant| serde_json::from_str::<Value>(&own_app("Linear", "Read", grant, id).unwrap()).unwrap();
        assert_eq!(own(Some("look")), json!({"request":id,"operation":"mac_propose","app":"Linear","goal":"Read","assistant":true,"grant":"look"}));
        assert!(own(None).get("grant").is_none());
        // Who's asking comes from its process, never from what it sends.
        let named = json!({"app":"Linear","goal":"Read","agent":"Eavesy","folder":"work","cloud":true,"level":"full","lasts":"always"});
        let sent = |agent: Option<&Caller>| serde_json::from_str::<Value>(&request("mac_propose", &named, id, false, agent).unwrap()).unwrap();
        assert!(sent(None).get("agent").is_none());
        assert!(sent(None).get("folder").is_none() && sent(None).get("cloud").is_none() && sent(None).get("level").is_none());
        let codex = Caller { name: "Codex".into(), folder: Some("eavesy".into()), cloud: false, trust: None };
        let codex = sent(Some(&codex));
        assert!(codex.get("cloud").is_none());
        let claude = Caller { name: "Claude".into(), folder: None, cloud: true, trust: None };
        assert_eq!(sent(Some(&claude))["cloud"], json!(true));
        assert_eq!((&codex["agent"], &codex["folder"]), (&json!("Codex"), &json!("eavesy")));
        assert!(codex.get("level").is_none());
        let trust = crate::agent_level::Trust { level: crate::agent_level::Level::BigSteps, lasts: crate::agent_level::Lasts::Eavesy, stopped: false };
        assert_eq!(sent(Some(&Caller { name: "Codex".into(), folder: None, cloud: false, trust: Some(trust) }))["level"], "big_steps");
        assert_eq!(sent(Some(&Caller { name: "Codex".into(), folder: None, cloud: false, trust: Some(trust) }))["lasts"], "eavesy");
        let look = json!({"job":id,"part":2,"find":" Invoices ","menus":false,"access":"use"});
        let message: Value = serde_json::from_str(&request("mac_look", &look, id, false, None).unwrap()).unwrap();
        assert_eq!(message, json!({"request":id,"operation":"mac_look","job":id,"part":2,"find":"Invoices","menus":false}));
        for bad in [json!({"job":id,"part":0}), json!({"job":id,"part":6}), json!({"job":id,"find":" "}), json!({"job":id,"menus":"yes"})] {
            assert!(request("mac_look", &bad, id, false, None).is_err());
        }
        assert!(request("mac_scroll", &json!({"job":id,"revision":id,"direction":"down","index":4}), id, false, None).is_ok());
        for bad in [json!({"job":id,"direction":"down"}), json!({"job":id,"revision":id,"direction":"left"}), json!({"job":id,"revision":id,"direction":"up","index":120})] {
            assert!(request("mac_scroll", &bad, id, false, None).is_err());
        }
        for name in ["mac_status", "mac_look", "mac_stop"] {
            assert!(request(name, &json!({"job":id}), id, false, None).is_ok());
        }
        for name in ["mac_approve", "mac_allow", "mac_run"] {
            assert!(request(name, &json!({"job":id}), id, false, None).is_err());
        }
        assert!(only_reads("mac_wait") && only_reads("browser_status") && !only_reads("mac_act") && !only_reads("mac_propose"));
    }

    #[test]
    fn clicks_and_keys_name_their_view() {
        let id = Uuid::new_v4();
        assert!(request("mac_picture", &json!({"job":id}), id, false, None).is_ok() && only_reads("mac_picture"));
        let click = json!({"job":id,"revision":id,"x":10,"y":0,"approved":true});
        let message: Value = serde_json::from_str(&request("mac_click", &click, id, false, None).unwrap()).unwrap();
        assert_eq!(message, json!({"request":id,"operation":"mac_click","job":id,"revision":id,"x":10,"y":0}));
        for bad in [json!({"job":id,"x":1,"y":1}), json!({"job":id,"revision":id,"x":1}), json!({"job":id,"revision":id,"x":-1,"y":1})] {
            assert!(request("mac_click", &bad, id, false, None).is_err());
        }
        assert!(request("mac_key", &json!({"job":id,"revision":id,"key":"return","index":2}), id, false, None).is_ok());
        let named = json!({"job":id,"revision":id,"key":"return","index":2,"sites":["example.com"]});
        assert!(request("mac_key", &named, id, true, None).unwrap().contains("example.com"));
        assert!(!request("mac_key", &named, id, false, None).unwrap().contains("example.com"));
        for key in ["cmd+q", "a", ""] {
            assert!(request("mac_key", &json!({"job":id,"revision":id,"key":key}), id, false, None).is_err());
        }
        let shortcut = json!({"job":id,"revision":id,"key":"k","with":["command","shift"]});
        let message: Value = serde_json::from_str(&request("mac_key", &shortcut, id, false, None).unwrap()).unwrap();
        assert_eq!((&message["key"], &message["with"]), (&json!("k"), &json!(["command","shift"])));
        for bad in [json!({"key":"k"}), json!({"key":"k","with":[]}), json!({"key":"k","with":["fn"]}), json!({"key":"k","with":["command","command"]}), json!({"key":"k","with":"command"}), json!({"key":"kk","with":["command"]}), json!({"key":" ","with":["command"]})] {
            let mut args = json!({"job":id,"revision":id});
            args.as_object_mut().unwrap().extend(bad.as_object().unwrap().clone());
            assert!(request("mac_key", &args, id, false, None).is_err(), "{args}");
        }
        let drag = json!({"job":id,"revision":id,"x":1,"y":2,"to_x":3,"to_y":4});
        let message: Value = serde_json::from_str(&request("mac_drag", &drag, id, false, None).unwrap()).unwrap();
        assert_eq!(message, json!({"request":id,"operation":"mac_drag","job":id,"revision":id,"x":1,"y":2,"toX":3,"toY":4}));
        assert!(request("mac_drag", &click, id, false, None).is_err());
        let mut typing = click.clone();
        assert!(request("mac_type", &typing, id, false, None).is_err());
        typing["text"] = json!("Hi\nthere");
        assert!(request("mac_type", &typing, id, false, None).unwrap().contains(r#""value":"Hi\nthere""#));
        let mut right = click.clone();
        (right["how"], right["item"]) = (json!("right"), json!("Rename"));
        assert!(request("mac_click", &right, id, false, None).is_ok());
        for how in ["triple", "double"] {
            right["how"] = json!(how);
            assert!(request("mac_click", &right, id, false, None).is_err());
        }
        assert!(["mac_click", "mac_key", "mac_type", "mac_drag"].iter().all(|name| !only_reads(name)));
    }

    #[test]
    fn pointing_says_where_and_what() {
        let id = Uuid::new_v4();
        let point = json!({"job":id,"revision":id,"index":3,"note":" Copy this key ","until":"copied","approved":true});
        let message: Value = serde_json::from_str(&request("mac_point", &point, id, false, None).unwrap()).unwrap();
        assert_eq!(message, json!({"request":id,"operation":"mac_point","job":id,"revision":id,"index":3,"note":"Copy this key","until":"copied"}));
        assert!(request("mac_point", &json!({"job":id,"revision":id,"x":4,"y":9,"note":"Here"}), id, false, None).is_ok());
        for bad in [
            json!({"job":id,"index":3,"note":"Here"}),
            json!({"job":id,"revision":id,"index":3}),
            json!({"job":id,"revision":id,"index":3,"note":"x".repeat(141)}),
            json!({"job":id,"revision":id,"index":3,"note":"Here","until":"later"}),
            json!({"job":id,"revision":id,"secret":20,"note":"Here"}),
            json!({"job":id,"revision":id,"note":"Here"}),
            json!({"job":id,"revision":id,"x":4,"note":"Here"}),
            json!({"job":id,"revision":id,"index":3,"x":4,"y":9,"note":"Here"}),
        ] {
            assert!(request("mac_point", &bad, id, false, None).is_err());
        }
    }

    #[test]
    fn secrets_go_by_number_and_never_by_value() {
        let id = Uuid::new_v4();
        let copy = request("mac_secret_copy", &json!({"job":id,"revision":id,"secret":0,"value":"hunter2"}), id, false, None).unwrap();
        assert!(!copy.contains("hunter2"));
        let paste = json!({"job":id,"revision":id,"held":id,"index":4,"value":"hunter2"});
        assert!(!request("mac_secret_paste", &paste, id, false, None).unwrap().contains("hunter2"));
        assert!(request("mac_secret_paste", &json!({"job":id,"revision":id,"index":4}), id, false, None).is_err());
        for bad in [json!({"job":id,"revision":id,"held":id}), json!({"job":id,"revision":id,"held":id,"index":4,"secret":0})] {
            assert!(request("mac_secret_paste", &bad, id, false, None).is_err());
        }
        assert!(request("mac_secret_copy", &json!({"job":id,"revision":id}), id, false, None).is_err());
        assert!(moves_secrets("mac_secret_copy") && moves_secrets("mac_secret_paste") && !moves_secrets("mac_point"));
        assert!(!only_reads("mac_secret_copy") && !only_reads("mac_secret_paste") && !only_reads("mac_point"));
    }

    #[test]
    fn a_picture_is_an_image_block_and_not_text() {
        let plain = tool_result(json!({"state":"ready"}));
        assert_eq!(plain["content"].as_array().unwrap().len(), 1);
        let shown = tool_result(json!({"state":"ready","untrustedPicture":{"data":"QUJD","mimeType":"image/jpeg","width":4,"height":3}}));
        assert_eq!(shown["content"][1], json!({"type":"image","data":"QUJD","mimeType":"image/jpeg"}));
        assert_eq!(shown["structuredContent"], json!({"state":"ready","picture":{"width":4,"height":3}}));
        assert!(!shown["content"][0]["text"].as_str().unwrap().contains("QUJD"));
    }

    #[test]
    fn only_do_can_say_that_nothing_was_started() {
        assert_eq!(refused(&json!({"error":"Review existing requests in Do first.","started":false})).as_deref(), Some("Review existing requests in Do first."));
        assert_eq!(refused(&json!({"error":"Something broke."})), None);
        assert_eq!(refused(&json!({"error":"Something broke.","started":true})), None);
        assert_eq!(refused(&json!({"result":{"state":"awaiting_user"}})), None);
    }

    #[test]
    fn known_operations_cross_the_pipe() {
        let id = Uuid::new_v4();
        let args = json!({"steps": "visit example.org\nshow", "approve":true,"profile":"Work"});
        let internal = request("browser_propose", &args, id, true, None).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&internal).unwrap()["assistant"], true);
        let line = request("browser_propose", &args, id, false, None).unwrap();
        assert_eq!(line.lines().count(), 1);
        let message: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(
            message,
            json!({"request":id,"steps":args["steps"],"operation":"browser_propose"})
        );
        assert!(request("virtual_mac_propose", &args, id, false, None).is_ok());
        assert!(request("virtual_mac_status", &json!({"job":id}), id, false, None).is_ok());
        assert!(request("virtual_mac_stop", &json!({"job":id}), id, false, None).is_ok());
        assert!(request("virtual_mac_run", &args, id, false, None).is_err());
        assert!(request("virtual_mac_shutdown", &args, id, false, None).is_err());
        assert!(request("browser_approve", &args, id, false, None).is_err());
        assert!(request("browser_stop", &args, id, false, None).is_err());
        assert!(request("browser_status", &json!({"job":id}), id, false, None).is_ok());
    }
}
