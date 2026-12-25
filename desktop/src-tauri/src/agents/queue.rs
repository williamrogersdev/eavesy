//! The sessions waiting on you, one item per session, in the order Eavesy
//! talks about them: approvals, then questions, then finished turns, oldest
//! first within each.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use super::request::Request;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Approval,
    Question,
    Finished,
}

#[derive(Debug, Clone, Serialize)]
pub struct Item {
    pub id: u64,
    pub session_id: String,
    pub name: String,
    pub kind: Kind,
    /// None until the summary is back.
    pub summary: Option<String>,
    pub suggestion: Option<String>,
    /// Claude's own words, shown under the summary.
    pub message: Option<String>,
    /// The session's hook is waiting for your reply.
    pub held: bool,
    pub spoken: bool,
    /// A reply you dictated, read back and waiting for your "send it".
    pub draft: Option<String>,
    /// You clicked into the reply to type: voice answers leave it alone.
    pub typing: bool,
    /// You said no to what Eavesy offered, so "send it" sends nothing.
    pub declined: bool,
    pub received_at: u64,
    /// Where the session runs, so the card can tell 20 sessions apart.
    pub origin: Origin,
    /// A finished item is already set to leave the card.
    #[serde(skip)]
    pub lingering: bool,
    /// What Claude is asking for, while its hook waits for your decision.
    pub request: Option<Request>,
    /// The tool call it's about, to know when it ran (request.rs `key`).
    #[serde(skip)]
    pub tool_key: Option<String>,
}

/// Where a session runs: its folder (shortened with `~`), branch and app.
#[derive(Debug, Clone, Default, Serialize)]
pub struct Origin {
    pub agent: super::protocol::Agent,
    pub cwd: Option<String>,
    pub branch: Option<String>,
    /// The app's name, like "iTerm".
    pub app: Option<String>,
    /// Its bundle id, for bringing it to the front; never sent to the card.
    #[serde(skip)]
    pub bundle: Option<String>,
    /// The full folder, for an editor that finds its window by folder.
    #[serde(skip)]
    pub full_cwd: Option<String>,
}

impl Item {
    /// You're typing a reply, or dictated one that's waiting for your "send it".
    fn answering(&self) -> bool {
        self.typing || (self.draft.is_some() && !self.declined)
    }

    /// What Eavesy last asked "Send that?" about, until you said no.
    pub fn offered(&self) -> Option<&str> {
        if self.declined {
            return None;
        }
        self.draft.as_deref().or(self.suggestion.as_deref())
    }
}

const MAX_PROMPTS: usize = 200;

#[derive(Debug, Default)]
pub struct Queue {
    items: Vec<Item>,
    next_id: u64,
    /// The last prompt you sent each session, so a summary knows what was asked.
    prompts: HashMap<String, String>,
    /// Sessions whose request you put away, so Claude's reminder about the
    /// same one doesn't bring it back.
    put_away: HashSet<String>,
}

impl Queue {
    /// Adds an item for a session, replacing (and returning) one already there.
    pub fn push(&mut self, session_id: &str, name: String, kind: Kind, message: Option<String>, held: bool, now: u64) -> (u64, Vec<Item>) {
        let replaced = self.remove_session(session_id);
        self.next_id += 1;
        let id = self.next_id;
        self.items.push(Item { id, session_id: session_id.to_string(), name, kind, summary: None, suggestion: None, message, held, spoken: false, draft: None, typing: false, declined: false, received_at: now, origin: Origin::default(), lingering: false, request: None, tool_key: None });
        (id, replaced)
    }

    /// Adds what a session is asking for. Its other requests stay: two of its
    /// subagents can each be waiting on you.
    pub fn push_request(&mut self, session_id: &str, name: String, request: Request, tool_key: Option<String>, now: u64) -> (u64, Vec<Item>) {
        let asking = self.take(|item| item.session_id == session_id && item.request.is_some());
        let kind = if request.questions.is_empty() { Kind::Approval } else { Kind::Question };
        let (id, replaced) = self.push(session_id, name, kind, None, true, now);
        if let Some(item) = self.items.iter_mut().find(|item| item.id == id) {
            item.summary = Some(request.summary.clone());
            item.request = Some(request);
            item.tool_key = tool_key;
        }
        self.items.extend(asking);
        (id, replaced)
    }

    /// Whether Claude's reminder that it needs you is already dealt with: the
    /// request is on the card, or you put it away.
    pub fn knows_request(&self, session_id: &str) -> bool {
        self.put_away.contains(session_id) || self.items.iter().any(|item| item.session_id == session_id && item.request.is_some())
    }

