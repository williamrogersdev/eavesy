//! macOS privacy permissions beyond what the capture sidecar checks: Accessibility, Input
//! Monitoring and Notifications, a per-permission status that tells "never asked" from "denied",
//! and one command per permission that asks for it alone, behind
//! [`crate::panel::yield_for_system_prompt`] so the prompt can be clicked.

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::audio::Permissions;

/// Where a permission stands. macOS can't always say whether it has asked: Accessibility and
/// Screen Recording only report granted or not, so those are `NotGranted` until granted.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum PermissionStatus {
    Granted,
    Denied,
    /// Never asked: requesting it shows the macOS prompt.
    NotDetermined,
    /// Blocked by a device-management profile or parental controls.
    Restricted,
    /// On, but only in the apps the user chose ([`ControlAccess::SomeApps`]).
    Limited,
    /// Not granted, and macOS doesn't say whether it was asked.
    #[default]
    NotGranted,
}

impl PermissionStatus {
    pub fn from_flag(granted: bool) -> Self {
        if granted { Self::Granted } else { Self::NotGranted }
    }

    /// Reads the sidecar's `micStatus` / `speechStatus`, falling back to the plain flag for an
    /// older sidecar that doesn't send one.
    pub fn from_sidecar(status: Option<&str>, granted: bool) -> Self {
        match status {
            Some("granted") => Self::Granted,
            Some("denied") => Self::Denied,
            Some("notDetermined") => Self::NotDetermined,
            Some("restricted") => Self::Restricted,
            _ => Self::from_flag(granted),
        }
    }

    /// `IOHIDCheckAccess`: 0 granted, 1 denied, 2 unknown (never asked).
    pub fn from_hid_access(access: u32) -> Self {
        match access {
            0 => Self::Granted,
            1 => Self::Denied,
            _ => Self::NotDetermined,
        }
    }

    /// `UNAuthorizationStatus`: 0 not determined, 1 denied, 2 authorized, 3 provisional,
    /// 4 ephemeral.
    pub fn from_notification_status(status: isize) -> Self {
        match status {
            0 => Self::NotDetermined,
            1 => Self::Denied,
            2..=4 => Self::Granted,
            _ => Self::NotGranted,
        }
    }

    pub fn granted(self) -> bool {
        self == Self::Granted
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionStatuses {
    pub mic: PermissionStatus,
    pub speech: PermissionStatus,
    pub screen: PermissionStatus,
    pub accessibility: PermissionStatus,
    pub input_monitoring: PermissionStatus,
    pub notifications: PermissionStatus,
}

/// Fills in the permissions the sidecar can't see, and every status.
pub fn complete(permissions: &mut Permissions, mic_status: Option<&str>, speech_status: Option<&str>) {
    let control = control_access();
    let accessibility = control == ControlAccess::AllApps;
    let input_monitoring = input_monitoring_status();
    let notifications = notification_status();
    permissions.accessibility = accessibility;
    permissions.control_list = ControlList::current().name().to_string();
    permissions.input_monitoring = input_monitoring.granted();
    permissions.notifications = notifications.granted();
    permissions.status = PermissionStatuses {
        mic: PermissionStatus::from_sidecar(mic_status, permissions.mic),
        speech: PermissionStatus::from_sidecar(speech_status, permissions.speech),
        screen: PermissionStatus::from_flag(permissions.screen),
        accessibility: control.status(),
        input_monitoring,
        notifications,
    };
    // A sidecar run that asked for the microphone may report `mic` from the answer before the
    // status settles; trust whichever says granted.
    if permissions.mic {
        permissions.status.mic = PermissionStatus::Granted;
    }
}

/// The System Settings list that lets an app type and click for you. Apple has renamed it twice,
/// and in 27.3 changed how an app gets onto it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ControlList {
    /// macOS 26 and earlier.
    Accessibility,
    /// macOS 27.0 to 27.2.
    DeviceControl,
    /// macOS 27.3 and later. macOS shows no prompt for it and apps can't be dragged in: they are
    /// added with +, for every app ("Override System Protections") or for chosen ones. A separate
    /// list keeps the name Accessibility, for assistive apps only.
    ProtectionOverride,
}

impl ControlList {
    pub fn current() -> Self {
        static CURRENT: std::sync::OnceLock<ControlList> = std::sync::OnceLock::new();
        *CURRENT.get_or_init(|| Self::on(imp::os_version()))
    }

