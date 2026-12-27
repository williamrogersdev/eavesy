use std::path::{Path, PathBuf};
use std::process::Command;

use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

const APPLICATIONS: &str = "/Applications";
const APP_NAME: &str = "Eavesy.app";

/// Prefer the installed app before the single-instance plugin can let a loose
/// copy become the owner of our shared data and shortcuts. Never overwrite an
/// installed app just because someone opened another download.
#[cfg(target_os = "macos")]
pub fn open_existing_installation() -> Result<bool, String> {
    if cfg!(debug_assertions) {
        return Ok(false);
    }
    let Ok(exe) = std::env::current_exe() else { return Ok(false) };
    let translocated = is_translocated(&exe);
    // Judged by where it really is. Taken for a second copy, the installed app would open itself
    // again and again. When macOS won't say, running from here beats that.
    let exe = if translocated {
        let Some(bundle) = original_bundle(&exe) else {
            crate::telemetry::capture("install_location.original", "macOS didn't say where a translocated app came from");
            return Ok(false);
        };
        bundle.join("Contents/MacOS/eavesy")
    } else {
        exe
    };
    let mut directories = vec![PathBuf::from(APPLICATIONS)];
    if let Some(home) = dirs::home_dir() {
        directories.push(home.join("Applications"));
    }
    let mut identification_error = None;
    let mut found = false;
    let installed = existing_installation(&exe, &directories, |path| match is_eavesy_installation(path) {
        Ok(known) => {
            found |= known;
            known
        }
        Err(error) => {
            identification_error = Some(error);
            false
        }
    });
    if !found {
        if let Some(error) = identification_error {
            return Err(error);
        }
    }
    let installed = installed.or_else(|| {
        // The installed app itself, run from macOS's read-only copy, where it can't update.
        let bundle = app_bundle(&exe).filter(|bundle| translocated && is_installed_at(bundle, &directories))?;
        settle_in_place(bundle).then(|| bundle.to_path_buf())
    });
    // Both copies have the same bundle ID. Without -n, Launch Services may
    // reactivate this loose copy instead of starting the installed executable.
    // The installed app's single-instance plugin handles an already running app.
    launch_existing(installed, |installed| {
        match Command::new("/usr/bin/open").args(["-n", "-a"]).arg(installed).status() {
            Ok(status) if status.success() => Ok(()),
            result => {
                crate::telemetry::capture("install_location.open_existing", &format!("{result:?}"));
                Err(format!("Eavesy is already installed at {} but couldn't be opened. Open that app from Finder, or replace it with a fresh download. This extra copy will quit to keep your recordings and updates in one place.", installed.display()))
            }
        }
    })
}

/// macOS runs a downloaded app from a random read-only copy ("app translocation") until someone
/// moves it with Finder. A script that puts Eavesy in Applications doesn't count as that.
fn is_translocated(path: &Path) -> bool {
    path.to_string_lossy().contains("/AppTranslocation/")
}

#[cfg(any(target_os = "macos", test))]
fn is_installed_at(bundle: &Path, directories: &[PathBuf]) -> bool {
    let resolved = |path: &Path| path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    directories.iter().any(|dir| resolved(&dir.join(APP_NAME)) == resolved(bundle))
}

/// Where the app behind a translocated copy really is. The call isn't in the SDK's headers, so
/// it's looked up while running and may be missing.
#[cfg(target_os = "macos")]
fn original_bundle(exe: &Path) -> Option<PathBuf> {
    use objc2::rc::Retained;
    use objc2_foundation::{NSString, NSURL};
    type OriginalPath = unsafe extern "C" fn(*const NSURL, *mut *mut std::ffi::c_void) -> *mut NSURL;
    let bundle = app_bundle(exe)?;
    let url = NSURL::fileURLWithPath(&NSString::from_str(&bundle.to_string_lossy()));
    let original = unsafe {
        let security = libc::dlopen(c"/System/Library/Frameworks/Security.framework/Security".as_ptr(), libc::RTLD_LAZY);
        if security.is_null() {
            return None;
        }
        let symbol = libc::dlsym(security, c"SecTranslocateCreateOriginalPathForURL".as_ptr());
        if symbol.is_null() {
            return None;
        }
        let original_path: OriginalPath = std::mem::transmute(symbol);
        // CFURL and NSURL are the same object, and "Create" hands over a reference.
        Retained::from_raw(original_path(Retained::as_ptr(&url), std::ptr::null_mut()))
    }?;
    Some(PathBuf::from(original.path()?.to_string()))
}

/// Whether Gatekeeper itself would let this app run: signed, notarized and unchanged.
#[cfg(target_os = "macos")]
fn gatekeeper_accepts(bundle: &Path) -> Result<(), String> {
    let args = ["--assess".as_ref(), "--type".as_ref(), "execute".as_ref(), bundle.as_os_str()];
    let result = crate::cmd::output("/usr/sbin/spctl", &args, std::time::Duration::from_secs(15))?;
    if result.status.success() { Ok(()) } else { Err(String::from_utf8_lossy(&result.stderr).trim().to_string()) }
}

