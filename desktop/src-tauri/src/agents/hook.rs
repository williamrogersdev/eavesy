//! `Eavesy --agent-hook <event> [codex]`: the command Claude Code
//! runs for its hooks. It runs before Tauri starts (no window, no telemetry,
//! no single-instance check), hands the event to the running app over the
//! agents socket, and for a held stop or a request waits for your answer.
//!
//! It never stands in Claude's way: if the app isn't running or doesn't answer
//! within `CONNECT_BUDGET`, it exits 0 with no output and Claude carries on.

use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
#[cfg(unix)]
use std::net::Shutdown;
#[cfg(unix)]
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use super::protocol::{self, Agent, Answer, Event, HookMessage};
use super::request;

const CONNECT_BUDGET: Duration = Duration::from_millis(250);
/// A held hook gives up on its own after this, whatever the app says; Claude
/// Code's own hook timeout is set a little above the hold window.
const MAX_HOLD: Duration = Duration::from_secs(30 * 60);

/// Runs the hook if this process was started as one. Returns false otherwise.
pub fn maybe_run() -> bool {
    let args: Vec<String> = std::env::args().collect();
    let Some(at) = args.iter().position(|arg| arg == "--agent-hook") else {
        return false;
    };
    let event = match args.get(at + 1).map(String::as_str) {
        Some("stop") => Event::Stop,
        Some("notification") => Event::Notification,
        Some("prompt") => Event::Prompt,
        Some("tool_done") => Event::ToolDone,
        Some("permission") => Event::Permission,
        Some("end") => Event::End,
        _ => return true,
    };
    let agent = if args.get(at + 2).map(String::as_str) == Some("codex") { Agent::Codex } else { Agent::Claude };
    let mut input = Vec::new();
    let _ = std::io::stdin().take(protocol::MAX_LINE as u64).read_to_end(&mut input);
    let Some(socket) = super::socket_path() else { return true };
    let env = |key: &str| std::env::var(key).ok();
    let attended = env("EAVESY_NO_HOLD").as_deref() != Some("1")
        && match agent {
            Agent::Claude => protocol::attended(env("CLAUDE_CODE_SESSION_ATTENDED").as_deref(), env("CLAUDE_CODE_ENTRYPOINT").as_deref()),
            Agent::Codex => codex_attended(&input),
        };
    // A `claude -p` that a desktop session runs inherits that session's app and id.
    let host_session_id = if attended && agent == Agent::Claude { env("CLAUDE_CODE_HOST_SESSION_ID") } else { None };
    let Some(mut message) = message(agent, event, &input, attended, host_session_id) else {
        return true;
    };
    // Looking for the daemon starts a process, so only for what goes on the card.
    let known_app = || agent == Agent::Claude || (matches!(event, Event::Stop | Event::Permission) && !in_codex_daemon());
    if attended && known_app() {
        message.host_app = super::host::from_env(env("__CFBundleIdentifier").as_deref(), env("TERM_PROGRAM").as_deref());
    }
    // Only a held stop is ended by typing in Claude: its own prompt for a request stays open.
    // Codex logs what you type only once the hook ends, so the app holds it more briefly instead.
    let transcript = if event == Event::Stop && agent == Agent::Claude { transcript_path(&input) } else { None };
    let printed = match deliver(&socket, &message, transcript.as_deref()) {
        Some(Answer::Reply { text }) if event == Event::Stop => Some(protocol::block_output(&text)),
        Some(Answer::Decide { decision }) if event == Event::Permission => serde_json::from_slice(&input).ok().and_then(|input| request::output(&input, &decision)),
        _ => None,
    };
    if let Some(printed) = printed {
        println!("{printed}");
    }
    true
}

