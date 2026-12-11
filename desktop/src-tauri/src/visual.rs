// tauri-nspanel re-exports the legacy `cocoa`/`objc` crates: their APIs are deprecated and
// their `msg_send!` macros trip `unexpected_cfgs`. Moving to objc2 is a separate migration.
#![allow(deprecated, unexpected_cfgs)]

use std::path::PathBuf;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;
use crate::{audio, fs_writer, hud, store};

#[tauri::command]
pub async fn capture_screenshot(app: AppHandle) -> Result<String, String> {
    // During a meeting the screenshot joins the meeting, at the moment it was taken.
    if let Some(recording) = audio::meeting_in_progress(&app) {
        return attach_to_meeting(&app, &recording).await;
    }
    if app.state::<audio::Captures>().is_busy() { return Err("Stop the current recording before taking a screenshot.".into()); }
    let id = uuid::Uuid::new_v4().to_string();
    let folder = fs_writer::recordings_root(&app)?.join(format!("Screenshot-{id}"));
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    let path = folder.join("screenshot.png");
    if let Err(error) = take_screenshot(&app, &path).await {
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&folder);
        return Err(error);
    }
    let recording = store::StoredRecording { id: id.clone(), title: "Screenshot".into(), started_at_ms: chrono::Utc::now().timestamp_millis(), duration_sec: 0, source: "screenshot".into(), status: "complete".into(), summary: None, transcript: None, notes: None, has_audio: false, has_video: false, folder_path: Some(folder.to_string_lossy().into_owned()) };
    std::fs::write(folder.join("capture.json"), serde_json::to_vec_pretty(&recording).map_err(|error| error.to_string())?).map_err(|error| error.to_string())?;
    store::append(&app, recording)?;
    crate::capture_sync::nudge_now();
    let _ = app.emit("recordings:updated", ());
    // The HUD flashes a preview to copy or open; the clipboard is left as it was.
    hud::set_state(&app, hud::HudState { phase: hud::Phase::Done, session_id: Some(id.clone()), mode: Some("image".into()), started_at_ms: None, message: None, notice: None });
    // With the control closed there is no preview to flash: show it in the panel.
    if hud::hidden_by_user(&app) {
        crate::commands::show_launcher(app.clone());
    }
    Ok(id)
}

/// Take screenshot shortcut: same as the command, off the shortcut thread,
/// with a notice when it can't.
pub fn take_screenshot_from_shortcut(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = capture_screenshot(app.clone()).await {
            crate::commands::show_notice(app, "Eavesy couldn't take a screenshot".into(), error);
        }
    });
}

/// Takes a screenshot into the meeting being recorded. Returns the meeting's id.
/// The control and the panel stay as they are: capture never interrupts.
async fn attach_to_meeting(app: &AppHandle, recording: &crate::meeting_attachments::Recording) -> Result<String, String> {
    let taken_at = chrono::Utc::now().timestamp_millis();
    // Written under a hidden name, so sync never sends half a file. A meeting
    // that stops meanwhile still gets it: sync sends pictures while the
    // transcript is written.
    let partial = crate::meeting_attachments::partial_screenshot(&recording.folder, "png")?;
    if let Err(error) = take_screenshot(app, &partial).await {
        let _ = std::fs::remove_file(&partial);
        return Err(error);
    }
    crate::meeting_attachments::commit_screenshot(&partial, &recording.folder, recording.offset_of(taken_at), "png")?;
    let _ = app.emit("meeting:attachment", serde_json::json!({ "sessionId": recording.session_id, "kind": "screenshot" }));
    crate::telemetry::track("meeting_screenshot", serde_json::json!({ "from": "button" }));
    Ok(recording.session_id.clone())
}

async fn take_screenshot(app: &AppHandle, path: &std::path::Path) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    let _yielded = crate::panel::yield_for_system_prompt(app);
    let output = tokio::time::timeout(std::time::Duration::from_secs(20), tokio::process::Command::new(audio::capture_bin(app)?)
        .arg("--screenshot").arg(path).kill_on_drop(true).output()).await
        .map_err(|_| crate::wording::per_os("Screenshot timed out. Check Screen Recording access.", "Your desktop didn’t send the screenshot in time. Try again.").to_string())?
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(format!("Could not capture screenshot: {}", engine_error(&String::from_utf8_lossy(&output.stdout))));
    }
    if std::fs::metadata(path).map_err(|error| error.to_string())?.len() == 0 { return Err("Screenshot is empty.".into()); }
    Ok(())
}

