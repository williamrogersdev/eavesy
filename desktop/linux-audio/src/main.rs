//! Eavesy's capture engine for Linux.
//!
//! The app runs it as a child process and speaks the same protocol as to the
//! Mac engine (`desktop/swift-audio`): arguments in, one JSON event per line
//! out, and `stop`, `pause` or `resume` on stdin while a capture runs. Sound
//! comes from PipeWire (or PulseAudio), the screen from the desktop portal,
//! and GStreamer writes the same .m4a and .mp4 files the Mac does.

mod args;
mod audio;
mod calls;
mod encode;
mod events;
mod portal;
mod screen;
mod sound;
mod video;

use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::time::Instant;

use serde_json::json;

use audio::Control;

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let options = args::pairs(&argv);
    let has = |name: &str| options.contains_key(name);
    let path = |name: &str| options.get(name).filter(|value| *value != "true").map(PathBuf::from);

    if has("preflight") {
        // Linux has no per-app switches to check: the desktop asks when the
        // screen is first shared, and the microphone is simply there.
        return events::emit(json!({ "event": "permissions", "mic": true, "micAsked": true, "screen": true, "speech": true, "micStatus": "granted", "speechStatus": "granted" }));
    }
    if has("watch-mic") {
        calls::watch();
    }
    if has("permission-guide") || has("prepare-speech") {
        return;
    }
    if let Err(error) = gstreamer::init() {
        events::fail(&format!("GStreamer did not start: {error}"));
    }
    if let Some(out) = path("screenshot") {
        return finish(portal::screenshot(&out));
    }
    if has("snapshot") {
        return snapshot(path("out").as_deref());
    }
    if let (Some(video), Some(folder)) = (path("walkthrough"), path("output-dir")) {
        return finish(video::walkthrough(&video, &folder));
    }
    if let (Some(input), Some(output)) = (path("to-wav"), path("output")) {
        return finish(video::to_wav(&input, &output));
    }
    if let (Some(video), Some(at), Some(output)) = (path("extract-frame"), options.get("at").and_then(|at| at.parse().ok()), path("output")) {
        return finish(video::extract_frame(&video, at, &output));
    }
    capture(argv);
}

fn finish(result: anyhow::Result<()>) {
    if let Err(error) = result {
        eprintln!("{error}");
        events::fail(&error.to_string());
    }
}

/// What is on screen, for an agent. Wayland does not say which window is in
/// front, so this is the picture alone.
fn snapshot(out: Option<&Path>) {
    let picture = (|| -> anyhow::Result<(String, u32, u32)> {
        let out = out.ok_or_else(|| anyhow::anyhow!("missing --out"))?;
        let png = out.with_extension("png");
        portal::screenshot(&png)?;
        let image = image::open(&png)?.to_rgb8();
        let _ = std::fs::remove_file(&png);
        video::save_jpeg(&image, out)?;
        Ok((out.to_string_lossy().into_owned(), image.width(), image.height()))
    })();
    match picture {
        Ok((path, width, height)) => events::emit(json!({
            "event": "snapshot", "appName": "Screen", "redacted": false, "screenshotPath": path, "width": width, "height": height,
            "permissions": { "screen": true, "accessibility": true },
        })),
        Err(error) => finish(Err(error)),
    }
}

fn capture(mut argv: Vec<String>) {
    let mut asked_at = Instant::now();
    let mut lines = std::io::stdin().lock().lines().map_while(Result::ok);
    let mut microphone = None;
    if argv.iter().any(|arg| arg == "--standby") {
        // Launched ahead of the shortcut: connected, with the microphone
        // closed, waiting for the arguments a cold launch would have had.
        microphone = sound::Capture::prepare(sound::Input::Microphone).map_err(|error| eprintln!("{error}")).ok();
        argv = loop {
            match lines.next() {
                None => return,
                Some(line) if line.trim() == "stop" => return,
                Some(line) => {
                    if let Some(start) = args::start_line(&line) {
                        break start;
                    }
                }
            }
        };
        asked_at = Instant::now();
    }
    drop(lines);
    let capture = args::parse(&argv).unwrap_or_else(|error| events::fail(&error));
    let control = listen();
    match capture.mode {
        args::Mode::Audio { source, segment_dir, segment_sec, captions } => {
            if source == args::Source::System {
                microphone = None;
            }
            audio::record(audio::Job { out: &capture.out, source, segment_dir, segment_sec, captions, microphone, asked_at }, control);
        }
        args::Mode::Screen { mic, restore_token } => {
            drop(microphone);
            screen::record(&capture.out, mic, restore_token, control, asked_at);
        }
    }
}

/// What the app says, from stdin, and a polite end from a signal. Stdin
/// closing means the app is gone: the recording is finished and saved.
fn listen() -> Receiver<Control> {
    let (say, control) = channel();
    let signals: Sender<Control> = say.clone();
    if let Ok(mut caught) = signal_hook::iterator::Signals::new([signal_hook::consts::SIGINT, signal_hook::consts::SIGTERM]) {
        std::thread::spawn(move || {
            for _ in caught.forever() {
                let _ = signals.send(Control::Stop);
            }
        });
    }
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let said = match line.trim() {
                "stop" => Control::Stop,
                "pause" => Control::Pause,
                "resume" => Control::Resume,
                _ => continue,
            };
            if say.send(said).is_err() || said == Control::Stop {
                return;
            }
        }
        let _ = say.send(Control::Stop);
    });
    control
}
