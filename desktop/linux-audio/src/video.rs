//! Reading a finished screen recording: its sound in pieces to transcribe,
//! and the screens it showed. Everything stays on this computer.

use std::path::Path;

use anyhow::{anyhow, bail, Context, Result};
use gstreamer as gst;
use gstreamer::prelude::*;
use gstreamer_app::AppSink;
use image::codecs::jpeg::JpegEncoder;
use image::RgbImage;
use serde_json::json;

use crate::encode::AudioFile;
use crate::events;
use crate::sound::RATE;

const CHUNK_SEC: usize = 120;
/// At most this many screens are looked at, never closer than two seconds.
const MOST_SAMPLES: f64 = 240.0;
const THUMB: (u32, u32) = (32, 18);
const WAIT: gst::ClockTime = gst::ClockTime::from_seconds(20);

struct Reader {
    pipeline: gst::Pipeline,
    sink: AppSink,
    seconds: f64,
}

impl Reader {
    fn open(video: &Path, tail: &str) -> Result<Reader> {
        let pipeline = gst::parse::launch(&format!("filesrc name=file ! decodebin ! {tail} ! appsink name=out sync=false max-buffers=8"))?
            .downcast::<gst::Pipeline>()
            .map_err(|_| anyhow!("not a pipeline"))?;
        let file = pipeline.by_name("file").ok_or_else(|| anyhow!("no file source"))?;
        file.set_property("location", video.to_str().ok_or_else(|| anyhow!("the path is not UTF-8"))?);
        let sink = pipeline.by_name("out").and_then(|e| e.downcast::<AppSink>().ok()).ok_or_else(|| anyhow!("no sink"))?;
        let mut reader = Reader { pipeline, sink, seconds: 0.0 };
        reader.pipeline.set_state(gst::State::Paused).map_err(|_| anyhow!("the video could not be opened"))?;
        reader.settle()?;
        let length = reader.pipeline.query_duration::<gst::ClockTime>().ok_or_else(|| anyhow!("Video has no duration"))?;
        reader.seconds = length.nseconds() as f64 / 1e9;
        Ok(reader)
    }

    fn settle(&self) -> Result<()> {
        let (result, _, _) = self.pipeline.state(WAIT);
        match result {
            Ok(gst::StateChangeSuccess::Success | gst::StateChangeSuccess::NoPreroll) => Ok(()),
            _ => bail!("the video could not be read"),
        }
    }

    fn frame(&self, seconds: f64) -> Result<(u64, RgbImage)> {
        let at = gst::ClockTime::from_nseconds((seconds.max(0.0) * 1e9) as u64);
        self.pipeline.seek_simple(gst::SeekFlags::FLUSH | gst::SeekFlags::ACCURATE, at).map_err(|_| anyhow!("could not go to {seconds:.1} s"))?;
        self.settle()?;
        let sample = self.sink.pull_preroll().map_err(|_| anyhow!("no picture at {seconds:.1} s"))?;
        let shape = sample.caps().and_then(|caps| caps.structure(0)).ok_or_else(|| anyhow!("the picture has no size"))?;
        let (width, height) = (shape.get::<i32>("width")? as usize, shape.get::<i32>("height")? as usize);
        let buffer = sample.buffer().ok_or_else(|| anyhow!("an empty picture"))?;
        let ms = buffer.pts().unwrap_or(at).mseconds();
        let pixels = buffer.map_readable()?;
        // Rows are padded to four bytes.
        let stride = (width * 3).next_multiple_of(4);
        let mut packed = Vec::with_capacity(width * height * 3);
        for row in pixels.chunks(stride).take(height) {
            packed.extend_from_slice(row.get(..width * 3).ok_or_else(|| anyhow!("a short picture"))?);
        }
        let image = RgbImage::from_raw(width as u32, height as u32, packed).ok_or_else(|| anyhow!("a short picture"))?;
        Ok((ms, image))
    }
}

