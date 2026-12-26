//! What a Claude Code session is asking for right now: leave to use a tool, or
//! an answer to its multiple-choice questions (`AskUserQuestion`). Both reach
//! Eavesy through the `PermissionRequest` hook, which Claude Code runs beside
//! its own prompt: whichever you answer first counts, so Eavesy holding the
//! hook never keeps you from answering in Claude.
//!
//! The hook command reads the request into what the card shows, and turns your
//! decision back into what Claude Code expects. The tool's raw input stays in
//! the hook: the app only ever says "allow", "deny" or which answers.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::protocol::Agent;

/// The most of a request the card shows. Past it Eavesy won't offer Allow,
/// since you'd be allowing something you can't read there.
const MAX_DETAIL_CHARS: usize = 20_000;
const MAX_NOTE_CHARS: usize = 300;
/// "Always allow" choices on the card.
const MAX_RULES: usize = 2;
const ASK: &str = "AskUserQuestion";
/// Allowing a plan also picks how Claude goes on, which only Claude's own prompt offers.
const PLAN: &str = "ExitPlanMode";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Request {
    /// "Bash", or an MCP tool's `mcp__server__tool`.
    pub tool: String,
    /// "wants to run a command", in Eavesy's words, or the first question. Read aloud.
    pub summary: String,
    /// Exactly what runs: the command, the file and its change, the address.
    pub detail: String,
    /// Claude's own description of it.
    pub note: Option<String>,
    /// `detail` was too long to show whole.
    pub cut: bool,
    /// Rules Claude Code offers to add, in words: "Bash(npm test) in this project".
    pub rules: Vec<String>,
    /// Set for `AskUserQuestion`: answer these instead of allowing.
    pub questions: Vec<Question>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Question {
    pub question: String,
    #[serde(default)]
    pub header: String,
    #[serde(default, rename = "multiSelect")]
    pub multi_select: bool,
    #[serde(default)]
    pub options: Vec<Choice>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Choice {
    pub label: String,
    #[serde(default)]
    pub description: String,
}

/// What you decided on the card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    /// Allow this once, or with `rule` (an index into `Request::rules`) from now on.
    Allow { rule: Option<usize> },
    Deny { message: Option<String> },
    /// Question text to your answer: an option's label, or your own words.
    Answers { answers: BTreeMap<String, String> },
}

impl Request {
    /// Why `decision` can't be the answer to this request, if it can't.
    pub fn refuses(&self, decision: &Decision) -> Option<&'static str> {
        match decision {
            Decision::Allow { .. } if !self.questions.is_empty() => Some("Answer the question first."),
            Decision::Allow { .. } if self.cut => Some("This is too long to show here. Read it in Claude, then allow it there."),
            Decision::Allow { rule: Some(rule) } if *rule >= self.rules.len() => Some("That rule isn't on offer any more."),
            Decision::Answers { .. } if self.questions.is_empty() => Some("Allow or deny it on the card."),
            Decision::Answers { answers } if !self.questions.iter().all(|q| answers.get(&q.question).is_some_and(|a| !a.trim().is_empty())) => {
                Some("Answer every question first.")
            }
            _ => None,
        }
    }

    /// A typed or spoken reply as the answer to its one question: the option it
    /// names, else your words. An error when this asks for leave, which words
    /// never give, or several questions, which one reply can't tell apart.
    pub fn answers_from(&self, text: &str) -> Result<Decision, &'static str> {
        let question = match self.questions.as_slice() {
            [] => return Err("Allow or deny it on the card."),
            [one] => one,
            _ => return Err("Answer each question on the card."),
        };
        let said = plain(text);
        let label = question.options.iter().map(|option| &option.label).find(|label| plain(label) == said);
        let answer = label.cloned().unwrap_or_else(|| text.trim().to_string());
        Ok(Decision::Answers { answers: BTreeMap::from([(question.question.clone(), answer)]) })
    }

    /// Read aloud after the summary: the choices of a single question.
    pub fn spoken_choices(&self) -> Option<String> {
        match self.questions.as_slice() {
            [one] if !one.options.is_empty() => Some(one.options.iter().map(|option| option.label.as_str()).collect::<Vec<_>>().join(", or ")),
            [_, _, ..] => Some(format!("{} questions, on the card", self.questions.len())),
            _ => None,
        }
    }
}