/// Takes the download mark off the installed app so it runs from where it is. The mark is what
/// makes macOS check a download, so it only comes off an app that passes that check now; any
/// other keeps it and runs from the read-only copy. Every file in the app carries the mark, so
/// it comes off all of them, as COPY_SCRIPT does. False if the mark is still there.
#[cfg(target_os = "macos")]
fn settle_in_place(bundle: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    if let Err(error) = gatekeeper_accepts(bundle) {
        crate::telemetry::capture("install_location.assess", &error);
        return false;
    }
    let result = Command::new("/usr/bin/xattr").args(["-dr", "com.apple.quarantine"]).arg(bundle).output();
    let Ok(path) = std::ffi::CString::new(bundle.as_os_str().as_bytes()) else { return false };
    let found = unsafe { libc::getxattr(path.as_ptr(), c"com.apple.quarantine".as_ptr(), std::ptr::null_mut(), 0, 0, 0) };
    // Only "no such attribute" says it's gone. Reopening on any other answer could go on forever.
    let gone = found < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOATTR);
    if !gone {
        crate::telemetry::capture("install_location.settle", &format!("{result:?}"));
    }
    gone
}

#[cfg(target_os = "macos")]
fn is_eavesy_installation(path: &Path) -> Result<bool, String> {
    use objc2_foundation::{NSBundle, NSString};
    let identifier = NSBundle::bundleWithPath(&NSString::from_str(&path.to_string_lossy()))
        .and_then(|bundle| bundle.bundleIdentifier());
    if identifier.is_none() && path.exists() {
        crate::telemetry::capture("install_location.identify", "An Applications candidate exists but its bundle identifier couldn't be read");
        return Err(format!("An app already exists at {}, but Eavesy couldn't verify it. Check that app in Finder before installing another copy. This extra copy will quit without changing your recordings.", path.display()));
    }
    Ok(identifier.is_some_and(|identifier| identifier.to_string() == "com.eavesy.desktop"))
}

fn launch_existing(installed: Option<PathBuf>, launch: impl FnOnce(&Path) -> Result<(), String>) -> Result<bool, String> {
    match installed {
        Some(path) => launch(&path).map(|()| true),
        None => Ok(false),
    }
}

/// Startup can fail before Tauri and its dialog plugin exist. Present a native
/// alert on the main thread, without initializing capture or shared app state.
#[cfg(target_os = "macos")]
#[allow(deprecated, unexpected_cfgs)]
pub fn show_launch_error(message: &str) {
    use tauri_nspanel::cocoa::base::{id, nil, YES};
    use tauri_nspanel::cocoa::foundation::NSString;
    use tauri_nspanel::objc::{class, msg_send, sel, sel_impl};
    unsafe {
        let application: id = msg_send![class!(NSApplication), sharedApplication];
        let alert: id = msg_send![class!(NSAlert), new];
        let title = NSString::alloc(nil).init_str("Open your installed Eavesy app");
        let detail = NSString::alloc(nil).init_str(message);
        let button = NSString::alloc(nil).init_str("Quit");
        let _: () = msg_send![alert, setMessageText: title];
        let _: () = msg_send![alert, setInformativeText: detail];
        let _: id = msg_send![alert, addButtonWithTitle: button];
        let _: () = msg_send![application, activateIgnoringOtherApps: YES];
        let _: isize = msg_send![alert, runModal];
        let _: () = msg_send![alert, release];
        let _: () = msg_send![title, release];
        let _: () = msg_send![detail, release];
        let _: () = msg_send![button, release];
    }
}

fn existing_installation(
    exe: &Path,
    directories: &[PathBuf],
    mut is_eavesy: impl FnMut(&Path) -> bool,
) -> Option<PathBuf> {
    let bundle = app_bundle(exe)?;
    if is_cargo_bundle(bundle) {
        return None;
    }
    let installed = directories.iter().map(|dir| dir.join(APP_NAME)).find(|path| is_eavesy(path))?;
    let resolved = |path: &Path| path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    (resolved(bundle) != resolved(&installed)).then_some(installed)
}

fn app_bundle(exe: &Path) -> Option<&Path> {
    exe.ancestors().find(|p| p.extension().is_some_and(|ext| ext == "app"))
}

fn loose_bundle(exe: &Path, user_applications: Option<&Path>) -> Option<PathBuf> {
    let bundle = app_bundle(exe)?;
    let resolved = bundle.canonicalize().unwrap_or_else(|_| bundle.to_path_buf());
    let applications = Path::new(APPLICATIONS).canonicalize().unwrap_or_else(|_| PathBuf::from(APPLICATIONS));
    let user_applications = user_applications.map(|path| path.canonicalize().unwrap_or_else(|_| path.to_path_buf()));
    let installed = |path: &Path| {
        path.file_name().is_some_and(|name| name == APP_NAME)
            && (path.parent() == Some(applications.as_path()) || path.parent() == user_applications.as_deref())
    };
    if is_cargo_bundle(bundle) || is_cargo_bundle(&resolved) || installed(bundle) || installed(&resolved) {
        return None;
    }
    Some(bundle.to_path_buf())
}

pub const MOVE_TO_APPLICATIONS: &str = "Eavesy is running from a disk image or another drive, so it can't replace itself. \
Quit Eavesy, drag it into your Applications folder, eject the disk image, then open Eavesy from Applications and update again.";

/// Where the running Eavesy.app lives, when the updater can't swap it in place.
/// The updater moves the old bundle into the system temp folder, so the bundle
/// must be on the same volume: a mounted disk image, another drive or a
/// Gatekeeper translocation mount all fail with EXDEV.
#[derive(Debug, Clone, PartialEq)]
pub struct Misplaced {
    pub bundle: PathBuf,
    /// The volume Eavesy was opened from, ejected after the move if it's a disk image.
    pub volume: Option<PathBuf>,
}