/// The hook's stdin as the app wants it, or None when it isn't a hook payload.
pub fn message(agent: Agent, event: Event, input: &[u8], attended: bool, host_session_id: Option<String>) -> Option<HookMessage> {
    let value: Value = match serde_json::from_slice(input) {
        Ok(value) => value,
        // A tool's output can be past the read cap; what names the call comes before it.
        Err(_) if event == Event::ToolDone => leading_fields(input),
        Err(_) => return None,
    };
    let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_string);
    let session_id = text("session_id").filter(|id| !id.is_empty())?;
    // What a Codex session tells its subagent comes as a prompt in that session, but you typed nothing.
    if agent == Agent::Codex && event == Event::Prompt && text("agent_id").is_some_and(|id| !id.is_empty()) {
        return None;
    }
    let (message, prompt) = match event {
        Event::Stop => (text("last_assistant_message").map(|m| protocol::tail(&m, protocol::MAX_MESSAGE_CHARS)), None),
        Event::Notification => (text("message").map(|m| protocol::head(&m, protocol::MAX_PROMPT_CHARS)), None),
        Event::Prompt => (None, text("prompt").map(|p| protocol::head(&p, protocol::MAX_PROMPT_CHARS))),
        Event::ToolDone | Event::Permission | Event::End => (None, None),
    };
    Some(HookMessage {
        v: protocol::VERSION,
        agent,
        event,
        session_id,
        cwd: text("cwd"),
        message,
        prompt,
        notification_type: text("notification_type"),
        attended,
        host_session_id: host_session_id.filter(|id| !id.is_empty()),
        host_app: None,
        request: if event == Event::Permission { request::read(&value) } else { None },
        tool_key: if matches!(event, Event::Permission | Event::ToolDone) { request::key(agent, &value) } else { None },
    })
}

/// The top-level fields that are whole in cut-off input. Claude Code writes the
/// session and the tool's input before its output.
fn leading_fields(input: &[u8]) -> Value {
    struct Fields<'a>(&'a mut serde_json::Map<String, Value>);
    impl<'de> serde::de::Visitor<'de> for Fields<'_> {
        type Value = ();
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("a hook payload")
        }
        fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
            while let Some((key, value)) = map.next_entry()? {
                self.0.insert(key, value);
            }
            Ok(())
        }
    }
    let mut fields = serde_json::Map::new();
    // The error is the cut itself; the fields before it are kept.
    let _ = serde::Deserializer::deserialize_map(&mut serde_json::Deserializer::from_slice(input), Fields(&mut fields));
    Value::Object(fields)
}

fn transcript_path(input: &[u8]) -> Option<PathBuf> {
    let value: Value = serde_json::from_slice(input).ok()?;
    let path = PathBuf::from(value.get("transcript_path")?.as_str()?);
    path.is_absolute().then_some(path)
}

/// Codex can run your terminal sessions in one background process. Its hooks
/// then carry the environment of whichever terminal started that process, so
/// they can't say which app a session is in.
fn in_codex_daemon() -> bool {
    #[cfg(unix)]
    {
        let listed = std::process::Command::new("ps").args(["-A", "-o", "pid=,ppid=,command="]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).output();
        listed.is_ok_and(|listed| runs_under(&String::from_utf8_lossy(&listed.stdout), std::os::unix::process::parent_id(), "app-server-daemon"))
    }
    #[cfg(not(unix))]
    false
}

/// Whether process `pid`, or one it was started from, has `name` in its command.
/// `listing` has a pid, its parent's pid and its command on each line. All of them
/// are looked at because some shells stay between Codex and the hook.
#[cfg(unix)]
fn runs_under(listing: &str, mut pid: u32, name: &str) -> bool {
    let mut processes: std::collections::HashMap<u32, (u32, &str)> = listing
        .lines()
        .filter_map(|line| {
            let (id, rest) = line.trim_start().split_once(char::is_whitespace)?;
            let (parent, command) = rest.trim_start().split_once(char::is_whitespace)?;
            Some((id.parse().ok()?, (parent.parse().ok()?, command)))
        })
        .collect();
    // Taken out as it goes, so a loop in the list ends.
    while let Some((parent, command)) = processes.remove(&pid) {
        if command.contains(name) {
            return true;
        }
        pid = parent;
    }
    false
}

