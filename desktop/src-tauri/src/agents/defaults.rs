//! Managed user-level MCP entries and agent guidance. Paths, configuration
//! and instructions are fixed by the app, never supplied by an agent.
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::WebviewWindow;

const RULES: &str = include_str!("defaults.md");
/// What earlier versions installed, so those can still be updated or removed.
const EARLIER_RULES: [&str; 4] = [include_str!("defaults-1.md"), include_str!("defaults-2.md"), include_str!("defaults-3.md"), include_str!("defaults-4.md")];
const URL: &str = "https://mcp.eavesy.com";
const LOCAL: &str = "eavesy-background";
const CLOUD: &str = "eavesy-library";
const OVERRIDE: &str =
    "AGENTS.override.md now takes priority. Remove and re-enable Eavesy to switch instructions.";
const CONFLICT: &str =
    "Configuration changed. Review your existing Eavesy entries before continuing.";
const UNSUPPORTED: &str = "Unsupported settings format. Use Copy setup instead.";
static LOCK: Mutex<()> = Mutex::new(());

struct Client {
    id: &'static str,
    folder: &'static str,
    config: &'static str,
    guide: &'static str,
}
const CLIENTS: [Client; 5] = [
    Client {
        id: "codex",
        folder: ".codex",
        config: ".codex/config.toml",
        guide: ".codex/AGENTS.md",
    },
    Client {
        id: "claude",
        folder: ".claude",
        config: ".claude.json",
        guide: ".claude/CLAUDE.md",
    },
    Client {
        id: "gemini",
        folder: ".gemini",
        config: ".gemini/settings.json",
        guide: ".gemini/GEMINI.md",
    },
    Client {
        id: "cursor",
        folder: ".cursor",
        config: ".cursor/mcp.json",
        guide: ".cursor/skills/eavesy-defaults/SKILL.md",
    },
    Client {
        id: "openclaw",
        folder: ".openclaw",
        config: ".openclaw/openclaw.json",
        guide: ".openclaw/skills/eavesy-defaults/SKILL.md",
    },
];

/// Claude's Mac app. It has no file for instructions, so the server's own do,
/// and its settings take only local servers: the library is a connector there.
const CLAUDE_APP: Client = Client {
    id: "claude-app",
    folder: "Library/Application Support/Claude",
    config: "Library/Application Support/Claude/claude_desktop_config.json",
    guide: "",
};

#[derive(Serialize)]
pub struct State {
    id: &'static str,
    configured: bool,
    ready: bool,
    problem: Option<String>,
}
type Result<T> = std::result::Result<T, &'static str>;

fn read(path: &Path) -> Result<String> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() && m.len() <= 4_000_000 => {
            fs::read_to_string(path).map_err(|_| UNSUPPORTED)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        _ => Err(UNSUPPORTED),
    }
}

fn path(home: &Path, rel: &str) -> Result<PathBuf> {
    let mut p = home.to_owned();
    for piece in rel.split('/') {
        p.push(piece);
        if p.is_symlink() {
            return Err("Linked settings require manual setup.");
        }
    }
    Ok(p)
}

// Exchange existing files atomically. The displaced file remains available
// until we verify what was actually replaced, even if another app renamed it.
#[cfg(target_os = "macos")]
fn exchange(a: &Path, b: &Path) -> Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let a = CString::new(a.as_os_str().as_bytes()).map_err(|_| UNSUPPORTED)?;
    let b = CString::new(b.as_os_str().as_bytes()).map_err(|_| UNSUPPORTED)?;
    // SAFETY: Both NUL-terminated paths live through this synchronous call.
    if unsafe { libc::renamex_np(a.as_ptr(), b.as_ptr(), libc::RENAME_SWAP) } == 0 {
        Ok(())
    } else {
        Err("Could not exchange settings. Close the client and check file access.")
    }
}

