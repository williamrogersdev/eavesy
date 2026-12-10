//! Sound coming in: the microphone and what the computer is playing, as mono
//! 48 kHz samples, and the mixing between them.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use gstreamer as gst;
use gstreamer::prelude::*;
use gstreamer_app::{AppSink, AppSinkCallbacks};

pub const RATE: usize = 48_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Input {
    Microphone,
    Computer,
}

impl Input {
    fn describe(self) -> &'static str {
        match self {
            Input::Microphone => "the microphone",
            Input::Computer => "computer audio",
        }
    }
}

/// Samples waiting to be mixed. Bounded, so a source that runs ahead can't
/// drift: the oldest go first.
#[derive(Default)]
pub struct Queue {
    samples: VecDeque<f32>,
}

impl Queue {
    const MOST: usize = RATE / 2;

    pub fn push(&mut self, samples: &[f32]) {
        self.samples.extend(samples);
        let extra = self.samples.len().saturating_sub(Self::MOST);
        self.samples.drain(..extra);
    }

    /// Exactly `count` samples; silence where none have arrived.
    pub fn take(&mut self, count: usize) -> Vec<f32> {
        let have = count.min(self.samples.len());
        let mut out: Vec<f32> = self.samples.drain(..have).collect();
        out.resize(count, 0.0);
        out
    }

    pub fn clear(&mut self) {
        self.samples.clear();
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.samples.len()
    }
}

pub type Shared = Arc<Mutex<Queue>>;

/// One open input. Built closed: nothing is heard, and the desktop shows no
/// microphone indicator, until `open`.
pub struct Capture {
    input: Input,
    pipeline: gst::Pipeline,
}

impl Capture {
    pub fn prepare(input: Input) -> Result<Capture> {
        let device = match input {
            Input::Microphone => "",
            Input::Computer => "device=@DEFAULT_MONITOR@ ",
        };
        let pipeline = gst::parse::launch(&format!(
            "pulsesrc client-name=Eavesy {device}buffer-time=200000 latency-time=10000 ! audioconvert ! audioresample \
             ! audio/x-raw,format=F32LE,rate={RATE},channels=1,layout=interleaved ! appsink name=out sync=false"
        ))
        .context("PipeWire or PulseAudio support for GStreamer is missing (install gstreamer1.0-plugins-good and gstreamer1.0-pulseaudio)")?
        .downcast::<gst::Pipeline>()
        .map_err(|_| anyhow!("not a pipeline"))?;
        let capture = Capture { input, pipeline };
        // Connects to the sound server without opening a stream.
        capture.pipeline.set_state(gst::State::Ready).map_err(|_| capture.trouble("could not reach the sound server"))?;
        Ok(capture)
    }

    /// Starts listening; `heard` gets every block, on the sound thread.
    pub fn open(&self, mut heard: impl FnMut(&[f32]) + Send + 'static) -> Result<()> {
        let sink = self.pipeline.by_name("out").and_then(|e| e.downcast::<AppSink>().ok()).ok_or_else(|| anyhow!("no sink"))?;
        sink.set_callbacks(
            AppSinkCallbacks::builder()
                .new_sample(move |sink| {
                    let sample = sink.pull_sample().map_err(|_| gst::FlowError::Eos)?;
                    if let Some(map) = sample.buffer().and_then(|buffer| buffer.map_readable().ok()) {
                        heard(&floats(&map));
                    }
                    Ok(gst::FlowSuccess::Ok)
                })
                .build(),
        );
        self.pipeline.set_state(gst::State::Playing).map_err(|_| self.trouble("could not start"))?;
        Ok(())
    }

    /// What went wrong since the last look, if anything did.
    pub fn failure(&self) -> Option<String> {
        let bus = self.pipeline.bus()?;
        let message = bus.pop_filtered(&[gst::MessageType::Error, gst::MessageType::Eos])?;
        Some(match message.view() {
            gst::MessageView::Error(error) => format!("{}: {}", self.input.describe(), error.error()),
            _ => format!("{} stopped", self.input.describe()),
        })
    }

    fn trouble(&self, what: &str) -> anyhow::Error {
        let why = self.failure().unwrap_or_else(|| self.input.describe().to_string());
        anyhow!("Could not record from {}: {what} ({why}).", self.input.describe())
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        let _ = self.pipeline.set_state(gst::State::Null);
    }
}