/// Whether someone is at the Codex session this hook's input names.
fn codex_attended(input: &[u8]) -> bool {
    transcript_path(input).and_then(|path| first_line(&path)).is_some_and(|line| protocol::codex_attended(&line))
}

/// A Codex session log's first line, which describes the session.
fn first_line(path: &Path) -> Option<String> {
    let mut line = String::new();
    BufReader::new(std::fs::File::open(path).ok()?).take(protocol::MAX_LINE as u64).read_line(&mut line).ok()?;
    Some(line)
}

/// Sends the event, and if the app holds it, waits for your answer. None means
/// let Claude carry on: no app, no answer in time, a release, a dropped
/// connection, or a message you typed into the session yourself.
pub fn deliver(socket: &Path, message: &HookMessage, transcript: Option<&Path>) -> Option<Answer> {
    deliver_within(socket, message, CONNECT_BUDGET, transcript)
}

/// `deliver`, with how long the app gets to acknowledge. Tests that exercise the reply
/// path give a loaded machine more room than the hook's real budget.
#[cfg(not(unix))]
fn deliver_within(_socket: &Path, _message: &HookMessage, _budget: Duration, _transcript: Option<&Path>) -> Option<Answer> {
    None
}

#[cfg(unix)]
fn deliver_within(socket: &Path, message: &HookMessage, budget: Duration, transcript: Option<&Path>) -> Option<Answer> {
    // Measured before connecting, so a message typed while the app answers still counts.
    let watch = transcript.and_then(|path| Some((path.to_path_buf(), std::fs::metadata(path).ok()?.len())));
    let mut stream = UnixStream::connect(socket).ok()?;
    stream.set_write_timeout(Some(budget)).ok()?;
    stream.set_read_timeout(Some(budget)).ok()?;
    let mut line = serde_json::to_string(message).ok()?;
    line.push('\n');
    stream.write_all(line.as_bytes()).ok()?;
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    if read_answer(&mut reader)? != (Answer::Ack { hold: true }) {
        return None;
    }
    // macOS refuses socket options once the app has closed its end, which it does right
    // after a reply it had ready at once; the reply is already buffered, so read it anyway.
    let _ = stream.set_read_timeout(Some(MAX_HOLD));
    let done = Arc::new(AtomicBool::new(false));
    if let Some((path, from)) = watch {
        let stream = stream.try_clone().ok()?;
        let done = done.clone();
        std::thread::spawn(move || {
            if wait_for_typed_message(&path, from, &done) {
                let _ = stream.shutdown(Shutdown::Both);
            }
        });
    }
    let answer = read_answer(&mut reader);
    done.store(true, Ordering::Relaxed);
    match answer? {
        Answer::Reply { text } if text.trim().is_empty() => None,
        answer @ (Answer::Reply { .. } | Answer::Decide { .. }) => Some(answer),
        _ => None,
    }
}

const TRANSCRIPT_POLL: Duration = Duration::from_millis(250);

/// Claude Code queues a message you type during a held Stop and only reads it
/// once the hook ends, but writes it to the transcript straight away. True once
/// such a message appears after `from`; false once `done` is set.
fn wait_for_typed_message(path: &Path, mut from: u64, done: &AtomicBool) -> bool {
    let mut partial = Vec::new();
    while !done.load(Ordering::Relaxed) {
        std::thread::sleep(TRANSCRIPT_POLL);
        let Ok(mut file) = std::fs::File::open(path) else { continue };
        let Ok(len) = file.metadata().map(|meta| meta.len()) else { continue };
        if len < from {
            from = len;
            partial.clear();
        }
        if len == from || file.seek(SeekFrom::Start(from)).is_err() {
            continue;
        }
        let mut added = Vec::new();
        if file.take(len - from).read_to_end(&mut added).is_err() {
            continue;
        }
        from = len;
        partial.extend_from_slice(&added);
        let complete = partial.iter().rposition(|&byte| byte == b'\n').map_or(0, |at| at + 1);
        let lines: Vec<u8> = partial.drain(..complete).collect();
        if lines.split(|&byte| byte == b'\n').any(is_typed_message) {
            return true;
        }
    }
    false
}