fn replace(path: &Path, before: &str, after: &str) -> Result<()> {
    use std::io::Write;
    #[cfg(unix)]
    use std::os::unix::fs::OpenOptionsExt;
    if before == after {
        return Ok(());
    }
    let error = "Could not update settings. Check file access.";
    let parent = path.parent().ok_or(error)?;
    fs::create_dir_all(parent).map_err(|_| error)?;
    let tmp = parent.join(format!(".eavesy-{}", uuid::Uuid::new_v4()));
    let mut opts = fs::OpenOptions::new();
    #[cfg(unix)]
    opts.mode(0o600);
    let mut file = opts
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|_| error)?;
    let initial = fs::symlink_metadata(path).ok();
    let mut cleanup = true;
    let result = (|| {
        file.write_all(after.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| error)?;
        if read(path)? != before {
            return Err(CONFLICT);
        }
        // Clients need not honor our lock. Reject replacements and changes
        // even when the contents match. An open writer can still race rename.
        if let Some(original) = initial {
            let current = fs::symlink_metadata(path).map_err(|_| CONFLICT)?;
            if !current.is_file()
                || current.len() != original.len()
                || current.modified().ok() != original.modified().ok()
            {
                return Err(CONFLICT);
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if current.ino() != original.ino() {
                    return Err(CONFLICT);
                }
            }
            let skill = after.is_empty() && path.file_name().is_some_and(|n| n == "SKILL.md");
            #[cfg(target_os = "macos")]
            {
                exchange(&tmp, path)?;
                if read(&tmp).as_deref() != Ok(before) {
                    // Never discard a competing writer's version.
                    if read(path).as_deref() != Ok(after)
                        || exchange(&tmp, path).is_err()
                        || read(&tmp).as_deref() != Ok(after)
                    {
                        cleanup = false;
                        return Err("Concurrent changes. Close the client and review the .eavesy- recovery file beside the settings.");
                    }
                    return Err(CONFLICT);
                }
                if skill {
                    if read(path)?.is_empty() {
                        fs::remove_file(path).map_err(|_| error)?;
                    } else {
                        return Err(CONFLICT);
                    }
                }
                Ok(())
            }
            #[cfg(not(target_os = "macos"))]
            {
                // File fixtures only. The installer is disabled on other systems.
                if skill {
                    fs::remove_file(path).map_err(|_| error)
                } else {
                    fs::rename(&tmp, path).map_err(|_| error)?;
                    cleanup = false;
                    Ok(())
                }
            }
        } else {
            // Never overwrite a file created while staging.
            fs::hard_link(&tmp, path).map_err(|_| CONFLICT)?;
            Ok(())
        }
    })();
    if cleanup {
        let _ = fs::remove_file(tmp);
    }
    if result.is_ok() && after.is_empty() && path.file_name().is_some_and(|n| n == "SKILL.md") {
        let _ = fs::remove_dir(parent);
    }
    result
}

fn marker(rules: &str, skill: bool, local: bool, cloud: bool) -> String {
    let header = if skill {
        "---\nname: eavesy-defaults\ndescription: Use for prior work, decisions, notes, commitments, preferences, handoffs or computer tasks.\n---\n"
    } else {
        "\n\n"
    };
    format!("{header}<!-- Eavesy defaults v1 local={local} cloud={cloud} -->\n{rules}<!-- End Eavesy defaults -->\n")
}

/// The block `eavesy.com/connect.sh` adds to the same file (BEGIN and END there).
/// It says the same as `RULES`, so the app's copy takes its place.
const SCRIPT_BEGIN: &str = "<!-- Eavesy connect: added by eavesy.com/connect.sh -->\n";
const SCRIPT_END: &str = "<!-- End Eavesy connect -->\n";
fn without_script_block(guide: &str) -> String {
    let Some((before, rest)) = guide.split_once(SCRIPT_BEGIN) else { return guide.to_owned() };
    let Some((_, after)) = rest.split_once(SCRIPT_END) else { return guide.to_owned() };
    let before = before.strip_suffix("\n\n").map_or(before.to_owned(), |text| format!("{text}\n"));
    before + after
}

/// When the app's copy goes but the script's own connection stays, the agent still
/// needs to know when to use it. `connect.sh --remove` takes this out again.
fn with_script_block(client: &Client, servers: &serde_json::Map<String, Value>, guide: String) -> String {
    let connected = servers.get("eavesy").is_some_and(|entry| {
        let entry = entry.to_string();
        entry.contains(URL) && entry.contains("Bearer nt_")
    });
    if !connected || !matches!(client.id, "codex" | "claude" | "gemini") || guide.contains(SCRIPT_BEGIN) {
        return guide;
    }
    format!("{guide}\n{SCRIPT_BEGIN}{RULES}{SCRIPT_END}")
}