    fn on((major, minor): (u32, u32)) -> Self {
        match (major, minor) {
            (27, 0..=2) => Self::DeviceControl,
            (27.., _) => Self::ProtectionOverride,
            _ => Self::Accessibility,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Accessibility => "Accessibility",
            Self::DeviceControl => "Device Control and Data Access",
            Self::ProtectionOverride => "System & App Protection Override",
        }
    }

    /// Where it is, for a message that can't open it.
    pub fn path(self) -> String {
        format!("System Settings → Privacy & Security → {}", self.name())
    }
}

/// How far macOS lets Eavesy read, type and click in other apps.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ControlAccess {
    Off,
    /// macOS 27.3's "Choose Apps": keys sent to any other app are dropped without an error, and
    /// a key tap for the whole Mac hears nothing.
    SomeApps,
    AllApps,
}

impl ControlAccess {
    /// `every_app`: macOS's answer about all apps, or None before 27.3, where access is all or
    /// nothing. `trusted` alone is true as soon as one app is chosen.
    fn from_answers(trusted: bool, every_app: Option<bool>) -> Self {
        match (trusted, every_app) {
            (false, _) => Self::Off,
            (true, Some(false)) => Self::SomeApps,
            (true, _) => Self::AllApps,
        }
    }

    fn status(self) -> PermissionStatus {
        match self {
            Self::Off => PermissionStatus::NotGranted,
            Self::SomeApps => PermissionStatus::Limited,
            Self::AllApps => PermissionStatus::Granted,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Request {
    Microphone,
    Speech,
    Screen,
}

impl Request {
    pub fn sidecar_arg(self) -> &'static str {
        match self {
            Request::Microphone => "mic",
            Request::Speech => "speech",
            Request::Screen => "screen",
        }
    }
}

/// Asks for the microphone alone. Returns every permission afterwards.
#[tauri::command(async)]
pub fn request_microphone(app: AppHandle) -> Result<Permissions, String> {
    crate::audio::request_permission(app, Request::Microphone)
}

/// Asks for Speech Recognition alone (live captions and the dictation paste).
#[tauri::command(async)]
pub fn request_speech(app: AppHandle) -> Result<Permissions, String> {
    crate::audio::request_permission(app, Request::Speech)
}

/// Asks for Screen & System Audio Recording alone.
#[tauri::command(async)]
pub fn request_screen(app: AppHandle) -> Result<Permissions, String> {
    let permissions = crate::audio::request_permission(app.clone(), Request::Screen)?;
    if !permissions.screen {
        crate::permission_guide::show_after_prompt(&app, "screen");
    }
    Ok(permissions)
}

/// Shows the Accessibility prompt ("Eavesy would like to control this computer"), which offers
/// to open System Settings. macOS 27.3 has no such prompt, so there the list opens right away.
/// Returns whether Eavesy can already work in every app.
#[tauri::command(async)]
pub fn request_accessibility(app: AppHandle) -> bool {
    if accessibility_granted() {
        return true;
    }
    if ControlList::current() == ControlList::ProtectionOverride {
        if let Err(error) = crate::commands::open_privacy_settings(app, "accessibility".into()) {
            tracing::warn!("couldn't open System Settings: {error}");
        }
        return false;
    }
    crate::panel::yield_while_prompt_shows(&app, accessibility_granted);
    let granted = imp::prompt_accessibility();
    if !granted {
        crate::permission_guide::show_after_prompt(&app, "accessibility");
    }
    granted
}

/// Shows the Input Monitoring prompt (needed for the Fn / Globe shortcut). macOS applies a new
/// grant only after Eavesy relaunches; see `relaunch_app`. Returns the status now.
#[tauri::command(async)]
pub fn request_input_monitoring(app: AppHandle) -> PermissionStatus {
    request_input_monitoring_inner(&app)
}

pub fn request_input_monitoring_inner(app: &AppHandle) -> PermissionStatus {
    let status = input_monitoring_status();
    if status.granted() {
        return status;
    }
    crate::panel::yield_while_prompt_shows(app, || input_monitoring_status().granted());
    imp::request_input_monitoring();
    let status = input_monitoring_status();
    if !status.granted() {
        crate::permission_guide::show_after_prompt(app, "input_monitoring");
    }
    status
}

/// Asks to show notifications. Returns the status after the user answers.
#[tauri::command]
pub async fn request_notifications(app: AppHandle) -> PermissionStatus {
    let status = notification_status();
    if status != PermissionStatus::NotDetermined {
        return status;
    }
    let _yielded = crate::panel::yield_for_system_prompt(&app);
    let (done, answered) = tokio::sync::oneshot::channel();
    imp::request_notifications(Box::new(move || {
        let _ = done.send(());
    }));
    let _ = tokio::time::timeout(std::time::Duration::from_secs(120), answered).await;
    notification_status()
}

/// Whether Eavesy can read, type and click in every app.
pub fn accessibility_granted() -> bool {
    control_access() == ControlAccess::AllApps
}

pub fn control_access() -> ControlAccess {
    ControlAccess::from_answers(imp::accessibility_granted(), imp::every_app_allowed())
}

/// Whether keys Eavesy presses now reach the app in front.
#[cfg(target_os = "macos")]
pub fn can_type_in_front_app() -> bool {
    match control_access() {
        ControlAccess::Off => false,
        ControlAccess::AllApps => true,
        ControlAccess::SomeApps => crate::app_menu::frontmost_bundle().is_some_and(|bundle| imp::app_allowed(&bundle)),
    }
}

/// Asks macOS 27.3 for access just before its list opens. The ask shows no window there
/// (developer.apple.com/forums/thread/860570), but puts Eavesy under "Recently Requested" behind
/// the + button for a short while, which saves looking for it.
pub fn list_as_recently_requested() {
    if ControlList::current() == ControlList::ProtectionOverride {
        imp::prompt_accessibility();
    }
}

pub fn input_monitoring_status() -> PermissionStatus {
    imp::input_monitoring_status()
}

/// Whether Screen & System Audio Recording is on for Eavesy. macOS may keep reporting false
/// until Eavesy relaunches after the grant.
pub fn screen_recording_granted() -> bool {
    imp::screen_recording_granted()
}

pub fn notification_status() -> PermissionStatus {
    imp::notification_status()
}

/// "27.3.1" as (27, 3).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_version(version: &str) -> (u32, u32) {
    let mut parts = version.trim_end_matches('\0').split('.').map(|part| part.trim().parse().unwrap_or(0));
    (parts.next().unwrap_or(0), parts.next().unwrap_or(0))
}

/// The System Settings anchor for each pane `open_privacy_settings` accepts. Accessibility's
/// opens whichever [`ControlList`] this macOS has.
pub fn privacy_anchor(pane: &str) -> Option<&'static str> {
    Some(match pane {
        "microphone" => "Privacy_Microphone",
        "screen" => "Privacy_ScreenCapture",
        "accessibility" => "Privacy_Accessibility",
        "speech" => "Privacy_SpeechRecognition",
        "input_monitoring" => "Privacy_ListenEvent",
        "automation" => "Privacy_Automation",
        _ => return None,
    })
}

