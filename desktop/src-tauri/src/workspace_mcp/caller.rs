//! Which agent is behind a local request, from its processes. What it says
//! about itself isn't used: a card must not repeat a made-up name. The name is that of the
//! program agent_level.rs goes by, never of one further up: a script an agent runs isn't
//! the agent. The folder can come from further up, and is only a hint.
use crate::machine::procs::{self, Proc};
use crate::agent_level::{kind, Trust};
use std::path::Path;

/// The client starts Eavesy's connection itself, perhaps through a shell or a
/// launcher, so the agent is a few parents up at most.
const FURTHEST: usize = 8;

/// An agent, and the name of the project folder it works in.
#[derive(Debug, PartialEq)]
pub struct Caller {
    pub name: String,
    pub folder: Option<String>,
    /// It asks from the cloud (mac_link.rs), so it has no process here.
    pub cloud: bool,
    /// How much you let it do, if Eavesy can tell which program it is.
    pub trust: Option<Trust>,
}

impl Caller {
    /// Whoever is behind this connection, by the name of the program that was identified.
    pub(super) fn new(pid: u32, name: Option<String>) -> Self {
        Self { name: name.unwrap_or_else(|| "A local agent".into()), folder: find(pid).and_then(|agent| agent.folder), cloud: false, trust: None }
    }
}

/// "Claude Code" in "eavesy", or none if none of the processes is an agent
/// Eavesy knows.
fn find(pid: u32) -> Option<Caller> {
    describe(pid, procs::read_one)
}

fn describe(pid: u32, read: impl Fn(u32) -> Option<Proc>) -> Option<Caller> {
    let mut next = pid;
    for _ in 0..FURTHEST {
        let proc = read(next).filter(|proc| proc.pid > 1)?;
        if let Some(kind) = kind(&proc) {
            // An app runs in / or the home folder, which says nothing.
            let folder = kind.1.then(|| proc.cwd.as_deref().and_then(folder)).flatten();
            return Some(Caller { name: kind.0.to_owned(), folder, cloud: false, trust: None });
        }
        next = proc.ppid;
    }
    None
}

fn folder(cwd: &str) -> Option<String> {
    let home = std::env::var_os("HOME");
    let path = Path::new(cwd);
    if home.is_some_and(|home| Path::new(&home) == path) {
        return None;
    }
    path.file_name()?.to_str().map(|name| name.chars().take(30).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(procs: &[(u32, u32, &str, &str)]) -> impl Fn(u32) -> Option<Proc> {
        let procs: Vec<Proc> = procs
            .iter()
            .map(|(pid, ppid, exe, cwd)| Proc { pid: *pid, ppid: *ppid, exe: exe.to_string(), cwd: Some(cwd.to_string()), ..Default::default() })
            .collect();
        move |pid| procs.iter().find(|proc| proc.pid == pid).cloned()
    }

    fn caller(name: &str, folder: Option<&str>) -> Option<Caller> {
        Some(Caller { name: name.into(), folder: folder.map(Into::into), cloud: false, trust: None })
    }

    #[test]
    fn finds_the_agent_above_the_connection() {
        let eavesy = "/Applications/Eavesy.app/Contents/MacOS/eavesy";
        let repo = "/Users/me/Developer/site";
        let cli = read(&[(30, 20, eavesy, repo), (20, 10, "/bin/zsh", repo), (10, 5, "/opt/homebrew/bin/codex", repo), (5, 1, "/Applications/Claude.app/Contents/MacOS/Claude", "/")]);
        assert_eq!(describe(30, cli), caller("Codex", Some("site")));
        let installed = read(&[(30, 10, eavesy, repo), (10, 1, "/Users/me/.local/share/claude/versions/2.1.300", repo)]);
        assert_eq!(describe(30, installed), caller("Claude Code", Some("site")));
        let app = read(&[(30, 10, eavesy, "/"), (10, 1, "/Applications/Claude.app/Contents/MacOS/Claude", "/")]);
        assert_eq!(describe(30, app), caller("Claude", None));
    }

    #[test]
    fn says_nothing_about_a_program_it_does_not_know() {
        let script = read(&[(30, 20, "/usr/bin/python3", "/tmp/claude"), (20, 1, "/bin/zsh", "/tmp")]);
        assert_eq!(describe(30, script), None);
        // Processes that point at each other end the search.
        assert_eq!(describe(30, read(&[(30, 20, "/bin/sh", "/"), (20, 30, "/bin/sh", "/")])), None);
        assert_eq!(describe(30, read(&[])), None);
    }
}