/// Whether the guide holds today's instructions, whichever servers it says are Eavesy's own.
/// `connect.sh` puts its own entry in place of the app's library entry, which needs no repair.
fn has_current_rules(client: &Client, guide: &str) -> bool {
    let skill = client.guide.ends_with("SKILL.md");
    [false, true].into_iter().any(|local| [false, true].into_iter().any(|cloud| guide.contains(&marker(RULES, skill, local, cloud))))
}

fn entries(client: &Client, exe: &str) -> [Value; 2] {
    let local = json!({"command":exe,"args":["--workspace-mcp"]});
    let cloud = match client.id {
        "claude" => json!({"type":"http","url":URL}),
        "gemini" => json!({"httpUrl":URL,"oauth":{"enabled":true,"scopes":["read","write"]}}),
        "codex" => json!({"url":URL,"scopes":["read","write"]}),
        "openclaw" => json!({"url":URL,"transport":"streamable-http"}),
        _ => json!({"url":URL}),
    };
    [local, cloud]
}

// Reuse existing connections and never claim their ownership on removal.
fn edit(
    client: &Client,
    exe: &str,
    config: &str,
    guide: &str,
    enable: bool,
) -> Result<(String, String, bool)> {
    let skill = client.guide.ends_with("SKILL.md");
    let mut managed = None;
    for rules in EARLIER_RULES.into_iter().chain([RULES]) {
        for local in [false, true] {
            for cloud in [false, true] {
                let block = marker(rules, skill, local, cloud);
                if guide.contains(&block) {
                    managed = Some((block, [local, cloud]));
                }
            }
        }
    }
    if managed.is_none() && (guide.contains("<!-- Eavesy defaults") || (skill && !guide.is_empty()))
    {
        return Err(CONFLICT);
    }
    let configured = managed.is_some();
    if !enable && !configured {
        return Ok((config.into(), guide.into(), false));
    }
    let (block, mut owned) = managed.unwrap_or_default();
    let base = if configured {
        guide.replacen(&block, "", 1)
    } else {
        guide.to_owned()
    };
    let toml = client.id == "codex";
    let mut doc = if toml {
        toml::from_str::<Value>(config).map_err(|_| UNSUPPORTED)?
    } else if config.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(config).map_err(|_| UNSUPPORTED)?
    };
    let keys: &[&str] = match client.id {
        "codex" => &["mcp_servers"],
        "openclaw" => &["mcp", "servers"],
        _ => &["mcpServers"],
    };
    let mut node = &mut doc;
    for key in keys {
        node = node
            .as_object_mut()
            .ok_or(UNSUPPORTED)?
            .entry(*key)
            .or_insert_with(|| json!({}));
    }
    let servers = node.as_object_mut().ok_or(UNSUPPORTED)?;
    let mut rendered = config.to_owned();
    let mut changed = false;
    let definitions = entries(client, exe);
    for (i, key) in [LOCAL, CLOUD].into_iter().enumerate() {
        let value = &definitions[i];
        let section = if toml {
            format!(
                "\n[mcp_servers.{key}]\n{}",
                toml::to_string(value).map_err(|_| UNSUPPORTED)?
            )
        } else {
            String::new()
        };
        if let Some(current) = servers.get(key) {
            if current != value {
                // A move can change only the command in our own local entry.
                let old_exe = current
                    .get("command")
                    .and_then(Value::as_str)
                    .ok_or(CONFLICT)?;
                if i != 0
                    || !owned[i]
                    || !Path::new(old_exe).is_absolute()
                    || Path::new(old_exe).file_name() != Path::new(exe).file_name()
                    || current != &entries(client, old_exe)[0]
                {
                    return Err(CONFLICT);
                }
                if toml {
                    let previous = format!(
                        "\n[mcp_servers.{key}]\n{}",
                        toml::to_string(current).map_err(|_| UNSUPPORTED)?
                    );
                    if !rendered.contains(&previous) {
                        return Err(CONFLICT);
                    }
                    rendered = rendered.replacen(&previous, if enable { &section } else { "" }, 1);
                }
                if enable {
                    servers.insert(key.to_owned(), value.clone());
                } else {
                    servers.remove(key);
                }
                changed = true;
                continue;
            }
            if !enable && owned[i] {
                if toml {
                    if !rendered.contains(&section) {
                        return Err(CONFLICT);
                    }
                    rendered = rendered.replacen(&section, "", 1);
                }
                servers.remove(key);
                changed = true;
            }
        } else if enable {
            let existing = servers.iter().any(|(name, entry)| {
                if i == 0 {
                    return entry == value;
                }
                let endpoint = entry
                    .get("url")
                    .or_else(|| entry.get("httpUrl"))
                    .and_then(Value::as_str);
                endpoint.is_some_and(|url| url.trim_end_matches('/') == URL)
                    && !name.contains("browser")
                    && !entry.to_string().contains("\"workspace\"")
            });
            owned[i] = !existing;
            if !existing {
                servers.insert(key.to_owned(), value.clone());
                rendered.push_str(&section);
                changed = true;
            }
        }
    }
    let base = if enable { without_script_block(&base) } else { with_script_block(client, servers, base) };
    if changed && !toml {
        rendered = serde_json::to_string_pretty(&doc).map_err(|_| UNSUPPORTED)? + "\n";
    }
    if toml && changed {
        let next: Value = toml::from_str(&rendered).map_err(|_| CONFLICT)?;
        // Never detach settings added by the user to a managed section.
        if next
            .get("mcp_servers")
            .cloned()
            .unwrap_or_else(|| json!({}))
            != doc["mcp_servers"]
        {
            return Err(CONFLICT);
        }
    }
    let updated = if enable {
        base + &marker(RULES, skill, owned[0], owned[1])
    } else {
        base
    };
    Ok((rendered, updated, configured))
}

