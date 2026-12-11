//! What Linux does its own way. Most of it is asked of the desktop through
//! xdg-desktop-portal, since on Wayland an app can't see other windows, take
//! keys or press them without the user agreeing.

pub mod apps;
pub mod clipboard;
pub mod desktop_entry;
pub mod keyring;
pub mod paste;
pub mod shortcuts;
pub mod windows;

use std::path::PathBuf;

pub const APP_ID: &str = "com.eavesy.desktop";

/// Whether the desktop is a Wayland one, where keys go through the portal.
pub fn wayland() -> bool {
    std::env::var_os("WAYLAND_DISPLAY").is_some_and(|name| !name.is_empty())
}

/// Before GTK starts. Wayland gives an app no say in where its windows go or
/// whether they stay on top, and the recording control needs both, so Eavesy
/// draws through XWayland wherever there is one.
pub fn choose_display() {
    let has_x11 = std::env::var_os("DISPLAY").is_some_and(|name| !name.is_empty());
    if has_x11 && std::env::var_os("GDK_BACKEND").is_none() {
        // No other thread exists yet to be reading the environment.
        std::env::set_var("GDK_BACKEND", "x11");
    }
}

/// Where permissions the desktop granted are remembered.
pub fn state_file(name: &str) -> Option<PathBuf> {
    let dir = dirs::data_dir()?.join(APP_ID).join("linux");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir.join(name))
}

/// A portal knows an app by the desktop entry it names itself after. Asked
/// once per connection; portals too old to be told still work.
pub async fn introduce() {
    static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
    ONCE.get_or_init(|| async {
        let Ok(id) = ashpd::AppID::try_from(APP_ID) else { return };
        if let Err(error) = ashpd::register_host_app(id).await {
            tracing::info!("the portal didn't take Eavesy's name: {error}");
        }
    })
    .await;
}

/// Opens a file, folder or link with the app the user chose for it.
pub fn open(target: &str) -> Result<(), String> {
    use std::process::{Command, Stdio};
    let mut command = Command::new("xdg-open");
    outside_the_bundle(&mut command);
    let status = command.arg(target).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
    match status {
        Ok(status) if status.success() => Ok(()),
        Ok(_) => Err("No app is set to open that.".into()),
        Err(error) => Err(format!("Could not run xdg-open: {error}")),
    }
}

/// Shows a file in the file manager, selected where it can be.
pub fn reveal(path: &std::path::Path) -> Result<(), String> {
    use gtk::gio;
    use gtk::prelude::FileExt;
    let uri = gio::File::for_path(path).uri();
    let shown = std::process::Command::new("gdbus")
        .args(["call", "--session", "--timeout", "3", "--dest", "org.freedesktop.FileManager1", "--object-path", "/org/freedesktop/FileManager1"])
        .args(["--method", "org.freedesktop.FileManager1.ShowItems", &format!("['{}']", uri.replace('\'', "%27")), ""])
        .output()
        .is_ok_and(|output| output.status.success());
    if shown {
        return Ok(());
    }
    let folder = if path.is_dir() { path } else { path.parent().unwrap_or(path) };
    open(&folder.to_string_lossy())
}

/// An AppImage runs with its own libraries on the search path; another
/// program started from it must not load those.
pub fn outside_the_bundle(command: &mut std::process::Command) {
    if std::env::var_os("APPIMAGE").is_none() {
        return;
    }
    for name in ["LD_LIBRARY_PATH", "GST_PLUGIN_SYSTEM_PATH", "GST_PLUGIN_SYSTEM_PATH_1_0", "GST_PLUGIN_PATH", "GTK_PATH", "GTK_DATA_PREFIX", "GTK_EXE_PREFIX", "GTK_IM_MODULE_FILE", "GDK_PIXBUF_MODULE_FILE", "GSETTINGS_SCHEMA_DIR", "GIO_EXTRA_MODULES", "PYTHONHOME", "PYTHONPATH", "PERLLIB", "QT_PLUGIN_PATH", "GDK_BACKEND"] {
        command.env_remove(name);
    }
}

