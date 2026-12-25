//! What a Claude Code hook and the app say to each other over the agents
//! socket: one JSON line from the hook, one line back saying whether it holds,
//! and, for a held stop or request, one more line with your answer or a release.

use serde::{Deserialize, Serialize};

use super::request::{Decision, Request};

pub const VERSION: u8 = 1;
/// A hook message is a hook's stdin plus a few fields; Claude's final message
/// can be long, so allow a megabyte and cut the text down after parsing.
pub const MAX_LINE: usize = 1024 * 1024;
/// The app keeps the end of Claude's message: that's where its question is.
pub const MAX_MESSAGE_CHARS: usize = 12_000;
pub const MAX_PROMPT_CHARS: usize = 4_000;
/// Your reply to a session; far below `MAX_LINE`, so the hook can always read it.
pub const MAX_REPLY_CHARS: usize = 20_000;

/// Whose session it is. A hook that doesn't say is Claude Code's.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Agent {
    #[default]
    Claude,
    Codex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Event {
    /// Claude finished a turn (`Stop`).
    Stop,
    /// Claude needs an approval or is idle (`Notification`).
    Notification,
    /// You sent Claude a prompt (`UserPromptSubmit`).
    Prompt,
    /// A tool ran (`PostToolUse`, `PostToolUseFailure`), so an approval it waited on was given.
    ToolDone,
    /// Claude is asking to use a tool, or asking you a question (`PermissionRequest`).
    Permission,
    /// The session closed (`SessionEnd`).
    End,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HookMessage {
    pub v: u8,
    #[serde(default)]
    pub agent: Agent,
    pub event: Event,
    pub session_id: String,
    #[serde(default)]
    pub cwd: Option<String>,
    /// `last_assistant_message` for a stop, the notification text for a notification.
    #[serde(default)]
    pub message: Option<String>,
    /// The prompt, for a prompt event.
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub notification_type: Option<String>,
    /// Someone is at this session: interactive in a terminal or the desktop
    /// app, not `claude -p` or an SDK run. Only an attended stop is ever held.
    #[serde(default)]
    pub attended: bool,
    /// The desktop app's own id for the session, when it runs there.
    #[serde(default)]
    pub host_session_id: Option<String>,
    /// The app the session runs in (its bundle id, from `__CFBundleIdentifier`
    /// or `TERM_PROGRAM`), so the card can name it and bring it to the front.
    #[serde(default)]
    pub host_app: Option<String>,
    /// What Claude is asking for, for a permission event.
    #[serde(default)]
    pub request: Option<Request>,
    /// Which tool call this is about, for a permission or tool-done event
    /// (request.rs `key`).
    #[serde(default)]
    pub tool_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Answer {
    /// First line: whether the hook should wait for a reply.
    Ack { hold: bool },
    /// A reply you confirmed: the hook hands it to Claude.
    Reply { text: String },
    /// What you decided about the request the hook sent.
    Decide { decision: Decision },
    /// Stop waiting and let the turn end.
    Release,
}

/// What the hook prints for Claude Code when you replied: Claude keeps going in
/// the same session with your reply as its next input.
pub fn block_output(reply: &str) -> String {
    serde_json::json!({
        "decision": "block",
        "reason": format!("The user replied through Eavesy: {reply}"),
    })
    .to_string()
}

/// Whether the hook reports someone is at the session. Claude Code sets
/// `CLAUDE_CODE_SESSION_ATTENDED` to `0` for `claude -p` and SDK runs and to `1`
/// in the desktop app. Unset counts as attended only from a plain terminal
/// `claude`, whose entrypoint is `cli`.
pub fn attended(session_attended: Option<&str>, entrypoint: Option<&str>) -> bool {
    match session_attended.map(str::trim) {
        Some("1") | Some("true") => true,
        Some(_) => false,
        None => entrypoint.map(str::trim) == Some("cli"),
    }
}

/// Whether someone is at a Codex session. Its hooks get no sign of it in their
/// environment, so this is the first line of the session's own log, which says
/// where it was started: a terminal, an editor or the app, or as a subagent of
/// another session. Anything else, like `codex exec`, or unreadable isn't attended.
pub fn codex_attended(first_line: &str) -> bool {
    let Ok(meta) = serde_json::from_str::<serde_json::Value>(first_line) else { return false };
    let source = &meta["payload"]["source"];
    source == "cli" || source == "vscode" || source["subagent"]["thread_spawn"].is_object()
}

/// The last `max` characters of `text`, on a character boundary.
pub fn tail(text: &str, max: usize) -> String {
    let count = text.chars().count();
    text.chars().skip(count.saturating_sub(max)).collect()
}

/// The first `max` characters of `text`.
pub fn head(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_says_who_is_there_in_its_log() {
        // The first lines Codex 0.180.0 writes, cut down.
        assert!(codex_attended(r#"{"type":"session_meta","payload":{"originator":"codex-tui","source":"cli"}}"#));
        assert!(codex_attended(r#"{"type":"session_meta","payload":{"source":"vscode"}}"#));
        assert!(!codex_attended(r#"{"type":"session_meta","payload":{"originator":"codex_exec","source":"exec"}}"#));
        assert!(codex_attended(r#"{"type":"session_meta","payload":{"source":{"subagent":{"thread_spawn":{"parent_thread_id":"p1","depth":1}}}}}"#));
        for other in [r#""mcp""#, r#"{"subagent":"memory_consolidation"}"#, r#""unknown""#, r#"{"custom":"bot"}"#] {
            assert!(!codex_attended(&format!(r#"{{"type":"session_meta","payload":{{"source":{other}}}}}"#)), "{other}");
        }
        assert!(!codex_attended(r#"{"type":"session_meta","payload":{}}"#));
        assert!(!codex_attended(""));
    }

    #[test]
    fn only_a_present_person_counts_as_attended() {
        assert!(attended(Some("1"), Some("claude-desktop")));
        assert!(!attended(Some("0"), Some("claude-desktop")));
        assert!(!attended(Some("0"), Some("cli")));
        assert!(attended(None, Some("cli")));
        assert!(!attended(None, Some("sdk-cli")));
        assert!(!attended(None, None));
    }

    #[test]
    fn a_reply_becomes_a_block_decision() {
        let out: serde_json::Value = serde_json::from_str(&block_output("ship it")).unwrap();
        assert_eq!(out["decision"], "block");
        assert_eq!(out["reason"], "The user replied through Eavesy: ship it");
    }

    #[test]
    fn long_messages_keep_their_end() {
        let text = format!("{}Should I ship it?", "x".repeat(50));
        assert_eq!(tail(&text, 17), "Should I ship it?");
        assert_eq!(tail("héllo", 10), "héllo");
        assert_eq!(head("héllo", 2), "hé");
    }

    #[test]
    fn answers_are_tagged_lines() {
        assert_eq!(serde_json::to_string(&Answer::Ack { hold: true }).unwrap(), r#"{"ack":{"hold":true}}"#);
        assert_eq!(serde_json::to_string(&Answer::Release).unwrap(), r#""release""#);
    }
}