/// Notifications live outside Privacy & Security.
pub const NOTIFICATIONS_SETTINGS_URL: &str = "x-apple.systempreferences:com.apple.Notifications-Settings.extension";

#[cfg(target_os = "macos")]
mod imp {
    use super::PermissionStatus;
    use crate::cf::*;
    use std::ffi::c_void;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
        fn AXIsProcessTrustedWithOptions(options: CFTypeRef) -> bool;
        static kAXTrustedCheckOptionPrompt: CFTypeRef;
        fn CGRequestListenEventAccess() -> bool;
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
    }

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOHIDCheckAccess(request: u32) -> u32;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFTypeDictionaryKeyCallBacks: c_void;
        static kCFTypeDictionaryValueCallBacks: c_void;
        fn CFDictionaryCreate(
            allocator: CFTypeRef,
            keys: *const CFTypeRef,
            values: *const CFTypeRef,
            count: isize,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> CFTypeRef;
    }

    const LISTEN_EVENT: u32 = 1;

    /// (major, minor) of the running macOS; (0, 0) if it can't be read.
    pub fn os_version() -> (u32, u32) {
        let mut buf = [0u8; 32];
        let mut len = buf.len();
        let read = unsafe {
            libc::sysctlbyname(c"kern.osproductversion".as_ptr(), buf.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0)
        };
        if read != 0 {
            return (0, 0);
        }
        super::parse_version(&String::from_utf8_lossy(&buf[..len.min(buf.len())]))
    }

    /// A string constant that ApplicationServices has only from macOS 27.3 on, so it is looked up
    /// rather than linked: linking it would stop Eavesy from opening on an older Mac.
    unsafe fn new_constant(name: &std::ffi::CStr) -> Option<CFTypeRef> {
        let symbol = libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) as *const CFTypeRef;
        (!symbol.is_null()).then(|| *symbol).filter(|value| !value.is_null())
    }

    /// `AXIsProcessTrustedWithOptions` about one target, without a prompt. None before 27.3.
    unsafe fn trusted_for(target: CFTypeRef) -> Option<bool> {
        let keys = [new_constant(c"kAXTrustedCheckOptionTargetBundleIdentifier")?];
        let values = [target];
        let options = Owned(CFDictionaryCreate(
            std::ptr::null(),
            keys.as_ptr(),
            values.as_ptr(),
            1,
            &kCFTypeDictionaryKeyCallBacks,
            &kCFTypeDictionaryValueCallBacks,
        ));
        Some(AXIsProcessTrustedWithOptions(options.0))
    }

    pub fn every_app_allowed() -> Option<bool> {
        unsafe { trusted_for(new_constant(c"kAXTrustedCheckTargetAllApplications")?) }
    }

    pub fn app_allowed(bundle_id: &str) -> bool {
        unsafe {
            let bundle_id = cf_str(bundle_id);
            trusted_for(bundle_id.0).unwrap_or(false)
        }
    }

    pub fn accessibility_granted() -> bool {
        unsafe { AXIsProcessTrusted() }
    }

    pub fn prompt_accessibility() -> bool {
        unsafe {
            let keys = [kAXTrustedCheckOptionPrompt];
            let values = [kCFBooleanTrue];
            let options = Owned(CFDictionaryCreate(
                std::ptr::null(),
                keys.as_ptr(),
                values.as_ptr(),
                1,
                &kCFTypeDictionaryKeyCallBacks,
                &kCFTypeDictionaryValueCallBacks,
            ));
            AXIsProcessTrustedWithOptions(options.0)
        }
    }

    pub fn screen_recording_granted() -> bool {
        unsafe { CGPreflightScreenCaptureAccess() }
    }

    pub fn input_monitoring_status() -> PermissionStatus {
        PermissionStatus::from_hid_access(unsafe { IOHIDCheckAccess(LISTEN_EVENT) })
    }

    pub fn request_input_monitoring() {
        unsafe {
            CGRequestListenEventAccess();
        }
    }

    /// `UNUserNotificationCenter` throws when the process isn't an app bundle (`cargo run`,
    /// tests), so outside one notifications count as not granted and are never requested.
    fn in_app_bundle() -> bool {
        use objc2_foundation::NSBundle;
        let bundle = NSBundle::mainBundle();
        bundle.bundleIdentifier().is_some() && bundle.bundlePath().to_string().ends_with(".app")
    }

    pub fn notification_status() -> PermissionStatus {
        use block2::RcBlock;
        use objc2_user_notifications::{UNNotificationSettings, UNUserNotificationCenter};
        use std::ptr::NonNull;

        if !in_app_bundle() {
            return PermissionStatus::NotGranted;
        }
        let (send, receive) = std::sync::mpsc::channel();
        let block = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
            let status = unsafe { settings.as_ref() }.authorizationStatus();
            let _ = send.send(status.0);
        });
        UNUserNotificationCenter::currentNotificationCenter().getNotificationSettingsWithCompletionHandler(&block);
        receive
            .recv_timeout(std::time::Duration::from_secs(2))
            .map(PermissionStatus::from_notification_status)
            .unwrap_or(PermissionStatus::NotGranted)
    }

    pub fn request_notifications(answered: Box<dyn FnOnce() + Send>) {
        use block2::RcBlock;
        use objc2::runtime::Bool;
        use objc2_foundation::NSError;
        use objc2_user_notifications::{UNAuthorizationOptions, UNUserNotificationCenter};
        use std::sync::Mutex;

        if !in_app_bundle() {
            answered();
            return;
        }
        let answered = Mutex::new(Some(answered));
        let block = RcBlock::new(move |_granted: Bool, _error: *mut NSError| {
            if let Some(answered) = answered.lock().ok().and_then(|mut answered| answered.take()) {
                answered();
            }
        });
        UNUserNotificationCenter::currentNotificationCenter().requestAuthorizationWithOptions_completionHandler(
            UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound | UNAuthorizationOptions::Badge,
            &block,
        );
    }
}

