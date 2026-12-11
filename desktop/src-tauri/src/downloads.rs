//! Recent files in this Mac's Downloads folder, for the clipboard / screenshots /
//! downloads panel (`clipboard.rs`, `clipboard.html`).
//!
//! Nothing is copied or indexed ahead of time: opening the panel reads the
//! folder directly, newest first by when each file landed there ("Date Added"
//! on macOS, falling back to modified time elsewhere), skipping dotfiles and
//! half-finished browser downloads. Every path handed back by the UI is checked
//! to stay inside the Downloads folder before anything reads, previews, copies
//! or drags it.

use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde::Serialize;

/// The most rows one listing returns; search reaches the rest.
const LIST_LIMIT: usize = 500;
/// Largest image we encode as an inline data URL preview (avoids granting
/// permanent asset-protocol scope to files in Downloads).
const IMAGE_PREVIEW_LIMIT: u64 = 8 * 1024 * 1024;
/// Most UTF-8 bytes read for a text/code file preview.
const TEXT_PREVIEW_LIMIT: usize = 32 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRow {
    pub path: String,
    pub name: String,
    pub kind: String,
    pub ext: String,
    pub bytes: u64,
    pub added_ms: i64,
    pub is_dir: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadsListing {
    pub items: Vec<DownloadRow>,
    pub total: usize,
    pub folder: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadDetail {
    pub path: String,
    pub name: String,
    pub kind: String,
    pub ext: String,
    pub bytes: u64,
    pub added_ms: i64,
    pub is_dir: bool,
    /// Previewable image encoded as a `data:` URL (no asset-protocol scope needed).
    pub image: Option<String>,
    /// UTF-8 snippet for small text/code files.
    pub text: Option<String>,
    pub truncated: bool,
}

pub fn downloads_dir() -> Option<PathBuf> {
    dirs::download_dir().or_else(|| dirs::home_dir().map(|home| home.join("Downloads")))
}

/// Ensures `path` exists and lives inside `root` (resolving symlinks so `..`
/// or a symlink outside Downloads cannot escape).
pub fn resolve_in(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let canonical_root = root
        .canonicalize()
        .map_err(|_| "Your Downloads folder isn't available.".to_string())?;
    let canonical = path
        .canonicalize()
        .map_err(|_| "That file has been moved or deleted.".to_string())?;
    if !canonical.starts_with(&canonical_root) || canonical == canonical_root {
        return Err("That file isn't in your Downloads folder.".into());
    }
    Ok(canonical)
}

fn is_skipped_entry(name: &str) -> bool {
    if name.is_empty() || name.starts_with('.') {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".crdownload") || lower.ends_with(".part") || lower.ends_with(".download")
}

fn extension_of(path: &Path) -> String {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .unwrap_or_default()
}

pub fn classify(ext: &str, is_dir: bool) -> &'static str {
    if is_dir {
        // macOS bundles (.app, .pkg, .pages, .key, .numbers) look like files to people.
        return match ext {
            "app" | "pkg" => "app",
            "pages" | "numbers" | "key" | "rtfd" => "document",
            _ => "folder",
        };
    }
    match ext {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg" | "ico" | "avif" | "heic" | "heif" | "tif" | "tiff" => "image",
        "mp4" | "mov" | "mkv" | "webm" | "avi" | "m4v" => "video",
        "mp3" | "wav" | "m4a" | "aac" | "flac" | "ogg" | "aiff" => "audio",
        "pdf" => "pdf",
        "zip" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "7z" | "rar" | "dmg" | "iso" | "pkg" => "archive",
        "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "pages" | "numbers" | "key" | "rtf" | "odt" | "ods" | "epub" | "csv" | "tsv" => "document",
        "txt" | "md" | "markdown" | "json" | "yaml" | "yml" | "toml" | "xml" | "html" | "htm" | "css" | "js" | "mjs" | "cjs" | "ts" | "tsx" | "jsx" | "py" | "rs" | "swift" | "go" | "rb" | "sh" | "zsh" | "bash" | "sql" | "log" | "diff" | "patch" | "ini" | "cfg" => "text",
        _ => "file",
    }
}

fn image_mime(ext: &str) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "svg" => Some("image/svg+xml"),
        "ico" => Some("image/x-icon"),
        "avif" => Some("image/avif"),
        "heic" => Some("image/heic"),
        "heif" => Some("image/heif"),
        _ => None,
    }
}