impl Drop for Reader {
    fn drop(&mut self) {
        let _ = self.pipeline.set_state(gst::State::Null);
    }
}

fn pictures(video: &Path) -> Result<Reader> {
    Reader::open(video, "videoconvert ! video/x-raw,format=RGB")
}

pub fn save_jpeg(image: &RgbImage, to: &Path) -> Result<()> {
    let file = std::fs::File::create(to).with_context(|| format!("could not create {}", to.display()))?;
    JpegEncoder::new_with_quality(std::io::BufWriter::new(file), 88).encode_image(image)?;
    Ok(())
}

pub fn extract_frame(video: &Path, seconds: f64, output: &Path) -> Result<()> {
    if !seconds.is_finite() || seconds < 0.0 {
        bail!("Invalid frame timestamp");
    }
    let reader = pictures(video)?;
    let (_, image) = reader.frame(seconds.min((reader.seconds - 1.0 / 30.0).max(0.0)))?;
    save_jpeg(&image, output)
}

/// The sound as 16 kHz mono 16-bit WAV, which is what gets transcribed.
pub fn to_wav(input: &Path, output: &Path) -> Result<()> {
    let reader = Reader::open(input, "audioconvert ! audioresample ! audio/x-raw,format=S16LE,rate=16000,channels=1,layout=interleaved")?;
    reader.pipeline.set_state(gst::State::Playing).map_err(|_| anyhow!("the sound could not be read"))?;
    let mut pcm: Vec<u8> = Vec::new();
    while let Ok(sample) = reader.sink.pull_sample() {
        if let Some(map) = sample.buffer().and_then(|buffer| buffer.map_readable().ok()) {
            pcm.extend_from_slice(&map);
        }
    }
    if pcm.is_empty() {
        bail!("there is no sound in it");
    }
    std::fs::write(output, [wav_header(pcm.len() as u32).as_slice(), &pcm].concat()).with_context(|| format!("could not write {}", output.display()))
}

fn wav_header(length: u32) -> Vec<u8> {
    const WAV_RATE: u32 = 16_000;
    let mut header = Vec::with_capacity(44);
    header.extend_from_slice(b"RIFF");
    header.extend_from_slice(&(36 + length).to_le_bytes());
    header.extend_from_slice(b"WAVEfmt ");
    header.extend_from_slice(&16u32.to_le_bytes());
    header.extend_from_slice(&1u16.to_le_bytes()); // PCM
    header.extend_from_slice(&1u16.to_le_bytes()); // mono
    header.extend_from_slice(&WAV_RATE.to_le_bytes());
    header.extend_from_slice(&(WAV_RATE * 2).to_le_bytes());
    header.extend_from_slice(&2u16.to_le_bytes());
    header.extend_from_slice(&16u16.to_le_bytes());
    header.extend_from_slice(b"data");
    header.extend_from_slice(&length.to_le_bytes());
    header
}

fn thumbnail(image: &RgbImage) -> Vec<u8> {
    image::imageops::grayscale(&image::imageops::thumbnail(image, THUMB.0, THUMB.1)).into_raw()
}

/// Average difference between two thumbnails, 0–255.
fn difference(a: &[u8], b: &[u8]) -> f64 {
    if a.is_empty() || a.len() != b.len() {
        return f64::INFINITY;
    }
    a.iter().zip(b).map(|(a, b)| f64::from(a.abs_diff(*b))).sum::<f64>() / a.len() as f64
}

