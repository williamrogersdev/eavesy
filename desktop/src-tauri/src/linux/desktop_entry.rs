//! The desktop entry. A package brings one; an AppImage is only a file, so
//! it writes its own. Portals also look an app up by it, under its id.

use std::path::{Path, PathBuf};

const ICON: &[u8] = include_bytes!("../../icons/128x128.png");

/// Writes `com.eavesy.desktop.desktop` for this copy of the app, when it is
/// missing or points somewhere else.
pub fn install() -> Result<(), String> {
    let data = dirs::data_dir().ok_or("no data folder")?;
    // An AppImage runs from a mount that is gone once it quits: name the file itself.
    let program = std::env::var_os("APPIMAGE").map(PathBuf::from).or_else(|| std::env::current_exe().ok()).ok_or("no program path")?;
    let icon = data.join("icons/hicolor/128x128/apps").join(format!("{}.png", super::APP_ID));
    write(&icon, ICON)?;
    write(&data.join("applications").join(format!("{}.desktop", super::APP_ID)), entry(&program, packaged(&program)).as_bytes())
}

/// A package's own entry is already in the app grid; a second one would show twice.
fn packaged(program: &Path) -> bool {
    program.starts_with("/usr")
}

fn entry(program: &Path, hidden: bool) -> String {
    // Quoted as the desktop entry spec asks, and % doubled so it isn't a field code.
    let mut quoted = String::from("\"");
    for c in program.to_string_lossy().chars() {
        if matches!(c, '"' | '`' | '$' | '\\') {
            quoted.push_str("\\\\");
        }
        quoted.push(c);
        if c == '%' {
            quoted.push('%');
        }
    }
    quoted.push('"');
    format!(
        "[Desktop Entry]\nType=Application\nName=Eavesy\nComment=Record, dictate and find what was said\nExec={quoted}\nIcon={}\nTerminal=false\nCategories=AudioVideo;Office;\nStartupWMClass=eavesy\n{}",
        super::APP_ID,
        if hidden { "NoDisplay=true\n" } else { "" }
    )
}

fn write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if std::fs::read(path).is_ok_and(|now| now == bytes) {
        return Ok(());
    }
    let dir = path.parent().ok_or("no folder")?;
    std::fs::create_dir_all(dir).and_then(|()| std::fs::write(path, bytes)).map_err(|error| format!("could not write {}: {error}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_entry_starts_this_copy_whatever_its_path() {
        let text = entry(Path::new("/home/d/My Apps/100%/Eavesy.AppImage"), false);
        assert!(text.contains("Exec=\"/home/d/My Apps/100%%/Eavesy.AppImage\"\n"));
        assert!(!text.contains("NoDisplay"));
        assert!(entry(Path::new("/usr/bin/eavesy"), packaged(Path::new("/usr/bin/eavesy"))).contains("NoDisplay=true"));
    }
}