pub fn misplaced() -> Option<Misplaced> {
    match std::env::current_exe() {
        Ok(exe) => classify(&exe, |bundle| same_volume(bundle, &std::env::temp_dir())),
        // updates::install_error still explains the EXDEV failure if this check can't run.
        Err(e) => {
            crate::telemetry::capture("install_location.locate", &e.to_string());
            None
        }
    }
}

/// Where this copy runs from, as a fixed category for launch analytics, so
/// stray copies (a disk image, a build folder) show up next to the real one.
pub fn label() -> &'static str {
    #[cfg(target_os = "linux")]
    if std::env::var_os("APPIMAGE").is_some() {
        return "appimage";
    }
    match std::env::current_exe() {
        Ok(exe) => location_label(&exe),
        Err(_) => "unknown",
    }
}

fn location_label(exe: &Path) -> &'static str {
    if cfg!(target_os = "linux") && exe.starts_with("/usr") {
        return "package";
    }
    let Some(bundle) = exe.ancestors().find(|p| p.extension().is_some_and(|ext| ext == "app")) else {
        return "unbundled";
    };
    let path = bundle.to_string_lossy();
    if is_translocated(bundle) {
        "translocated"
    } else if bundle.parent() == Some(Path::new(APPLICATIONS)) {
        "applications"
    } else if is_cargo_bundle(bundle) {
        "build_folder"
    } else if path.starts_with("/Volumes/") {
        "other_volume"
    } else if path.contains("/Applications/") {
        "user_applications"
    } else {
        "other"
    }
}

/// `…/target/<profile>/bundle/macos/Eavesy.app`, as `cargo tauri build` lays it out.
fn is_cargo_bundle(bundle: &Path) -> bool {
    let parts: Vec<_> = bundle.components().rev().skip(1).take(4).map(|c| c.as_os_str()).collect();
    matches!(parts.as_slice(), [macos, bundle, _profile, target] if *macos == "macos" && *bundle == "bundle" && *target == "target")
}

/// `on_temp_volume` is `None` when the volumes can't be compared; then a
/// `/Volumes` path is assumed to be another drive, and anything else is not.
fn classify(exe: &Path, on_temp_volume: impl FnOnce(&Path) -> Option<bool>) -> Option<Misplaced> {
    let bundle = exe.ancestors().find(|p| p.extension().is_some_and(|ext| ext == "app"))?;
    let translocated = is_translocated(bundle);
    if !translocated && on_temp_volume(bundle).unwrap_or_else(|| volume_root(bundle).is_none()) {
        return None;
    }
    let volume = if translocated { None } else { volume_root(bundle) };
    Some(Misplaced { bundle: bundle.to_path_buf(), volume })
}

fn volume_root(bundle: &Path) -> Option<PathBuf> {
    let mut parts = bundle.strip_prefix("/Volumes").ok()?.components();
    Some(Path::new("/Volumes").join(parts.next()?))
}

#[cfg(not(unix))]
fn same_volume(_a: &Path, _b: &Path) -> Option<bool> {
    None
}

#[cfg(unix)]
fn same_volume(a: &Path, b: &Path) -> Option<bool> {
    use std::os::unix::fs::MetadataExt;
    Some(std::fs::metadata(a).ok()?.dev() == std::fs::metadata(b).ok()?.dev())
}

/// On launch from a loose copy, asks to move Eavesy into Applications so
/// updates, permissions and login items all point at one stable copy.
pub fn offer_move_on_launch(app: &AppHandle) {
    let user_applications = dirs::home_dir().map(|home| home.join("Applications"));
    // Already in Applications, so there's nowhere to move it.
    #[cfg(target_os = "macos")]
    if let Some(bundle) = std::env::current_exe().ok().filter(|exe| is_translocated(exe)).and_then(|exe| original_bundle(&exe)) {
        let directories: Vec<_> = std::iter::once(PathBuf::from(APPLICATIONS)).chain(user_applications.clone()).collect();
        if is_installed_at(&bundle, &directories) {
            return;
        }
    }
    let loose = std::env::current_exe().ok().and_then(|exe| loose_bundle(&exe, user_applications.as_deref()));
    if let Some(misplaced) = misplaced().or_else(|| loose.map(|bundle| Misplaced { bundle, volume: None })) {
        offer_move(app, misplaced, "Keep one Eavesy app in Applications, whether you installed it with Homebrew or downloaded it. Move this copy to Applications?");
    }
}

/// Shows the native "Move to Applications" prompt. Safe to call from any thread.
pub fn offer_move(app: &AppHandle, misplaced: Misplaced, message: &str) {
    let handle = app.clone();
    let message = message.to_string();
    let _ = app.run_on_main_thread(move || {
        crate::app_menu::present(&handle);
        let mover = handle.clone();
        handle
            .dialog()
            .message(message)
            .title("Move Eavesy to Applications")
            .kind(MessageDialogKind::Info)
            .buttons(MessageDialogButtons::OkCancelCustom("Move to Applications".into(), "Not Now".into()))
            .show(move |accepted| {
                if accepted {
                    move_and_relaunch(mover, misplaced);
                }
            });
    });
}

fn move_and_relaunch(app: AppHandle, misplaced: Misplaced) {
    tauri::async_runtime::spawn_blocking(move || match copy_to_applications(&misplaced.bundle) {
        Ok(Some(target)) => relaunch_from(&app, &target, misplaced.volume.as_deref()),
        Ok(None) => {}
        Err(error) => {
            crate::telemetry::capture("install_location.move", &error);
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                handle
                    .dialog()
                    .message(format!("Eavesy couldn't move to Applications. Your app and recordings have been kept.\n\n{error}"))
                    .title("Eavesy couldn't move itself")
                    .kind(MessageDialogKind::Warning)
                    .buttons(MessageDialogButtons::Ok)
                    .show(|_| {});
            });
        }
    });
}

