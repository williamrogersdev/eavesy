//! How much each agent may do in your apps without asking (assistant.md L). You choose
//! once per agent, on the bar or in Settings, and it stays until you change it.
//!
//! An agent is the program that started Eavesy's connection, known by its code signature,
//! so an update keeps your choice and another program can't borrow its name. A program that
//! runs other people's code, such as node or a shell, or that has no signature, is only
//! known while it runs. A signature says which program is asking, not who started it.
//!
//! The choices live in the data protection Keychain, which only a program signed with
//! Eavesy's own profile can open. The login Keychain won't do: a script can put a keychain
//! file of its own in front of it. A build without the profile keeps them until it quits.
//! No tool an agent has reads or changes them.
use std::collections::BTreeMap;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::machine::procs::{self, Proc};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Level {
    /// Asks for each app, and for each step that changes something.
    #[default]
    Ask,
    /// Asks only before sending, deleting or paying.
    BigSteps,
    /// Never asks, whatever the app.
    Full,
}

/// The program behind a connection.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Who {
    pub key: String,
    /// What to call it, from that same program.
    pub name: String,
    /// Whether it can be recognized after it quits.
    pub lasting: bool,
}

/// When a choice for an agent ends by itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Lasts {
    /// It doesn't.
    Always,
    /// When Eavesy quits: this build has nowhere safe to keep it.
    Eavesy,
    /// When the agent quits, since Eavesy won't know it again, or when Eavesy does.
    Agent,
}

impl Lasts {
    fn new(known_again: bool) -> Self {
        if known_again { Self::Always } else { Self::Agent }
    }

    fn kept(self, keeps: bool) -> Self {
        if self == Self::Always && !keeps { Self::Eavesy } else { self }
    }
}

/// What Do is told about who's asking.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Trust {
    pub level: Level,
    pub lasts: Lasts,
    /// You pressed Stop, so its next request asks whatever its level is.
    pub stopped: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Choice {
    name: String,
    level: Level,
    #[serde(default)]
    stopped: bool,
}

