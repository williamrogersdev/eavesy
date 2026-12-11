//! The arguments the app starts a capture with, shared with the Mac engine.

use std::collections::HashMap;
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Mic,
    System,
    Mixed,
}

#[derive(Debug, PartialEq)]
pub enum Mode {
    Audio { source: Source, segment_dir: Option<PathBuf>, segment_sec: f64, captions: Vec<&'static str> },
    Screen { mic: bool, restore_token: Option<PathBuf> },
}

#[derive(Debug, PartialEq)]
pub struct Capture {
    pub out: PathBuf,
    pub mode: Mode,
}

/// Segments never close sooner than this, whatever `--segment-sec` asks for.
const MIN_SEGMENT_SEC: f64 = 30.0;

/// `--name value` pairs; a name with no value is "true".
pub fn pairs(argv: &[String]) -> HashMap<String, String> {
    let mut found = HashMap::new();
    let mut at = 0;
    while at < argv.len() {
        if let Some(name) = argv[at].strip_prefix("--") {
            match argv.get(at + 1).filter(|next| !next.starts_with("--")) {
                Some(value) => {
                    found.insert(name.to_string(), value.clone());
                    at += 1;
                }
                None => {
                    found.insert(name.to_string(), "true".to_string());
                }
            }
        }
        at += 1;
    }
    found
}

pub fn parse(argv: &[String]) -> Result<Capture, String> {
    let args = pairs(argv);
    let text = |name: &str| args.get(name).filter(|value| !value.is_empty());
    let out = PathBuf::from(text("out").ok_or("missing --out <absolute path>")?);
    let mode = match text("mode").map(String::as_str) {
        Some("audio") => {
            let source = match text("source").map(String::as_str) {
                Some("mic") => Source::Mic,
                Some("system") => Source::System,
                Some("mixed") => Source::Mixed,
                _ => return Err("missing or invalid --source (expected 'system', 'mic', or 'mixed')".into()),
            };
            Mode::Audio {
                source,
                segment_dir: text("segment-dir").map(PathBuf::from),
                segment_sec: text("segment-sec").and_then(|sec| sec.parse::<f64>().ok()).filter(|sec| sec.is_finite()).unwrap_or(60.0).max(MIN_SEGMENT_SEC),
                captions: captions(text("captions").map(String::as_str), source),
            }
        }
        Some("screen") => Mode::Screen { mic: text("mic").is_none_or(|mic| mic == "true"), restore_token: text("restore-token").map(PathBuf::from) },
        _ => return Err("missing or invalid --mode (expected 'audio' or 'screen')".into()),
    };
    Ok(Capture { out, mode })
}

/// The tracks `--captions mic|system|all` asks for that this source records.
fn captions(asked: Option<&str>, source: Source) -> Vec<&'static str> {
    let recorded: &[&'static str] = match source {
        Source::Mic => &["mic"],
        Source::System => &["system"],
        Source::Mixed => &["mic", "system"],
    };
    match asked {
        None => Vec::new(),
        Some("all" | "true") => recorded.to_vec(),
        Some(one) => recorded.iter().copied().filter(|track| *track == one).collect(),
    }
}

/// A segment closes at the first quiet moment after `segment_sec`, and no
/// later than this. The slack is half the target, at most a minute.
pub fn hard_cap_sec(segment_sec: f64) -> f64 {
    segment_sec + (segment_sec / 2.0).min(60.0)
}

/// A standby's `{"start":[...]}` line.
pub fn start_line(line: &str) -> Option<Vec<String>> {
    let value: serde_json::Value = serde_json::from_str(line).ok()?;
    serde_json::from_value(value.get("start")?.clone()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(line: &str) -> Vec<String> {
        line.split(' ').map(String::from).collect()
    }

    #[test]
    fn a_dictation_is_understood() {
        let capture = parse(&argv("--mode audio --out /tmp/a.m4a --captions mic --dictation --source mic --segment-dir /tmp/s --segment-sec 5")).unwrap();
        assert_eq!(capture.out, PathBuf::from("/tmp/a.m4a"));
        assert_eq!(capture.mode, Mode::Audio { source: Source::Mic, segment_dir: Some("/tmp/s".into()), segment_sec: 30.0, captions: vec!["mic"] });
    }

    #[test]
    fn a_screen_recording_is_understood() {
        assert_eq!(parse(&argv("--mode screen --out /tmp/a.mp4 --mic false")).unwrap().mode, Mode::Screen { mic: false, restore_token: None });
        assert_eq!(parse(&argv("--mode screen --out /tmp/a.mp4")).unwrap().mode, Mode::Screen { mic: true, restore_token: None });
    }

    #[test]
    fn bad_arguments_say_what_is_wrong() {
        assert!(parse(&argv("--mode audio --source mic")).unwrap_err().contains("--out"));
        assert!(parse(&argv("--mode audio --out /tmp/a")).unwrap_err().contains("--source"));
        assert!(parse(&argv("--out /tmp/a")).unwrap_err().contains("--mode"));
    }

    #[test]
    fn a_standby_reads_its_start_line() {
        assert_eq!(start_line(r#"{"start":["--mode","audio"]}"#).unwrap(), vec!["--mode", "audio"]);
        assert_eq!(start_line("stop"), None);
    }

    #[test]
    fn long_segments_get_a_minute_of_slack_at_most() {
        assert_eq!(hard_cap_sec(30.0), 45.0);
        assert_eq!(hard_cap_sec(240.0), 300.0);
    }
}