fn read_image_data_url(path: &Path, ext: &str, bytes: u64) -> Option<String> {
    if bytes == 0 || bytes > IMAGE_PREVIEW_LIMIT {
        return None;
    }
    let mime = image_mime(ext)?;
    let raw = std::fs::read(path).ok()?;
    if raw.len() as u64 > IMAGE_PREVIEW_LIMIT {
        return None;
    }
    let encoded = base64::engine::general_purpose::STANDARD.encode(&raw);
    Some(format!("data:{mime};base64,{encoded}"))
}

fn is_previewable_text(ext: &str) -> bool {
    matches!(
        ext,
        "txt" | "md" | "markdown" | "json" | "csv" | "tsv" | "yaml" | "yml" | "toml" | "xml"
            | "html" | "htm" | "css" | "js" | "mjs" | "cjs" | "ts" | "tsx" | "jsx" | "py"
            | "rs" | "swift" | "go" | "rb" | "sh" | "zsh" | "bash" | "sql" | "log" | "diff"
            | "patch" | "ini" | "cfg"
    )
}

fn system_time_ms(time: std::time::SystemTime) -> Option<i64> {
    let dur = time.duration_since(std::time::UNIX_EPOCH).ok()?;
    i64::try_from(dur.as_millis()).ok()
}

/// When the file landed in Downloads: the later of macOS's `ATTR_CMN_ADDEDTIME`
/// ("Date Added" in Finder) and `modified()`. Taking `max(added, modified)`
/// keeps newly downloaded or unzipped files with old server mtimes at the top
/// (Date Added wins), gives sub-second precision for files created within the
/// same second (APFS stores Date Added in whole seconds), and bumps a file when
/// edited after download (modified wins).
fn added_ms(path: &Path, meta: &std::fs::Metadata) -> i64 {
    let modified = meta
        .modified()
        .ok()
        .and_then(system_time_ms)
        .or_else(|| meta.created().ok().and_then(system_time_ms))
        .unwrap_or(0);
    #[cfg(target_os = "macos")]
    if let Some(added) = macos_added_ms_cached(path, meta, modified) {
        return added.max(modified);
    }
    let _ = path;
    modified
}

#[cfg(target_os = "macos")]
fn macos_added_ms_cached(path: &Path, meta: &std::fs::Metadata, modified: i64) -> Option<i64> {
    use std::collections::HashMap;
    use std::os::unix::fs::MetadataExt;
    use std::sync::{Mutex, OnceLock};

    const MAX_CACHE_ENTRIES: usize = 4096;
    type AddedCache = HashMap<PathBuf, (u64, i64, Option<i64>)>;
    static CACHE: OnceLock<Mutex<AddedCache>> = OnceLock::new();

    let ino = meta.ino();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(&(cached_ino, cached_mod, cached_added)) =
        cache.lock().unwrap_or_else(|e| e.into_inner()).get(path)
    {
        if cached_ino == ino && cached_mod == modified {
            return cached_added;
        }
    }
    let added = macos_added_ms(path);
    let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
    if guard.len() >= MAX_CACHE_ENTRIES {
        guard.clear();
    }
    guard.insert(path.to_path_buf(), (ino, modified, added));
    added
}