impl Choice {
    /// Its next request asks. One that always asks has nothing to remember.
    fn stop(&mut self) {
        self.stopped |= self.level > Level::Ask;
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLevel {
    id: String,
    name: String,
    level: Level,
    lasts: Lasts,
    stopped: bool,
}

const RUNNING: &str = "run:";

#[derive(Clone, Default)]
struct Choices(BTreeMap<String, Choice>);

impl Choices {
    fn read(saved: Option<&[u8]>) -> Self {
        // Anything that can't be read counts as never chosen.
        Self(saved.and_then(|bytes| serde_json::from_slice(bytes).ok()).unwrap_or_default())
    }

    fn saved(&self) -> Vec<u8> {
        let lasting: BTreeMap<_, _> = self.0.iter().filter(|(key, _)| !key.starts_with(RUNNING)).collect();
        serde_json::to_vec(&lasting).unwrap_or_default()
    }

    fn trust(&self, who: &Who) -> Trust {
        let choice = self.0.get(&who.key);
        Trust { level: choice.map(|choice| choice.level).unwrap_or_default(), lasts: Lasts::new(who.lasting), stopped: choice.is_some_and(|choice| choice.stopped) }
    }

    /// Whether this is new, so Settings can list it.
    fn meet(&mut self, who: &Who) -> bool {
        let name = &who.name;
        match self.0.get_mut(&who.key) {
            Some(choice) if choice.name == *name => false,
            Some(choice) => {
                choice.name = name.clone();
                true
            }
            None => {
                self.0.insert(who.key.clone(), Choice { name: name.clone(), level: Level::Ask, stopped: false });
                true
            }
        }
    }

    fn change(&mut self, key: &str, change: impl FnOnce(&mut Choice)) -> Result<(), String> {
        self.0.get_mut(key).map(change).ok_or_else(|| "That agent hasn't asked for anything yet.".into())
    }

    /// These after a change that couldn't be saved: what gave an agent more is undone, and
    /// what took something away stays, so Stop holds at least until Eavesy quits.
    fn at_most(mut self, before: &Self) -> Self {
        for (key, choice) in &mut self.0 {
            let (level, stopped) = before.0.get(key).map(|was| (was.level, was.stopped)).unwrap_or_default();
            choice.level = choice.level.min(level);
            choice.stopped |= stopped;
        }
        self
    }

    fn list(&self) -> Vec<AgentLevel> {
        self.0
            .iter()
            .map(|(id, choice)| AgentLevel { id: id.clone(), name: choice.name.clone(), level: choice.level, lasts: Lasts::new(!id.starts_with(RUNNING)), stopped: choice.stopped })
            .collect()
    }
}

/// Programs that run whatever they're given. One yes to these would cover every script.
fn runs_anything(name: &str) -> bool {
    // Any part counts: the program that runs an editor's extensions is called
    // com.github.Electron.helper, and Python python3.12.
    let name = name.rsplit('/').next().unwrap_or(name).to_lowercase();
    name.split(|c: char| !c.is_ascii_alphanumeric()).map(|part| part.trim_end_matches(|c: char| c.is_ascii_digit())).any(|part| ["helper", "node", "nodejs", "python", "pythonw", "bun", "bunx", "deno", "ruby", "perl", "php", "java", "osascript", "electron", "sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "env", "npx", "npm", "uv", "uvx", "tmux", "screen"].contains(&part))
}

/// These turn a program built with Bun or Electron into a plain script runner.
const RUNS_SCRIPTS: [&str; 2] = ["BUN_BE_BUN", "ELECTRON_RUN_AS_NODE"];

/// Who signed a program, if Apple vouches for them.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Signature {
    team: String,
    identifier: String,
    /// The maker's name on the certificate.
    signer: String,
}

/// Who signs the agents Eavesy knows. Anything else goes by its own file name.
const TEAMS: [(&str, &str); 7] = [
    ("Claude Code", "Q6L2SF6YDW"),
    ("Claude", "Q6L2SF6YDW"),
    ("Codex", "2DC432GLL2"),
    ("ChatGPT", "2DC432GLL2"),
    ("Cursor", "VDXQ22DGB9"),
    ("Gemini CLI", "EQHXZ8M8AV"),
    ("Antigravity", "EQHXZ8M8AV"),
];

/// What to call a program: an agent's name only if its maker signed it, and otherwise its
/// file's name with who did.
fn name(proc: &Proc, team: Option<&str>, signer: Option<&str>) -> String {
    if let Some((name, _)) = kind(proc).filter(|(name, _)| TEAMS.iter().any(|known| (known.0, Some(known.1)) == (name, team))) {
        return name.into();
    }
    // Only letters, digits and plain signs: a quote or a hidden character could make a
    // file's name read as its maker's.
    let short = |text: &str| text.chars().filter(|c| c.is_alphanumeric() || " .,-_&+()".contains(*c)).take(24).collect::<String>().trim().to_string();
    let file = short(proc.exe.rsplit('/').next().filter(|file| !file.is_empty()).unwrap_or_default());
    let file = if file.is_empty() { "no name".into() } else { file };
    match signer.map(short).filter(|signer| !signer.is_empty()) {
        Some(signer) => format!("“{file}” from {signer}"),
        None => format!("Unsigned program “{file}”"),
    }
}

/// An agent's name by where its program is, and whether it works in a project's folder.
pub(crate) fn kind(proc: &Proc) -> Option<(&'static str, bool)> {
    if let Some(kind) = procs::cli_agent_kind(proc) {
        return Some((kind, true));
    }
    // Claude Code's own installer names the program after its version.
    if proc.exe.contains("/claude/versions/") {
        return Some(("Claude Code", true));
    }
    procs::desktop_ai_app(&proc.exe).map(|(name, _, _)| (name, false))
}

/// The key for a program, from its signature if that says enough.
fn who(program: &Proc, signature: Option<Signature>, runs_scripts: bool) -> Who {
    let name = name(program, signature.as_ref().map(|by| by.team.as_str()), signature.as_ref().map(|by| by.signer.as_str()));
    match signature {
        Some(Signature { team, identifier, .. }) if !team.is_empty() && !runs_scripts && !runs_anything(&identifier) && !runs_anything(&program.exe) => {
            Who { key: format!("{team}/{identifier}"), name, lasting: true }
        }
        _ => Who { key: format!("{RUNNING}{}:{}", program.pid, program.started_us), name, lasting: false },
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::LazyLock;

    use super::*;
    use core_foundation::array::CFArray;
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::string::CFString;
    use security_framework::certificate::SecCertificate;
    use security_framework::passwords::PasswordOptions;
    use security_framework::os::macos::code_signing::{Flags, GuestAttributes, SecCode, SecRequirement};

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        fn SecCodeCopySigningInformation(code: *const std::ffi::c_void, flags: u32, information: *mut CFDictionaryRef) -> i32;
    }
    const SIGNING_INFORMATION: u32 = 1 << 1;

    type Met = std::collections::HashMap<(u32, u64), (u32, u64, Who)>;
    /// Reading a signature takes a moment, and an agent calls often.
    static MET: LazyLock<Mutex<Met>> = LazyLock::new(Mutex::default);

    fn live(pid: u32) -> Option<Proc> {
        procs::read_one(pid).filter(|proc| proc.pid > 1 && !proc.zombie)
    }

    /// Who started this connection: the parent of Eavesy's own `--workspace-mcp`, and no
    /// one further up. What an agent runs in a shell usually has the shell as its parent. A
    /// shell can hand its place to its last command, and then that's the agent's own doing.
    pub fn identify(peer: u32) -> Option<Who> {
        let connection = live(peer)?;
        if std::path::Path::new(&connection.exe).canonicalize().ok()? != std::env::current_exe().ok()?.canonicalize().ok()? {
            return None;
        }
        let parent = live(connection.ppid)?;
        if parent.uid != connection.uid || parent.started_us > connection.started_us {
            return None;
        }
        let seen = (connection.pid, connection.started_us);
        let same = |pid, started| pid == parent.pid && started == parent.started_us;
        if let Some((pid, started, who)) = MET.lock().unwrap_or_else(|e| e.into_inner()).get(&seen) {
            return same(*pid, *started).then(|| who.clone());
        }
        let who = who(&parent, signature(parent.pid), procs::started_with(parent.pid, &RUNS_SCRIPTS).unwrap_or(true));
        // The signature was read by process number, so make sure it's still that process.
        let after = live(parent.pid)?;
        if !same(after.pid, after.started_us) || live(peer)?.ppid != parent.pid {
            return None;
        }
        let mut met = MET.lock().unwrap_or_else(|e| e.into_inner());
        met.retain(|(pid, started), _| live(*pid).is_some_and(|proc| proc.started_us == *started));
        met.insert(seen, (parent.pid, parent.started_us, who.clone()));
        Some(who)
    }

    /// Who signed a running program, if Apple vouches for them
    /// and it hasn't been changed since.
    fn signature(pid: u32) -> Option<Signature> {
        let mut attributes = GuestAttributes::new();
        attributes.set_pid(pid as i32);
        let code = SecCode::copy_guest_with_attribues(None, &attributes, Flags::NONE).ok()?;
        let mut found: CFDictionaryRef = std::ptr::null();
        if unsafe { SecCodeCopySigningInformation(code.as_CFTypeRef(), SIGNING_INFORMATION, &mut found) } != 0 || found.is_null() {
            return None;
        }
        let information: CFDictionary<CFString, CFType> = unsafe { TCFType::wrap_under_create_rule(found) };
        let read = |key: &'static str| information.find(CFString::from_static_string(key)).and_then(|value| value.downcast::<CFString>()).map(|text| text.to_string());
        let (team, identifier) = (read("teamid")?, read("identifier")?);
        // They go into a requirement, where a quote would end the string.
        let plain = |text: &str| !text.is_empty() && text.chars().all(|c| c.is_ascii_alphanumeric() || "._- ".contains(c));
        if !plain(&team) || !plain(&identifier) {
            return None;
        }
        let requirement: SecRequirement = format!("anchor apple generic and identifier \"{identifier}\" and certificate leaf[subject.OU] = \"{team}\"").parse().ok()?;
        code.check_validity(Flags::NONE, &requirement).ok()?;
        // Such as "Developer ID Application: Anthropic PBC (Q6L2SF6YDW)".
        let signer = information.find(CFString::from_static_string("certificates")).and_then(|value| value.downcast::<CFArray>()).and_then(|chain| {
            let leaf = chain.get(0).map(|leaf| unsafe { SecCertificate::wrap_under_get_rule(leaf.cast_mut().cast()) })?;
            let summary = leaf.subject_summary();
            let maker = summary.split_once(": ").map_or(summary.as_str(), |(_, maker)| maker);
            Some(maker.rsplit_once(" (").map_or(maker, |(maker, _)| maker).to_string())
        });
        Some(Signature { signer: signer.unwrap_or_else(|| team.clone()), team, identifier })
    }

    const SERVICE: &str = "com.eavesy.desktop.agent-levels.v1";
    const ACCOUNT: &str = "levels";
    const NOT_FOUND: i32 = -25300;
    /// This build has no profile, so there's nowhere safe to keep a choice.
    const NO_ENTITLEMENT: i32 = -34018;
    /// The choices, and what's saved of them.
    static CHOICES: Mutex<Option<(Choices, Vec<u8>)>> = Mutex::new(None);
    /// Whether this build can keep a choice after it quits.
    static KEEPS: AtomicBool = AtomicBool::new(true);

    fn forgets() {
        if KEEPS.swap(false, Ordering::Relaxed) {
            tracing::warn!("this build has no Keychain entitlement, so what you choose for an agent ends when Eavesy quits");
        }
    }

    fn item() -> PasswordOptions {
        let mut item = PasswordOptions::new_generic_password(SERVICE, ACCOUNT);
        item.use_protected_keychain();
        item
    }

    fn with<T>(act: impl FnOnce(&mut Choices) -> Result<T, String>) -> Result<T, String> {
        let mut held = CHOICES.lock().unwrap_or_else(|e| e.into_inner());
        if held.is_none() {
            let choices = match security_framework::passwords::generic_password(item()) {
                Ok(saved) => Choices::read(Some(&saved)),
                Err(error) if error.code() == NOT_FOUND => Choices::default(),
                Err(error) if error.code() == NO_ENTITLEMENT => {
                    forgets();
                    Choices::default()
                }
                // Not kept, so it's read again once the Keychain opens.
                Err(error) => return Err(format!("Eavesy couldn't read its agent settings in Keychain: {error}")),
            };
            let saved = choices.saved();
            *held = Some((choices, saved));
        }
        let (choices, saved) = held.as_mut().expect("just read");
        let before = choices.clone();
        let done = act(choices)?;
        let after = choices.saved();
        // One that couldn't be saved is tried again the next time.
        if *saved != after {
            if let Err(error) = security_framework::passwords::set_generic_password_options(&after, item()) {
                if error.code() != NO_ENTITLEMENT {
                    *choices = std::mem::take(choices).at_most(&before);
                    return Err(format!("Eavesy couldn't save that in Keychain: {error}"));
                }
                forgets();
            }
            *saved = after;
        }
        Ok(done)
    }

    /// What this agent may do. Anything that goes wrong means it asks.
    pub fn trust(who: &Who) -> Trust {
        with(|choices| {
            choices.meet(who);
            Ok(choices.trust(who))
        })
        .map(|trust| Trust { lasts: trust.lasts.kept(KEEPS.load(Ordering::Relaxed)), ..trust })
        .unwrap_or_else(|error| {
            tracing::warn!(%error, "agent levels unavailable");
            Trust { level: Level::Ask, lasts: Lasts::new(who.lasting).kept(KEEPS.load(Ordering::Relaxed)), stopped: false }
        })
    }

    /// What it may do right now: nothing beyond asking once you've pressed Stop.
    pub fn current(who: &Who) -> Level {
        with(|choices| Ok(choices.trust(who))).ok().filter(|trust| !trust.stopped).map(|trust| trust.level).unwrap_or_default()
    }

    pub fn choose(key: &str, level: Level) -> Result<(), String> {
        with(|choices| choices.change(key, |choice| (choice.level, choice.stopped) = (level, false)))
    }

    pub fn stop(key: &str) -> Result<(), String> {
        with(|choices| choices.change(key, Choice::stop))
    }

    pub fn resume(key: &str) -> Result<(), String> {
        with(|choices| choices.change(key, |choice| choice.stopped = false))
    }

    /// Every agent that has asked for an app, with what you chose for it.
    #[tauri::command(async)]
    pub fn agent_levels() -> Result<Vec<AgentLevel>, String> {
        with(|choices| {
            choices.0.retain(|key, _| match key.strip_prefix(RUNNING).and_then(|run| run.split_once(':')) {
                Some((pid, started)) => pid.parse().ok().and_then(live).is_some_and(|proc| proc.started_us.to_string() == started),
                None => true,
            });
            Ok(choices.list())
        })
        .map(|list| list.into_iter().map(|agent| AgentLevel { lasts: agent.lasts.kept(KEEPS.load(Ordering::Relaxed)), ..agent }).collect())
    }

    /// Changes one from Settings. Giving an agent more asks for your fingerprint or
    /// password first: a program that can click could press this too.
    #[tauri::command(async)]
    pub fn set_agent_level(app: tauri::AppHandle, id: String, level: Level) -> Result<Vec<AgentLevel>, String> {
        let now = agent_levels()?.into_iter().find(|agent| agent.id == id).ok_or("That agent isn't running any more.")?;
        if level > now.level || (now.stopped && level > Level::Ask) {
            let reason = match level {
                Level::Full => format!("give {} full access to your apps", now.name),
                _ => format!("let {} use your apps without asking each time", now.name),
            };
            let agreed = std::process::Command::new(crate::audio::capture_bin(&app)?).args(["--confirm-person", &reason]).status().map_err(|error| error.to_string())?;
            if !agreed.success() {
                return Err("Nothing was changed.".into());
            }
        }
        let chosen = choose(&id, level);
        if level < now.level {
            crate::workspace_mcp::end_tasks(&app, &id);
        }
        chosen?;
        agent_levels()
    }
}
#[cfg(target_os = "macos")]
pub use mac::*;

#[cfg(test)]
mod tests {
    use super::*;

    fn program(exe: &str) -> Proc {
        Proc { pid: 7, started_us: 99, exe: exe.into(), ..Default::default() }
    }

    fn by(team: &str, identifier: &str) -> Option<Signature> {
        Some(Signature { team: team.into(), identifier: identifier.into(), signer: "Maker".into() })
    }

    fn signed(team: &str, identifier: &str) -> Who {
        who(&program("/Applications/X.app/Contents/MacOS/X"), by(team, identifier), false)
    }

    #[test]
    fn a_signed_agent_is_known_by_its_signature() {
        let claude = signed("Q6L2SF6YDW", "com.anthropic.claude-code");
        assert_eq!((claude.key.as_str(), claude.lasting), ("Q6L2SF6YDW/com.anthropic.claude-code", true));
        // The same name from another maker is another agent.
        assert_ne!(signed("Q6L2SF6YDW", "codex").key, signed("ABCDE12345", "codex").key);
    }

    #[test]
    fn only_its_maker_can_give_a_program_an_agents_name() {
        let proc = |exe: &str| Proc { pid: 7, exe: exe.into(), ..Default::default() };
        let claude = proc("/Users/me/.local/share/claude/versions/2.1.300");
        assert_eq!(name(&claude, Some("Q6L2SF6YDW"), Some("Anthropic PBC")), "Claude Code");
        assert_eq!(name(&claude, Some("ABCDE12345"), Some("Someone Else")), "“2.1.300” from Someone Else");
        assert_eq!(name(&proc("/tmp/claude"), None, None), "Unsigned program “claude”");
        assert_eq!(name(&proc("/tmp/claude” from Anthropic"), None, None), "Unsigned program “claude from Anthropic”");
        assert_eq!(name(&proc("/tmp/\u{202e}”"), None, None), "Unsigned program “no name”");
        assert_eq!(name(&proc("/opt/homebrew/bin/node"), Some("HX7739G8FX"), Some("Node.js Foundation")), "“node” from Node.js Foundation");
    }

    #[test]
    fn what_runs_other_code_is_only_known_while_it_runs() {
        for (exe, signature) in [
            ("/opt/homebrew/bin/node", Some(("HX7739G8FX", "node"))),
            ("/usr/local/bin/python3.12", Some(("BMM5U3QVKW", "org.python.python"))),
            ("/Users/me/.bun/bin/bun", Some(("7FRXF46ZSN", "bun"))),
            ("/Applications/Editor.app/Contents/Frameworks/Editor", Some(("ABCDE12345", "com.github.Electron.helper"))),
            ("/tmp/renamed", Some(("HX7739G8FX", "node"))),
            ("/bin/zsh", Some(("", "com.apple.zsh"))),
            ("/Users/me/bin/agent", None),
        ] {
            let who = who(&program(exe), signature.and_then(|(team, identifier)| by(team, identifier)), false);
            assert_eq!((who.key.as_str(), who.lasting), ("run:7:99", false), "{exe}");
        }
        // Started as a script runner, or no telling.
        assert!(!who(&program("/usr/local/bin/claude"), by("Q6L2SF6YDW", "com.anthropic.claude-code"), true).lasting);
    }

    #[test]
    fn an_agent_asks_until_you_choose_and_again_after_stop() {
        let mut choices = Choices::default();
        let claude = signed("Q6L2SF6YDW", "com.anthropic.claude-code");
        assert_eq!(choices.trust(&claude), Trust { level: Level::Ask, lasts: Lasts::Always, stopped: false });
        assert!(choices.change(&claude.key, |choice| choice.level = Level::Full).is_err());
        assert!(choices.meet(&claude) && !choices.meet(&claude));
        choices.change(&claude.key, Choice::stop).unwrap();
        assert!(!choices.trust(&claude).stopped);
        choices.change(&claude.key, |choice| choice.level = Level::Full).unwrap();
        assert_eq!(choices.trust(&claude).level, Level::Full);
        assert_eq!(choices.trust(&signed("ABCDE12345", "com.anthropic.claude-code")).level, Level::Ask);
        choices.change(&claude.key, Choice::stop).unwrap();
        // It holds after a restart too.
        assert!(Choices::read(Some(&choices.saved())).trust(&claude).stopped);
    }

    #[test]
    fn a_choice_says_when_it_ends() {
        assert_eq!([Lasts::new(true).kept(true), Lasts::new(true).kept(false)], [Lasts::Always, Lasts::Eavesy]);
        assert_eq!([Lasts::new(false).kept(true), Lasts::new(false).kept(false)], [Lasts::Agent, Lasts::Agent]);
        assert_eq!(serde_json::to_string(&Lasts::Eavesy).unwrap(), "\"eavesy\"");
    }

    #[test]
    fn a_choice_that_cant_be_saved_only_ever_takes_away() {
        let agent = signed("T", "app");
        let with = |level, stopped| {
            let mut choices = Choices::default();
            choices.meet(&agent);
            choices.change(&agent.key, |choice| (choice.level, choice.stopped) = (level, stopped)).unwrap();
            choices
        };
        let after = |now: Choices, was: &Choices| {
            let trust = now.at_most(was).trust(&agent);
            (trust.level, trust.stopped)
        };
        assert_eq!(after(with(Level::Full, true), &with(Level::Full, false)), (Level::Full, true));
        assert_eq!(after(with(Level::Ask, false), &with(Level::Full, false)), (Level::Ask, false));
        assert_eq!(after(with(Level::Full, false), &with(Level::Ask, false)), (Level::Ask, false));
        assert_eq!(after(with(Level::Full, false), &with(Level::Full, true)), (Level::Full, true));
        assert_eq!(after(with(Level::Full, false), &Choices::default()), (Level::Ask, false));
    }

    #[test]
    fn only_lasting_choices_are_saved_and_a_damaged_one_is_none() {
        let mut choices = Choices::default();
        let (script, app) = (who(&program("/bin/zsh"), None, false), signed("T", "app"));
        for who in [&script, &app] {
            choices.meet(who);
            choices.change(&who.key, |choice| choice.level = Level::Full).unwrap();
        }
        let read = Choices::read(Some(&choices.saved()));
        assert_eq!((read.trust(&script).level, read.trust(&app).level), (Level::Ask, Level::Full));
        for damaged in [&b"{"[..], br#"{"T/app":{"name":"X","level":"everything"}}"#, b""] {
            assert_eq!(Choices::read(Some(damaged)).trust(&app).level, Level::Ask);
        }
    }
}
