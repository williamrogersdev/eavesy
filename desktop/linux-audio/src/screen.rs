//! Screen recordings: what the portal shares, computer sound and optionally
//! the microphone, in one .mp4, with the sound on its own beside it.

use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, Context, Result};
use gstreamer as gst;
use gstreamer::prelude::*;
use gstreamer_app::{AppSink, AppSinkCallbacks};
use serde_json::json;

use crate::audio::{samples_in, Control};
use crate::encode::{AudioFile, VideoFile};
use crate::events;
use crate::portal;
use crate::sound::{self, Capture, Input, Queue, Timeline, RATE};

const FPS: u32 = 30;
const FIRST_FRAME: Duration = Duration::from_secs(10);
const SOUND_DELAY: Duration = Duration::from_millis(120);

type Latest = Arc<Mutex<Option<gst::Sample>>>;

/// The newest frame of the shared screen. The desktop only sends one when
/// something changes, so the recorder keeps the last and repeats it.
fn watch(shared: &portal::Shared, latest: &Latest) -> Result<gst::Pipeline> {
    let pipeline = gst::parse::launch(&format!(
        "pipewiresrc fd={} path={} do-timestamp=true ! queue leaky=downstream max-size-buffers=2 ! videoconvert ! video/x-raw,format=(string){{BGRx,I420,NV12}} ! appsink name=out sync=false max-buffers=1 drop=true",
        shared.remote.as_raw_fd(),
        shared.node
    ))
    .context("PipeWire support for GStreamer is missing (install gstreamer1.0-pipewire)")?
    .downcast::<gst::Pipeline>()
    .map_err(|_| anyhow!("not a pipeline"))?;
    let sink = pipeline.by_name("out").and_then(|e| e.downcast::<AppSink>().ok()).ok_or_else(|| anyhow!("no sink"))?;
    let latest = latest.clone();
    sink.set_callbacks(
        AppSinkCallbacks::builder()
            .new_sample(move |sink| {
                let sample = sink.pull_sample().map_err(|_| gst::FlowError::Eos)?;
                // Some desktops send empty buffers for a cursor that moved.
                if sample.buffer().is_some_and(|buffer| buffer.size() > 0) {
                    *latest.lock().unwrap_or_else(|e| e.into_inner()) = Some(steady(&sample));
                }
                Ok(gst::FlowSuccess::Ok)
            })
            .build(),
    );
    pipeline.set_state(gst::State::Playing).map_err(|_| anyhow!("the shared screen could not be opened"))?;
    Ok(pipeline)
}

/// The same frame, described as part of a steady 30 a second.
fn steady(sample: &gst::Sample) -> gst::Sample {
    let Some(mut caps) = sample.caps().map(|caps| caps.to_owned()) else { return sample.clone() };
    if let Some(shape) = caps.make_mut().structure_mut(0) {
        shape.set("framerate", gst::Fraction::new(FPS as i32, 1));
        shape.remove_field("max-framerate");
    }
    let mut builder = gst::Sample::builder().caps(&caps);
    let buffer = sample.buffer_owned();
    if let Some(buffer) = &buffer {
        builder = builder.buffer(buffer);
    }
    builder.build()
}

fn size(sample: &gst::Sample) -> Option<(i32, i32)> {
    let shape = sample.caps()?.structure(0)?;
    Some((shape.get("width").ok()?, shape.get("height").ok()?))
}

fn stopped(pipeline: &gst::Pipeline) -> Option<String> {
    let message = pipeline.bus()?.pop_filtered(&[gst::MessageType::Error, gst::MessageType::Eos])?;
    Some(match message.view() {
        gst::MessageView::Error(error) => error.error().to_string(),
        _ => "the screen is no longer shared".to_string(),
    })
}

pub fn record(out: &Path, with_mic: bool, remember: Option<PathBuf>, control: Receiver<Control>, asked_at: Instant) {
    if let Err(error) = run(out, with_mic, remember.as_deref(), &control, asked_at) {
        events::fail(&error.to_string());
    }
}