fn engine_error(stdout: &str) -> String {
    stdout
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line.trim()).ok())
        .find(|value| value.get("event").and_then(|e| e.as_str()) == Some("error"))
        .and_then(|value| value.get("message").and_then(|m| m.as_str()).map(str::to_string))
        .unwrap_or_else(|| {
            let raw = stdout.trim();
            if raw.is_empty() { "the capture engine stopped unexpectedly (check Screen Recording access)".to_string() } else { raw.to_string() }
        })
}

#[tauri::command]
pub async fn paste_clip(app: AppHandle) -> Result<String, String> {
    let clipboard = app.clipboard();
    let image = clipboard.read_image().ok().filter(|image| image.width() > 0 && image.height() > 0);
    let text = if image.is_none() {
        let text = clipboard.read_text().map_err(|_| "The clipboard is empty.".to_string())?;
        if text.trim().is_empty() { return Err("The clipboard is empty.".into()); }
        Some(text)
    } else { None };

    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now();
    let title = if image.is_some() { "Pasted image" } else { "Note" };
    let folder = fs_writer::allocate_recording_folder(&fs_writer::recordings_root(&app)?, title, now)?;
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    if let Some(image) = &image {
        let png = encode_png(image.rgba(), image.width(), image.height())?;
        std::fs::write(folder.join("image.png"), png).map_err(|error| error.to_string())?;
    }
    if let Some(text) = &text {
        std::fs::write(folder.join("note.md"), text).map_err(|error| error.to_string())?;
    }
    let recording = store::StoredRecording {
        id: id.clone(),
        title: title.into(),
        started_at_ms: now.timestamp_millis(),
        duration_sec: 0,
        source: if image.is_some() { "image" } else { "note" }.into(),
        status: "complete".into(),
        summary: None,
        transcript: text,
        notes: None,
        has_audio: false,
        has_video: false,
        folder_path: Some(folder.to_string_lossy().into_owned()),
    };
    std::fs::write(folder.join("capture.json"), serde_json::to_vec_pretty(&recording).map_err(|error| error.to_string())?).map_err(|error| error.to_string())?;
    store::append(&app, recording)?;
    crate::capture_sync::nudge_now();
    let _ = app.emit("recordings:updated", ());
    Ok(id)
}

pub(crate) fn encode_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().map_err(|error| error.to_string())?;
    writer.write_image_data(rgba).map_err(|error| error.to_string())?;
    writer.finish().map_err(|error| error.to_string())?;
    Ok(out)
}

pub(crate) fn media_path(app: &AppHandle, id: &str) -> Result<(PathBuf, bool), String> {
    let recording = store::get(app, id)?.ok_or("Capture not found.")?;
    let image = matches!(recording.source.as_str(), "screenshot" | "image");
    if !image && !recording.has_video && !recording.has_audio { return Err("This capture has no saved media.".into()); }
    let path = if let Some(folder) = recording.folder_path {
        let folder = PathBuf::from(folder);
        let known = folder.join(if recording.source == "image" { "image.png" } else if image { "screenshot.png" } else if recording.has_video { "screen.mp4" } else { "audio.m4a" });
        // Imported files keep their own format (image.jpg, audio.mp3, video.mov…).
        if known.is_file() { known } else { imported_media(&folder).unwrap_or(known) }
    } else {
        uuid::Uuid::parse_str(id).map_err(|_| "Invalid capture ID.")?;
        app.path().app_data_dir().map_err(|error| error.to_string())?.join("captures").join(format!("{id}.mp4"))
    };
    let path = path.canonicalize().map_err(|_| "Saved capture file is unavailable.")?;
    if !path.is_file() { return Err("Saved capture is not a file.".into()); }
    Ok((path, image))
}

/// The file an import stored under its own extension (`image.jpg`, `audio.mp3`…).
fn imported_media(folder: &std::path::Path) -> Option<PathBuf> {
    let mut entries: Vec<PathBuf> = std::fs::read_dir(folder).ok()?.filter_map(|entry| entry.ok().map(|entry| entry.path())).collect();
    entries.sort();
    entries.into_iter().find(|path| {
        let stem = path.file_stem().and_then(|stem| stem.to_str());
        matches!(stem, Some("image" | "screenshot" | "audio" | "video")) && path.is_file() && crate::imports::is_media(path)
    })
}

/// Enough for a grid tile on a 2x display.
const THUMBNAIL_SIDE: u32 = 480;

/// The small copy kept next to the picture at `source`, unless the picture is newer.
fn kept_thumbnail(source: &std::path::Path) -> Option<PathBuf> {
    let small = source.with_file_name("thumbnail.png");
    let changed = |path: &std::path::Path| std::fs::metadata(path).and_then(|file| file.modified()).ok();
    (changed(&small)? >= changed(source)?).then_some(small)
}