fn floats(bytes: &[u8]) -> Vec<f32> {
    bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect()
}

pub fn bytes(samples: &[f32]) -> Vec<u8> {
    samples.iter().flat_map(|s| s.to_le_bytes()).collect()
}

pub fn rms(samples: &[f32]) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    (samples.iter().map(|s| f64::from(*s) * f64::from(*s)).sum::<f64>() / samples.len() as f64).sqrt()
}

pub fn mix(a: &[f32], b: &[f32]) -> Vec<f32> {
    a.iter().zip(b).map(|(a, b)| (a + b).clamp(-1.0, 1.0)).collect()
}

/// How loud a track was, in 30 ms frames. The server skips tracks with too
/// little active time, so the threshold sits below quiet speech.
#[derive(Default)]
pub struct TrackLevel {
    pub peak_rms: f64,
    active_frames: u64,
    partial: Vec<f32>,
}

impl TrackLevel {
    const FRAME: usize = 1_440;
    const ACTIVE: f64 = 0.004;

    pub fn observe(&mut self, samples: &[f32]) {
        self.partial.extend_from_slice(samples);
        let whole = self.partial.len() / Self::FRAME * Self::FRAME;
        for frame in self.partial[..whole].chunks_exact(Self::FRAME) {
            let level = rms(frame);
            self.peak_rms = self.peak_rms.max(level);
            self.active_frames += u64::from(level >= Self::ACTIVE);
        }
        self.partial.drain(..whole);
    }

    pub fn active_ms(&self) -> u64 {
        self.active_frames * 30
    }
}

/// How much recording time has passed, with pauses cut out. The monotonic
/// clock stands still while the computer sleeps, so sleep is cut out too.
pub struct Timeline {
    started: Instant,
    paused_at: Option<Instant>,
    paused: Duration,
}

impl Timeline {
    pub fn start() -> Self {
        Self { started: Instant::now(), paused_at: None, paused: Duration::ZERO }
    }

    pub fn set_paused(&mut self, paused: bool) {
        match (paused, self.paused_at) {
            (true, None) => self.paused_at = Some(Instant::now()),
            (false, Some(at)) => {
                self.paused += at.elapsed();
                self.paused_at = None;
            }
            _ => {}
        }
    }

    pub fn is_paused(&self) -> bool {
        self.paused_at.is_some()
    }

    pub fn elapsed(&self) -> Duration {
        self.paused_at.unwrap_or_else(Instant::now).duration_since(self.started).saturating_sub(self.paused)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_short_queue_is_filled_with_silence() {
        let mut queue = Queue::default();
        queue.push(&[0.5, 0.25]);
        assert_eq!(queue.take(4), vec![0.5, 0.25, 0.0, 0.0]);
        assert_eq!(queue.take(1), vec![0.0]);
    }

    #[test]
    fn a_source_that_runs_ahead_loses_its_oldest_sound() {
        let mut queue = Queue::default();
        queue.push(&vec![0.0; Queue::MOST]);
        queue.push(&[1.0]);
        assert_eq!(queue.len(), Queue::MOST);
        assert_eq!(queue.take(Queue::MOST).last(), Some(&1.0));
    }

    #[test]
    fn loud_frames_count_as_active() {
        let mut level = TrackLevel::default();
        level.observe(&vec![0.1; 1_000]);
        assert_eq!(level.active_ms(), 0);
        level.observe(&vec![0.1; 1_880]);
        assert_eq!(level.active_ms(), 60);
        level.observe(&vec![0.0; 2_880]);
        assert_eq!(level.active_ms(), 60);
        assert!((level.peak_rms - 0.1).abs() < 1e-6);
    }

    #[test]
    fn mixing_never_clips_past_full_scale() {
        assert_eq!(mix(&[0.8, -0.8, 0.1], &[0.8, -0.8, 0.1]), vec![1.0, -1.0, 0.2]);
    }

    #[test]
    fn a_pause_is_cut_out_of_the_timeline() {
        let mut time = Timeline::start();
        time.set_paused(true);
        let at = time.elapsed();
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(time.elapsed(), at);
        time.set_paused(false);
        assert!(time.elapsed() < at + Duration::from_millis(25));
    }
}
