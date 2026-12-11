//! The desktop portal: the one way to see the screen on Wayland. The desktop
//! asks the user what to share; nothing here can look without that.

use std::os::fd::OwnedFd;
use std::path::Path;
use std::time::{Duration, SystemTime};

use anyhow::{anyhow, bail, Context, Result};
use ashpd::desktop::screencast::{CursorMode, Screencast, SelectSourcesOptions, SourceType, StartCastOptions};
use ashpd::desktop::screenshot::Screenshot;
use ashpd::desktop::{PersistMode, ResponseError};
use ashpd::{AppID, Error};

/// Matches the desktop entry the app installs, which is how the portal knows
/// whose permission it is remembering.
const APP_ID: &str = "com.eavesy.desktop";

pub fn runtime() -> Result<tokio::runtime::Runtime> {
    Ok(tokio::runtime::Builder::new_current_thread().enable_all().build()?)
}

async fn introduce() {
    let Ok(id) = AppID::try_from(APP_ID) else { return };
    // Older portals have no registry; they work it out, or ask every time.
    if let Err(error) = ashpd::register_host_app(id).await {
        eprintln!("portal: not registered: {error}");
    }
}

fn explain(error: Error, what: &str) -> anyhow::Error {
    match error {
        Error::Response(ResponseError::Cancelled) => anyhow!("{what} was cancelled."),
        Error::PortalNotFound(_) => anyhow!("This desktop has no portal for {}. Install xdg-desktop-portal and the one for your desktop.", what.to_lowercase()),
        other => anyhow!("{what} failed: {other}"),
    }
}

/// A picture of the whole screen, as a PNG at `out`.
pub fn screenshot(out: &Path) -> Result<()> {
    let asked = SystemTime::now();
    let file = runtime()?.block_on(async {
        introduce().await;
        let take = |interactive: bool| async move { Screenshot::request().interactive(interactive).modal(false).send().await?.response() };
        let taken = match take(false).await {
            // Refused without asking: let the desktop's own screenshot tool ask.
            Err(Error::Response(ResponseError::Other)) => take(true).await,
            taken => taken,
        }
        .map_err(|error| explain(error, "Screenshot"))?;
        file_path(taken.uri().as_str())
    })?;
    // The portal made this file for this one request, and leaves it in Pictures.
    // The capture folder is where it belongs.
    std::fs::copy(&file, out).with_context(|| format!("could not read {}", file.display()))?;
    if made_since(&file, asked) {
        let _ = std::fs::remove_file(&file);
    }
    Ok(())
}

/// Whether a file is this request's own: never remove a picture that was there before it.
fn made_since(file: &Path, asked: SystemTime) -> bool {
    // Some file systems keep times to the second.
    std::fs::metadata(file).and_then(|file| file.modified()).is_ok_and(|made| made + Duration::from_secs(1) >= asked)
}

/// Written so that only this user can read it: it lets the screen be recorded
/// without asking. A keyring wouldn't guard it better, since a program running
/// as this user can read that too, and the desktop's settings can take it back.
fn save_private(file: &Path, text: &str) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut open = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(file)?;
    open.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    open.write_all(text.as_bytes())
}

fn file_path(uri: &str) -> Result<std::path::PathBuf> {
    let Some(encoded) = uri.strip_prefix("file://") else { bail!("The screenshot is not a local file.") };
    let mut bytes = Vec::with_capacity(encoded.len());
    let mut rest = encoded.bytes();
    while let Some(byte) = rest.next() {
        let hex = |b: Option<u8>| b.and_then(|b| (b as char).to_digit(16));
        bytes.push(match byte {
            b'%' => match (hex(rest.next()), hex(rest.next())) {
                (Some(high), Some(low)) => (high * 16 + low) as u8,
                _ => bail!("The screenshot's address is malformed."),
            },
            byte => byte,
        });
    }
    Ok(String::from_utf8(bytes)?.into())
}

/// A screen the user agreed to share. Sharing ends when this is dropped.
pub struct Shared {
    pub remote: OwnedFd,
    pub node: u32,
    /// Where the shared monitor sits on the desktop, when the desktop says.
    pub position: (i32, i32),
    pub size: Option<(i32, i32)>,
    _alive: Box<dyn std::any::Any>,
}

