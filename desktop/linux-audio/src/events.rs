//! The engine's side of the protocol: one JSON object per line on stdout, the
//! same events the Mac engine sends (`desktop/swift-audio/.../Events.swift`).

use serde_json::{json, Value};
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};

static LIVE: AtomicBool = AtomicBool::new(false);

pub fn emit(event: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{event}");
    let _ = out.flush();
}

/// The first audio (or frame) arrived: the recording is running.
pub fn ready(first_buffer_ms: u64, audio_from_ms: Option<u64>) {
    if LIVE.swap(true, Ordering::SeqCst) {
        return;
    }
    let mut event = json!({ "event": "ready", "firstBufferMs": first_buffer_ms });
    if let Some(ms) = audio_from_ms {
        event["audioFromMs"] = ms.into();
    }
    emit(event);
}

pub fn is_live() -> bool {
    LIVE.load(Ordering::SeqCst)
}

pub fn level(rms: f64) {
    emit(json!({ "event": "level", "rms": rms.clamp(0.0, 1.0) }));
}

pub fn warning(message: &str) {
    emit(json!({ "event": "warning", "message": message }));
}

/// One segment could not be written; the recording carries on.
pub fn segment_error(message: &str) {
    emit(json!({ "event": "segment_error", "message": message }));
}

pub fn done(path: &str, duration_sec: f64) {
    emit(json!({ "event": "done", "path": path, "durationSec": duration_sec }));
}

/// Nothing can be recorded, or nothing could be saved.
pub fn fail(message: &str) -> ! {
    emit(json!({ "event": "error", "message": message }));
    std::process::exit(1);
}