/// Makes a small copy of the picture at `source`, next to it so that it goes
/// when the capture is deleted. The picture itself when it is small already.
fn make_thumbnail(source: &std::path::Path) -> Result<PathBuf, String> {
    use image::{DynamicImage, ImageDecoder, ImageReader};
    let open = || ImageReader::open(source).and_then(|file| file.with_guessed_format()).map_err(|error| error.to_string());
    // Only the header is read for this, so a small picture, or a format it
    // doesn't know, costs next to nothing each time.
    let (width, height) = open()?.into_dimensions().map_err(|error| error.to_string())?;
    if width.max(height) <= THUMBNAIL_SIDE {
        return Ok(source.to_path_buf());
    }
    let mut decoder = open()?.into_decoder().map_err(|error| error.to_string())?;
    // Phones store a turned photo as it came and say which way is up; the copy doesn't say.
    let orientation = decoder.orientation().map_err(|error| error.to_string())?;
    let mut picture = DynamicImage::from_decoder(decoder).map_err(|error| error.to_string())?.thumbnail(THUMBNAIL_SIDE, THUMBNAIL_SIDE);
    picture.apply_orientation(orientation);
    let mut bytes = std::io::Cursor::new(Vec::new());
    picture.write_to(&mut bytes, image::ImageFormat::Png).map_err(|error| error.to_string())?;
    // Renamed into place, so a half-written one is never shown. Two lists can
    // ask for the same picture at once, so each writes a file of its own.
    let small = source.with_file_name("thumbnail.png");
    let unfinished = source.with_file_name(format!("thumbnail-{}.part", uuid::Uuid::new_v4()));
    std::fs::write(&unfinished, bytes.into_inner()).and_then(|()| std::fs::rename(&unfinished, &small)).map_err(|error| {
        let _ = std::fs::remove_file(&unfinished);
        tracing::warn!("could not keep a thumbnail, so lists load the full picture: {error}");
        error.to_string()
    })?;
    Ok(small)
}

/// A screenshot for a list or grid: small, so a page of them stays light.
#[tauri::command]
pub async fn capture_thumbnail(app: AppHandle, id: String) -> Result<String, String> {
    // A full-size picture takes tens of MB while it is shrunk.
    static TURNS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let blocking = |error: tauri::Error| error.to_string();
    let handle = app.clone();
    let (path, kept) = tauri::async_runtime::spawn_blocking(move || {
        let (path, image) = media_path(&handle, &id)?;
        if !image {
            return Err("Only pictures have a thumbnail.".to_string());
        }
        let kept = kept_thumbnail(&path);
        Ok((path, kept))
    })
    .await
    .map_err(blocking)??;
    let shown = match kept {
        Some(small) => small,
        None => {
            let _turn = TURNS.acquire().await.map_err(|error| error.to_string())?;
            tauri::async_runtime::spawn_blocking(move || {
                // Another list may have asked for the same one meanwhile.
                kept_thumbnail(&path).map(Ok).unwrap_or_else(|| make_thumbnail(&path)).unwrap_or_else(|error| {
                    // HEIC, say: the web view shows the picture itself.
                    tracing::info!("no thumbnail for a picture: {error}");
                    path
                })
            })
            .await
            .map_err(blocking)?
        }
    };
    app.asset_protocol_scope().allow_file(&shown).map_err(|error| error.to_string())?;
    Ok(shown.to_string_lossy().into_owned())
}

#[tauri::command(async)]
pub fn capture_media(app: AppHandle, id: String) -> Result<String, String> {
    let (path, _) = media_path(&app, &id)?;
    app.asset_protocol_scope().allow_file(&path).map_err(|error| error.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn copy_capture_media(app: AppHandle, id: String) -> Result<(), String> {
    if store::get(&app, &id)?.is_some_and(|r| r.has_video && r.source == "screen") {
        // Waits for a recording that is still being prepared, off the async runtime.
        let context = app.clone();
        let text = tauri::async_runtime::spawn_blocking(move || crate::walkthrough::recording_context(context, id)).await.map_err(|error| error.to_string())??;
        return crate::commands::copy_to_clipboard(&app, &text);
    }
    let (path, image) = media_path(&app, &id)?;
    let png = path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| ext.eq_ignore_ascii_case("png"));
    if image && png {
        if std::fs::metadata(&path).map_err(|error| error.to_string())?.len() > 32 * 1024 * 1024 { return Err("Screenshot is too large to copy.".into()); }
        let bytes = std::fs::read(path).map_err(|error| error.to_string())?;
        let image = tauri::image::Image::from_bytes(&bytes).map_err(|error| error.to_string())?;
        crate::commands::cancel_clipboard_restore();
        return app.clipboard().write_image(&image).map_err(|error| error.to_string());
    }
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || { let _ = sender.send(copy_file(&path)); }).map_err(|error| error.to_string())?;
    receiver.await.map_err(|error| error.to_string())?
}