/// Opens the user's terminal in `folder`, running `script` there if given.
pub fn terminal(folder: &str, script: Option<&std::path::Path>) -> Result<(), String> {
    // The first is Debian's and Ubuntu's pointer to the one the user chose.
    for name in ["xdg-terminal-exec", "x-terminal-emulator", "ghostty", "ptyxis", "kgx", "gnome-terminal", "konsole", "xterm"] {
        let mut command = std::process::Command::new(name);
        outside_the_bundle(&mut command);
        command.current_dir(folder).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        if let Some(script) = script {
            match name {
                "gnome-terminal" => command.arg("--").arg("sh").arg(script),
                "xdg-terminal-exec" => command.arg("sh").arg(script),
                _ => command.arg("-e").arg("sh").arg(script),
            };
        }
        if let Ok(mut child) = command.spawn() {
            std::thread::spawn(move || child.wait());
            return Ok(());
        }
    }
    Err("Eavesy couldn't find a terminal to open.".into())
}

pub fn move_to_trash(path: &std::path::Path) -> Result<(), String> {
    use gtk::gio;
    use gtk::prelude::FileExt;
    gio::File::for_path(path).trash(gio::Cancellable::NONE).map_err(|error| format!("Couldn't move it to the Trash: {error}"))
}

/// A short sound from the desktop's own set, quietly.
pub fn play(name: &str) {
    let file = format!("/usr/share/sounds/freedesktop/stereo/{name}.oga");
    if !std::path::Path::new(&file).exists() {
        return;
    }
    std::thread::spawn(move || {
        let mut command = std::process::Command::new("pw-play");
        outside_the_bundle(&mut command);
        let _ = command.args(["--volume", "0.35", &file]).stderr(std::process::Stdio::null()).status();
    });
}

/// Files under `root` whose names contain every word of `query`, nearest
/// folders first. Linux has no index every desktop shares, so this looks,
/// and stops after `within`.
pub fn find_files(root: &std::path::Path, query: &str, most: usize, within: std::time::Duration) -> Vec<String> {
    const SKIP: [&str; 8] = ["node_modules", "target", "__pycache__", "venv", "dist", "build", "snap", "Library"];
    let words: Vec<String> = query.to_lowercase().split_whitespace().map(str::to_string).collect();
    let started = std::time::Instant::now();
    let mut found = Vec::new();
    let mut folders = std::collections::VecDeque::from([root.to_path_buf()]);
    while let Some(folder) = folders.pop_front() {
        if words.is_empty() || found.len() >= most || started.elapsed() > within {
            break;
        }
        for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            // file_type() doesn't follow links, so a loop can't trap the walk.
            let Ok(kind) = entry.file_type() else { continue };
            if name.starts_with('.') || (kind.is_dir() && SKIP.contains(&name.as_str())) {
                continue;
            }
            if words.iter().all(|word| name.contains(word)) {
                found.push(entry.path().to_string_lossy().into_owned());
            }
            if kind.is_dir() {
                folders.push_back(entry.path());
            }
        }
    }
    found.truncate(most);
    found
}

#[cfg(test)]
mod tests {
    #[test]
    fn files_are_found_by_every_word_and_hidden_ones_are_left_out() {
        let root = std::env::temp_dir().join(format!("eavesy-find-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("work/node_modules")).unwrap();
        std::fs::create_dir_all(root.join(".cache")).unwrap();
        for file in ["work/Q3 board notes.md", "work/board.png", ".cache/board notes.md", "work/node_modules/board notes.js"] {
            std::fs::write(root.join(file), "x").unwrap();
        }
        let find = |query: &str| super::find_files(&root, query, 10, std::time::Duration::from_secs(5));
        assert_eq!(find("notes BOARD"), [root.join("work/Q3 board notes.md").to_string_lossy()]);
        assert_eq!(find("board").len(), 2);
        assert!(find("").is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }
}