fn run(out: &Path, with_mic: bool, remember: Option<&Path>, control: &Receiver<Control>, asked_at: Instant) -> Result<()> {
    let shared = portal::share_screen(remember, || control.try_iter().any(|said| said == Control::Stop))?;
    let latest = Latest::default();
    let screen = watch(&shared, &latest)?;
    let asked = Instant::now();
    let first = loop {
        if let Some(frame) = latest.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            break frame;
        }
        if let Some(why) = stopped(&screen) {
            return Err(anyhow!("Screen recording failed: {why}"));
        }
        if asked.elapsed() > FIRST_FRAME {
            return Err(anyhow!("The shared screen sent no picture."));
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    let (width, height) = size(&first).ok_or_else(|| anyhow!("the frame has no size"))?;
    let caps = first.caps().map(|caps| caps.to_owned()).ok_or_else(|| anyhow!("the frame has no format"))?;

    let (mic, system) = (Arc::new(Mutex::new(Queue::default())), Arc::new(Mutex::new(Queue::default())));
    let open = |input: Input, queue: &Arc<Mutex<Queue>>| -> Result<Capture> {
        let capture = Capture::prepare(input)?;
        let queue = queue.clone();
        capture.open(move |samples| queue.lock().unwrap_or_else(|e| e.into_inner()).push(samples))?;
        Ok(capture)
    };
    let mut captures = Vec::new();
    if with_mic {
        captures.push(open(Input::Microphone, &mic)?);
    }
    // A computer with nothing to play through still records its screen.
    match open(Input::Computer, &system) {
        Ok(capture) => captures.push(capture),
        Err(error) => eprintln!("{error}"),
    }

    let audio_path = out.with_extension("m4a");
    let mut video = VideoFile::create(out, &caps, width, height, FPS)?;
    let mut audio = AudioFile::create(&audio_path)?;
    let mut time = Timeline::start();
    let (display_width, display_height) = shared.size.unwrap_or((width, height));
    events::emit(json!({
        "event": "video_start",
        "epochMs": SystemTime::now().duration_since(UNIX_EPOCH).map(|at| at.as_millis() as u64).unwrap_or_default(),
        "displayX": shared.position.0, "displayY": shared.position.1, "displayWidth": display_width, "displayHeight": display_height,
    }));

    let frame_time = |n: u64| gst::ClockTime::from_nseconds(n * 1_000_000_000 / u64::from(FPS));
    let mut frames: u64 = 0;
    let mut mic_samples: u64 = 0;
    let mut peak: f64 = 0.0;
    let mut last_level = Instant::now();
    let mut stop = false;
    while !stop {
        for said in control.try_iter() {
            match said {
                Control::Stop => stop = true,
                Control::Pause => time.set_paused(true),
                Control::Resume => {
                    // Sound from during the pause must not be mixed in after it.
                    mic.lock().unwrap_or_else(|e| e.into_inner()).clear();
                    system.lock().unwrap_or_else(|e| e.into_inner()).clear();
                    time.set_paused(false);
                }
            }
        }
        if let Some(why) = stopped(&screen) {
            // Ended from the desktop's own "stop sharing": save what there is.
            events::warning(&why);
            stop = true;
        }
        let elapsed = time.elapsed();
        let due = (elapsed.as_nanos() * u128::from(FPS) / 1_000_000_000) as u64;
        if due >= frames {
            if let Some(frame) = latest.lock().unwrap_or_else(|e| e.into_inner()).clone().filter(|_| !video.is_behind()) {
                if let Err(error) = video.push_frame(&frame, frame_time(due), frame_time(due + 1) - frame_time(due)) {
                    // Out of disk space, say: end here and keep what there is.
                    events::warning(&error.to_string());
                    stop = true;
                }
            }
            frames = due + 1;
        }
        let count = samples_in(if stop { elapsed } else { elapsed.saturating_sub(SOUND_DELAY) }).saturating_sub(video.samples()) as usize;
        if count > 0 {
            let mut sound = system.lock().unwrap_or_else(|e| e.into_inner()).take(count);
            if with_mic {
                let voice = mic.lock().unwrap_or_else(|e| e.into_inner()).take(count);
                peak = peak.max(sound::rms(&voice));
                mic_samples += count as u64;
                sound = sound::mix(&sound, &voice);
            }
            if let Err(error) = video.push_sound(&sound).and_then(|()| audio.push(&sound)) {
                events::warning(&error.to_string());
                stop = true;
            }
            if last_level.elapsed() >= Duration::from_millis(100) {
                last_level = Instant::now();
                events::level(sound::rms(&sound));
            }
            events::ready(asked_at.elapsed().as_millis() as u64, None);
        }
        if !stop {
            std::thread::sleep(Duration::from_millis(if time.is_paused() { 30 } else { 8 }));
        }
    }
    drop(captures);
    let _ = screen.set_state(gst::State::Null);
    let seconds = video.samples() as f64 / RATE as f64;
    video.finish().map_err(|error| anyhow!("Could not finalize video: {error}"))?;
    audio.finish().map_err(|error| anyhow!("Could not finalize the recording's sound: {error}"))?;
    let stats = json!({ "microphoneEnabled": with_mic, "microphoneSamplesWritten": mic_samples, "microphoneSampleRate": RATE, "microphonePeakRms": peak });
    let _ = std::fs::write(format!("{}.capture.json", out.display()), stats.to_string());
    events::done(&out.to_string_lossy(), seconds);
    Ok(())
}