/// Asks which screen or window to record. With `remember`, an earlier answer
/// kept in that file is used without asking again. Stops asking once
/// `cancelled`: the desktop's dialog can stay open for as long as the user
/// likes, and the app that wanted it may be gone.
pub fn share_screen(remember: Option<&Path>, cancelled: impl Fn() -> bool) -> Result<Shared> {
    let runtime = runtime()?;
    let what = "Screen recording";
    let asking = async {
        introduce().await;
        let cast = Screencast::new().await.map_err(|error| explain(error, what))?;
        let session = cast.create_session(Default::default()).await.map_err(|error| explain(error, what))?;
        let token = remember.and_then(|file| std::fs::read_to_string(file).ok());
        let options = SelectSourcesOptions::default()
            .set_cursor_mode(CursorMode::EMBEDDED)
            .set_sources(SourceType::MONITOR | SourceType::WINDOW)
            .set_multiple(false)
            .set_persist_mode(if remember.is_some() { PersistMode::ExplicitlyRevoked } else { PersistMode::DoNot })
            .set_restore_token(token.as_deref().map(str::trim).filter(|token| !token.is_empty()));
        cast.select_sources(&session, options).await.map_err(|error| explain(error, what))?;
        let streams = cast
            .start(&session, None, StartCastOptions::default())
            .await
            .and_then(|request| request.response())
            .map_err(|error| explain(error, what))?;
        let stream = streams.streams().first().ok_or_else(|| anyhow!("No screen was shared."))?;
        if let Some(file) = remember {
            // Only a whole screen is worth remembering: a window won't be there next time.
            match streams.restore_token().filter(|_| stream.source_type() == Some(SourceType::MONITOR)) {
                Some(token) => drop(save_private(file, token)),
                None => drop(std::fs::remove_file(file)),
            }
        }
        let remote = cast.open_pipe_wire_remote(&session, Default::default()).await.map_err(|error| explain(error, what))?;
        anyhow::Ok((remote, stream.pipe_wire_node_id(), stream.position().unwrap_or_default(), stream.size(), (cast, session)))
    };
    let (remote, node, position, size, session) = runtime.block_on(async {
        let mut asking = std::pin::pin!(asking);
        loop {
            if let Ok(answer) = tokio::time::timeout(Duration::from_millis(100), &mut asking).await {
                return answer;
            }
            if cancelled() {
                bail!("Screen recording was cancelled.");
            }
        }
    })?;
    Ok(Shared { remote, node, position, size, _alive: Box::new((session, runtime)) })
}

#[cfg(test)]
mod tests {
    use super::{file_path, made_since, save_private};
    use std::time::{Duration, SystemTime};

    #[test]
    fn a_picture_older_than_the_request_is_not_ours_to_remove() {
        let file = std::env::temp_dir().join(format!("eavesy-shot-{}", std::process::id()));
        let picture = std::fs::File::create(&file).unwrap();
        let now = SystemTime::now();
        picture.set_modified(now).unwrap();
        assert!(made_since(&file, now));
        picture.set_modified(now - Duration::from_secs(60)).unwrap();
        assert!(!made_since(&file, now));
        std::fs::remove_file(&file).unwrap();
        assert!(!made_since(&file, now));
    }

    #[test]
    fn a_kept_answer_is_readable_by_this_user_only() {
        use std::os::unix::fs::PermissionsExt;
        let file = std::env::temp_dir().join(format!("eavesy-token-{}", std::process::id()));
        std::fs::write(&file, "an older, longer one").unwrap();
        save_private(&file, "new").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "new");
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        std::fs::remove_file(file).unwrap();
    }

    #[test]
    fn a_portal_address_becomes_a_path() {
        assert_eq!(file_path("file:///home/d/Pictures/Screenshot%20From%202026.png").unwrap().to_str(), Some("/home/d/Pictures/Screenshot From 2026.png"));
        assert_eq!(file_path("file:///tmp/caf%C3%A9.png").unwrap().to_str(), Some("/tmp/café.png"));
        assert!(file_path("https://example.com/a.png").is_err());
        assert!(file_path("file:///tmp/a%2").is_err());
    }
}
