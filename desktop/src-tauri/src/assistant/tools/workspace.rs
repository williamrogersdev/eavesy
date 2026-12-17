//! Conversational workspace calls share Do's review queue with MCP.
//! Only proposals returned to this conversation can be queried or stopped.
use super::{Action, Facts, Ran, Requester, Row, Tier};
use serde_json::{json, Value};
use tauri::AppHandle;
use uuid::Uuid;

pub(super) const NAMES: [&str; 6] = [
    "browser_propose",
    "browser_status",
    "browser_stop",
    "virtual_mac_propose",
    "virtual_mac_status",
    "virtual_mac_stop",
];

// A workspace belongs to the conversation that submitted it, independent of
// how much of the conversation fits in a model turn. Do also exits on quit.
#[derive(Default, Clone)]
pub(in crate::assistant) struct Jobs {
    browser: Vec<Option<Uuid>>,
    guest: Vec<Option<Uuid>>,
}

fn detail(result: &super::ToolResult) -> Option<Value> {
    if result.is_error {
        return None;
    }
    let (_, raw) = result.content.split_once('\n')?;
    serde_json::from_str(raw).ok()
}

impl Jobs {
    pub(in crate::assistant) fn record(&mut self, name: &str, result: &super::ToolResult) {
        let jobs = match name {
            "browser_propose" => &mut self.browser,
            "virtual_mac_propose" => &mut self.guest,
            _ => return,
        };
        let id = detail(result).and_then(|reply| {
            if reply["state"] != "awaiting_user" {
                return None;
            }
            Uuid::parse_str(reply["job"].as_str()?).ok()
        });
        // Preserve failure as a barrier. "Stop my last" must never silently
        // select an earlier task if submission failed or timed out.
        jobs.push(id);
        if jobs.len() > 64 {
            jobs.remove(0);
        }
    }

    fn list(&self, name: &str) -> &[Option<Uuid>] {
        if name.starts_with("browser_") {
            &self.browser
        } else {
            &self.guest
        }
    }
}

