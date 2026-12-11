//! Pressing keys in the app in front. X11 lets any program do that; on
//! Wayland the desktop asks the user once, and remembers.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use ashpd::desktop::remote_desktop::{DeviceType, KeyState, RemoteDesktop, SelectDevicesOptions, StartOptions};
use ashpd::desktop::{PersistMode, Session};

/// Linux key numbers (`input-event-codes.h`), the same on every layout.
const SHIFT: i32 = 42;
const CTRL: i32 = 29;
const INSERT: i32 = 110;
const ENTER: i32 = 28;

/// Long enough for someone to read the question and answer it.
const ANSWER: Duration = Duration::from_secs(120);
const PRESS: Duration = Duration::from_secs(5);
/// The top bar shows an orange badge while the session is open. Opening it
/// again asks nothing, so it needn't stay.
const IDLE: Duration = Duration::from_secs(20);

enum Ask {
    Allow(Sender<Result<(), String>>),
    Press(&'static [i32], Sender<Result<(), String>>),
}

static ALLOWED: AtomicBool = AtomicBool::new(false);
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

pub fn install(app: &tauri::AppHandle) {
    let _ = APP.set(app.clone());
}

fn token_file() -> Option<std::path::PathBuf> {
    super::state_file("paste-permission")
}

/// Written so that only this user can read it: it lets keys be pressed
/// without asking.
fn save_private(file: &std::path::Path, text: &str) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut open = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(file)?;
    open.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    open.write_all(text.as_bytes())
}

/// Whether Eavesy may press keys without asking anything now.
pub fn allowed() -> bool {
    !super::wayland() || ALLOWED.load(Ordering::SeqCst) || token_file().is_some_and(|file| file.exists())
}

/// Asks to be allowed, which on Wayland shows the desktop's question. Waits
/// for the answer: never on the main thread.
pub fn ask() -> Result<(), String> {
    if !super::wayland() {
        return Ok(());
    }
    // Eavesy floats above other windows, the question's among them.
    let _aside = APP.get().map(crate::panel::yield_for_system_prompt);
    send(Ask::Allow, ANSWER)
}

/// Shift+Insert: unlike Ctrl+V it pastes in terminals as well.
pub fn paste() -> Result<(), String> {
    press(&[SHIFT, INSERT])
}

pub fn enter(with_ctrl: bool) -> Result<(), String> {
    press(if with_ctrl { &[CTRL, ENTER] } else { &[ENTER] })
}

fn press(keys: &'static [i32]) -> Result<(), String> {
    if !super::wayland() {
        return press_x11(keys);
    }
    if !allowed() {
        ask_once();
        return Err("Eavesy isn't allowed to paste for you yet".into());
    }
    send(|reply| Ask::Press(keys, reply), PRESS)
}

/// The first time something wants pasting, the desktop asks. The words are on
/// the clipboard meanwhile, so nothing waits for the answer. After a no it is
/// only asked again from Settings.
fn ask_once() {
    let Some(asked) = super::state_file("paste-asked") else { return };
    if asked.exists() || std::fs::write(&asked, "").is_err() {
        return;
    }
    std::thread::spawn(|| {
        if let Err(error) = ask() {
            tracing::info!("pasting not allowed: {error}");
        }
    });
}

fn press_x11(keys: &[i32]) -> Result<(), String> {
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{KEY_PRESS_EVENT, KEY_RELEASE_EVENT};
    use x11rb::protocol::xtest::ConnectionExt;
    let send = || -> Result<(), Box<dyn std::error::Error>> {
        let (conn, _) = x11rb::connect(None)?;
        // X11 numbers keys eight higher than the kernel does.
        for key in keys {
            conn.xtest_fake_input(KEY_PRESS_EVENT, (key + 8) as u8, 0, x11rb::NONE, 0, 0, 0)?.check()?;
        }
        for key in keys.iter().rev() {
            conn.xtest_fake_input(KEY_RELEASE_EVENT, (key + 8) as u8, 0, x11rb::NONE, 0, 0, 0)?.check()?;
        }
        conn.flush()?;
        Ok(())
    };
    send().map_err(|error| format!("could not press the keys: {error}"))
}

