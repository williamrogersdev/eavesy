//! Conversational workspace calls share Do's review queue with MCP.
//! Only proposals returned to this conversation can be queried or stopped.
use super::{Action, Facts, Ran, Requester, Row, Tier};
use crate::assistant::thread::{Block, Message, Role};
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

fn owns(messages: &[Message], proposal: &str, job: Uuid) -> bool {
    messages.windows(2).any(|pair| {
        let (call, reply) = (&pair[0], &pair[1]);
        if call.role != Role::Assistant || reply.role != Role::User {
            return false;
        }
        reply.content.iter().any(|block| {
            let Block::ToolResult {
                tool_use_id,
                content,
                is_error: false,
            } = block
            else {
                return false;
            };
            let mut calls = call.content.iter().filter_map(|b| match b {
                Block::ToolUse { id, name, .. } if id == tool_use_id => Some(name.as_str()),
                _ => None,
            });
            if calls.next() != Some(proposal) || calls.next().is_some() {
                return false;
            }
            let Some((_, raw)) = content.split_once('\n') else {
                return false;
            };
            let Ok(detail) = serde_json::from_str::<Value>(raw) else {
                return false;
            };
            detail["state"] == "awaiting_user"
                && detail["job"].as_str().and_then(|s| Uuid::parse_str(s).ok()) == Some(job)
        })
    })
}

fn validate(name: &str, input: &Value, messages: &[Message]) -> Result<(), String> {
    if input.as_object().map(|obj| obj.len()) != Some(1) {
        return Err("Expected exactly one workspace argument.".into());
    }
    if name.ends_with("_propose") {
        let steps = input["steps"].as_str().unwrap_or_default();
        if steps.trim().is_empty() || steps.len() > 3000 || steps.chars().any(char::is_control) {
            return Err("Use one plain line of steps up to 3000 bytes.".into());
        }
    } else {
        let proposal = if name.starts_with("browser_") {
            "browser_propose"
        } else {
            "virtual_mac_propose"
        };
        let job = input["job"]
            .as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
            .ok_or("Invalid job ID.")?;
        if !owns(messages, proposal, job) {
            return Err("Use Do to manage tasks outside this conversation.".into());
        }
    }
    Ok(())
}

pub(super) fn build(
    app: &AppHandle,
    name: &'static str,
    input: &Value,
    requester: &Requester,
    messages: &[Message],
) -> Result<Box<dyn Action>, String> {
    if !matches!(requester, Requester::You { .. }) {
        return Err("Only you can request a workspace here.".into());
    }
    validate(name, input, messages)?;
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

    #[test]
    fn only_matching_proposals_authorize_followups() {
        let job = Uuid::new_v4();
        let input = json!({"job":job});
        let result = report(
            json!({"job":job,"state":"awaiting_user","untrustedUserSharedText":"private text"}),
        )
        .detail_for_model();
        assert!(!result.contains("private text"));
        let mut history = [
            Message {
                role: Role::Assistant,
                content: vec![Block::ToolUse {
                    id: "1".into(),
                    name: "browser_propose".into(),
                    input: Value::Null,
                }],
            },
            Message {
                role: Role::User,
                content: vec![Block::ToolResult {
                    tool_use_id: "1".into(),
                    content: result,
                    is_error: false,
                }],
            },
        ];
        assert!(validate("browser_status", &input, &history).is_ok());
        assert!(validate("browser_stop", &input, &history).is_ok());
        assert!(validate("virtual_mac_stop", &input, &history).is_err());
        assert!(validate("browser_stop", &json!({"job":Uuid::new_v4()}), &history).is_err());
        history[0].content.clear();
        assert!(validate("browser_stop", &input, &history).is_err());
    }

    #[test]
    fn only_plain_steps_and_no_review_controls() {
        for steps in ["", "  ", "a\nb", &"🙂".repeat(751)] {
            assert!(validate("browser_propose", &json!({"steps":steps}), &[]).is_err());
        }
        assert!(validate(
            "virtual_mac_propose",
            &json!({"steps":"Open Calculator"}),
            &[]
        )
        .is_ok());
        assert!(validate(
            "browser_propose",
            &json!({"steps":"Visit example.org","approve":true}),
            &[]
        )
        .is_err());
        assert!(!NAMES.contains(&"browser_approve"));
    }
}
