//! `--watch-mic`: which apps are listening to the microphone, so the app can
//! tell a call has started. One line at the start and one on every change.
//!
//! Apps go by the names the rest of Eavesy already knows calls by.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufReader, Read};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};

const AGAIN: Duration = Duration::from_secs(5);

/// A word in the program's name, and the id Eavesy knows that app by.
const APPS: &[(&str, &str)] = &[
    ("zoom", "us.zoom.xos"),
    ("teams", "com.microsoft.teams2"),
    ("webex", "com.cisco.webexmeetingsapp"),
    ("slack", "com.tinyspeck.slackmacgap"),
    ("firefox", "org.mozilla.firefox"),
    ("zen", "org.mozilla.firefox"),
    ("librewolf", "org.mozilla.firefox"),
    ("brave", "com.brave.Browser"),
    ("vivaldi", "com.vivaldi.Vivaldi"),
    ("opera", "com.operasoftware.Opera"),
    ("msedge", "com.microsoft.edgemac"),
    ("microsoft-edge", "com.microsoft.edgemac"),
    ("chrome", "com.google.Chrome"),
    ("chromium", "com.google.Chrome"),
];

pub fn watch() -> ! {
    static DUMP: Mutex<Option<Child>> = Mutex::new(None);
    let end = || {
        if let Some(mut child) = DUMP.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    };
    // The app closes our stdin when it quits.
    std::thread::spawn(move || {
        let _ = std::io::stdin().read_to_end(&mut Vec::new());
        end();
        std::process::exit(0);
    });
    let mut last = None;
    loop {
        // It prints everything once and then only what changes, so nothing
        // runs while nothing happens.
        let dump = Command::new("pw-dump").args(["--monitor", "--no-colors"]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn();
        if let Ok(mut child) = dump {
            let output = child.stdout.take().expect("piped");
            *DUMP.lock().unwrap_or_else(|e| e.into_inner()) = Some(child);
            let mut objects = BTreeMap::new();
            for changes in serde_json::Deserializer::from_reader(BufReader::new(output)).into_iter::<Vec<Value>>() {
                let Ok(changes) = changes else { break };
                apply(&mut objects, changes);
                let now = Some(apps_in(objects.values()));
                if now != last {
                    crate::events::emit(json!({ "event": "mic", "precise": true, "apps": now }));
                    last = now;
                }
            }
            end();
        }
        // The sound server restarted, or isn't there.
        std::thread::sleep(AGAIN);
    }
}

/// Takes in one batch from `pw-dump --monitor`. A removed object comes
/// without its info.
fn apply(objects: &mut BTreeMap<u64, Value>, changes: Vec<Value>) {
    for object in changes {
        let Some(id) = object.get("id").and_then(Value::as_u64) else { continue };
        if object.pointer("/info/props/media.class").and_then(Value::as_str).is_some_and(|class| class == "Stream/Input/Audio") {
            objects.insert(id, object);
        } else {
            objects.remove(&id);
        }
    }
}

fn apps_in<'a>(objects: impl IntoIterator<Item = &'a Value>) -> BTreeSet<String> {
    objects
        .into_iter()
        .filter_map(|object| object.get("info"))
        .filter(|info| info.get("state").and_then(Value::as_str) == Some("running"))
        .filter_map(|info| {
            let props = info.get("props")?;
            let text = |name: &str| props.get(name).and_then(Value::as_str).unwrap_or_default().to_lowercase();
            // A volume meter, or something recording the speakers, isn't a call.
            let hears_mic = text("media.class") == "stream/input/audio" && text("stream.monitor") != "true" && text("stream.capture.sink") != "true";
            let names = [text("application.process.binary"), text("application.name"), text("node.name")].join(" ");
            (hears_mic && !names.contains("eavesy")).then(|| id_for(&names))?
        })
        .collect()
}

fn id_for(names: &str) -> Option<String> {
    // "teams-for-linux" and "firefox2" are theirs; "teamspeak" and "zenity" aren't.
    let named = |part: &str, word: &str| part.strip_prefix(word).is_some_and(|rest| !rest.starts_with(char::is_alphabetic));
    APPS.iter().find(|(word, _)| names.split(|c: char| !c.is_alphanumeric() && c != '-').any(|part| named(part, word))).map(|(_, id)| id.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stream(binary: &str, class: &str, state: &str) -> Value {
        json!({ "info": { "state": state, "props": { "media.class": class, "application.process.binary": binary } } })
    }

    #[test]
    fn a_call_is_named_by_the_app_taking_the_mic() {
        let dump = [
            stream("zoom", "Stream/Input/Audio", "running"),
            stream("firefox", "Stream/Output/Audio", "running"),
            stream("slack", "Stream/Input/Audio", "idle"),
            stream("eavesy-capture", "Stream/Input/Audio", "running"),
            stream("gnome-control-center", "Stream/Input/Audio", "running"),
        ];
        assert_eq!(apps_in(&dump), BTreeSet::from(["us.zoom.xos".to_string()]));
    }

    #[test]
    fn a_call_ends_when_its_stream_goes_idle_or_away() {
        let with_id = |id: u64, mut object: Value| {
            object["id"] = id.into();
            object
        };
        let call = || with_id(7, stream("zoom", "Stream/Input/Audio", "running"));
        let mut objects = BTreeMap::new();
        apply(&mut objects, vec![with_id(3, stream("firefox", "Stream/Output/Audio", "running")), call()]);
        assert_eq!(apps_in(objects.values()).len(), 1);
        apply(&mut objects, vec![with_id(7, stream("zoom", "Stream/Input/Audio", "idle"))]);
        assert!(apps_in(objects.values()).is_empty());
        apply(&mut objects, vec![call()]);
        assert_eq!(apps_in(objects.values()).len(), 1);
        apply(&mut objects, vec![json!({ "id": 7, "info": null })]);
        assert!(objects.is_empty());
    }

    #[test]
    fn a_name_that_only_starts_like_a_call_app_is_not_one() {
        for other in ["teamspeak", "zenity", "operator", "slackware-updater"] {
            assert_eq!(id_for(other), None, "{other}");
        }
        assert_eq!(id_for("teams-for-linux").as_deref(), Some("com.microsoft.teams2"));
        assert_eq!(id_for("firefox-esr").as_deref(), Some("org.mozilla.firefox"));
    }

    #[test]
    fn edge_and_brave_are_not_mistaken_for_chrome() {
        assert_eq!(id_for("msedge chromium input").as_deref(), Some("com.microsoft.edgemac"));
        assert_eq!(id_for("brave chromium input").as_deref(), Some("com.brave.Browser"));
        assert_eq!(id_for("google-chrome").as_deref(), None);
        assert_eq!(id_for("chrome google chrome input").as_deref(), Some("com.google.Chrome"));
    }
}
