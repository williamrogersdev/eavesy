//! Writing files: AAC in .m4a, and H.264 with AAC in .mp4.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use gstreamer as gst;
use gstreamer::prelude::*;
use gstreamer_app::AppSrc;

use crate::sound::{bytes, RATE};

const FINISH_TIMEOUT: Duration = Duration::from_secs(20);

pub fn exists(element: &str) -> bool {
    gst::ElementFactory::find(element).is_some()
}

/// The AAC encoder this computer has, best first.
fn aac(bitrate: u32) -> Result<String> {
    let found = ["fdkaacenc", "avenc_aac", "voaacenc"].into_iter().find(|name| exists(name));
    found.map(|name| format!("{name} bitrate={bitrate}")).ok_or_else(|| anyhow!("This computer has no AAC encoder for GStreamer. Install gstreamer1.0-libav, then try again."))
}

/// The H.264 encoder this computer has. Software first: it behaves the same
/// everywhere, and a still screen costs it very little.
fn h264() -> Result<&'static str> {
    [
        ("x264enc", "x264enc speed-preset=veryfast tune=zerolatency pass=qual quantizer=23 key-int-max=120 bitrate=12000"),
        ("openh264enc", "openh264enc complexity=low rate-control=quality bitrate=8000000 gop-size=120"),
        ("vah264enc", "vah264enc"),
        ("nvh264enc", "nvh264enc"),
        ("avenc_h264_vaapi", "avenc_h264_vaapi"),
    ]
    .into_iter()
    .find(|(name, _)| exists(name))
    .map(|(_, launch)| launch)
    .ok_or_else(|| anyhow!("This computer has no H.264 encoder for GStreamer. Install gstreamer1.0-plugins-ugly, then try again."))
}

/// Puts the encoder's video the way an .mp4 holds it. The encoders that write
/// it any other way come with `h264parse`, in the same package; x264 doesn't
/// need it, and its package doesn't have it.
fn h264_for_mp4() -> &'static str {
    if exists("h264parse") { "h264parse ! video/x-h264,stream-format=avc" } else { "video/x-h264,stream-format=avc,alignment=au" }
}

fn audio_caps() -> String {
    format!("audio/x-raw,format=F32LE,rate={RATE},channels=1,layout=interleaved")
}

fn launch(description: &str, path: &Path) -> Result<gst::Pipeline> {
    let pipeline = gst::parse::launch(description)?.downcast::<gst::Pipeline>().map_err(|_| anyhow!("not a pipeline"))?;
    let file = pipeline.by_name("file").ok_or_else(|| anyhow!("no file sink"))?;
    file.set_property("location", path.to_str().ok_or_else(|| anyhow!("the path is not UTF-8"))?);
    Ok(pipeline)
}

fn source(pipeline: &gst::Pipeline, name: &str) -> Result<AppSrc> {
    pipeline.by_name(name).and_then(|e| e.downcast::<AppSrc>().ok()).ok_or_else(|| anyhow!("no {name} source"))
}

fn failure(pipeline: &gst::Pipeline) -> Option<String> {
    let message = pipeline.bus()?.pop_filtered(&[gst::MessageType::Error])?;
    match message.view() {
        gst::MessageView::Error(error) => Some(error.error().to_string()),
        _ => None,
    }
}

/// Waits for the file to be complete on disk.
fn finish(pipeline: &gst::Pipeline) -> Result<()> {
    let bus = pipeline.bus().ok_or_else(|| anyhow!("no bus"))?;
    let end = bus.timed_pop_filtered(gst::ClockTime::from_mseconds(FINISH_TIMEOUT.as_millis() as u64), &[gst::MessageType::Eos, gst::MessageType::Error]);
    let _ = pipeline.set_state(gst::State::Null);
    match end.as_ref().map(|message| message.view()) {
        Some(gst::MessageView::Eos(_)) => Ok(()),
        Some(gst::MessageView::Error(error)) => bail!("{}", error.error()),
        _ => bail!("the encoder did not finish in time"),
    }
}

fn sample_time(samples: u64) -> gst::ClockTime {
    gst::ClockTime::from_nseconds(samples * 1_000_000_000 / RATE as u64)
}

fn audio_buffer(samples: &[f32], at: u64) -> Result<gst::Buffer> {
    let mut buffer = gst::Buffer::from_slice(bytes(samples));
    let timed = buffer.get_mut().ok_or_else(|| anyhow!("buffer is shared"))?;
    timed.set_pts(sample_time(at));
    timed.set_duration(sample_time(at + samples.len() as u64) - sample_time(at));
    Ok(buffer)
}

/// An .m4a being written.
pub struct AudioFile {
    pub path: PathBuf,
    pipeline: gst::Pipeline,
    source: AppSrc,
    samples: u64,
}

impl AudioFile {
    pub fn create(path: &Path) -> Result<AudioFile> {
        let pipeline = launch(
            &format!("appsrc name=audio format=time caps={} ! queue ! audioconvert ! {} ! aacparse ! mp4mux ! filesink name=file", audio_caps(), aac(64_000)?),
            path,
        )?;
        let source = source(&pipeline, "audio")?;
        pipeline.set_state(gst::State::Playing).map_err(|_| anyhow!("could not write {}: {}", path.display(), failure(&pipeline).unwrap_or_default()))?;
        Ok(AudioFile { path: path.to_path_buf(), pipeline, source, samples: 0 })
    }

