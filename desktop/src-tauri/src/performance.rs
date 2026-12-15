//! Local delivery preferences and timing. Never store transcript text here.
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::AppHandle;

#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Instant,
    Balanced,
    // Preserve the full writing style and project budget on existing installs.
    #[default]
    Polished,
}

impl Mode {
    pub fn budget(self, full: Duration) -> Duration {
        match self {
            Self::Instant => Duration::ZERO,
            Self::Balanced => full.min(Duration::from_millis(900)),
            Self::Polished => full,
        }
    }
}

#[tauri::command(async)]
pub fn set_delivery_mode(app: AppHandle, mode: Mode) -> Result<(), String> {
    crate::settings::update(&app, |config| config.delivery_mode = Some(mode)).map(|_| ())
}

// Keep concurrent stops separate. Cancelled or silent sessions age out.
#[derive(Clone, Copy)]
pub struct Stop {
    pub at: Instant,
    short_hold: bool,
}

impl Stop {
    pub fn short_clean(self, voice: crate::voice_mode::VoiceMode) -> bool {
        self.short_hold && voice == crate::voice_mode::VoiceMode::Clean
    }
}

static STOPS: Mutex<Vec<(String, Stop)>> = Mutex::new(Vec::new());

pub fn stopping(id: &str) {
    remember(id, Stop { at: Instant::now(), short_hold: false });
}

pub fn released(id: &str, pressed: Option<Instant>, at: Instant) {
    let short_hold = pressed.and_then(|start| at.checked_duration_since(start))
        .is_some_and(|held| held <= Duration::from_secs(5));
    remember(id, Stop { at, short_hold });
}

fn remember(id: &str, stop: Stop) {
    let mut stops = STOPS.lock().unwrap_or_else(|e| e.into_inner());
    stops.retain(|(_, t)| t.at.elapsed() < Duration::from_secs(90));
    if !stops.iter().any(|(key, _)| key == id) {
        stops.push((id.into(), stop));
    }
}
pub fn take_stop(id: &str) -> Option<Stop> {
    let mut stops = STOPS.lock().unwrap_or_else(|e| e.into_inner());
    let index = stops.iter().position(|(key, _)| key == id)?;
    Some(stops.swap_remove(index).1)
}

#[tauri::command(async)]
pub fn recording_bytes(app: AppHandle) -> Result<u64, String> {
    size(&crate::fs_writer::recordings_root(&app)?).map_err(|e| e.to_string())
}

fn size(root: &std::path::Path) -> std::io::Result<u64> {
    let mut folders = vec![root.to_owned()];
    let mut bytes = 0u64;
    while let Some(folder) = folders.pop() {
        for item in std::fs::read_dir(folder)? {
            let item = item?;
            let kind = item.file_type()?;
            if kind.is_dir() {
                folders.push(item.path());
            } else if kind.is_file() {
                bytes = bytes.saturating_add(item.metadata()?.len());
            }
        }
    }
    Ok(bytes)
}

#[tauri::command(async)]
pub fn original_transcript(app: AppHandle, id: String) -> Result<Option<String>, String> {
    let Some(folder) = crate::store::get(&app, &id)?.and_then(|r| r.folder_path) else {
        return Ok(None);
    };
    let path = std::path::Path::new(&folder).join("transcript.raw.md");
    match path.symlink_metadata() {
        Ok(meta) if meta.is_file() => std::fs::read_to_string(path)
            .map(Some)
            .map_err(|e| e.to_string()),
        Ok(_) => Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn fingerprint(text: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(text.as_bytes()))
}

pub fn write_offsets(
    folder: &std::path::Path,
    text: &str,
    offsets: &[(i64, usize)],
) -> Result<(), String> {
    if offsets.is_empty() {
        return Ok(());
    }
    let bytes = serde_json::to_vec(&(fingerprint(text), offsets)).map_err(|e| e.to_string())?;
    crate::fs_writer::atomic_write(&folder.join(".eavesy-offsets.json"), &bytes)
}

#[tauri::command(async)]
pub fn note_offsets(
    app: AppHandle,
    id: String,
    revision: i64,
) -> Result<Vec<(i64, usize)>, String> {
    let Some((rec, version)) = crate::store::details(&app, &id)? else {
        return Ok(vec![]);
    };
    if revision != version {
        return Ok(vec![]);
    }
    let (Some(folder), Some(text)) = (rec.folder_path, rec.transcript) else {
        return Ok(vec![]);
    };
    let path = std::path::Path::new(&folder).join(".eavesy-offsets.json");
    if !path
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() < 4_000_000)
    {
        return Ok(vec![]);
    }
    let data = std::fs::read(path).map_err(|e| e.to_string())?;
    let (hash, offsets): (String, Vec<(i64, usize)>) =
        serde_json::from_slice(&data).map_err(|e| e.to_string())?;
    Ok(
        if fingerprint(&text) == hash && offsets_valid(&text, rec.duration_sec, &offsets) {
            offsets
        } else {
            vec![]
        },
    )
}

fn offsets_valid(text: &str, seconds: i64, offsets: &[(i64, usize)]) -> bool {
    let len = text.encode_utf16().count();
    let end = seconds.saturating_mul(1000).saturating_add(500);
    offsets.first().is_some_and(|&(_, start)| start == 0)
        && offsets
            .iter()
            .all(|&(ms, pos)| ms >= 0 && ms <= end && pos < len)
        && offsets
            .windows(2)
            .all(|pair| pair[0].0 <= pair[1].0 && pair[0].1 < pair[1].1)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn offset_bounds_use_the_actual_recording() {
        assert!(offsets_valid("a b", 3, &[(0, 0), (3300, 2)]));
        assert!(!offsets_valid("a b", 3, &[(0, 0), (3600, 2)]));
        assert!(!offsets_valid("a b", 3, &[(0, 0), (3000, 3)]));
        assert!(!offsets_valid("a b", 3, &[(100, 0), (50, 2)]));
    }
    #[test]
    fn delivery_policy_and_timing() {
        let full = Duration::from_secs(8);
        assert_eq!(Mode::default().budget(full), full);
        assert_eq!(Mode::Instant.budget(full), Duration::ZERO);
        assert_eq!(Mode::Balanced.budget(full), Duration::from_millis(900));
        stopping("first-test");
        stopping("second-test");
        stopping("first-test");
        assert!(take_stop("second-test").is_some());
        assert!(take_stop("first-test").is_some());
        assert!(take_stop("first-test").is_none());
    }
    #[test]
    fn release_timing_survives_worker_stop_and_excludes_long_holds() {
        let at = Instant::now();
        released("short-test", Some(at - Duration::from_secs(5)), at);
        stopping("short-test");
        let stop = take_stop("short-test").unwrap();
        assert_eq!(stop.at, at);
        assert!(stop.short_clean(crate::voice_mode::VoiceMode::Clean));
        assert!(!stop.short_clean(crate::voice_mode::VoiceMode::Dictate));
        released("long-test", Some(at - Duration::from_millis(5001)), at);
        assert!(!take_stop("long-test").unwrap().short_hold);
        stopping("tap-test");
        assert!(!take_stop("tap-test").unwrap().short_hold);
    }
    #[test]
    fn storage_walk_ignores_links() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(root.join("recording")).unwrap();
        std::fs::write(root.join("recording/audio"), b"audio").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&root, root.join("recording/loop")).unwrap();
        assert_eq!(size(&root).unwrap(), 5);
        std::fs::remove_dir_all(root).unwrap();
    }
}