pub(in crate::assistant) enum Direct {
    Call(&'static str, Value),
    Explain(&'static str),
}

// Match only explicit user commands at the start of a spoken or typed turn.
// The native parser resolves each step for review. Never retry via the model.
pub(in crate::assistant) fn direct(text: &str, jobs: &Jobs) -> Option<Direct> {
    let text = text.trim();
    let lower = text.to_ascii_lowercase();
    let control = match lower.trim_end_matches(['.', '!']) {
        "check my last background browser task" => Some("browser_status"),
        "stop my last background browser task" => Some("browser_stop"),
        "check my last virtual mac task" => Some("virtual_mac_status"),
        "stop my last virtual mac task" => Some("virtual_mac_stop"),
        _ => None,
    };
    if let Some(name) = control {
        return Some(match jobs.list(name).last().copied().flatten() {
            Some(id) => Direct::Call(name, json!({"job": id})),
            None => {
                Direct::Explain("I can't identify the last task here. Check Do in the menu bar.")
            }
        });
    }
    for (prefix, name) in [
        ("in a background browser", "browser_propose"),
        ("in the background browser", "browser_propose"),
        ("in the virtual mac", "virtual_mac_propose"),
        ("in a virtual mac", "virtual_mac_propose"),
    ] {
        let Some(rest) = lower.strip_prefix(prefix) else {
            continue;
        };
        if !rest.starts_with([',', ':', ' ']) {
            continue;
        }
        let steps = text[prefix.len()..].trim_start_matches([',', ':', ' ']);
        let normalized = steps.to_ascii_lowercase();
        if [
            "visit ",
            "open ",
            "search ",
            "calculate ",
            "compute ",
            "type ",
            "write ",
            "click ",
        ]
        .iter()
        .any(|verb| normalized.starts_with(verb))
        {
            return Some(Direct::Call(name, json!({"steps":steps})));
        }
    }
    None
}

pub(in crate::assistant) fn response(name: &str, result: &super::ToolResult) -> String {
    let reply = detail(result).unwrap_or_default();
    let state = reply["state"].as_str().unwrap_or_default();
    let answer = match (name, state) {
        ("browser_propose", "awaiting_user") => {
            "Review the steps in Do and choose Start in private browser."
        }
        ("virtual_mac_propose", "awaiting_user") => {
            "Review the steps in Do, then send them to the virtual Mac and choose Run there."
        }
        (_, "awaiting_user") => "The task is waiting for you in Do.",
        (_, "awaiting_guest") => "Review the task inside the virtual Mac.",
        (_, "running") => {
            if let (Some(step), Some(total)) = (reply["step"].as_u64(), reply["total"].as_u64()) {
                return format!("The browser is on step {step} of {total}.");
            }
            "The task is running."
        }
        (_, "starting") => "The virtual Mac is starting.",
        (_, "paused") => "The task is paused.",
        (_, "finished") => "The task finished.",
        (_, "failed") => "The task failed. Check Do for details.",
        (_, "withdrawn") => "The request was withdrawn.",
        (_, "stopping") => "The task is stopping.",
        (_, "stopped") => "The task stopped.",
        (_, "declined") => "The request was declined.",
        (_, "disconnected") => "The virtual Mac disconnected. Check Do before retrying.",
        _ => "I couldn't confirm that request. Check Do before retrying.",
    };
    answer.into()
}
fn validate(name: &str, input: &Value, jobs: &Jobs) -> Result<(), String> {
    if input.as_object().map(|obj| obj.len()) != Some(1) {
        return Err("Expected exactly one workspace argument.".into());
    }
    if name.ends_with("_propose") {
        let steps = input["steps"].as_str().unwrap_or_default();
        if steps.trim().is_empty() || steps.len() > 3000 || steps.chars().any(char::is_control) {
            return Err("Use one plain line of steps up to 3000 bytes.".into());
        }
    } else {
        let job = input["job"]
            .as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
            .ok_or("Invalid job ID.")?;
        if !jobs.list(name).contains(&Some(job)) {
            return Err(
                "I can't verify that task in this conversation. Manage older tasks in Do.".into(),
            );
        }
    }
    Ok(())
}

pub(super) fn build(
    app: &AppHandle,
    name: &'static str,
    input: &Value,
    requester: &Requester,
    jobs: &Jobs,
) -> Result<Box<dyn Action>, String> {
    if !matches!(requester, Requester::You { .. }) {
        return Err("Only you can request a workspace here.".into());
    }
    validate(name, input, jobs)?;
    Ok(Box::new(Workspace {
        app: app.clone(),
        name,
        input: input.clone(),
    }))
}

struct Workspace {
    app: AppHandle,
    name: &'static str,
    input: Value,
}

fn report(mut reply: Value) -> Ran {
    // No page contents, even if the user shared text with an MCP client.
    if let Some(fields) = reply.as_object_mut() {
        fields.retain(|key, _| matches!(key.as_str(), "job" | "state" | "step" | "total" | "next"));
    }
    let state = reply["state"]
        .as_str()
        .unwrap_or("unknown")
        .replace('_', " ");
    Ran {
        summary: format!("Workspace {state}"),
        detail: reply,
    }
}

impl Action for Workspace {
    fn tool(&self) -> &'static str {
        self.name
    }
    fn facts(&self) -> Facts {
        let tier = if self.name.ends_with("_status") {
            Tier::Look
        } else {
            Tier::Do
        };
        Facts {
            you_only: true,
            ..super::facts(tier, 1)
        }
    }
    fn title(&self) -> String {
        self.name.replace('_', " ")
    }
    fn rows(&self) -> Vec<Row> {
        vec![Row {
            id: "workspace".into(),
            label: self.title(),
        }]
    }
    fn run(&self, rows: &[String]) -> Ran {
        if rows.is_empty() {
            return Ran {
                summary: "Skipped workspace request".into(),
                detail: Value::Null,
            };
        }
        match tauri::async_runtime::block_on(crate::assistant::desktop_control::conversation(
            &self.app,
            self.name,
            &self.input,
        )) {
            Ok(reply) => report(reply),
            Err(error) => Ran {
                summary: "Workspace request unconfirmed. Check Do before retrying.".into(),
                detail: json!({"error":error}),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(reply: Value) -> super::super::ToolResult {
        super::super::ToolResult {
            content: report(reply).detail_for_model(),
            is_error: false,
        }
    }

    #[test]
    fn spoken_proposals_and_controls_use_the_matching_workspace() {
        let mut jobs = Jobs::default();
        let browser = Uuid::new_v4();
        let guest = Uuid::new_v4();
        for (text, name, steps, id) in [
            (
                "In a background browser, search Wikipedia for solar energy.",
                "browser_propose",
                "search Wikipedia for solar energy.",
                browser,
            ),
            (
                "In the virtual Mac, calculate 24 times 7 then write the result into text edit.",
                "virtual_mac_propose",
                "calculate 24 times 7 then write the result into text edit.",
                guest,
            ),
        ] {
            let Some(Direct::Call(actual, input)) = direct(text, &jobs) else {
                panic!()
            };
            assert_eq!(actual, name);
            assert_eq!(input["steps"], steps);
            validate(actual, &input, &jobs).unwrap();
            let reply = result(
                json!({"state":"awaiting_user","job":id,"untrustedUserSharedText":"private text"}),
            );
            assert!(!reply.content.contains("private text"));
            assert!(response(name, &reply).contains("Do"));
            jobs.record(name, &reply);
        }
        for _ in 0..250 {
            jobs.record("browser_status", &result(json!({"state":"running"})));
        }
        for (text, name, id) in [
            (
                "Check my last background browser task.",
                "browser_status",
                browser,
            ),
            ("Stop my last virtual Mac task.", "virtual_mac_stop", guest),
        ] {
            let Some(Direct::Call(actual, input)) = direct(text, &jobs) else {
                panic!()
            };
            assert_eq!(actual, name);
            assert_eq!(input["job"], json!(id));
            validate(actual, &input, &jobs).unwrap();
        }
        assert!(validate("virtual_mac_stop", &json!({"job":browser}), &jobs).is_err());
        assert!(validate("browser_stop", &json!({"job":Uuid::new_v4()}), &jobs).is_err());
        jobs.record("browser_propose", &result(json!({"error":"uncertain"})));
        assert!(matches!(
            direct("Stop my last background browser task", &jobs),
            Some(Direct::Explain(_))
        ));
        assert!(validate("browser_stop", &json!({"job":browser}), &Jobs::default()).is_err());
    }

    #[test]
    fn no_shortcut_for_quotes_negation_or_ambiguous_stops() {
        for text in [
            "Don't stop my last virtual Mac task",
            "Stop my last virtual Mac task and send it",
            "What is a virtual Mac?",
            "In the virtual Mac, can I open an app?",
            "Tell me how to say In a background browser, visit example.org",
            "Stop it",
            "Stop my last virtual Mac task?",
        ] {
            assert!(direct(text, &Jobs::default()).is_none());
        }
        assert_eq!(
            response(
                "browser_status",
                &result(json!({"state":"running","step":2,"total":4}))
            ),
            "The browser is on step 2 of 4."
        );
        assert!(
            response("browser_stop", &result(json!({"state":"finished"}))).contains("finished")
        );
    }

    #[test]
    fn only_plain_steps_and_no_review_controls() {
        for steps in ["", "  ", "a\nb", &"🙂".repeat(751)] {
            assert!(
                validate("browser_propose", &json!({"steps":steps}), &Jobs::default()).is_err()
            );
        }
        assert!(validate(
            "virtual_mac_propose",
            &json!({"steps":"Open Calculator"}),
            &Jobs::default()
        )
        .is_ok());
        assert!(validate(
            "browser_propose",
            &json!({"steps":"Visit example.org","approve":true}),
            &Jobs::default()
        )
        .is_err());
        assert!(!NAMES.contains(&"browser_approve"));
    }
}