    pub fn push(&mut self, samples: &[f32]) -> Result<()> {
        if samples.is_empty() {
            return Ok(());
        }
        let buffer = audio_buffer(samples, self.samples)?;
        self.samples += samples.len() as u64;
        self.source.push_buffer(buffer).map(|_| ()).map_err(|error| anyhow!("{}", failure(&self.pipeline).unwrap_or_else(|| error.to_string())))
    }

    pub fn samples(&self) -> u64 {
        self.samples
    }

    pub fn finish(self) -> Result<()> {
        let _ = self.source.end_of_stream();
        finish(&self.pipeline)
    }
}

/// An .mp4 being written: frames and sound on one timeline.
pub struct VideoFile {
    pipeline: gst::Pipeline,
    video: AppSrc,
    audio: AppSrc,
    samples: u64,
}

impl VideoFile {
    /// `caps`: the frames that will be pushed. The file keeps the first
    /// frame's size (rounded down to even, which H.264 needs), and a window
    /// resized while it records is scaled into it.
    pub fn create(path: &Path, caps: &gst::Caps, width: i32, height: i32, fps: u32) -> Result<VideoFile> {
        let (width, height) = (even(width), even(height));
        let pipeline = launch(
            &format!(
                "appsrc name=video format=time is-live=true ! queue max-size-buffers=60 max-size-bytes=0 max-size-time=0 ! videoconvert ! videoscale add-borders=true \
                 ! video/x-raw,format=I420,width={width},height={height},framerate={fps}/1,pixel-aspect-ratio=1/1 ! {} ! {} \
                 ! queue max-size-buffers=0 max-size-bytes=0 max-size-time=10000000000 ! mux. \
                 appsrc name=audio format=time is-live=true caps={} ! queue ! audioconvert ! {} ! aacparse ! queue max-size-buffers=0 max-size-bytes=0 max-size-time=10000000000 ! mux. \
                 mp4mux name=mux faststart=true ! filesink name=file",
                h264()?,
                h264_for_mp4(),
                audio_caps(),
                aac(128_000)?
            ),
            path,
        )?;
        let video = source(&pipeline, "video")?;
        let audio = source(&pipeline, "audio")?;
        video.set_caps(Some(caps));
        pipeline.set_state(gst::State::Playing).map_err(|_| anyhow!("could not write the video: {}", failure(&pipeline).unwrap_or_default()))?;
        Ok(VideoFile { pipeline, video, audio, samples: 0 })
    }

    /// Frames waiting for the encoder; past a point, new ones are skipped.
    pub fn is_behind(&self) -> bool {
        self.video.current_level_buffers() > 30
    }

    pub fn push_frame(&self, frame: &gst::Sample, at: gst::ClockTime, duration: gst::ClockTime) -> Result<()> {
        let pixels = frame.buffer().ok_or_else(|| anyhow!("an empty frame"))?;
        // Shares the pixels; only the times are this frame's own.
        let mut buffer = gst::Buffer::new();
        {
            let timed = buffer.get_mut().ok_or_else(|| anyhow!("buffer is shared"))?;
            pixels.copy_into(timed, gst::BufferCopyFlags::MEMORY | gst::BufferCopyFlags::META, ..).map_err(|error| anyhow!("{error}"))?;
            timed.set_pts(at);
            timed.set_duration(duration);
        }
        if frame.caps().map(|caps| caps.to_owned()) != self.video.caps() {
            self.video.set_caps(frame.caps().map(|caps| caps.to_owned()).as_ref());
        }
        self.video.push_buffer(buffer).map(|_| ()).map_err(|error| anyhow!("{}", failure(&self.pipeline).unwrap_or_else(|| error.to_string())))
    }

    pub fn push_sound(&mut self, samples: &[f32]) -> Result<()> {
        if samples.is_empty() {
            return Ok(());
        }
        let buffer = audio_buffer(samples, self.samples)?;
        self.samples += samples.len() as u64;
        self.audio.push_buffer(buffer).map(|_| ()).map_err(|error| anyhow!("{}", failure(&self.pipeline).unwrap_or_else(|| error.to_string())))
    }

    pub fn samples(&self) -> u64 {
        self.samples
    }

    pub fn finish(self) -> Result<()> {
        let _ = self.video.end_of_stream();
        let _ = self.audio.end_of_stream();
        finish(&self.pipeline)
    }
}

fn even(size: i32) -> i32 {
    (size & !1).max(2)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Whatever encoders this computer has, a recording has to open and close.
    #[test]
    fn a_screen_recording_is_written() {
        gst::init().unwrap();
        if h264().is_err() || aac(128_000).is_err() {
            eprintln!("no encoders here: skipped");
            return;
        }
        let caps = gst::Caps::builder("video/x-raw").field("format", "BGRx").field("width", 64i32).field("height", 48i32).field("framerate", gst::Fraction::new(30, 1)).build();
        let path = std::env::temp_dir().join(format!("eavesy-encode-{}.mp4", std::process::id()));
        let mut video = VideoFile::create(&path, &caps, 64, 48, 30).unwrap();
        let frame = gst::Sample::builder().caps(&caps).buffer(&gst::Buffer::from_slice(vec![90u8; 64 * 48 * 4])).build();
        for at in 0..30u64 {
            video.push_frame(&frame, gst::ClockTime::from_mseconds(at * 33), gst::ClockTime::from_mseconds(33)).unwrap();
            video.push_sound(&vec![0.1; RATE as usize / 30]).unwrap();
        }
        video.finish().unwrap();
        let written = std::fs::read(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert!(written.windows(4).any(|word| word == b"avc1"), "no H.264 track in the file");
    }
}