fn is_typed_message(line: &[u8]) -> bool {
    let Ok(value) = serde_json::from_slice::<Value>(line) else { return false };
    value.get("type").and_then(Value::as_str) == Some("queue-operation")
        && value.get("operation").and_then(Value::as_str) == Some("enqueue")
}

fn read_answer(reader: &mut impl BufRead) -> Option<Answer> {
    let mut line = String::new();
    reader.by_ref().take(protocol::MAX_LINE as u64).read_line(&mut line).ok()?;
    serde_json::from_str(line.trim()).ok()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;
    use std::time::Instant;

    /// Room for the fake app's thread to be scheduled on a busy CI runner.
    const ROOMY: Duration = Duration::from_secs(5);

    fn stop_message() -> HookMessage {
        message(Agent::Claude, Event::Stop, br#"{"session_id":"s1","cwd":"/tmp/p","last_assistant_message":"Ship it?"}"#, true, None).unwrap()
    }

    fn temp_socket(name: &str) -> std::path::PathBuf {
        // Socket paths are capped near 104 bytes, so not the long per-user temp dir.
        let id = uuid::Uuid::new_v4().simple().to_string();
        let path = std::path::PathBuf::from("/tmp").join(format!("ev-{name}-{}.sock", &id[..8]));
        let _ = std::fs::remove_file(&path);
        path
    }

    #[test]
    fn hook_input_becomes_a_message() {
        let m = stop_message();
        assert_eq!(m.session_id, "s1");
        assert_eq!(m.message.as_deref(), Some("Ship it?"));
        assert!(m.attended);
        assert!(message(Agent::Claude, Event::Stop, b"not json", true, None).is_none());
        assert!(message(Agent::Claude, Event::Stop, br#"{"session_id":""}"#, true, None).is_none());
        let prompt = message(Agent::Claude, Event::Prompt, br#"{"session_id":"s1","prompt":"fix it"}"#, false, Some("local_1".into())).unwrap();
        assert_eq!(prompt.prompt.as_deref(), Some("fix it"));
        assert_eq!(prompt.host_session_id.as_deref(), Some("local_1"));
        let cut = message(Agent::Claude, Event::ToolDone, br#"{"session_id":"s2","tool_response":"aaaa"#, false, None).unwrap();
        assert_eq!(cut.session_id, "s2");
        assert_eq!(cut.tool_key, None);
        let cut = message(Agent::Claude, Event::ToolDone, br#"{"session_id":"s2","tool_name":"Bash","tool_input":{"command":"ls"},"tool_response":{"stdout":"aaaa"#, false, None).unwrap();
        assert_eq!(cut.tool_key, request::key(Agent::Claude, &serde_json::json!({ "tool_name": "Bash", "tool_input": { "command": "ls" } })), "the call is still named");
        assert!(message(Agent::Claude, Event::Stop, br#"{"session_id":"s2","last_assistant_message":"aa"#, false, None).is_none());
    }

    #[test]
    fn no_app_means_carry_on_at_once() {
        let started = Instant::now();
        assert_eq!(deliver(&temp_socket("missing"), &stop_message(), None), None);
        assert!(started.elapsed() < Duration::from_millis(250));
    }

    #[test]
    fn a_silent_app_is_given_up_on_quickly() {
        let path = temp_socket("silent");
        let listener = UnixListener::bind(&path).unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            std::thread::sleep(Duration::from_millis(600));
            drop(stream);
        });
        let started = Instant::now();
        assert_eq!(deliver(&path, &stop_message(), None), None);
        assert!(started.elapsed() < Duration::from_millis(500));
        server.join().unwrap();
        let _ = std::fs::remove_file(path);
    }

    fn serve(path: &Path, answers: Vec<Answer>) -> std::thread::JoinHandle<HookMessage> {
        let listener = UnixListener::bind(path).unwrap();
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let mut writer = stream;
            for answer in answers {
                writer.write_all(format!("{}\n", serde_json::to_string(&answer).unwrap()).as_bytes()).unwrap();
            }
            serde_json::from_str(line.trim()).unwrap()
        })
    }

    #[test]
    fn a_held_stop_returns_your_reply() {
        let path = temp_socket("reply");
        let server = serve(&path, vec![Answer::Ack { hold: true }, Answer::Reply { text: "ship it".into() }]);
        assert_eq!(deliver_within(&path, &stop_message(), ROOMY, None), Some(Answer::Reply { text: "ship it".into() }));
        assert_eq!(server.join().unwrap().session_id, "s1");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn a_request_carries_what_it_asks_and_returns_your_decision() {
        let input = request::tests::bash();
        let asked = message(Agent::Claude, Event::Permission, &serde_json::to_vec(&input).unwrap(), true, None).unwrap();
        assert_eq!(asked.request.as_ref().unwrap().detail, "npm test");
        let done = message(Agent::Claude, Event::ToolDone, &serde_json::to_vec(&input).unwrap(), true, None).unwrap();
        assert!(done.tool_key.is_some() && done.tool_key == asked.tool_key && done.request.is_none());
        let path = temp_socket("decide");
        let decision = Answer::Decide { decision: request::Decision::Allow { rule: Some(0) } };
        let server = serve(&path, vec![Answer::Ack { hold: true }, decision.clone()]);
        assert_eq!(deliver_within(&path, &asked, ROOMY, None), Some(decision));
        assert_eq!(server.join().unwrap().request, asked.request);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn a_release_or_no_hold_returns_nothing() {
        for answers in [vec![Answer::Ack { hold: false }], vec![Answer::Ack { hold: true }, Answer::Release], vec![Answer::Ack { hold: true }]] {
            let path = temp_socket("release");
            let server = serve(&path, answers);
            assert_eq!(deliver_within(&path, &stop_message(), ROOMY, None), None);
            server.join().unwrap();
            let _ = std::fs::remove_file(path);
        }
    }

    #[test]
    fn typing_into_the_session_ends_the_hold() {
        let path = temp_socket("typed");
        let transcript = std::env::temp_dir().join(format!("ev-typed-{}.jsonl", uuid::Uuid::new_v4().simple()));
        std::fs::write(&transcript, "{\"type\":\"queue-operation\",\"operation\":\"enqueue\",\"content\":\"earlier\"}\n").unwrap();
        let listener = UnixListener::bind(&path).unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            reader.read_line(&mut String::new()).unwrap();
            let mut writer = stream;
            writer.write_all(format!("{}\n", serde_json::to_string(&Answer::Ack { hold: true }).unwrap()).as_bytes()).unwrap();
            let mut rest = Vec::new();
            let _ = reader.read_to_end(&mut rest);
        });
        let writer = {
            let transcript = transcript.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(400));
                let mut file = std::fs::OpenOptions::new().append(true).open(&transcript).unwrap();
                file.write_all(b"{\"type\":\"assistant\"}\n{\"type\":\"queue-operation\",\"operation\":\"enq").unwrap();
                std::thread::sleep(Duration::from_millis(400));
                file.write_all(b"ueue\",\"content\":\"do this instead\"}\n").unwrap();
            })
        };
        let started = Instant::now();
        assert_eq!(deliver_within(&path, &stop_message(), ROOMY, Some(&transcript)), None);
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(started.elapsed() >= Duration::from_millis(700));
        writer.join().unwrap();
        server.join().unwrap();
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(transcript);
    }

    #[test]
    fn only_a_queued_message_counts_as_typing() {
        assert!(is_typed_message(br#"{"type":"queue-operation","operation":"enqueue","content":"hi"}"#));
        assert!(!is_typed_message(br#"{"type":"queue-operation","operation":"dequeue"}"#));
        assert!(!is_typed_message(br#"{"type":"user","operation":"enqueue"}"#));
        assert!(!is_typed_message(b"{\"type\":\"queue-oper"));
    }

    #[test]
    fn the_transcript_path_comes_from_the_hook_input() {
        assert_eq!(transcript_path(br#"{"transcript_path":"/a/b.jsonl"}"#), Some(PathBuf::from("/a/b.jsonl")));
        assert_eq!(transcript_path(br#"{"transcript_path":"b.jsonl"}"#), None);
        assert_eq!(transcript_path(b"{}"), None);
    }

    #[test]
    fn pressing_esc_in_codex_ends_what_it_asked() {
        // As sent by Codex 0.180.0, to the hook installed for "Interrupt".
        let esc = br#"{"session_id":"s1","turn_id":"t1","transcript_path":"/tmp/s1.jsonl","cwd":"/tmp/p","hook_event_name":"Interrupt","model":"gpt-5.5","permission_mode":"default"}"#;
        let ended = message(Agent::Codex, Event::End, esc, true, None).unwrap();
        assert_eq!((ended.event, ended.session_id.as_str()), (Event::End, "s1"));
    }

    #[test]
    fn a_task_for_a_subagent_is_not_something_you_typed() {
        // As sent by Codex 0.180.0.
        let task = br#"{"session_id":"s1","agent_id":"a1","agent_type":"default","hook_event_name":"UserPromptSubmit","prompt":"look into it"}"#;
        assert!(message(Agent::Codex, Event::Prompt, task, true, None).is_none());
        assert!(message(Agent::Codex, Event::Prompt, br#"{"session_id":"s1","prompt":"hi"}"#, true, None).is_some());
        assert!(message(Agent::Claude, Event::Prompt, task, true, None).is_some());
        let asks = br#"{"session_id":"s1","agent_id":"a1","tool_name":"Bash","tool_input":{"command":"ls"}}"#;
        assert!(message(Agent::Codex, Event::Permission, asks, true, None).unwrap().request.is_some());
    }

    #[test]
    fn a_codex_session_is_attended_by_what_its_log_says() {
        let log = std::env::temp_dir().join(format!("eavesy-codex-{}.jsonl", uuid::Uuid::new_v4().simple()));
        let input = serde_json::json!({ "session_id": "s1", "transcript_path": log }).to_string();
        assert!(!codex_attended(input.as_bytes()), "no log yet");
        std::fs::write(&log, "{\"payload\":{\"source\":\"cli\"}}\n{\"payload\":{\"source\":\"exec\"}}\n").unwrap();
        assert!(codex_attended(input.as_bytes()));
        std::fs::write(&log, "{\"payload\":{\"source\":\"exec\"}}\n").unwrap();
        assert!(!codex_attended(input.as_bytes()));
        assert!(!codex_attended(br#"{"session_id":"s1"}"#), "no log named");
        let _ = std::fs::remove_file(log);
    }

    #[test]
    fn the_codex_daemon_is_found_past_a_shell() {
        let listing = "    1     0 /sbin/launchd\n   40     1 /opt/codex app-server-daemon --listen\n   41    40 /bin/zsh -lc hook\n   50     1 codex\n   51    50 /bin/zsh -lc hook\n   60    61 a\n   61    60 b\n";
        assert!(runs_under(listing, 40, "app-server-daemon"));
        assert!(runs_under(listing, 41, "app-server-daemon"));
        assert!(!runs_under(listing, 51, "app-server-daemon"));
        assert!(!runs_under(listing, 60, "app-server-daemon"), "a loop ends");
        assert!(!runs_under("", 41, "app-server-daemon"));
    }
}
