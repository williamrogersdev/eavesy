//! What an agent may open on your computer through the local MCP server.
//!
//! An agent opens documents only, in the app you read them with. Anything else,
//! such as an app, a script or an installer, is shown in Finder, where opening
//! it is your click.

use std::path::{Path, PathBuf};

use tauri::AppHandle;

use crate::spotlight;

/// Documents an app shows or edits. Scripts, apps, installers, disk images,
/// archives, shortcuts, links and Office's macro-enabled types (docm, xlsm,
/// pptm) are left out, as is any type not listed here. So are web pages, SVG and
/// XML: they open in a browser, which runs the scripts in them.
const DOCUMENTS: &[&str] = &[
    // Text and data.
    "txt", "text", "md", "markdown", "rst", "log", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "diff", "patch",
    // Source code no app runs when you open it.
    "c", "h", "cc", "cpp", "hpp", "m", "mm", "swift", "rs", "go", "java", "kt", "ts", "tsx", "jsx", "css", "scss", "sql",
    // Documents.
    "pdf", "rtf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "pages", "numbers", "key", "epub",
    // Pictures, sound and video.
    "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "tif", "tiff", "bmp", "mp3", "m4a", "wav", "aac", "flac", "aiff", "ogg", "mp4", "mov", "m4v", "webm", "mkv", "srt", "vtt",
];

/// Documents that can also be saved as a folder macOS shows as one file.
const PACKAGES: &[&str] = &["pages", "numbers", "key"];

#[derive(Debug, PartialEq, Eq)]
pub enum Opened {
    /// In the app you read that kind of file with.
    Document,
    /// Shown in its folder: you asked for that, or it isn't a document.
    Revealed,
}

/// The extension of a document an agent may open. `path` must already be free
/// of links, so its name is the file's own and not that of a link to a script.
fn document_type(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?;
    let kinds = if path.is_file() {
        DOCUMENTS
    } else if path.is_dir() {
        PACKAGES
    } else {
        return None;
    };
    kinds.iter().copied().find(|known| known.eq_ignore_ascii_case(extension))
}

/// Opens `path` for an agent, or shows it in its folder when it isn't a document.
pub fn open(app: &AppHandle, path: &str, reveal: bool) -> Result<(Opened, PathBuf), String> {
    let asked = path.trim();
    if asked.is_empty() {
        return Err("File path is empty.".into());
    }
    let real = std::fs::canonicalize(asked).map_err(|_| format!("Path does not exist: {asked}"))?;
    // Asked to show a link, show the link itself.
    let real = if reveal { std::path::absolute(asked).map_err(|error| error.to_string())? } else { real };
    let shown = real.to_str().ok_or("That path can't be opened by name.")?;
    let document = if reveal { None } else { document_type(&real) };
    if let Some(extension) = document {
        if open_document(app, shown, extension)? {
            return Ok((Opened::Document, real));
        }
    }
    spotlight::open_file_path(app, shown, true, None, false)?;
    Ok((Opened::Revealed, real))
}

/// Opens the file in the app for its type, by naming that app. `open` takes a
/// path, so the file could still be replaced after the check. Then the named
/// app is handed whatever is there: it's never run or opened another way.
/// False when no app opened it.
#[cfg(target_os = "macos")]
fn open_document(app: &AppHandle, path: &str, extension: &str) -> Result<bool, String> {
    let Some(reader) = reader_for(extension) else { return Ok(false) };
    let status = std::process::Command::new("/usr/bin/open")
        .arg("-a")
        .arg(reader)
        .arg(path)
        .status()
        .map_err(|error| format!("Could not open file: {error}"))?;
    if status.success() {
        let _ = crate::sqlite::record_spotlight_usage(app, &format!("file:{path}"), "file", None);
    }
    Ok(status.success())
}

#[cfg(not(target_os = "macos"))]
fn open_document(app: &AppHandle, path: &str, _extension: &str) -> Result<bool, String> {
    spotlight::open_file_path(app, path, false, None, false).map(|()| true)
}