#[cfg(target_os = "macos")]
pub(crate) fn copy_file(path: &std::path::Path) -> Result<(), String> {
    use tauri_nspanel::{cocoa::{base::{id, nil, BOOL, YES}, foundation::NSString}, objc::{class, msg_send, sel, sel_impl}};
    unsafe {
        let string = NSString::alloc(nil).init_str(&path.to_string_lossy());
        let url: id = msg_send![class!(NSURL), fileURLWithPath: string];
        let objects: id = msg_send![class!(NSArray), arrayWithObject: url];
        let clipboard: id = msg_send![class!(NSPasteboard), generalPasteboard];
        let _: isize = msg_send![clipboard, clearContents];
        let written: BOOL = msg_send![clipboard, writeObjects: objects];
        let _: () = msg_send![string, release];
        if written == YES { Ok(()) } else { Err("Could not copy the file.".into()) }
    }
}
#[cfg(target_os = "linux")]
pub(crate) fn copy_file(path: &std::path::Path) -> Result<(), String> {
    crate::linux::clipboard::put(&crate::linux::clipboard::Contents::Files(vec![path.to_path_buf()]))
}
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn copy_file(_path: &std::path::Path) -> Result<(), String> { Err("File copying is available on Mac.".into()) }

#[cfg(test)]
mod tests {
    #[test]
    fn engine_errors_show_the_message_not_json() {
        assert_eq!(super::engine_error("{\"event\":\"error\",\"message\":\"Screenshot failed: denied\"}\n"), "Screenshot failed: denied");
        assert_eq!(super::engine_error("plain text"), "plain text");
        assert!(super::engine_error("").contains("Screen Recording"));
    }

    #[test]
    fn a_thumbnail_is_small_kept_and_made_again_for_a_newer_picture() {
        let folder = std::env::temp_dir().join(format!("eavesy-thumbnail-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&folder).unwrap();
        let source = folder.join("screenshot.png");
        let save = |width: u32, height: u32| std::fs::write(&source, super::encode_png(&vec![200; (width * height * 4) as usize], width, height).unwrap()).unwrap();
        let age = |seconds: u64| std::fs::File::options().write(true).open(&source).unwrap().set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(seconds)).unwrap();
        save(1600, 800);
        age(60);
        assert_eq!(super::kept_thumbnail(&source), None);
        let small = super::make_thumbnail(&source).unwrap();
        assert_eq!(image::image_dimensions(&small).unwrap(), (480, 240));
        assert_eq!(super::kept_thumbnail(&source), Some(small.clone()));
        std::thread::scope(|scope| {
            let both = [(); 2].map(|()| scope.spawn(|| super::make_thumbnail(&source)));
            for one in both {
                assert_eq!(one.join().unwrap().unwrap(), small);
            }
        });
        assert_eq!(image::image_dimensions(&small).unwrap(), (480, 240));
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 2);
        std::fs::File::options().write(true).open(&small).unwrap().set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(120)).unwrap();
        assert_eq!(super::kept_thumbnail(&source), None);
        save(40, 30);
        assert_eq!(super::make_thumbnail(&source).unwrap(), source);
        std::fs::write(&source, b"not a picture").unwrap();
        assert!(super::make_thumbnail(&source).is_err());
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn a_turned_photo_has_an_upright_thumbnail() {
        let folder = std::env::temp_dir().join(format!("eavesy-turned-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&folder).unwrap();
        let source = folder.join("image.jpg");
        let mut jpeg = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(1600, 800).write_to(&mut jpeg, image::ImageFormat::Jpeg).unwrap();
        // An Exif block with one entry, orientation 6: turn a quarter clockwise.
        let exif = b"Exif\0\0MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0";
        let mut turned = jpeg.get_ref()[..2].to_vec();
        turned.extend([0xff, 0xe1]);
        turned.extend((exif.len() as u16 + 2).to_be_bytes());
        turned.extend(exif);
        turned.extend(&jpeg.get_ref()[2..]);
        std::fs::write(&source, turned).unwrap();
        assert_eq!(image::image_dimensions(super::make_thumbnail(&source).unwrap()).unwrap(), (240, 480));
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn pasted_pixels_encode_as_a_png() {
        let png = super::encode_png(&[255, 0, 0, 255, 0, 0, 255, 255], 2, 1).unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
    }
}