    /// The session is asking for something new, so the next reminder counts.
    pub fn asks_again(&mut self, session_id: &str) {
        self.put_away.remove(session_id);
    }

    pub fn put_away(&mut self, session_id: &str) {
        self.put_away.insert(session_id.to_string());
    }

    /// Eavesy stopped waiting on a request: it can only be answered in Claude now.
    pub fn expire_request(&mut self, id: u64) {
        if let Some(item) = self.items.iter_mut().find(|item| item.id == id) {
            item.request = None;
            item.tool_key = None;
            item.held = false;
            item.kind = Kind::Approval;
        }
    }

    fn take(&mut self, wanted: impl Fn(&Item) -> bool) -> Vec<Item> {
        let (taken, kept) = std::mem::take(&mut self.items).into_iter().partition(wanted);
        self.items = kept;
        taken
    }

    /// Fills in the summary. A finished turn that needs nothing from you stops
    /// being held. Returns false when the item is gone.
    pub fn resolve(&mut self, id: u64, summary: String, suggestion: Option<String>, needs_you: bool) -> bool {
        let Some(item) = self.items.iter_mut().find(|item| item.id == id) else { return false };
        item.summary = Some(summary);
        if item.kind != Kind::Approval {
            item.kind = if needs_you { Kind::Question } else { Kind::Finished };
            item.suggestion = suggestion.filter(|s| !s.trim().is_empty() && needs_you);
        }
        if item.kind != Kind::Question {
            item.held = false;
        }
        true
    }

    pub fn set_origin(&mut self, id: u64, origin: Origin) {
        if let Some(item) = self.items.iter_mut().find(|item| item.id == id) {
            item.origin = origin;
        }
    }

    /// Finished items on the card that haven't been set to leave yet. Marks them.
    pub fn start_lingering(&mut self) -> Vec<u64> {
        self.items
            .iter_mut()
            .filter(|item| item.summary.is_some() && item.kind == Kind::Finished && !item.lingering && !item.answering())
            .map(|item| {
                item.lingering = true;
                item.id
            })
            .collect()
    }

    /// Takes a finished item off the card once its time is up. One you've started
    /// answering stays until you send it or put it away.
    pub fn leave(&mut self, id: u64) -> bool {
        let Some(item) = self.items.iter_mut().find(|item| item.id == id && item.kind == Kind::Finished) else { return false };
        if item.answering() {
            item.lingering = false;
            return false;
        }
        self.remove(id).is_some()
    }

    pub fn get(&self, id: u64) -> Option<&Item> {
        self.items.iter().find(|item| item.id == id)
    }

    pub fn mark_spoken(&mut self, id: u64) {
        if let Some(item) = self.items.iter_mut().find(|item| item.id == id) {
            item.spoken = true;
        }
    }

    /// Not said after all, so it's said next time.
    pub fn unmark_spoken(&mut self, id: u64) {
        if let Some(item) = self.items.iter_mut().find(|item| item.id == id) {
            item.spoken = false;
        }
    }

    pub fn set_draft(&mut self, id: u64, draft: String) {
        if let Some(item) = self.items.iter_mut().find(|item| item.id == id) {
            item.draft = Some(draft);
            item.declined = false;
        }
    }

    pub fn decline(&mut self, id: u64) {
        if let Some(item) = self.items.iter_mut().find(|item| item.id == id) {
            item.declined = true;
        }
    }

    pub fn set_typing(&mut self, id: u64) {
        if let Some(item) = self.items.iter_mut().find(|item| item.id == id) {
            item.typing = true;
        }
    }

    /// You clicked into a reply and left it as it was: a finished item can leave again,
    /// and a question can be answered by voice again.
    pub fn left_untouched(&mut self, id: u64) {
        if let Some(item) = self.items.iter_mut().find(|item| item.id == id) {
            item.typing = false;
        }
    }

    /// The session stopped waiting. Returns true when the item was held.
    pub fn unhold(&mut self, id: u64) -> bool {
        match self.items.iter_mut().find(|item| item.id == id) {
            Some(item) if item.held => {
                item.held = false;
                true
            }
            _ => false,
        }
    }

    pub fn remove(&mut self, id: u64) -> Option<Item> {
        let at = self.items.iter().position(|item| item.id == id)?;
        Some(self.items.remove(at))
    }

    pub fn remove_session(&mut self, session_id: &str) -> Vec<Item> {
        self.put_away.remove(session_id);
        self.take(|item| item.session_id == session_id)
    }

