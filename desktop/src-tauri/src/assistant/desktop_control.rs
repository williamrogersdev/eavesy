//! Only reachable from the native menu. The child accepts no command
//! from IPC. It owns the review UI and exits when our stdin pipe closes.
use std::io::{BufRead, BufReader, Write};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::Mutex;
use tauri::AppHandle;

static PANEL: Mutex<Option<ChildStdin>> = Mutex::new(None);

pub fn show(app: &AppHandle) {
    if crate::panel::is_visible(app) {
        let _ = crate::panel::hide(app);
    }
    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(error) = open(&app) {
            use tauri_plugin_dialog::DialogExt;
            app.dialog().message(error).title("Eavesy Do").show(|_| {});
        }
    });
}

fn open(app: &AppHandle) -> Result<(), String> {
    let mut panel = PANEL.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(pipe) = panel.as_mut() {
        if pipe.write_all(b"show\n").is_ok() {
            return Ok(());
        }
    }
    let mut child = Command::new(crate::audio::capture_bin(app)?)
        .arg("--do")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| error.to_string())?;
    *panel = child.stdin.take();
    std::thread::spawn(move || {
        if let Some(events) = child.stdout.take() {
            for event in BufReader::new(events).lines().map_while(Result::ok) {
                // No app names, button contents or spoken instructions in Activity.
                if event == "typed" {
                    super::log("You", "desktop.type", "Entered text in Eavesy Do", "accepted", None);
                } else if event == "pressed" {
                    super::log("You", "desktop.press", "Pressed a button in Eavesy Do", "accepted", None);
                }
            }
        }
        let _ = child.wait();
    });
    Ok(())
}