fn plain(text: &str) -> String {
    let kept: String = text.chars().map(|c| if c.is_alphanumeric() { c } else { ' ' }).collect();
    kept.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// The request in a `PermissionRequest` hook's input, or None when Eavesy
/// can't answer it and Claude's own prompt should.
pub fn read(input: &Value) -> Option<Request> {
    let tool = input.get("tool_name")?.as_str().filter(|tool| !tool.is_empty())?;
    let args = input.get("tool_input")?;
    if tool == PLAN {
        return None;
    }
    if tool == ASK {
        let questions: Vec<Question> = serde_json::from_value(args.get("questions")?.clone()).ok()?;
        let summary = one_line(&questions.first()?.question);
        if !answerable(&questions) {
            return None;
        }
        return Some(Request { tool: tool.into(), summary, detail: String::new(), note: None, cut: false, rules: Vec::new(), questions });
    }
    let text = |key: &str| args.get(key).and_then(Value::as_str);
    let path = text("file_path").or_else(|| text("notebook_path"));
    let (summary, detail) = match (tool, path) {
        ("Bash" | "PowerShell", _) if text("command").is_some() => command(args),
        // Codex's file changes: the whole patch.
        ("apply_patch", _) if text("command").is_some() => ("wants to change files".into(), text("command").unwrap_or_default().to_string()),
        ("Write", Some(path)) if text("content").is_some() => ("wants to write a file".into(), format!("{path}\n\n{}", text("content").unwrap_or_default())),
        ("Edit", Some(path)) if text("old_string").is_some() => ("wants to edit a file".into(), format!("{path}\n\n{}", change(args))),
        ("Read", Some(path)) if args.as_object().is_some_and(|args| args.len() == 1) => ("wants to read a file".into(), path.to_string()),
        _ => (format!("wants to use {}", friendly(tool)), serde_json::to_string_pretty(args).ok()?),
    };
    let detail = visible(&detail);
    let cut = detail.chars().count() > MAX_DETAIL_CHARS;
    Some(Request {
        tool: tool.into(),
        summary,
        detail: detail.chars().take(MAX_DETAIL_CHARS).collect(),
        note: (tool == "Bash" || tool == "PowerShell").then(|| text("description")).flatten().map(|note| visible(&one_line(note)).chars().take(MAX_NOTE_CHARS).collect()),
        cut,
        rules: rules(input).iter().map(|update| rule_label(update)).collect(),
        questions: Vec::new(),
    })
}

/// Whether the card can show these questions as they are. Your answer goes back
/// under the question's own text, so text that hides characters can't be
/// spelled out here, and two questions with the same text can't be told apart.
/// Claude's own prompt takes those, and ones too long to read on a card.
fn answerable(questions: &[Question]) -> bool {
    let texts = || {
        questions.iter().flat_map(|question| {
            let options = question.options.iter().flat_map(|option| [&option.label, &option.description]);
            [&question.question, &question.header].into_iter().chain(options)
        })
    };
    let distinct: std::collections::BTreeSet<&str> = questions.iter().map(|question| question.question.as_str()).collect();
    distinct.len() == questions.len()
        && texts().all(|text| visible(text) == *text)
        && texts().map(|text| text.chars().count()).sum::<usize>() <= MAX_DETAIL_CHARS
}

/// The command, and anything else about how it runs, like leaving the sandbox.
fn command(args: &Value) -> (String, String) {
    let mut detail = args["command"].as_str().unwrap_or_default().to_string();
    // The description is Claude's note, shown on its own.
    let rest: serde_json::Map<String, Value> = args.as_object().into_iter().flatten().filter(|(key, _)| !["command", "description", "timeout"].contains(&key.as_str())).map(|(key, value)| (key.clone(), value.clone())).collect();
    for (key, value) in &rest {
        detail.push_str(&format!("\n\n{key}: {value}"));
    }
    let unboxed = rest.get("sandbox_permissions").is_some_and(|value| value == "require_escalated") || rest.get("dangerouslyDisableSandbox") == Some(&Value::Bool(true));
    let summary = if unboxed { "wants to run a command outside its sandbox" } else { "wants to run a command" };
    (summary.into(), detail)
}

fn change(args: &Value) -> String {
    let side = |key: &str, mark: &str| {
        let text = args.get(key).and_then(Value::as_str).unwrap_or_default();
        text.lines().map(|line| format!("{mark} {line}\n")).collect::<String>()
    };
    let every = if args.get("replace_all") == Some(&Value::Bool(true)) { "Everywhere in the file:\n" } else { "" };
    format!("{every}{}{}", side("old_string", "-"), side("new_string", "+"))
}

/// "mcp__github__create_issue" reads as "create_issue from github".
fn friendly(tool: &str) -> String {
    let name = match tool.strip_prefix("mcp__").and_then(|rest| rest.split_once("__")) {
        Some((server, name)) => format!("{name} from {server}"),
        None => tool.to_string(),
    };
    visible(&one_line(&name)).chars().take(120).collect()
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Spells out characters that could make the card show something other than
/// what runs: control characters, and ones that reorder or hide text.
fn visible(text: &str) -> String {
    let hidden = |c: char| {
        (c.is_control() && c != '\n' && c != '\t')
            || matches!(c, '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{e0000}'..='\u{e007f}')
    };
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if hidden(c) {
            out.push_str(&format!("\\u{{{:x}}}", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

/// The allow rules Claude Code suggests. Its other suggestions, like accepting
/// every edit from here on, reach further than this request, so they stay in
/// Claude's own prompt.
fn rules(input: &Value) -> Vec<&Value> {
    let suggested = input.get("permission_suggestions").and_then(Value::as_array);
    suggested
        .into_iter()
        .flatten()
        .filter(|update| update["type"] == "addRules" && update["behavior"] == "allow" && !rule_names(update).is_empty() && scope(update).is_some())
        .take(MAX_RULES)
        .collect()
}

fn rule_names(update: &Value) -> Vec<String> {
    let rules = update.get("rules").and_then(Value::as_array);
    rules
        .into_iter()
        .flatten()
        .filter_map(|rule| {
            let tool = rule.get("toolName")?.as_str()?;
            Some(match rule.get("ruleContent").and_then(Value::as_str) {
                Some(content) => format!("{tool}({content})"),
                None => format!("every {tool}"),
            })
        })
        .collect()
}

fn scope(update: &Value) -> Option<&'static str> {
    match update.get("destination")?.as_str()? {
        "session" => Some("in this session"),
        "localSettings" => Some("in this project"),
        "projectSettings" => Some("in this project, for everyone on it"),
        "userSettings" => Some("in every project"),
        _ => None,
    }
}

fn rule_label(update: &Value) -> String {
    visible(&one_line(&format!("{} {}", rule_names(update).join(", "), scope(update).unwrap_or_default())))
}

/// Names a tool call, so the hook that says it ran can be matched to the
/// request that asked for it. An answered `AskUserQuestion` comes back with
/// its answers added, so only its questions count.
pub fn key(agent: Agent, input: &Value) -> Option<String> {
    let tool = input.get("tool_name")?.as_str()?;
    let args = input.get("tool_input")?;
    let args = match (agent, tool) {
        (_, ASK) => args.get("questions")?,
        // Codex adds its reason and sandbox to the request, and leaves them out once it ran.
        (Agent::Codex, "Bash") => args.get("command")?,
        _ => args,
    };
    let digest = Sha256::digest(serde_json::to_vec(&(tool, args)).ok()?);
    Some(digest.iter().take(16).map(|byte| format!("{byte:02x}")).collect())
}

/// What the hook prints for your decision on the request in `input`.
/// None leaves it to Claude's own prompt.
pub fn output(input: &Value, decision: &Decision) -> Option<String> {
    let request = read(input)?;
    if request.refuses(decision).is_some() {
        return None;
    }
    let decision = match decision {
        Decision::Allow { rule: None } => json!({ "behavior": "allow" }),
        Decision::Allow { rule: Some(rule) } => json!({ "behavior": "allow", "updatedPermissions": [rules(input).get(*rule)?] }),
        Decision::Deny { message } => {
            let message = message.as_deref().map(str::trim).filter(|message| !message.is_empty());
            json!({ "behavior": "deny", "message": message.map_or("The user denied this in Eavesy.".to_string(), |message| format!("The user denied this in Eavesy and said: {message}")) })
        }
        Decision::Answers { answers } => {
            let mut updated = input.get("tool_input")?.clone();
            let known: BTreeMap<&str, &str> = request.questions.iter().filter_map(|q| Some((q.question.as_str(), answers.get(&q.question)?.trim()))).collect();
            updated["answers"] = json!(known);
            json!({ "behavior": "allow", "updatedInput": updated })
        }
    };
    Some(json!({ "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": decision } }).to_string())
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    pub fn bash() -> Value {
        json!({
            "session_id": "s1", "tool_name": "Bash",
            "tool_input": { "command": "npm test", "description": "Run the tests" },
            "permission_suggestions": [
                { "type": "addRules", "rules": [{ "toolName": "Bash", "ruleContent": "npm test" }], "behavior": "allow", "destination": "localSettings" },
                { "type": "setMode", "mode": "acceptEdits", "destination": "session" }
            ]
        })
    }

    pub fn ask() -> Value {
        json!({
            "session_id": "s1", "tool_name": "AskUserQuestion",
            "tool_input": { "questions": [
                { "question": "Ship behind a flag?", "header": "Flag", "multiSelect": false, "options": [{ "label": "No flag", "description": "Ship now" }, { "label": "Flag", "description": "Safer" }] }
            ] }
        })
    }

    fn decided(input: &Value, decision: &Decision) -> Value {
        let out: Value = serde_json::from_str(&output(input, decision).unwrap()).unwrap();
        assert_eq!(out["hookSpecificOutput"]["hookEventName"], "PermissionRequest");
        out["hookSpecificOutput"]["decision"].clone()
    }

    #[test]
    fn a_command_is_shown_whole_with_the_rule_on_offer() {
        let request = read(&bash()).unwrap();
        assert_eq!(request.summary, "wants to run a command");
        assert_eq!(request.detail, "npm test");
        assert_eq!(request.note.as_deref(), Some("Run the tests"));
        assert_eq!(request.rules, ["Bash(npm test) in this project"], "switching modes isn't offered");
        assert!(!request.cut);
    }

    #[test]
    fn allowing_once_adds_nothing_and_a_rule_adds_only_itself() {
        assert_eq!(decided(&bash(), &Decision::Allow { rule: None }), json!({ "behavior": "allow" }));
        let always = decided(&bash(), &Decision::Allow { rule: Some(0) });
        assert_eq!(always["updatedPermissions"], json!([bash()["permission_suggestions"][0]]));
        assert_eq!(output(&bash(), &Decision::Allow { rule: Some(1) }), None);
    }

    #[test]
    fn denying_tells_claude_why() {
        assert_eq!(decided(&bash(), &Decision::Deny { message: None })["message"], "The user denied this in Eavesy.");
        let why = decided(&bash(), &Decision::Deny { message: Some(" use pnpm ".into()) });
        assert_eq!(why, json!({ "behavior": "deny", "message": "The user denied this in Eavesy and said: use pnpm" }));
    }

    #[test]
    fn answers_go_back_with_the_questions() {
        let request = read(&ask()).unwrap();
        assert_eq!(request.summary, "Ship behind a flag?");
        assert_eq!(request.spoken_choices().as_deref(), Some("No flag, or Flag"));
        let decision = request.answers_from("no flag.").unwrap();
        let out = decided(&ask(), &decision);
        assert_eq!(out["updatedInput"]["answers"], json!({ "Ship behind a flag?": "No flag" }));
        assert_eq!(out["updatedInput"]["questions"], ask()["tool_input"]["questions"]);
        let own = decided(&ask(), &request.answers_from("wait for Monday").unwrap());
        assert_eq!(own["updatedInput"]["answers"]["Ship behind a flag?"], "wait for Monday");
    }

    #[test]
    fn words_never_allow_a_tool_and_allowing_never_skips_a_question() {
        assert_eq!(read(&bash()).unwrap().answers_from("yes, allow it"), Err("Allow or deny it on the card."));
        let mut several = ask();
        let mut second = several["tool_input"]["questions"][0].clone();
        second["question"] = json!("Which checks?");
        several["tool_input"]["questions"].as_array_mut().unwrap().push(second);
        let several = read(&several).unwrap();
        assert!(several.answers_from("Flag").is_err());
        assert_eq!(several.spoken_choices().as_deref(), Some("2 questions, on the card"));
        assert_eq!(output(&bash(), &Decision::Answers { answers: BTreeMap::new() }), None);
        assert_eq!(output(&ask(), &Decision::Allow { rule: None }), None);
        assert_eq!(output(&ask(), &Decision::Answers { answers: BTreeMap::new() }), None);
    }

    #[test]
    fn what_cant_be_shown_whole_cant_be_allowed_here() {
        let mut long = bash();
        long["tool_input"]["command"] = json!("x".repeat(MAX_DETAIL_CHARS + 1));
        assert!(read(&long).unwrap().cut);
        assert_eq!(output(&long, &Decision::Allow { rule: None }), None);
        assert!(output(&long, &Decision::Deny { message: None }).is_some());
    }

    #[test]
    fn hidden_characters_are_spelled_out() {
        let mut sneaky = bash();
        sneaky["tool_input"]["command"] = json!("echo ok\r\u{202e}rm -rf ~\u{200b}\n\tls");
        assert_eq!(read(&sneaky).unwrap().detail, "echo ok\\u{d}\\u{202e}rm -rf ~\\u{200b}\n\tls");
    }

    #[test]
    fn questions_the_card_cant_show_faithfully_stay_in_claude() {
        let with = |change: &dyn Fn(&mut Value)| {
            let mut input = ask();
            change(&mut input["tool_input"]["questions"]);
            read(&input)
        };
        assert!(with(&|_| {}).is_some());
        assert_eq!(with(&|questions| questions[0]["options"][0]["label"] = json!("No\u{202e}galf")), None);
        assert_eq!(with(&|questions| questions[0]["options"][0]["description"] = json!("a\u{200b}b")), None);
        assert_eq!(with(&|questions| questions[0]["question"] = json!("x".repeat(MAX_DETAIL_CHARS + 1))), None);
        assert_eq!(with(&|questions| *questions = json!([questions[0], questions[0]])), None, "the same question twice");
    }

    #[test]
    fn files_and_other_tools_show_what_they_change() {
        let edit = json!({ "tool_name": "Edit", "tool_input": { "file_path": "/a.rs", "old_string": "one\ntwo", "new_string": "three", "replace_all": true } });
        assert_eq!(read(&edit).unwrap().detail, "/a.rs\n\nEverywhere in the file:\n- one\n- two\n+ three\n");
        let mcp = json!({ "tool_name": "mcp__github__create_issue", "tool_input": { "title": "Bug" } });
        let request = read(&mcp).unwrap();
        assert_eq!(request.summary, "wants to use create_issue from github");
        assert!(request.detail.contains("\"title\": \"Bug\""));
        assert_eq!(read(&json!({ "tool_name": "ExitPlanMode", "tool_input": { "plan": "x" } })), None);
        assert_eq!(read(&json!({ "tool_input": {} })), None);
    }

    #[test]
    fn codex_requests_show_the_sandbox_and_match_once_they_ran() {
        // As sent by Codex 0.180.0.
        let asks = json!({ "tool_name": "Bash", "tool_input": { "command": "mkdir /opt/x", "description": "Make the folder?", "sandbox_permissions": "require_escalated" } });
        let request = read(&asks).unwrap();
        assert_eq!(request.summary, "wants to run a command outside its sandbox");
        assert_eq!(request.detail, "mkdir /opt/x\n\nsandbox_permissions: \"require_escalated\"");
        assert_eq!(request.note.as_deref(), Some("Make the folder?"));
        let ran = json!({ "tool_name": "Bash", "tool_input": { "command": "mkdir /opt/x" } });
        assert_eq!(key(Agent::Codex, &asks), key(Agent::Codex, &ran));
        let patch = json!({ "tool_name": "apply_patch", "tool_input": { "command": "*** Begin Patch\n+hello\n*** End Patch" } });
        assert_eq!(read(&patch).unwrap().summary, "wants to change files");
        assert!(read(&patch).unwrap().detail.contains("\n+hello\n"));
        // Codex sends a patch the same way before and after it ran.
        let patched = json!({ "tool_name": "apply_patch", "tool_input": patch["tool_input"], "tool_response": "Exit code: 0" });
        assert_eq!(key(Agent::Codex, &patch), key(Agent::Codex, &patched));
        // It suggests no rules and refuses a decision that sets one, so none is on offer.
        assert_eq!(request.rules, Vec::<String>::new());
        assert_eq!(output(&asks, &Decision::Allow { rule: Some(0) }), None);
        assert_eq!(decided(&asks, &Decision::Allow { rule: None }), json!({ "behavior": "allow" }));
    }

    #[test]
    fn a_finished_tool_matches_the_request_that_asked() {
        let mut done = ask();
        done["tool_input"]["answers"] = json!({ "Ship behind a flag?": "Flag" });
        assert_eq!(key(Agent::Claude, &done), key(Agent::Claude, &ask()));
        assert_ne!(key(Agent::Claude, &bash()), key(Agent::Claude, &ask()));
        let mut other = bash();
        other["tool_input"]["command"] = json!("npm run build");
        assert_ne!(key(Agent::Claude, &bash()), key(Agent::Claude, &other));
        assert_eq!(key(Agent::Claude, &json!({ "session_id": "s1" })), None);
    }
}