const COPY_SCRIPT: &str = r#"set -e
src="$1"; dst="$2"
staging="$(mktemp -d "$(dirname "$dst")/.eavesy-install.XXXXXX")"
copy="$staging/$(basename "$dst")"
trap 'rm -rf "$staging"' EXIT
if [ -e "$dst" ] || [ -L "$dst" ]; then echo "Eavesy is already in Applications; open the installed copy." >&2; exit 1; fi
ditto "$src" "$copy"
xattr -dr com.apple.quarantine "$copy" 2>/dev/null || true
if [ -n "$3" ]; then chown -R "$3" "$copy" || echo "eavesy:chown-failed"; fi
mv -n "$copy" "$(dirname "$dst")/"
if [ -e "$copy" ]; then echo "Another Eavesy installation appeared; open the installed copy." >&2; exit 1; fi
"#;

/// Same-volume moves are a single atomic rename, so interruption cannot strand
/// the only app in staging. RENAME_EXCL also refuses a concurrent installation.
#[cfg(target_os = "macos")]
fn move_local_bundle(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let source = CString::new(source.as_os_str().as_bytes()).map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    let target = CString::new(target.as_os_str().as_bytes()).map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // Both paths are valid NUL-terminated strings for the duration of the call.
    let status = unsafe { libc::renamex_np(source.as_ptr(), target.as_ptr(), libc::RENAME_EXCL) };
    if status == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

/// `Ok(None)` when the user cancelled the admin password prompt.
fn copy_to_applications(bundle: &Path) -> Result<Option<PathBuf>, String> {
    let target = Path::new(APPLICATIONS).join(APP_NAME);
    if target.exists() || target.is_symlink() {
        return Err("Eavesy is already in Applications. Quit this copy and open Eavesy from Applications to update it.".into());
    }
    #[cfg(target_os = "macos")]
    if same_volume(bundle, Path::new(APPLICATIONS)) == Some(true) {
        move_local_bundle(bundle, &target).map_err(|error| {
            format!("Eavesy couldn't move into Applications ({error}). Move it there using Finder, then open it from Applications.")
        })?;
        return Ok(Some(target));
    }
    let output = Command::new("/bin/sh")
        .args(["-c", COPY_SCRIPT, "sh"])
        .arg(bundle)
        .arg(&target)
        .output()
        .map_err(|e| e.to_string())?;
    if output.status.success() {
        return Ok(Some(target));
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !needs_admin(&stderr) {
        return admin_copy_outcome(false, &stderr).map(|_| None);
    }
    // /Applications isn't writable for this user: ask for an admin password.
    let owner = current_owner();
    if owner.is_none() {
        crate::telemetry::capture("install_location.owner", "couldn't read the user's uid and gid");
    }
    let script = admin_command(bundle, &target, owner.as_deref());
    let output = Command::new("/usr/bin/osascript").args(["-e", &script]).output().map_err(|e| e.to_string())?;
    if String::from_utf8_lossy(&output.stdout).contains("eavesy:chown-failed") {
        crate::telemetry::capture("install_location.owner", "couldn't hand the copy in Applications back to the user");
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    match admin_copy_outcome(output.status.success(), &stderr) {
        Ok(true) => Ok(Some(target)),
        Ok(false) => Ok(None),
        Err(error) => Err(error),
    }
}

/// The copy runs as root, so it is handed back to this user (`uid:gid`, read
/// from the per-user temp folder) and later updates don't need a password.
#[cfg(not(unix))]
fn current_owner() -> Option<String> {
    None
}

#[cfg(unix)]
fn current_owner() -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let meta = std::fs::metadata(std::env::temp_dir()).ok()?;
    (meta.uid() != 0).then(|| format!("{}:{}", meta.uid(), meta.gid()))
}

fn admin_command(bundle: &Path, target: &Path, owner: Option<&str>) -> String {
    format!(
        "do shell script {} with administrator privileges",
        applescript_string(&format!(
            "/bin/sh -c {} sh {} {} {}",
            shell_quote(COPY_SCRIPT),
            shell_quote(&bundle.to_string_lossy()),
            shell_quote(&target.to_string_lossy()),
            shell_quote(owner.unwrap_or_default())
        ))
    )
}

fn needs_admin(stderr: &str) -> bool {
    stderr.contains("Permission denied") || stderr.contains("Operation not permitted")
}

fn admin_copy_outcome(success: bool, stderr: &str) -> Result<bool, String> {
    if success {
        return Ok(true);
    }
    // osascript reports a cancelled password prompt as error -128.
    if stderr.contains("(-128)") {
        return Ok(false);
    }
    let stderr = stderr.trim();
    Err(if stderr.is_empty() { "copying to Applications failed".into() } else { stderr.to_string() })
}

/// Waits for this process to exit, ejects the disk image if one is given, then
/// opens the copy in Applications.
const RELAUNCH_SCRIPT: &str = r#"while kill -0 "$1" 2>/dev/null; do sleep 0.2; done
if [ -n "$3" ]; then hdiutil detach "$3" -quiet; fi
open "$2"
"#;

/// Only volumes `hdiutil` lists as mounted disk images are ejected, never a real drive.
fn mounted_disk_image(volume: &Path) -> bool {
    let volume = volume.canonicalize().unwrap_or_else(|_| volume.to_path_buf());
    match Command::new("hdiutil").args(["info", "-plist"]).output() {
        Ok(output) if output.status.success() => lists_mount_point(&String::from_utf8_lossy(&output.stdout), &volume),
        Ok(output) => {
            crate::telemetry::capture("install_location.hdiutil", &String::from_utf8_lossy(&output.stderr));
            false
        }
        Err(e) => {
            crate::telemetry::capture("install_location.hdiutil", &e.to_string());
            false
        }
    }
}

fn lists_mount_point(plist: &str, volume: &Path) -> bool {
    let wanted = format!("<string>{}</string>", xml_escape(&volume.to_string_lossy()));
    let mut lines = plist.lines().map(str::trim);
    while let Some(line) = lines.next() {
        if line == "<key>mount-point</key>" && lines.next() == Some(wanted.as_str()) {
            return true;
        }
    }
    false
}

fn xml_escape(value: &str) -> String {
    value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn relaunch_from(app: &AppHandle, target: &Path, volume: Option<&Path>) {
    let volume = volume.filter(|v| mounted_disk_image(v));
    let spawned = Command::new("/bin/sh")
        .args(["-c", RELAUNCH_SCRIPT, "sh"])
        .arg(std::process::id().to_string())
        .arg(target)
        .arg(volume.map(Path::as_os_str).unwrap_or_default())
        .spawn();
    match spawned {
        Ok(_) => app.exit(0),
        Err(e) => {
            crate::telemetry::capture("install_location.relaunch", &e.to_string());
            let _ = Command::new("open").arg("-R").arg(target).spawn();
            let handle = app.clone();
            let message = format!(
                "Eavesy was copied to {}. Quit this copy, eject the disk image, then open Eavesy from Applications.",
                target.display()
            );
            let _ = app.run_on_main_thread(move || {
                handle
                    .dialog()
                    .message(message)
                    .title("Open Eavesy from Applications")
                    .kind(MessageDialogKind::Info)
                    .buttons(MessageDialogButtons::Ok)
                    .show(|_| {});
            });
        }
    }
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

pub(crate) fn applescript_string(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', r"\\").replace('"', "\\\""))
}

// Mac app bundles and disk images, made and moved with the Mac's own tools.
#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    const EXE: &str = "Contents/MacOS/eavesy";

    fn assert_no_staging(parent: &Path) {
        for entry in std::fs::read_dir(parent).unwrap() {
            assert!(!entry.unwrap().file_name().to_string_lossy().starts_with(".eavesy-install."));
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn asks_gatekeeper_before_trusting_an_app() {
        assert_eq!(gatekeeper_accepts(Path::new("/System/Applications/Calculator.app")), Ok(()));
        assert!(gatekeeper_accepts(Path::new("/nonexistent/Eavesy.app")).is_err());
    }

    #[test]
    fn failed_handoffs_do_not_allow_the_loose_copy_to_continue() {
        assert_eq!(launch_existing(None, |_| panic!("no installed copy to launch")), Ok(false));
        assert_eq!(launch_existing(Some("/Applications/Eavesy.app".into()), |_| Ok(())), Ok(true));
        assert_eq!(launch_existing(Some("/Applications/Eavesy.app".into()), |_| Err("launch failed".into())), Err("launch failed".into()));
    }

    #[test]
    fn an_unidentifiable_candidate_requires_repair_instead_of_a_second_install() {
        let root = std::env::temp_dir().join(format!("eavesy-invalid-bundle-{}", uuid::Uuid::new_v4()));
        let candidate = root.join(APP_NAME);
        assert_eq!(is_eavesy_installation(&candidate), Ok(false));
        std::fs::create_dir_all(candidate.join("Contents")).unwrap();
        assert!(is_eavesy_installation(&candidate).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn an_unwritable_applications_folder_leaves_the_local_source_in_place() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("eavesy-move-denied-{}", uuid::Uuid::new_v4()));
        let source = root.join("source/Eavesy.app");
        let applications = root.join("Applications");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::create_dir_all(&applications).unwrap();
        std::fs::set_permissions(&applications, std::fs::Permissions::from_mode(0o555)).unwrap();
        let result = move_local_bundle(&source, &applications.join(APP_NAME));
        std::fs::set_permissions(&applications, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::PermissionDenied);
        assert!(source.is_dir());
        assert!(!applications.join(APP_NAME).exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_installed_app_is_known_wherever_macos_runs_it_from() {
        assert!(is_translocated(Path::new("/private/var/folders/x/T/AppTranslocation/ABC/d/Eavesy.app")));
        assert!(!is_translocated(Path::new("/Applications/Eavesy.app")));
        let directories = [PathBuf::from("/nowhere/Applications"), PathBuf::from("/nowhere/dana/Applications")];
        assert!(is_installed_at(Path::new("/nowhere/Applications/Eavesy.app"), &directories));
        assert!(is_installed_at(Path::new("/nowhere/dana/Applications/Eavesy.app"), &directories));
        assert!(!is_installed_at(Path::new("/nowhere/dana/Downloads/Eavesy.app"), &directories));
        assert!(!is_installed_at(Path::new("/nowhere/Applications/Eavesy 2.app"), &directories));
    }

    #[test]
    fn downloads_disk_images_and_renamed_copies_use_the_installed_app() {
        let directories = [PathBuf::from(APPLICATIONS), PathBuf::from("/Users/dana/Applications")];
        let installed = Path::new("/Applications/Eavesy.app");
        for source in [
            "/Users/dana/Downloads/Eavesy.app",
            "/Users/dana/Desktop/Eavesy.app",
            "/Applications/Eavesy 2.app",
            "/Users/dana/Applications/Eavesy.app",
            "/Volumes/Eavesy/Eavesy.app",
            "/private/var/folders/x/AppTranslocation/ABC/d/Eavesy.app",
        ] {
            assert_eq!(existing_installation(&Path::new(source).join(EXE), &directories, |p| p == installed), Some(installed.into()), "{source}");
        }
        assert_eq!(existing_installation(&installed.join(EXE), &directories, |p| p == installed), None);
    }

    #[test]
    fn user_applications_is_supported_and_unrelated_bundles_are_ignored() {
        let directories = [PathBuf::from(APPLICATIONS), PathBuf::from("/Users/dana/Applications")];
        let installed = Path::new("/Users/dana/Applications/Eavesy.app");
        let source = Path::new("/Users/dana/Downloads/Eavesy.app").join(EXE);
        assert_eq!(existing_installation(&source, &directories, |p| p == installed), Some(installed.into()));
        assert_eq!(existing_installation(&installed.join(EXE), &directories, |p| p == installed), None);
        assert_eq!(existing_installation(&source, &directories, |_| false), None);
    }

    #[test]
    fn development_builds_are_not_redirected_or_offered_a_move() {
        for source in [
            "/Users/dana/eavesy/desktop/src-tauri/target/release/bundle/macos/Eavesy.app/Contents/MacOS/eavesy",
            "/Users/dana/eavesy/desktop/src-tauri/target/debug/eavesy",
        ] {
            assert_eq!(existing_installation(Path::new(source), &[PathBuf::from(APPLICATIONS)], |_| true), None);
            assert_eq!(loose_bundle(Path::new(source), None), None);
        }
    }

    #[test]
    fn local_copies_offer_installation_but_the_installed_app_does_not() {
        let user_applications = Path::new("/Users/dana/Applications");
        for source in ["/Users/dana/Downloads/Eavesy.app", "/Applications/Eavesy 2.app", "/Users/dana/Desktop/Eavesy.app"] {
            assert_eq!(loose_bundle(&Path::new(source).join(EXE), Some(user_applications)), Some(source.into()));
        }
        for source in ["/Applications/Eavesy.app", "/Users/dana/Applications/Eavesy.app"] {
            assert_eq!(loose_bundle(&Path::new(source).join(EXE), Some(user_applications)), None);
        }
    }

    #[test]
    fn symlinks_to_the_installed_bundle_do_not_cause_a_relaunch_loop() {
        let root = std::env::temp_dir().join(format!("eavesy-install-link-{}", uuid::Uuid::new_v4()));
        let applications = root.join("Applications");
        let installed = applications.join(APP_NAME);
        std::fs::create_dir_all(&installed).unwrap();
        let link = root.join(APP_NAME);
        std::os::unix::fs::symlink(&installed, &link).unwrap();
        assert_eq!(loose_bundle(&link.join(EXE), Some(&applications)), None);
        assert_eq!(existing_installation(&link.join(EXE), &[applications], |p| p == installed), None);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn locations_are_fixed_categories() {
        let cases = [
            ("/Applications/Eavesy.app/Contents/MacOS/eavesy", "applications"),
            ("/Users/dana/Applications/Eavesy.app/Contents/MacOS/eavesy", "user_applications"),
            ("/Volumes/Eavesy/Eavesy.app/Contents/MacOS/eavesy", "other_volume"),
            ("/private/var/folders/x/T/AppTranslocation/ABC/d/Eavesy.app/Contents/MacOS/eavesy", "translocated"),
            ("/Users/dana/eavesy/desktop/src-tauri/target/debug/bundle/macos/Eavesy.app/Contents/MacOS/eavesy", "build_folder"),
            ("/Users/dana/Downloads/Eavesy.app/Contents/MacOS/eavesy", "other"),
            ("/Users/dana/target/stuff/bundle/Eavesy.app/Contents/MacOS/eavesy", "other"),
            ("/Users/dana/eavesy/desktop/src-tauri/target/debug/eavesy", "unbundled"),
        ];
        for (exe, expected) in cases {
            assert_eq!(location_label(Path::new(exe)), expected, "{exe}");
        }
    }

    #[test]
    fn another_volume_is_misplaced() {
        let exe = Path::new("/Volumes/Eavesy/Eavesy.app").join(EXE);
        assert_eq!(
            classify(&exe, |_| Some(false)),
            Some(Misplaced { bundle: "/Volumes/Eavesy/Eavesy.app".into(), volume: Some("/Volumes/Eavesy".into()) })
        );
        let drive = Path::new("/Volumes/Work/Apps/Eavesy.app").join(EXE);
        assert_eq!(classify(&drive, |_| Some(false)).unwrap().volume, Some("/Volumes/Work".into()));
    }

    #[test]
    fn a_translocated_copy_is_misplaced_but_nothing_is_ejected() {
        let exe = Path::new("/private/var/folders/x/AppTranslocation/ABC/d/Eavesy.app").join(EXE);
        assert_eq!(classify(&exe, |_| Some(true)).unwrap().volume, None);
    }

    #[test]
    fn the_system_volume_is_fine() {
        assert_eq!(classify(&Path::new("/Applications/Eavesy.app").join(EXE), |_| Some(true)), None);
        assert_eq!(classify(Path::new("/Users/me/eavesy/desktop/src-tauri/target/debug/eavesy"), |_| Some(false)), None);
    }

    /// A scratch disk image, detached and deleted even if the test fails.
    struct ScratchImage {
        root: PathBuf,
        mount: PathBuf,
    }

    impl ScratchImage {
        fn mount() -> Self {
            let root = std::env::temp_dir().join(format!("eavesy-dmg-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&root).unwrap();
            let scratch = ScratchImage { mount: root.join("mount"), root };
            let image = scratch.root.join("test.dmg");
            let hdiutil = |args: &[&std::ffi::OsStr]| Command::new("hdiutil").args(args).status().unwrap().success();
            assert!(hdiutil(&["create".as_ref(), "-quiet".as_ref(), "-size".as_ref(), "2m".as_ref(), "-fs".as_ref(), "HFS+".as_ref(), image.as_os_str()]));
            assert!(hdiutil(&[
                "attach".as_ref(),
                "-quiet".as_ref(),
                "-nobrowse".as_ref(),
                "-readonly".as_ref(),
                "-mountpoint".as_ref(),
                scratch.mount.as_os_str(),
                image.as_os_str(),
            ]));
            scratch
        }
    }

    impl Drop for ScratchImage {
        fn drop(&mut self) {
            let _ = Command::new("hdiutil").args(["detach", "-quiet", "-force"]).arg(&self.mount).status();
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn a_mounted_disk_image_is_on_another_volume_than_temp() {
        let image = ScratchImage::mount();
        assert_eq!(same_volume(&image.mount, &std::env::temp_dir()), Some(false));
        assert_eq!(same_volume(&image.root, &std::env::temp_dir()), Some(true));
        assert!(mounted_disk_image(&image.mount));
        assert!(!mounted_disk_image(Path::new("/")));
    }

    #[test]
    fn an_unreadable_location_is_judged_by_its_path() {
        let dmg = Path::new("/Volumes/Eavesy/Eavesy.app").join(EXE);
        assert!(classify(&dmg, |_| None).is_some());
        assert_eq!(classify(&Path::new("/Applications/Eavesy.app").join(EXE), |_| None), None);
    }

    #[test]
    fn only_listed_mount_points_count_as_disk_images() {
        let plist = "<dict>\n\t<key>mount-point</key>\n\t<string>/Volumes/Eavesy</string>\n</dict>";
        assert!(lists_mount_point(plist, Path::new("/Volumes/Eavesy")));
        assert!(!lists_mount_point(plist, Path::new("/Volumes/Eavesy 1")));
        assert!(!lists_mount_point(plist, Path::new("/Volumes/Work")));
        let amp = "<key>mount-point</key>\n<string>/Volumes/A &amp; B</string>";
        assert!(lists_mount_point(amp, Path::new("/Volumes/A & B")));
    }

    #[test]
    fn only_permission_failures_ask_for_a_password() {
        assert!(needs_admin("ditto: /Applications/Eavesy.app: Permission denied"));
        assert!(!needs_admin("ditto: No space left on device"));
    }

    #[test]
    fn the_admin_command_passes_source_target_and_owner_in_order() {
        let command = admin_command(Path::new("/Volumes/E/Eavesy.app"), Path::new("/Applications/Eavesy.app"), Some("501:20"));
        assert!(command.starts_with("do shell script \"/bin/sh -c "));
        assert!(command.ends_with(" sh '/Volumes/E/Eavesy.app' '/Applications/Eavesy.app' '501:20'\" with administrator privileges"));
        assert!(admin_command(Path::new("/a.app"), Path::new("/b.app"), None).contains(" '/b.app' ''\""));
    }

    #[test]
    fn cancelling_the_password_prompt_is_not_an_error() {
        assert_eq!(admin_copy_outcome(true, ""), Ok(true));
        assert_eq!(admin_copy_outcome(false, "execution error: User canceled. (-128)"), Ok(false));
        assert_eq!(admin_copy_outcome(false, "  "), Err("copying to Applications failed".into()));
        assert_eq!(admin_copy_outcome(false, "ditto: no space\n"), Err("ditto: no space".into()));
    }

    #[test]
    fn quoting_survives_awkward_paths() {
        assert_eq!(shell_quote("/Volumes/Bob's/Eavesy.app"), r"'/Volumes/Bob'\''s/Eavesy.app'");
        assert_eq!(applescript_string(r#"a "b" \c"#), r#""a \"b\" \\c""#);
    }

    #[test]
    fn an_atomic_local_move_leaves_no_duplicate_or_staging() {
        let root = std::env::temp_dir().join(format!("eavesy-move-test-{}", std::process::id()));
        let src = root.join("src/Eavesy 2.app");
        let dst = root.join("dst/Eavesy.app");
        std::fs::create_dir_all(src.join("Contents")).unwrap();
        std::fs::write(src.join("Contents/version"), "new").unwrap();
        std::fs::create_dir_all(dst.parent().unwrap()).unwrap();
        move_local_bundle(&src, &dst).unwrap();
        assert_eq!(std::fs::read_to_string(dst.join("Contents/version")).unwrap(), "new");
        assert!(!src.exists());
        assert_no_staging(dst.parent().unwrap());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn the_copy_script_preserves_an_existing_install_and_cleans_up() {
        let root = std::env::temp_dir().join(format!("eavesy-existing-test-{}", uuid::Uuid::new_v4()));
        let src = root.join("src/Eavesy 2.app");
        let dst = root.join("dst/Eavesy.app");
        for (bundle, version) in [(&src, "download"), (&dst, "installed")] {
            std::fs::create_dir_all(bundle.join("Contents")).unwrap();
            std::fs::write(bundle.join("Contents/version"), version).unwrap();
        }
        let output = Command::new("/bin/sh").args(["-c", COPY_SCRIPT, "sh"]).arg(&src).arg(&dst).arg("").output().unwrap();
        assert!(!output.status.success());
        assert_eq!(std::fs::read_to_string(dst.join("Contents/version")).unwrap(), "installed");
        assert_eq!(std::fs::read_to_string(src.join("Contents/version")).unwrap(), "download");
        assert_no_staging(dst.parent().unwrap());
        assert!(move_local_bundle(&src, &dst).is_err());
        assert_eq!(std::fs::read_to_string(src.join("Contents/version")).unwrap(), "download");
        assert_eq!(std::fs::read_to_string(dst.join("Contents/version")).unwrap(), "installed");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_concurrent_install_is_preserved_and_the_source_is_left_intact() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!("eavesy-install-race-{}", uuid::Uuid::new_v4()));
        let src = root.join("src/Eavesy.app");
        let dst = root.join("dst/Eavesy.app");
        let bin = root.join("bin");
        std::fs::create_dir_all(src.join("Contents")).unwrap();
        std::fs::write(src.join("Contents/version"), "download").unwrap();
        std::fs::create_dir_all(dst.parent().unwrap()).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        // Simulate Homebrew finishing an installation after our existence
        // check, while the source is safely copied into staging.
        let shim = bin.join("mv");
        std::fs::write(&shim, r#"#!/bin/sh
set -e
if [ "$1" = "-n" ]; then
  mkdir -p "$EAVESY_TEST_TARGET/Contents"
  echo installed > "$EAVESY_TEST_TARGET/Contents/version"
fi
/bin/mv "$@"
"#).unwrap();
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).unwrap();
        let output = Command::new("/bin/sh")
            .args(["-c", COPY_SCRIPT, "sh"])
            .arg(&src).arg(&dst).arg("")
            .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
            .env("EAVESY_TEST_TARGET", &dst)
            .output().unwrap();
        assert!(!output.status.success());
        assert_eq!(std::fs::read_to_string(src.join("Contents/version")).unwrap(), "download");
        assert_eq!(std::fs::read_to_string(dst.join("Contents/version")).unwrap(), "installed\n");
        assert_no_staging(dst.parent().unwrap());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_disk_image_is_copied_and_left_mounted_for_the_relauncher() {
        let image = ScratchImage::mount();
        let target = image.root.join(APP_NAME);
        let output = Command::new("/bin/sh").args(["-c", COPY_SCRIPT, "sh"]).arg(&image.mount).arg(&target).arg("").output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert!(target.is_dir());
        assert!(image.mount.is_dir());
        assert_no_staging(&image.root);
    }

    #[test]
    fn stale_staging_from_an_interruption_does_not_block_a_retry() {
        let root = std::env::temp_dir().join(format!("eavesy-stale-install-{}", uuid::Uuid::new_v4()));
        let source = root.join("source/Eavesy.app");
        std::fs::create_dir_all(source.join("Contents")).unwrap();
        std::fs::write(source.join("Contents/version"), "download").unwrap();
        let stale = root.join(".eavesy-install.stale");
        std::fs::create_dir_all(&stale).unwrap();
        std::fs::write(stale.join("keep"), "previous attempt").unwrap();
        let target = root.join(APP_NAME);
        let output = Command::new("/bin/sh").args(["-c", COPY_SCRIPT, "sh"]).arg(&source).arg(&target).arg("").output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert_eq!(std::fs::read_to_string(source.join("Contents/version")).unwrap(), "download");
        assert_eq!(std::fs::read_to_string(target.join("Contents/version")).unwrap(), "download");
        assert_eq!(std::fs::read_to_string(stale.join("keep")).unwrap(), "previous attempt");
        std::fs::remove_dir_all(root).unwrap();
    }
}

/// Refresh the running app and Finder from the icon in this installed bundle.
/// macOS can retain the previous icon when an updater replaces a bundle at
/// the same path. Called on the main thread during setup.
#[cfg(target_os = "macos")]
#[allow(deprecated, unexpected_cfgs)]
pub fn refresh_icon() {
    use tauri_nspanel::cocoa::base::{id, nil};
    use tauri_nspanel::cocoa::foundation::NSString;
    use tauri_nspanel::objc::{class, msg_send, sel, sel_impl};
    let Ok(exe) = std::env::current_exe() else { return };
    let Some(bundle) = exe.parent().and_then(|p| p.parent()).and_then(|p| p.parent()) else { return };
    if bundle.extension().and_then(|ext| ext.to_str()) != Some("app") { return; }
    let icon = bundle.join("Contents/Resources/icon.icns");
    if !icon.is_file() { return; }
    unsafe {
        let path = NSString::alloc(nil).init_str(&icon.to_string_lossy());
        let image: id = msg_send![class!(NSImage), alloc];
        let image: id = msg_send![image, initWithContentsOfFile: path];
        if image != nil {
            let application: id = msg_send![class!(NSApplication), sharedApplication];
            let _: () = msg_send![application, setApplicationIconImage: image];
            let _: () = msg_send![image, release];
        }
        let _: () = msg_send![path, release];
        let path = NSString::alloc(nil).init_str(&bundle.to_string_lossy());
        let workspace: id = msg_send![class!(NSWorkspace), sharedWorkspace];
        let _: () = msg_send![workspace, noteFileSystemChanged: path];
        let _: () = msg_send![path, release];
    }
}

#[cfg(not(target_os = "macos"))]
pub fn refresh_icon() {}