/// Claude's Mac app: the settings after the change, and whether Eavesy's server
/// was in them. With no guide to mark, an entry is Eavesy's when it is exactly
/// what Eavesy writes, wherever the app was at the time.
fn edit_app(exe: &str, config: &str, enable: bool) -> Result<(String, bool)> {
    let mut doc: Value = if config.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(config).map_err(|_| UNSUPPORTED)?
    };
    let root = doc.as_object_mut().ok_or(UNSUPPORTED)?;
    let servers = root
        .entry("mcpServers")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or(UNSUPPORTED)?;
    let ours = entries(&CLAUDE_APP, exe)[0].clone();
    let current = servers.get(LOCAL).cloned();
    if let Some(current) = &current {
        let old = current.get("command").and_then(Value::as_str).ok_or(CONFLICT)?;
        if !Path::new(old).is_absolute()
            || Path::new(old).file_name() != Path::new(exe).file_name()
            || *current != entries(&CLAUDE_APP, old)[0]
        {
            return Err(CONFLICT);
        }
    }
    let configured = current.is_some();
    if enable {
        // One set up by hand under another name already does the job.
        if current.as_ref() == Some(&ours) || (!configured && servers.values().any(|entry| *entry == ours)) {
            return Ok((config.into(), configured));
        }
        servers.insert(LOCAL.to_owned(), ours);
    } else {
        if !configured {
            return Ok((config.into(), false));
        }
        servers.remove(LOCAL);
        if servers.is_empty() {
            root.remove("mcpServers");
        }
    }
    Ok((serde_json::to_string_pretty(&doc).map_err(|_| UNSUPPORTED)? + "\n", configured))
}

fn update_app(home: &Path, exe: &str, action: &str) -> Result<(bool, bool)> {
    let config = path(home, CLAUDE_APP.config)?;
    let old = read(&config)?;
    let (next, configured) = edit_app(exe, &old, action != "remove")?;
    if action == "status" {
        // Set up by hand is ready too, and not Eavesy's to remove.
        return Ok((configured, next == old));
    }
    replace(&config, &old, &next)?;
    Ok((action == "enable", action == "enable"))
}

fn has_marker(home: &Path, client: &Client) -> bool {
    if client.guide.is_empty() {
        return false;
    }
    let marked = |relative| {
        path(home, relative)
            .and_then(|p| read(&p))
            .is_ok_and(|s| s.contains("<!-- Eavesy defaults"))
    };
    marked(client.guide) || (client.id == "codex" && marked(".codex/AGENTS.override.md"))
}

