//! `--watch-mic`: which apps are listening to the microphone, so the app can
//! tell a call has started. One line at the start and one on every change.
//!
//! Apps go by the names the rest of Eavesy already knows calls by.

use std::collections::BTreeSet;
use std::io::Read;
use std::process::{Command, Stdio};
use std::time::Duration;

use serde_json::{json, Value};

const EVERY: Duration = Duration::from_secs(2);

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
    // The app closes our stdin when it quits.
    std::thread::spawn(|| {
        let _ = std::io::stdin().read_to_end(&mut Vec::new());
        std::process::exit(0);
    });
    let mut last = None;
    loop {
        let now = listening();
        if now.is_some() && now != last {
            crate::events::emit(json!({ "event": "mic", "precise": true, "apps": now }));
            last = now;
        }
        std::thread::sleep(EVERY);
    }
}

fn listening() -> Option<BTreeSet<String>> {
    let output = Command::new("pw-dump").stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    Some(apps_in(&serde_json::from_slice(&output.stdout).ok()?))
}

fn apps_in(dump: &Value) -> BTreeSet<String> {
    let nodes = dump.as_array().into_iter().flatten().filter_map(|object| object.pointer("/info"));
    nodes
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
    APPS.iter().find(|(word, _)| names.split(|c: char| !c.is_alphanumeric() && c != '-').any(|part| part.starts_with(word))).map(|(_, id)| id.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stream(binary: &str, class: &str, state: &str) -> Value {
        json!({ "info": { "state": state, "props": { "media.class": class, "application.process.binary": binary } } })
    }

    #[test]
    fn a_call_is_named_by_the_app_taking_the_mic() {
        let dump = json!([
            stream("zoom", "Stream/Input/Audio", "running"),
            stream("firefox", "Stream/Output/Audio", "running"),
            stream("slack", "Stream/Input/Audio", "idle"),
            stream("eavesy-capture", "Stream/Input/Audio", "running"),
            stream("gnome-control-center", "Stream/Input/Audio", "running"),
        ]);
        assert_eq!(apps_in(&dump), BTreeSet::from(["us.zoom.xos".to_string()]));
    }

    #[test]
    fn edge_and_brave_are_not_mistaken_for_chrome() {
        assert_eq!(id_for("msedge chromium input").as_deref(), Some("com.microsoft.edgemac"));
        assert_eq!(id_for("brave chromium input").as_deref(), Some("com.brave.Browser"));
        assert_eq!(id_for("google-chrome").as_deref(), None);
        assert_eq!(id_for("chrome google chrome input").as_deref(), Some("com.google.Chrome"));
    }
}