#[cfg(target_os = "macos")]
fn macos_added_ms(path: &Path) -> Option<i64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    const ATTR_BIT_MAP_COUNT: u16 = 5;
    const ATTR_CMN_ADDEDTIME: u32 = 0x1000_0000;

    #[repr(C)]
    struct AttrList {
        bitmapcount: u16,
        reserved: u16,
        commonattr: u32,
        volattr: u32,
        dirattr: u32,
        fileattr: u32,
        forkattr: u32,
    }

    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut attrs = AttrList {
        bitmapcount: ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: ATTR_CMN_ADDEDTIME,
        volattr: 0,
        dirattr: 0,
        fileattr: 0,
        forkattr: 0,
    };
    // getattrlist packs attributes on 4-byte boundaries right after the 4-byte
    // length prefix: [u32 length][i64 tv_sec][i64 tv_nsec] = 20 bytes on 64-bit.
    let mut buf = [0u8; 4 + std::mem::size_of::<libc::timespec>()];
    extern "C" {
        fn getattrlist(
            path: *const libc::c_char,
            attr_list: *mut AttrList,
            attr_buf: *mut libc::c_void,
            attr_buf_size: libc::size_t,
            options: libc::c_ulong,
        ) -> libc::c_int;
    }
    let rc = unsafe {
        getattrlist(
            c_path.as_ptr(),
            &mut attrs,
            buf.as_mut_ptr().cast(),
            buf.len(),
            0,
        )
    };
    if rc != 0 {
        return None;
    }
    let length = u32::from_ne_bytes(buf[0..4].try_into().ok()?) as usize;
    if length < buf.len() {
        return None;
    }
    let sec_size = std::mem::size_of::<libc::time_t>();
    let secs = if sec_size == 8 {
        i64::from_ne_bytes(buf[4..12].try_into().ok()?)
    } else {
        i64::from(i32::from_ne_bytes(buf[4..8].try_into().ok()?))
    };
    let nsecs = if sec_size == 8 {
        i64::from_ne_bytes(buf[12..20].try_into().ok()?)
    } else {
        i64::from(i32::from_ne_bytes(buf[8..12].try_into().ok()?))
    };
    if secs > 0 && (0..1_000_000_000).contains(&nsecs) {
        return Some(secs.saturating_mul(1000).saturating_add(nsecs / 1_000_000));
    }
    None
}

fn matches_query(name: &str, kind: &str, ext: &str, query: &str) -> bool {
    if query.is_empty() {
        return true;
    }
    let needle = query.to_ascii_lowercase();
    name.to_ascii_lowercase().contains(&needle)
        || kind.contains(&needle)
        || (!ext.is_empty() && ext.contains(&needle))
}

pub fn list_in(root: &Path, query: &str) -> Result<DownloadsListing, String> {
    list_in_limited(root, query, LIST_LIMIT)
}

pub fn list_in_limited(root: &Path, query: &str, limit: usize) -> Result<DownloadsListing, String> {
    let entries = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
            return Err(crate::wording::per_os("Eavesy needs access to your Downloads folder. Allow it in System Settings → Privacy & Security → Files & Folders.", "Eavesy isn’t allowed to read your Downloads folder. Check its permissions in Files.").into());
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(DownloadsListing { items: Vec::new(), total: 0, folder: Some(root.to_string_lossy().into_owned()) });
        }
        Err(error) => return Err(format!("Couldn't read your Downloads folder: {error}")),
    };
    let canonical_root = root.canonicalize().ok();
    let query = query.trim();
    let mut rows = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_skipped_entry(&name) {
            continue;
        }
        let path = entry.path();
        // Skip symlinks pointing outside Downloads so we never list entries that
        // `resolve_in` would later refuse to preview, copy, or drag.
        if entry.file_type().is_ok_and(|ft| ft.is_symlink()) {
            let Some(ref root_canon) = canonical_root else { continue };
            let Ok(target_canon) = path.canonicalize() else { continue };
            if !target_canon.starts_with(root_canon) || target_canon == *root_canon {
                continue;
            }
        }
        // Skip broken symlinks cleanly rather than failing the whole folder.
        let Ok(meta) = std::fs::metadata(&path) else { continue };
        let is_dir = meta.is_dir();
        let ext = extension_of(&path);
        let kind = classify(&ext, is_dir);
        if !matches_query(&name, kind, &ext, query) {
            continue;
        }
        let bytes = if is_dir { 0 } else { meta.len() };
        rows.push(DownloadRow {
            path: path.to_string_lossy().into_owned(),
            name,
            kind: kind.to_string(),
            ext,
            bytes,
            added_ms: added_ms(&path, &meta),
            is_dir,
        });
    }
    rows.sort_by(|a, b| b.added_ms.cmp(&a.added_ms).then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase())));
    let total = rows.len();
    rows.truncate(limit.clamp(1, LIST_LIMIT));
    Ok(DownloadsListing {
        items: rows,
        total,
        folder: Some(root.to_string_lossy().into_owned()),
    })
}