fn update(home: &Path, client: &Client, exe: &str, action: &str) -> Result<(bool, bool)> {
    if client.guide.is_empty() {
        return update_app(home, exe, action);
    }
    let config = path(home, client.config)?;
    let mut guide = path(home, client.guide)?;
    if client.id == "codex" {
        let priority = path(home, ".codex/AGENTS.override.md")?;
        let override_rules = read(&priority)?;
        if !override_rules.trim().is_empty() {
            if read(&guide)?.contains("<!-- Eavesy defaults") {
                if action != "remove" {
                    return Err(OVERRIDE);
                }
            } else {
                guide = priority
            }
        }
    }
    let old = read(&config)?;
    let rules = read(&guide)?;
    let (next, text, configured) = edit(client, exe, &old, &rules, action != "remove")?;
    if action == "status" {
        return Ok((configured, configured && next == old && (text == rules || has_current_rules(client, &rules))));
    }
    replace(&config, &old, &next)?;
    if let Err(e) = replace(&guide, &rules, &text) {
        if let Err(rollback) = replace(&config, &next, &old) {
            tracing::warn!(
                "Agent setup instructions failed ({e}); settings rollback failed ({rollback})"
            );
            return Err("Instructions failed and server settings could not be restored. Check the client settings, then refresh and repair.");
        }
        return Err(e);
    }
    Ok((action == "enable", action == "enable"))
}