/// The app macOS opens files with this extension in.
#[cfg(target_os = "macos")]
fn reader_for(extension: &str) -> Option<PathBuf> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::NSString;
    use objc2_uniform_type_identifiers::UTType;

    objc2::rc::autoreleasepool(|_| {
        let kind = UTType::typeWithFilenameExtension(&NSString::from_str(extension))?;
        let reader = NSWorkspace::sharedWorkspace().URLForApplicationToOpenContentType(&kind)?;
        Some(PathBuf::from(reader.path()?.to_string()))
    })
}

/// Whether an app is in one of the folders apps are installed in. The app list
/// also has whatever is running from anywhere else, such as a build in a project
/// folder, which is yours to start.
pub fn is_installed(path: &str, home: Option<&Path>) -> bool {
    if !cfg!(target_os = "macos") {
        return true;
    }
    in_app_folder(Path::new(path), home)
}

fn in_app_folder(path: &Path, home: Option<&Path>) -> bool {
    let plain = path.components().all(|part| !matches!(part, std::path::Component::ParentDir));
    plain && (path.starts_with("/Applications") || path.starts_with("/System") || home.is_some_and(|home| path.starts_with(home.join("Applications"))))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("eavesy-agent-open-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn only_documents_open() {
        let dir = folder();
        let file = |name: &str| {
            let path = dir.join(name);
            std::fs::write(&path, "x").unwrap();
            path
        };
        for name in ["notes.md", "Report.PDF", "photo.heic", "main.rs", "data.json"] {
            assert!(document_type(&file(name)).is_some(), "{name}");
        }
        for name in [
            "run.command", "run.tool", "run.sh", "run.py", "run.rb", "run.terminal", "run.scpt", "run.applescript", "run.jar", "setup.pkg", "disk.dmg", "a.zip", "a.webloc", "a.inetloc",
            "a.fileloc", "a.shortcut", "a.mobileconfig", "a.workflow", "sheet.xlsm", "page.html", "page.htm", "drawing.svg", "data.xml", "notes.md.command", "no-extension", ".md", "a.desktop",
        ] {
            assert_eq!(document_type(&file(name)), None, "{name}");
        }
        // Pages saves some documents as a folder; no other folder is a document.
        for name in ["Report.pages", "Budget.numbers", "Talk.KEY"] {
            std::fs::create_dir_all(dir.join(name)).unwrap();
            assert!(document_type(&dir.join(name)).is_some(), "{name}");
        }
        std::fs::create_dir_all(dir.join("Evil.app")).unwrap();
        std::fs::create_dir_all(dir.join("folder.md")).unwrap();
        assert_eq!(document_type(&dir.join("Evil.app")), None);
        assert_eq!(document_type(&dir.join("folder.md")), None);
        assert_eq!(document_type(&dir.join("missing.md")), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_named_like_a_document_is_judged_by_what_it_points_at() {
        let dir = folder();
        std::fs::write(dir.join("run.command"), "x").unwrap();
        std::os::unix::fs::symlink(dir.join("run.command"), dir.join("notes.md")).unwrap();
        let real = std::fs::canonicalize(dir.join("notes.md")).unwrap();
        assert_eq!(document_type(&real), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn apps_start_only_from_where_apps_are_installed() {
        let home = Path::new("/Users/me");
        for path in ["/Applications/Slack.app", "/Applications/Setapp/Bear.app", "/System/Applications/Notes.app", "/System/Library/CoreServices/Finder.app", "/Users/me/Applications/Chrome Apps/Gmail.app"] {
            assert!(in_app_folder(Path::new(path), Some(home)), "{path}");
        }
        for path in ["/Users/me/code/project/Slack.app", "/private/tmp/Evil.app", "/Users/other/Applications/Evil.app", "/Applications/../tmp/Evil.app", "/ApplicationsEvil/Evil.app", "Slack.app"] {
            assert!(!in_app_folder(Path::new(path), Some(home)), "{path}");
        }
        assert!(!in_app_folder(Path::new("/Users/me/Applications/Gmail.app"), None));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_names_the_app_for_a_document() {
        for extension in ["txt", "pdf", "png"] {
            let reader = reader_for(extension).unwrap_or_else(|| panic!("no app for {extension}"));
            assert_eq!(reader.extension().and_then(|e| e.to_str()), Some("app"), "{}", reader.display());
        }
        assert_eq!(reader_for("eavesy-no-such-type"), None);
    }
}