    /// Takes off what the session asked once the tool it asked about has run:
    /// the request for that very call, and an approval Eavesy only knows of by
    /// Claude's reminder. A call it can't name (`None`) leaves requests waiting.
    pub fn clear_approval(&mut self, session_id: &str, tool_key: Option<&str>) -> Vec<Item> {
        self.put_away.remove(session_id);
        self.take(|item| {
            item.session_id == session_id
                && match &item.request {
                    Some(_) => tool_key.is_some() && item.tool_key.as_deref() == tool_key,
                    None => item.kind == Kind::Approval,
                }
        })
    }

    /// Puts an item behind the others of its kind.
    pub fn later(&mut self, id: u64, now: u64) {
        if let Some(item) = self.items.iter_mut().find(|item| item.id == id) {
            item.received_at = now;
            item.spoken = false;
        }
    }

    /// Ready items in speaking order. Items still being summarized wait.
    pub fn ordered(&self) -> Vec<&Item> {
        let mut ready: Vec<&Item> = self.items.iter().filter(|item| item.summary.is_some()).collect();
        ready.sort_by_key(|item| (item.kind, item.received_at, item.id));
        ready
    }

    pub fn head(&self) -> Option<&Item> {
        self.ordered().into_iter().next()
    }

    pub fn names_in_use(&self) -> Vec<(String, String)> {
        self.items.iter().map(|item| (item.session_id.clone(), item.name.clone())).collect()
    }

    pub fn note_prompt(&mut self, session_id: &str, prompt: String) {
        if self.prompts.len() >= MAX_PROMPTS && !self.prompts.contains_key(session_id) {
            if let Some(key) = self.prompts.keys().next().cloned() {
                self.prompts.remove(&key);
            }
        }
        self.prompts.insert(session_id.to_string(), prompt);
    }

    pub fn prompt(&self, session_id: &str) -> Option<&str> {
        self.prompts.get(session_id).map(String::as_str)
    }
}

/// One line for several sessions that finished at about the same time:
/// "3 sessions finished: eavesy, docs and repackify."
pub fn finished_together(names: &[&str]) -> String {
    let list = match names {
        [] => return String::new(),
        [one] => return format!("{one} finished."),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    };
    format!("{} sessions finished: {list}.", names.len())
}