#[tauri::command(async)]
pub fn agent_defaults(
    window: WebviewWindow,
    action: String,
    clients: Vec<String>,
) -> std::result::Result<Vec<State>, String> {
    crate::assistant::from_ui(&window)?;
    if !cfg!(target_os = "macos") {
        return Ok(Vec::new());
    }
    if !matches!(action.as_str(), "status" | "enable" | "remove") {
        return Err("Unknown action".into());
    }
    let _guard = LOCK.lock().map_err(|_| "Settings are busy.")?;
    let home = dirs::home_dir().ok_or("No home directory.")?;
    let exe = std::env::current_exe().map_err(|_| "No app path.")?;
    let command = exe.to_str().ok_or("Unsupported app path.")?;
    let mut states = vec![];
    for client in CLIENTS.iter().chain([&CLAUDE_APP]) {
        if !home.join(client.folder).is_dir() {
            continue;
        }
        let selected = clients.iter().any(|id| id == client.id);
        let result = update(
            &home,
            client,
            command,
            if selected { &action } else { "status" },
        );
        let (configured, ready) = result.unwrap_or_else(|_| (has_marker(&home, client), false));
        states.push(State {
            id: client.id,
            configured,
            ready,
            problem: result.err().map(String::from),
        });
    }
    Ok(states)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn moved_app_can_be_repaired_or_removed() {
        for c in &CLIENTS {
            let (config, rules, _) = edit(c, "/A/eavesy", "", "", true).unwrap();
            let (updated, _, _) = edit(c, "/B/eavesy", &config, &rules, true).unwrap();
            assert!(updated.contains("/B/eavesy"));
            let (removed, _, _) = edit(c, "/B/eavesy", &config, &rules, false).unwrap();
            assert!(!removed.contains(LOCAL));
        }
    }

    #[test]
    fn earlier_instructions_can_be_updated_or_removed() {
        for c in &CLIENTS {
            let skill = c.guide.ends_with("SKILL.md");
            let (config, _, _) = edit(c, "/app", "", "", true).unwrap();
            for earlier in EARLIER_RULES {
                assert_ne!(earlier, RULES);
                // Which servers are Eavesy's own to remove carries over.
                for (local, cloud) in [(true, true), (true, false), (false, true), (false, false)] {
                    let old = marker(earlier, skill, local, cloud);
                    let new = marker(RULES, skill, local, cloud);
                    assert_eq!(edit(c, "/app", &config, &old, true).unwrap(), (config.clone(), new, true));
                    let (left, guide, _) = edit(c, "/app", &config, &old, false).unwrap();
                    assert_eq!((left.contains(LOCAL), left.contains(CLOUD), guide.as_str()), (!local, !cloud, ""));
                }
            }
        }
    }

    #[test]
    fn claudes_app_takes_the_local_server_and_gives_it_back() {
        let original = r#"{"globalShortcut":"Alt+Space","mcpServers":{"files":{"command":"npx"}}}"#;
        let same = |a: &str, b: &str| serde_json::from_str::<Value>(a).unwrap() == serde_json::from_str::<Value>(b).unwrap();
        let (config, before) = edit_app("/A/eavesy", original, true).unwrap();
        assert!(!before && config.contains("--workspace-mcp") && config.contains("npx"));
        // Its settings can't hold a server on the web.
        assert!(!config.contains(URL));
        assert_eq!(edit_app("/A/eavesy", &config, true).unwrap(), (config.clone(), true));
        // The app moved.
        let (moved, before) = edit_app("/B/eavesy", &config, true).unwrap();
        assert!(before && moved.contains("/B/eavesy") && !moved.contains("/A/eavesy"));
        let (left, before) = edit_app("/B/eavesy", &config, false).unwrap();
        assert!(before && same(&left, original));
        // Nothing of ours, nothing to change.
        assert_eq!(edit_app("/A/eavesy", original, false).unwrap(), (original.into(), false));
        let (fresh, _) = edit_app("/A/eavesy", "", true).unwrap();
        assert!(same(&edit_app("/A/eavesy", &fresh, false).unwrap().0, "{}"));
    }

    #[test]
    fn claudes_app_keeps_what_someone_else_wrote() {
        let by_hand = r#"{"mcpServers":{"eavesy":{"command":"/A/eavesy","args":["--workspace-mcp"]}}}"#;
        assert_eq!(edit_app("/A/eavesy", by_hand, true).unwrap(), (by_hand.into(), false));
        assert_eq!(edit_app("/A/eavesy", by_hand, false).unwrap(), (by_hand.into(), false));
        for entry in [
            r#"{"command":"/A/eavesy","args":["--workspace-mcp"],"env":{"X":"1"}}"#,
            r#"{"command":"/A/other","args":["--workspace-mcp"]}"#,
            r#"{"command":"eavesy","args":["--workspace-mcp"]}"#,
            r#"{"url":"https://example.com"}"#,
        ] {
            let config = format!(r#"{{"mcpServers":{{"{LOCAL}":{entry}}}}}"#);
            assert!(edit_app("/A/eavesy", &config, true).is_err());
            assert!(edit_app("/A/eavesy", &config, false).is_err());
        }
        assert!(edit_app("/A/eavesy", "{broken", true).is_err());
        assert!(edit_app("/A/eavesy", r#"{"mcpServers":[]}"#, true).is_err());
    }

    #[test]
    fn claudes_app_is_set_up_on_disk() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(root.join(CLAUDE_APP.folder)).unwrap();
        assert_eq!(update(&root, &CLAUDE_APP, "/A/eavesy", "status").unwrap(), (false, false));
        update(&root, &CLAUDE_APP, "/A/eavesy", "enable").unwrap();
        assert_eq!(update(&root, &CLAUDE_APP, "/A/eavesy", "status").unwrap(), (true, true));
        assert_eq!(update(&root, &CLAUDE_APP, "/B/eavesy", "status").unwrap(), (true, false));
        update(&root, &CLAUDE_APP, "/B/eavesy", "remove").unwrap();
        assert_eq!(update(&root, &CLAUDE_APP, "/B/eavesy", "status").unwrap(), (false, false));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_connect_script_and_the_app_share_a_file() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let c = &CLIENTS[1];
        update(&root, c, "/A/eavesy", "enable").unwrap();
        // connect.sh takes the library entry out and puts its own in.
        let config = root.join(c.config);
        let mut doc: Value = serde_json::from_str(&read(&config).unwrap()).unwrap();
        let servers = doc["mcpServers"].as_object_mut().unwrap();
        servers.remove(CLOUD).unwrap();
        servers.insert("eavesy".into(), json!({"type":"http","url":URL,"headers":{"Authorization":"Bearer nt_x"}}));
        fs::write(&config, doc.to_string()).unwrap();
        assert_eq!(update(&root, c, "/A/eavesy", "status").unwrap(), (true, true));
        update(&root, c, "/A/eavesy", "remove").unwrap();
        let left = read(&config).unwrap();
        assert!(left.contains("nt_x") && !left.contains(LOCAL));

        // The script came first: its copy of the instructions makes way for the app's.
        let guide = root.join(c.guide);
        let script = "Mine\n\n<!-- Eavesy connect: added by eavesy.com/connect.sh -->\nUse Eavesy\n<!-- End Eavesy connect -->\n";
        fs::write(&guide, script).unwrap();
        update(&root, c, "/A/eavesy", "enable").unwrap();
        let text = read(&guide).unwrap();
        assert!(text.starts_with("Mine\n") && !text.contains("Eavesy connect") && text.contains("<!-- Eavesy defaults"));
        assert!(!read(&config).unwrap().contains(CLOUD));
        assert_eq!(update(&root, c, "/A/eavesy", "status").unwrap(), (true, true));
        // Taking the app's out leaves the script's connection with its instructions, and once.
        update(&root, c, "/A/eavesy", "remove").unwrap();
        let text = read(&guide).unwrap();
        assert!(text.starts_with("Mine\n") && !text.contains("<!-- Eavesy defaults"));
        assert_eq!((text.matches(SCRIPT_BEGIN).count(), text.matches(SCRIPT_END).count()), (1, 1));
        assert_eq!(without_script_block(&text).trim(), "Mine");
        // One that was cut short is left alone.
        assert_eq!(without_script_block("a\n<!-- Eavesy connect: added by eavesy.com/connect.sh -->\nb"), "a\n<!-- Eavesy connect: added by eavesy.com/connect.sh -->\nb");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn removes_dedicated_skill() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let c = &CLIENTS[3];
        update(&root, c, "/A/eavesy", "enable").unwrap();
        let guide = root.join(c.guide);
        assert!(guide.is_file());
        let config = root.join(c.config);
        let valid = read(&config).unwrap();
        fs::write(&config, "{broken").unwrap();
        assert!(update(&root, c, "/A/eavesy", "status").is_err());
        assert!(has_marker(&root, c));
        assert!(update(&root, c, "/A/eavesy", "remove").is_err());
        assert_eq!(read(&config).unwrap(), "{broken");
        fs::write(&config, valid).unwrap();
        update(&root, c, "/A/eavesy", "remove").unwrap();
        assert!(!guide.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn setup_is_reversible_on_disk_and_refuses_linked_files() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let c = &CLIENTS[0];
        fs::create_dir_all(root.join(c.folder)).unwrap();
        let guide = root.join(".codex/AGENTS.override.md");
        fs::write(&guide, "Local priorities").unwrap();
        assert_eq!(update(&root, c, "/app", "enable").unwrap(), (true, true));
        assert!(read(&guide).unwrap().contains("agent_context"));
        assert_eq!(update(&root, c, "/app", "status").unwrap(), (true, true));
        fs::write(root.join(c.config), "").unwrap();
        assert_eq!(update(&root, c, "/app", "status").unwrap(), (true, false));
        update(&root, c, "/app", "enable").unwrap();
        update(&root, c, "/app", "remove").unwrap();
        assert_eq!(read(&guide).unwrap(), "Local priorities");
        assert_eq!(read(&root.join(c.config)).unwrap(), "");
        std::os::unix::fs::symlink(&guide, root.join(c.guide)).unwrap();
        assert!(update(&root, c, "/app", "enable").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn every_format_round_trips_and_repairs() {
        for c in &CLIENTS {
            let base = if c.id == "codex" {
                "# local\nmodel=\"custom\"\n"
            } else {
                r#"{"existing":true}"#
            };
            let guide = if c.guide.ends_with("SKILL.md") {
                ""
            } else {
                "Keep this instruction."
            };
            let exe = "/Applications/Work Tools.app/Contents/MacOS/eavesy";
            let (config, next, previous) = edit(c, exe, base, guide, true).unwrap();
            assert!(!previous);
            assert!(config.contains("--workspace-mcp") && config.contains(URL));
            let again = edit(c, exe, &config, &next, true).unwrap();
            assert_eq!(again, (config.clone(), next.clone(), true));
            assert_eq!(edit(c, exe, base, &next, true).unwrap().0, config);
            let (restored, guide_after, _) = edit(c, exe, &config, &next, false).unwrap();
            assert_eq!(guide, guide_after);
            if c.id == "codex" {
                assert_eq!(base, restored);
            } else {
                assert_eq!(
                    serde_json::from_str::<Value>(&restored).unwrap()["existing"],
                    true
                );
            }
        }
    }

    #[test]
    fn leaves_existing_servers_and_modified_instructions_alone() {
        let c = &CLIENTS[1];
        let original =
            r#"{"mcpServers":{"original":{"type":"http","url":"https://mcp.eavesy.com"}}}"#;
        let (config, rules, _) = edit(c, "/app", original, "", true).unwrap();
        assert!(!config.contains(CLOUD));
        assert!(edit(
            c,
            "/app",
            &config,
            &rules
                .replace("prior work", "personal work")
                .replace("When", "X")
                .replace("Use Eavesy", "Custom"),
            false
        )
        .is_err());
        let (restored, _, _) = edit(c, "/app", &config, &rules, false).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&restored).unwrap(),
            serde_json::from_str::<Value>(original).unwrap()
        );
        assert!(edit(c, "/app", "{invalid", "", true).is_err());
        assert!(edit(
            c,
            "/app",
            r#"{"mcpServers":{"eavesy-library":{"command":"custom"}}}"#,
            "",
            true
        )
        .is_err());
    }
}
