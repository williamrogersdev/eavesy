//! Audio captures: one archive file of everything, plus short per-track
//! segments that upload while the recording runs.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::json;

use crate::args::{hard_cap_sec, Source};
use crate::encode::AudioFile;
use crate::events;
use crate::sound::{self, Capture, Input, Queue, Shared, Timeline, TrackLevel, RATE};

/// What the app says while a capture runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Control {
    Stop,
    Pause,
    Resume,
}

const TICK: Duration = Duration::from_millis(20);
/// The mixer runs this far behind the clock, so a block that arrives a little
/// late is still mixed where it belongs.
const DELAY: Duration = Duration::from_millis(120);
/// A segment ends at a moment quieter than this, once it is long enough.
const QUIET: f64 = 0.012;
/// How long a lost microphone may stay lost before the recording is saved.
const LOST_FOR: Duration = Duration::from_secs(30);
const LEVEL_EVERY: Duration = Duration::from_millis(100);

type Deliver = Arc<dyn Fn(&[f32]) + Send + Sync>;

/// An input that is opened again when the sound server drops it.
struct Line {
    input: Input,
    capture: Option<Capture>,
    deliver: Deliver,
    lost_since: Option<Instant>,
    retry_at: Instant,
}

impl Line {
    fn open(input: Input, prepared: Option<Capture>, deliver: Deliver) -> anyhow::Result<Line> {
        let start = |capture: Capture| -> anyhow::Result<Capture> {
            let deliver = deliver.clone();
            capture.open(move |samples| deliver(samples))?;
            Ok(capture)
        };
        // A prepared input can be stale (the sound server restarted): build a fresh one then.
        let capture = match prepared.map(start) {
            Some(Ok(capture)) => capture,
            _ => start(Capture::prepare(input)?)?,
        };
        Ok(Line { input, capture: Some(capture), deliver, lost_since: None, retry_at: Instant::now() })
    }

    /// Opens the input again if it failed. Returns how long it has been gone.
    fn keep_open(&mut self) -> Duration {
        if let Some(why) = self.capture.as_ref().and_then(Capture::failure) {
            eprintln!("{why}; opening it again");
            self.capture = None;
            self.lost_since.get_or_insert_with(Instant::now);
            self.retry_at = Instant::now();
        }
        if self.capture.is_none() && Instant::now() >= self.retry_at {
            self.retry_at = Instant::now() + Duration::from_secs(1);
            match Line::open(self.input, None, self.deliver.clone()) {
                Ok(line) => {
                    self.capture = line.capture;
                    self.lost_since = None;
                }
                Err(error) => eprintln!("{error}"),
            }
        }
        self.lost_since.map_or(Duration::ZERO, |at| at.elapsed())
    }
}

struct Open {
    track: &'static str,
    file: AudioFile,
    level: TrackLevel,
}

const SEGMENT_RETRY_SEC: u64 = 10;

/// The per-track segment files, and the threads finishing closed ones.
struct Segments {
    dir: PathBuf,
    target: u64,
    cap: u64,
    index: u64,
    started_at: u64,
    open: Vec<Open>,
    closing: Vec<JoinHandle<()>>,
    /// No file could be opened: not tried again before this many samples.
    retry_at: u64,
}

impl Segments {
    fn new(dir: PathBuf, segment_sec: f64) -> Self {
        let samples = |sec: f64| (sec * RATE as f64) as u64;
        Self { dir, target: samples(segment_sec), cap: samples(hard_cap_sec(segment_sec)), index: 0, started_at: 0, open: Vec::new(), closing: Vec::new(), retry_at: 0 }
    }