/// What Eavesy says for the item at the front, with how many others wait.
pub fn speech(item: &Item, others_waiting: usize) -> String {
    let summary = item.summary.as_deref().unwrap_or_default().trim().trim_end_matches('.');
    let mut out = String::new();
    if others_waiting > 0 {
        let total = others_waiting + 1;
        out.push_str(&format!("{total} sessions need you. First, "));
    }
    // "asks: Should I open a PR?" keeps its own question mark.
    let stop = if summary.ends_with(['?', '!']) { "" } else { "." };
    out.push_str(&format!("{}: {summary}{stop}", item.name));
    if let Some(choices) = item.request.as_ref().and_then(Request::spoken_choices) {
        out.push_str(&format!(" {choices}."));
    }
    if let Some(suggestion) = item.suggestion.as_deref() {
        out.push_str(&format!(" I'd say: {}. Send that?", suggestion.trim().trim_end_matches('.')));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ready(queue: &mut Queue, session: &str, kind: Kind, needs_you: bool, at: u64) -> u64 {
        let (id, _) = queue.push(session, session.to_string(), kind, None, true, at);
        queue.resolve(id, format!("{session} summary"), Some("yes".into()), needs_you);
        id
    }

    #[test]
    fn approvals_come_first_then_questions_then_finished() {
        let mut queue = Queue::default();
        ready(&mut queue, "done", Kind::Finished, false, 1);
        ready(&mut queue, "late-question", Kind::Finished, true, 5);
        ready(&mut queue, "question", Kind::Finished, true, 2);
        ready(&mut queue, "approval", Kind::Approval, false, 9);
        let order: Vec<&str> = queue.ordered().iter().map(|item| item.session_id.as_str()).collect();
        assert_eq!(order, ["approval", "question", "late-question", "done"]);
    }

    #[test]
    fn only_a_question_stays_held() {
        let mut queue = Queue::default();
        let question = ready(&mut queue, "q", Kind::Finished, true, 1);
        let done = ready(&mut queue, "d", Kind::Finished, false, 2);
        assert!(queue.get(question).unwrap().held);
        assert!(!queue.get(done).unwrap().held);
        assert_eq!(queue.get(done).unwrap().suggestion, None);
    }

    #[test]
    fn a_finished_item_stays_while_you_answer_it() {
        let mut queue = Queue::default();
        let left = ready(&mut queue, "left", Kind::Finished, false, 1);
        let typed = ready(&mut queue, "typed", Kind::Finished, false, 2);
        assert_eq!(queue.start_lingering(), [left, typed]);
        queue.set_typing(typed);
        assert!(queue.leave(left));
        assert!(!queue.leave(typed) && queue.get(typed).is_some());
        assert!(queue.start_lingering().is_empty(), "until you send it or put it away");
        assert!(!queue.leave(left), "gone already");
        queue.left_untouched(typed);
        assert_eq!(queue.start_lingering(), [typed], "you changed nothing, so it gets its time again");
        assert!(queue.leave(typed));
    }

    #[test]
    fn a_finished_item_waits_for_your_yes_to_a_dictated_reply() {
        let mut queue = Queue::default();
        let id = ready(&mut queue, "s", Kind::Finished, false, 1);
        queue.start_lingering();
        queue.set_draft(id, "Ship it.".into());
        assert!(!queue.leave(id));
        queue.decline(id);
        assert_eq!(queue.start_lingering(), [id]);
        assert!(queue.leave(id));
    }

    #[test]
    fn a_new_stop_replaces_the_sessions_old_item() {
        let mut queue = Queue::default();
        let first = ready(&mut queue, "s", Kind::Finished, true, 1);
        let (_, replaced) = queue.push("s", "s".into(), Kind::Finished, None, true, 2);
        assert_eq!(replaced.iter().map(|item| item.id).collect::<Vec<_>>(), [first]);
        assert_eq!(queue.ordered().len(), 0, "the new one waits for its summary");
    }

    fn request(input: serde_json::Value) -> (Request, Option<String>) {
        (super::super::request::read(&input).unwrap(), super::super::request::key(Default::default(), &input))
    }

    #[test]
    fn requests_from_one_session_wait_side_by_side() {
        let mut queue = Queue::default();
        ready(&mut queue, "s", Kind::Finished, true, 1);
        let (asks, asks_key) = request(super::super::request::tests::ask());
        let (runs, runs_key) = request(super::super::request::tests::bash());
        let (question, replaced) = queue.push_request("s", "s".into(), asks, asks_key.clone(), 2);
        assert_eq!(replaced.len(), 1, "what the session said before is over");
        let (approval, replaced) = queue.push_request("s", "s".into(), runs, runs_key.clone(), 3);
        assert!(replaced.is_empty());
        assert_eq!(queue.ordered().iter().map(|item| item.id).collect::<Vec<_>>(), [approval, question]);
        assert!(queue.get(question).unwrap().held && queue.get(approval).unwrap().held);
        assert_eq!(queue.get(question).unwrap().kind, Kind::Question);
        assert_eq!(speech(queue.get(question).unwrap(), 0), "s: Ship behind a flag? No flag, or Flag.");

        assert!(queue.clear_approval("s", Some("another call")).is_empty());
        assert!(queue.clear_approval("s", None).is_empty(), "a call it can't name");
        assert_eq!(queue.clear_approval("s", runs_key.as_deref()).len(), 1);
        assert!(queue.get(question).is_some());
        assert_eq!(queue.remove_session("s").len(), 1);
    }

    #[test]
    fn a_reminder_never_repeats_a_request() {
        let mut queue = Queue::default();
        assert!(!queue.knows_request("s"));
        let (runs, key) = request(super::super::request::tests::bash());
        let (id, _) = queue.push_request("s", "s".into(), runs, key, 1);
        assert!(queue.knows_request("s"));
        queue.remove(id);
        queue.put_away("s");
        assert!(queue.knows_request("s"), "you put it away");
        queue.asks_again("s");
        assert!(!queue.knows_request("s"), "the next one is new");
    }

    #[test]
    fn later_moves_an_item_behind_its_kind() {
        let mut queue = Queue::default();
        let a = ready(&mut queue, "a", Kind::Finished, true, 1);
        ready(&mut queue, "b", Kind::Finished, true, 2);
        queue.later(a, 3);
        assert_eq!(queue.head().unwrap().session_id, "b");
    }

    #[test]
    fn speech_names_the_session_and_the_suggestion() {
        let mut queue = Queue::default();
        let id = ready(&mut queue, "eavesy", Kind::Finished, true, 1);
        let item = queue.get(id).unwrap().clone();
        assert_eq!(speech(&item, 0), "eavesy: eavesy summary. I'd say: yes. Send that?");
        assert!(speech(&item, 2).starts_with("3 sessions need you. First, eavesy:"));
        assert_eq!(finished_together(&[]), "");
        assert_eq!(finished_together(&["docs"]), "docs finished.");
        assert_eq!(finished_together(&["a", "b"]), "2 sessions finished: a and b.");
        let mut asks = item.clone();
        asks.summary = Some("asks: Should I open a PR?".into());
        asks.suggestion = None;
        assert_eq!(speech(&asks, 0), "eavesy: asks: Should I open a PR?");
    }
}