/// One thread keeps the session: opening it takes a moment, and the desktop
/// shows that something can press keys for as long as it is open.
fn send(ask: impl FnOnce(Sender<Result<(), String>>) -> Ask, wait: Duration) -> Result<(), String> {
    static WORKER: Mutex<Option<tokio::sync::mpsc::UnboundedSender<Ask>>> = Mutex::new(None);
    let (reply, answer) = channel();
    {
        let mut worker = WORKER.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if worker.as_ref().is_none_or(|worker| worker.is_closed()) {
            let (sender, receiver) = tokio::sync::mpsc::unbounded_channel();
            std::thread::Builder::new().name("eavesy-paste".into()).spawn(move || run(receiver)).map_err(|error| error.to_string())?;
            *worker = Some(sender);
        }
        worker.as_ref().ok_or("not running")?.send(ask(reply)).map_err(|error| error.to_string())?;
    }
    answer.recv_timeout(wait).map_err(|_| "the desktop did not answer".to_string())?
}

type Open = (RemoteDesktop, Session<RemoteDesktop>);

fn run(mut asks: tokio::sync::mpsc::UnboundedReceiver<Ask>) {
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return };
    runtime.block_on(async move {
        let mut open: Option<Open> = None;
        loop {
            let ask = match (&open, tokio::time::timeout(IDLE, asks.recv()).await) {
                (_, Ok(Some(ask))) => ask,
                (_, Ok(None)) => return,
                (None, Err(_)) => continue,
                (Some((_, session)), Err(_)) => {
                    let _ = session.close().await;
                    open = None;
                    continue;
                }
            };
            let (keys, reply): (&[i32], _) = match ask {
                Ask::Allow(reply) => (&[], reply),
                Ask::Press(keys, reply) => (keys, reply),
            };
            let _ = reply.send(answer(&mut open, keys).await);
        }
    });
}

async fn answer(open: &mut Option<Open>, keys: &[i32]) -> Result<(), String> {
    if let Some((desktop, session)) = open.as_ref() {
        if tap(desktop, session, keys).await.is_ok() {
            return Ok(());
        }
        // The user stopped it from the top bar, or the desktop restarted.
        *open = None;
    }
    let (desktop, session) = start().await?;
    let pressed = tap(&desktop, &session, keys).await.map_err(|error| error.to_string());
    *open = Some((desktop, session));
    pressed
}

async fn tap(desktop: &RemoteDesktop, session: &Session<RemoteDesktop>, keys: &[i32]) -> ashpd::Result<()> {
    for key in keys {
        desktop.notify_keyboard_keycode(session, *key, KeyState::Pressed, Default::default()).await?;
    }
    for key in keys.iter().rev() {
        desktop.notify_keyboard_keycode(session, *key, KeyState::Released, Default::default()).await?;
    }
    Ok(())
}

async fn start() -> Result<Open, String> {
    super::introduce().await;
    let file = token_file();
    let token = file.as_ref().and_then(|file| std::fs::read_to_string(file).ok());
    let opened = async {
        let desktop = RemoteDesktop::new().await?;
        let session = desktop.create_session(Default::default()).await?;
        let devices = SelectDevicesOptions::default()
            .set_devices(DeviceType::KEYBOARD)
            .set_persist_mode(PersistMode::ExplicitlyRevoked)
            .set_restore_token(token.as_deref());
        desktop.select_devices(&session, devices).await?.response()?;
        let chosen = desktop.start(&session, None, StartOptions::default()).await?.response()?;
        Ok::<_, ashpd::Error>((desktop, session, chosen.restore_token().map(str::to_string)))
    };
    match opened.await {
        Ok((desktop, session, token)) => {
            ALLOWED.store(true, Ordering::SeqCst);
            // Each token works once: keep the new one.
            if let (Some(file), Some(token)) = (file, token) {
                let _ = save_private(&file, &token);
            }
            Ok((desktop, session))
        }
        Err(error) => {
            ALLOWED.store(false, Ordering::SeqCst);
            if let Some(file) = file {
                let _ = std::fs::remove_file(file);
            }
            Err(format!("the desktop didn't allow it: {error}"))
        }
    }
}