/// The recording's sound in files of at most two minutes, with their offsets.
fn cut_sound(video: &Path, folder: &Path) -> Result<Vec<serde_json::Value>> {
    let reader = Reader::open(video, &format!("audioconvert ! audioresample ! audio/x-raw,format=F32LE,rate={RATE},channels=1"))?;
    reader.pipeline.set_state(gst::State::Playing).map_err(|_| anyhow!("the sound could not be read"))?;
    let mut chunks = Vec::new();
    let mut open: Option<(AudioFile, String, u64)> = None;
    let mut done: u64 = 0;
    let mut close = |open: (AudioFile, String, u64)| -> Result<()> {
        let (file, path, start) = open;
        let length = file.samples();
        file.finish()?;
        chunks.push(json!({ "path": path, "startMs": start * 1000 / RATE as u64, "durationMs": length * 1000 / RATE as u64 }));
        Ok(())
    };
    while let Ok(sample) = reader.sink.pull_sample() {
        let Some(map) = sample.buffer().and_then(|buffer| buffer.map_readable().ok()) else { continue };
        let samples: Vec<f32> = map.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
        if open.as_ref().is_some_and(|(file, _, _)| file.samples() as usize >= CHUNK_SEC * RATE) {
            if let Some(full) = open.take() {
                close(full)?;
            }
        }
        if open.is_none() {
            let path = format!("audio/{:08}.m4a", done * 1000 / RATE as u64);
            open = Some((AudioFile::create(&folder.join(&path))?, path, done));
        }
        if let Some((file, _, _)) = &mut open {
            file.push(&samples)?;
        }
        done += samples.len() as u64;
    }
    if let Some(last) = open.take() {
        close(last)?;
    }
    Ok(chunks)
}

pub fn walkthrough(video: &Path, folder: &Path) -> Result<()> {
    std::fs::create_dir_all(folder.join("frames"))?;
    std::fs::create_dir_all(folder.join("audio"))?;
    let reader = pictures(video)?;
    if reader.seconds <= 0.0 {
        bail!("Video has no duration");
    }
    let mut warnings = vec!["Text on screen is not read on Linux yet; look at the screenshots.".to_string()];
    let chunks = cut_sound(video, folder).unwrap_or_else(|error| {
        warnings.push(format!("Audio extraction failed: {error}"));
        Vec::new()
    });
    // Sent before the slower screenshots, so transcription can start.
    events::emit(json!({ "event": "audioChunks", "audioChunks": chunks }));

    let interval = (reader.seconds / MOST_SAMPLES).max(2.0);
    let mut times: Vec<f64> = (0..).map(|n| f64::from(n) * interval).take_while(|at| *at < reader.seconds).collect();
    // The last screen too, even when the recording ends before the next sample.
    times.push((reader.seconds - 1.0 / 30.0).max(0.0));
    let mut frames: Vec<serde_json::Value> = Vec::new();
    let mut saved: Vec<u64> = Vec::new();
    let mut previous: Option<(Vec<u8>, f64)> = None;
    for at in times {
        let (ms, image) = match reader.frame(at) {
            Ok(frame) => frame,
            Err(error) => {
                warnings.push(format!("Screenshot extraction failed: {error}"));
                continue;
            }
        };
        let thumb = thumbnail(&image);
        // With no text to compare, a small change shows only in the thumbnail, so the bar is lower than on the Mac.
        let same = previous.as_ref().is_some_and(|(last, last_at)| difference(last, &thumb) < 0.5 && at - last_at < 15.0);
        if same || saved.contains(&ms) {
            continue;
        }
        let path = format!("frames/{ms:09}.jpg");
        save_jpeg(&image, &folder.join(&path))?;
        saved.push(ms);
        frames.push(json!({ "timestampMs": ms, "path": path, "width": image.width(), "height": image.height(), "text": "", "regions": [] }));
        previous = Some((thumb, at));
    }
    let result = json!({
        "durationMs": (reader.seconds * 1000.0) as u64, "sampleIntervalMs": (interval * 1000.0) as u64,
        "frames": frames, "audioChunks": chunks, "warnings": warnings,
    });
    let partial = folder.join("visual.json.partial");
    std::fs::write(&partial, serde_json::to_vec_pretty(&result)?)?;
    std::fs::rename(&partial, folder.join("visual.json"))?;
    Ok(())
}