fn read_text_preview(path: &Path) -> Option<(String, bool)> {
    use std::io::Read;
    let file = std::fs::File::open(path).ok()?;
    let mut buf = Vec::with_capacity(TEXT_PREVIEW_LIMIT + 1);
    file.take((TEXT_PREVIEW_LIMIT + 1) as u64).read_to_end(&mut buf).ok()?;
    let truncated = buf.len() > TEXT_PREVIEW_LIMIT;
    if truncated {
        buf.truncate(TEXT_PREVIEW_LIMIT);
    }
    // Reject binary files masquerading with a text extension.
    if buf.contains(&0) {
        return None;
    }
    // Trim an incomplete trailing UTF-8 sequence when we cut mid-character.
    let text = match std::str::from_utf8(&buf) {
        Ok(valid) => valid.to_string(),
        Err(err) if truncated && err.error_len().is_none() => {
            std::str::from_utf8(&buf[..err.valid_up_to()]).ok()?.to_string()
        }
        Err(_) => return None,
    };
    Some((text, truncated))
}

pub fn detail_in(root: &Path, path: &Path) -> Result<DownloadDetail, String> {
    let canonical = resolve_in(root, path)?;
    let meta = std::fs::metadata(&canonical).map_err(|_| "That file has been moved or deleted.".to_string())?;
    let name = canonical
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| canonical.to_string_lossy().into_owned());
    let is_dir = meta.is_dir();
    let ext = extension_of(&canonical);
    let kind = classify(&ext, is_dir).to_string();
    let bytes = if is_dir { 0 } else { meta.len() };
    let image = (!is_dir)
        .then(|| read_image_data_url(&canonical, &ext, bytes))
        .flatten();
    let (text, truncated) = if !is_dir && is_previewable_text(&ext) {
        read_text_preview(&canonical).map_or((None, false), |(content, cut)| (Some(content), cut))
    } else {
        (None, false)
    };
    Ok(DownloadDetail {
        path: canonical.to_string_lossy().into_owned(),
        name,
        kind,
        ext,
        bytes,
        added_ms: added_ms(&canonical, &meta),
        is_dir,
        image,
        text,
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_downloads() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("eavesy-downloads-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn skips_hidden_and_in_progress_files_and_sorts_newest_first() {
        let dir = temp_downloads();
        std::fs::write(dir.join(".DS_Store"), b"ignored").unwrap();
        std::fs::write(dir.join("movie.mp4.crdownload"), b"partial").unwrap();
        std::fs::write(dir.join("installer.dmg.download"), b"partial").unwrap();
        std::fs::write(dir.join("archive.zip.part"), b"partial").unwrap();
        std::fs::write(dir.join("invoice.pdf"), b"%PDF-1.7").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(dir.join("screenshot.png"), b"\x89PNG").unwrap();
        std::fs::create_dir(dir.join("receipts")).unwrap();

        let listing = list_in(&dir, "").unwrap();
        let names: Vec<&str> = listing.items.iter().map(|r| r.name.as_str()).collect();
        assert!(!names.contains(&".DS_Store"));
        assert!(!names.contains(&"movie.mp4.crdownload"));
        assert!(!names.contains(&"installer.dmg.download"));
        assert!(!names.contains(&"archive.zip.part"));
        assert_eq!(listing.total, 3);
        assert!(names.contains(&"invoice.pdf"));
        assert!(names.contains(&"screenshot.png"));
        assert!(names.contains(&"receipts"));
        // screenshot.png was created after invoice.pdf.
        let png_idx = names.iter().position(|n| *n == "screenshot.png").unwrap();
        let pdf_idx = names.iter().position(|n| *n == "invoice.pdf").unwrap();
        assert!(png_idx < pdf_idx, "newer download comes first: {names:?}");
        // Timestamps are real Unix milliseconds (between 2020 and 2100).
        for row in &listing.items {
            assert!(row.added_ms > 1_577_836_800_000 && row.added_ms < 4_102_444_800_000, "bad timestamp for {}: {}", row.name, row.added_ms);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_matches_filename_extension_and_kind() {
        let dir = temp_downloads();
        std::fs::write(dir.join("Q3-Budget.pdf"), b"pdf").unwrap();
        std::fs::write(dir.join("hero-banner.png"), b"png").unwrap();
        std::fs::write(dir.join("backup.zip"), b"zip").unwrap();

        assert_eq!(list_in(&dir, "budget").unwrap().items.len(), 1);
        assert_eq!(list_in(&dir, "pdf").unwrap().items[0].name, "Q3-Budget.pdf");
        assert_eq!(list_in(&dir, "image").unwrap().items[0].name, "hero-banner.png");
        assert_eq!(list_in(&dir, "archive").unwrap().items[0].name, "backup.zip");
        assert!(list_in(&dir, "nothing").unwrap().items.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn detail_previews_images_and_text_and_blocks_paths_outside_downloads() {
        let dir = temp_downloads();
        let outside = std::env::temp_dir().join(format!("eavesy-outside-{}.txt", uuid::Uuid::new_v4()));
        std::fs::write(&outside, "secret").unwrap();
        let note = dir.join("notes.md");
        std::fs::write(&note, "# Hello\nWorld").unwrap();
        let pic = dir.join("photo.png");
        std::fs::write(&pic, b"\x89PNG\r\n\x1a\n").unwrap();

        let text_detail = detail_in(&dir, &note).unwrap();
        assert_eq!(text_detail.kind, "text");
        assert_eq!(text_detail.text.as_deref(), Some("# Hello\nWorld"));
        assert!(!text_detail.truncated);
        assert!(text_detail.image.is_none());

        let img_detail = detail_in(&dir, &pic).unwrap();
        assert_eq!(img_detail.kind, "image");
        assert!(img_detail.image.as_deref().is_some_and(|src| src.starts_with("data:image/png;base64,")));
        assert!(img_detail.text.is_none());

        assert!(resolve_in(&dir, &outside).is_err(), "paths outside Downloads must be rejected");
        assert!(resolve_in(&dir, &dir).is_err(), "Downloads root itself must be rejected");

        let _ = std::fs::remove_file(&outside);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn long_text_preview_truncates_cleanly_on_utf8_boundary() {
        let dir = temp_downloads();
        let long = dir.join("big.txt");
        // 1-byte prefix + 4-byte emoji forces byte TEXT_PREVIEW_LIMIT (32768)
        // to land inside the 8192nd emoji (at byte 3 of 4).
        let content = format!("a{}", "🎉".repeat(TEXT_PREVIEW_LIMIT / 2));
        std::fs::write(&long, &content).unwrap();
        let detail = detail_in(&dir, &long).unwrap();
        assert!(detail.truncated);
        let preview = detail.text.as_deref().unwrap();
        assert!(preview.starts_with("a🎉"));
        assert_eq!(preview.len(), TEXT_PREVIEW_LIMIT - 3, "partial trailing 4-byte emoji is trimmed cleanly");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_escaping_downloads_are_omitted_from_the_listing() {
        let dir = temp_downloads();
        let outside = std::env::temp_dir().join(format!("eavesy-escape-{}.txt", uuid::Uuid::new_v4()));
        std::fs::write(&outside, "outside").unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("escape.txt")).unwrap();
        std::fs::write(dir.join("inside.txt"), "inside").unwrap();

        let listing = list_in(&dir, "").unwrap();
        let names: Vec<&str> = listing.items.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(names, vec!["inside.txt"]);

        let _ = std::fs::remove_file(&outside);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_date_added_wins_over_older_server_mtime() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let dir = temp_downloads();
        let path = dir.join("old-mtime.pdf");
        std::fs::write(&path, b"%PDF-1.7").unwrap();
        // Backdate mtime to 2020-01-01 while Date Added stays today.
        let c_path = CString::new(path.as_os_str().as_bytes()).unwrap();
        let old = libc::timeval { tv_sec: 1_577_836_800, tv_usec: 0 };
        let times = [old, old];
        assert_eq!(unsafe { libc::utimes(c_path.as_ptr(), times.as_ptr()) }, 0);

        let meta = std::fs::metadata(&path).unwrap();
        let mtime_ms = system_time_ms(meta.modified().unwrap()).unwrap();
        assert_eq!(mtime_ms, 1_577_836_800_000);
        let ts = added_ms(&path, &meta);
        assert!(ts > 1_700_000_000_000, "ATTR_CMN_ADDEDTIME should beat backdated mtime, got {ts}");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