/// The microphone and the screen have no switches here: the desktop asks when
/// a screen is shared. Pressing keys is the one thing to allow beforehand.
#[cfg(target_os = "linux")]
mod imp {
    use super::PermissionStatus;
    pub fn os_version() -> (u32, u32) {
        (0, 0)
    }
    pub fn every_app_allowed() -> Option<bool> {
        None
    }
    pub fn accessibility_granted() -> bool {
        crate::linux::paste::allowed()
    }
    pub fn prompt_accessibility() -> bool {
        // The answer can take a while, and the caller may be drawing windows.
        std::thread::spawn(|| {
            if let Err(error) = crate::linux::paste::ask() {
                tracing::info!("pasting not allowed: {error}");
            }
        });
        accessibility_granted()
    }
    pub fn screen_recording_granted() -> bool {
        true
    }
    pub fn input_monitoring_status() -> PermissionStatus {
        PermissionStatus::Granted
    }
    pub fn request_input_monitoring() {}
    pub fn notification_status() -> PermissionStatus {
        PermissionStatus::Granted
    }
    pub fn request_notifications(answered: Box<dyn FnOnce() + Send>) {
        answered();
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod imp {
    use super::PermissionStatus;
    pub fn os_version() -> (u32, u32) {
        (0, 0)
    }
    pub fn every_app_allowed() -> Option<bool> {
        None
    }
    pub fn accessibility_granted() -> bool {
        true
    }
    pub fn prompt_accessibility() -> bool {
        true
    }
    pub fn screen_recording_granted() -> bool {
        true
    }
    pub fn input_monitoring_status() -> PermissionStatus {
        PermissionStatus::Granted
    }
    pub fn request_input_monitoring() {}
    pub fn notification_status() -> PermissionStatus {
        PermissionStatus::Granted
    }
    pub fn request_notifications(answered: Box<dyn FnOnce() + Send>) {
        answered();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sidecar_statuses_tell_never_asked_from_denied() {
        assert_eq!(PermissionStatus::from_sidecar(Some("notDetermined"), false), PermissionStatus::NotDetermined);
        assert_eq!(PermissionStatus::from_sidecar(Some("denied"), false), PermissionStatus::Denied);
        assert_eq!(PermissionStatus::from_sidecar(Some("restricted"), false), PermissionStatus::Restricted);
        assert_eq!(PermissionStatus::from_sidecar(None, true), PermissionStatus::Granted);
        assert_eq!(PermissionStatus::from_sidecar(None, false), PermissionStatus::NotGranted);
    }

    #[test]
    fn the_control_list_follows_apples_renames() {
        let name = |version| ControlList::on(parse_version(version)).name();
        assert_eq!(name("26.4"), "Accessibility");
        assert_eq!(name("27.0"), "Device Control and Data Access");
        assert_eq!(name("27.2.1\0"), "Device Control and Data Access");
        assert_eq!(name("27.3"), "System & App Protection Override");
        assert_eq!(name("28.0"), "System & App Protection Override");
        // Unreadable: the oldest name, whose prompt says what to do.
        assert_eq!(name(""), "Accessibility");
    }

    #[test]
    fn chosen_apps_only_is_not_full_access() {
        // Trusted turns true as soon as one app is chosen.
        assert_eq!(ControlAccess::from_answers(true, Some(false)), ControlAccess::SomeApps);
        assert_eq!(ControlAccess::from_answers(true, Some(true)), ControlAccess::AllApps);
        assert_eq!(ControlAccess::from_answers(true, None), ControlAccess::AllApps);
        assert_eq!(ControlAccess::from_answers(false, Some(false)), ControlAccess::Off);
        assert_eq!(ControlAccess::SomeApps.status(), PermissionStatus::Limited);
        assert!(!PermissionStatus::Limited.granted());
    }

    #[test]
    fn system_codes_map_to_statuses() {
        assert_eq!(PermissionStatus::from_hid_access(0), PermissionStatus::Granted);
        assert_eq!(PermissionStatus::from_hid_access(1), PermissionStatus::Denied);
        assert_eq!(PermissionStatus::from_hid_access(2), PermissionStatus::NotDetermined);
        assert_eq!(PermissionStatus::from_notification_status(0), PermissionStatus::NotDetermined);
        assert_eq!(PermissionStatus::from_notification_status(1), PermissionStatus::Denied);
        assert_eq!(PermissionStatus::from_notification_status(3), PermissionStatus::Granted);
    }

    #[test]
    fn statuses_serialize_for_the_bridge() {
        let json = serde_json::to_value(PermissionStatuses::default()).unwrap();
        assert_eq!(json["inputMonitoring"], "notGranted");
        assert_eq!(serde_json::to_value(PermissionStatus::NotDetermined).unwrap(), "notDetermined");
    }

    #[test]
    fn privacy_panes_include_input_monitoring_and_automation() {
        assert_eq!(privacy_anchor("input_monitoring"), Some("Privacy_ListenEvent"));
        assert_eq!(privacy_anchor("automation"), Some("Privacy_Automation"));
        assert_eq!(privacy_anchor("speech"), Some("Privacy_SpeechRecognition"));
        assert_eq!(privacy_anchor("camera"), None);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn notifications_outside_an_app_bundle_are_not_granted_and_never_crash() {
        assert_eq!(notification_status(), PermissionStatus::NotGranted);
    }

    #[test]
    fn requests_map_to_one_sidecar_flag_each() {
        assert_eq!(Request::Microphone.sidecar_arg(), "mic");
        assert_eq!(Request::Speech.sidecar_arg(), "speech");
        assert_eq!(Request::Screen.sidecar_arg(), "screen");
    }
}