    fn push(&mut self, at: u64, tracks: &[(&'static str, Vec<f32>)], level: f64) {
        if self.open.is_empty() {
            if at < self.retry_at {
                return;
            }
            self.started_at = at;
            for (track, _) in tracks {
                let path = self.dir.join(format!("segment-{:06}-{track}.m4a", self.index));
                match AudioFile::create(&path) {
                    Ok(file) => self.open.push(Open { track, file, level: TrackLevel::default() }),
                    Err(error) => events::segment_error(&error.to_string()),
                }
            }
            if self.open.is_empty() {
                self.retry_at = at + SEGMENT_RETRY_SEC * RATE as u64;
                return;
            }
        }
        let mut length = 0;
        for (track, samples) in tracks {
            let Some(open) = self.open.iter_mut().find(|open| open.track == *track) else { continue };
            match open.file.push(samples) {
                Ok(()) => open.level.observe(samples),
                Err(error) => eprintln!("segment {}: {error}", self.index),
            }
            length = length.max(open.file.samples());
        }
        if length >= self.cap || (length >= self.target && level < QUIET) {
            self.rotate();
        }
    }

    /// Closes the open files in the background; the next block opens new ones.
    fn rotate(&mut self) {
        self.closing.retain(|thread| !thread.is_finished());
        if self.open.is_empty() {
            return;
        }
        let (index, start_ms) = (self.index, ms(self.started_at));
        self.index += 1;
        for open in self.open.drain(..) {
            self.closing.push(std::thread::spawn(move || close(open, index, start_ms)));
        }
    }

    fn finish(mut self) {
        self.rotate();
        for thread in self.closing {
            let _ = thread.join();
        }
    }
}

fn close(open: Open, index: u64, start_ms: u64) {
    let (path, duration_ms) = (open.file.path.clone(), ms(open.file.samples()).max(1));
    let written = open.file.finish().and_then(|()| Ok(std::fs::metadata(&path)?.len()));
    let bytes = match written {
        Ok(bytes) if bytes > 0 => bytes,
        Ok(_) => return events::segment_error("the segment is empty"),
        Err(error) => return events::segment_error(&error.to_string()),
    };
    let mut manifest = json!({
        "path": path, "index": index, "track": open.track, "startMs": start_ms, "durationMs": duration_ms,
        "bytes": bytes, "peakRms": open.level.peak_rms, "activeMs": open.level.active_ms(),
    });
    // Read back by the app if it goes away before it hears of this segment.
    let partial = path.with_extension("m4a.json.partial");
    if std::fs::write(&partial, manifest.to_string()).is_ok() {
        let _ = std::fs::rename(&partial, path.with_extension("m4a.json"));
    }
    manifest["event"] = "segment".into();
    events::emit(manifest);
}

fn ms(samples: u64) -> u64 {
    samples * 1000 / RATE as u64
}

/// Everything being written for one audio capture.
struct Writer {
    archive: AudioFile,
    segments: Option<Segments>,
    asked_at: Instant,
    last_level: Instant,
}

impl Writer {
    fn push(&mut self, tracks: Vec<(&'static str, Vec<f32>)>) {
        let all = match tracks.as_slice() {
            [(_, only)] => only.clone(),
            [(_, a), (_, b), ..] => sound::mix(a, b),
            [] => return,
        };
        let at = self.archive.samples();
        if let Err(error) = self.archive.push(&all) {
            give_up(&format!("The recording could not be written: {error}"));
        }
        let level = sound::rms(&all);
        if let Some(segments) = &mut self.segments {
            segments.push(at, &tracks, level);
        }
        if !events::is_live() {
            let waited = self.asked_at.elapsed().as_millis() as u64;
            events::ready(waited, Some(waited.saturating_sub(ms(all.len() as u64))));
        }
        if self.last_level.elapsed() >= LEVEL_EVERY {
            self.last_level = Instant::now();
            events::level(level);
        }
    }
}

/// Writing failed: what is in the segments is all there will be.
fn give_up(message: &str) -> ! {
    events::fail(message)
}

pub struct Job<'a> {
    pub out: &'a Path,
    pub source: Source,
    pub segment_dir: Option<PathBuf>,
    pub segment_sec: f64,
    pub captions: Vec<&'static str>,
    pub microphone: Option<Capture>,
    pub asked_at: Instant,
}

pub fn record(job: Job, control: Receiver<Control>) {
    // Live words need a recognizer on this computer, and there isn't one yet;
    // the app uses the cloud transcript instead.
    for track in &job.captions {
        events::emit(json!({ "event": "captions_status", "track": track, "status": "unavailable", "reason": "no on-device speech recognition on Linux" }));
    }
    if let Some(dir) = &job.segment_dir {
        if let Err(error) = std::fs::create_dir_all(dir) {
            events::fail(&format!("could not create segment directory: {error}"));
        }
    }
    let archive = AudioFile::create(job.out).unwrap_or_else(|error| events::fail(&error.to_string()));
    let mut writer = Writer {
        archive,
        segments: job.segment_dir.map(|dir| Segments::new(dir, job.segment_sec)),
        asked_at: job.asked_at,
        last_level: Instant::now() - LEVEL_EVERY,
    };
    match job.source {
        Source::Mic => record_microphone(&mut writer, job.microphone, &control),
        source => record_mixed(&mut writer, source, job.microphone, &control),
    }
    let samples = writer.archive.samples();
    if let Some(segments) = writer.segments.take() {
        segments.finish();
    }
    if !job.captions.is_empty() {
        events::emit(json!({ "event": "captions_done", "dropped": 0, "timedOut": false, "failed": true }));
    }
    if samples == 0 {
        events::fail("Nothing was heard from the microphone. Check the input in Settings → Sound.");
    }
    if let Err(error) = writer.archive.finish() {
        events::fail(&format!("The recording could not be finished: {error}"));
    }
    events::done(&job.out.to_string_lossy(), samples as f64 / RATE as f64);
}

/// The microphone is its own clock: every block is written as it arrives.
fn record_microphone(writer: &mut Writer, prepared: Option<Capture>, control: &Receiver<Control>) {
    let (heard, blocks): (Sender<Vec<f32>>, Receiver<Vec<f32>>) = std::sync::mpsc::channel();
    let deliver = Arc::new(move |samples: &[f32]| {
        let _ = heard.send(samples.to_vec());
    });
    let mut line = Line::open(Input::Microphone, prepared, deliver).unwrap_or_else(|error| events::fail(&error.to_string()));
    loop {
        match blocks.recv_timeout(TICK) {
            Ok(samples) => writer.push(vec![("mic", samples)]),
            Err(RecvTimeoutError::Timeout) => {
                if line.keep_open() > LOST_FOR {
                    events::warning("The microphone went away");
                    return;
                }
            }
            Err(RecvTimeoutError::Disconnected) => return,
        }
        if control.try_iter().any(|said| said == Control::Stop) {
            // Close the microphone first, then keep what it had already heard.
            line.capture = None;
            for samples in blocks.try_iter() {
                writer.push(vec![("mic", samples)]);
            }
            return;
        }
    }
}

/// Two sources with clocks of their own, mixed on the computer's clock.
fn record_mixed(writer: &mut Writer, source: Source, prepared: Option<Capture>, control: &Receiver<Control>) {
    let queue = |shared: &Shared| -> Deliver {
        let shared = shared.clone();
        Arc::new(move |samples: &[f32]| shared.lock().unwrap_or_else(|e| e.into_inner()).push(samples))
    };
    let (mic, system): (Shared, Shared) = (Arc::new(Mutex::new(Queue::default())), Arc::new(Mutex::new(Queue::default())));
    let open = |input, prepared, shared: &Shared| Line::open(input, prepared, queue(shared)).unwrap_or_else(|error| events::fail(&error.to_string()));
    let mut lines = vec![open(Input::Computer, None, &system)];
    if source == Source::Mixed {
        lines.push(open(Input::Microphone, prepared, &mic));
    }
    let time = Timeline::start();
    let mut written: u64 = 0;
    loop {
        std::thread::sleep(TICK);
        let stop = control.try_iter().any(|said| said == Control::Stop);
        let due = time.elapsed().saturating_sub(if stop { Duration::ZERO } else { DELAY });
        let count = samples_in(due).saturating_sub(written) as usize;
        if count > 0 {
            let mut tracks = Vec::with_capacity(2);
            if source == Source::Mixed {
                tracks.push(("mic", mic.lock().unwrap_or_else(|e| e.into_inner()).take(count)));
            }
            tracks.push(("system", system.lock().unwrap_or_else(|e| e.into_inner()).take(count)));
            writer.push(tracks);
            written += count as u64;
        }
        if stop {
            return;
        }
        for line in &mut lines {
            line.keep_open();
        }
    }
}

pub fn samples_in(time: Duration) -> u64 {
    (time.as_nanos() * RATE as u128 / 1_000_000_000) as u64
}
