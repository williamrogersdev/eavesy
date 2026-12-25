//! Preferences use a normal, resizable window, independent of the capture panel.
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

pub fn show(app: &AppHandle) -> Result<(), String> {
    open(app, None)
}

/// The sections Settings knows (`SETTINGS_SECTIONS` in web/src/lib/desktop/bridge.ts).
const SECTIONS: &[&str] = &[
    "capture", "meetings", "pill", "dictation", "transcription", "dictionary", "shortcuts", "prompts", "projects", "assistant", "machine",
    "permissions", "account",
];

/// Opens Settings on one section, the same way the panel does: through the
/// `eavesy.settings.section` key that Settings reads when it starts or gets focus.
pub fn show_section(app: &AppHandle, section: &str) -> Result<(), String> {
    open(app, Some(section_script(section)?))
}

/// Sets the key once per window: the script also runs on every reload, and a
/// reload shouldn't send you back to this section.
fn section_script(section: &str) -> Result<String, String> {
    if !SECTIONS.contains(&section) {
        return Err(format!("unknown settings section '{section}'"));
    }
    Ok(format!(
        "try {{ if (!sessionStorage.getItem('eavesy.settings.asked')) {{ sessionStorage.setItem('eavesy.settings.asked', '1'); localStorage.setItem('eavesy.settings.section', JSON.stringify({{ section: '{section}', at: Date.now() }})); }} }} catch {{}}"
    ))
}

fn open(app: &AppHandle, section: Option<String>) -> Result<(), String> {
    // The panel floats above ordinary windows, Settings included.
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || crate::app_menu::present(&handle));
    if let Some(window) = app.get_webview_window("settings") {
        let _ = window.unminimize();
        if let Some(script) = &section {
            // The window has already used its one-shot flag, so clear it first. Settings looks for
            // the key again on focus; this focus event covers a window that already has it.
            let _ = window.eval(format!("try {{ sessionStorage.removeItem('eavesy.settings.asked'); }} catch {{}} {script} window.dispatchEvent(new Event('focus'));"));
        }
        #[cfg(target_os = "linux")]
        return crate::linux::windows::show_with_keyboard(&window).map_err(|error| error.to_string());
        #[cfg(not(target_os = "linux"))]
        {
            window.show().map_err(|error| error.to_string())?;
            return window.set_focus().map_err(|error| error.to_string());
        }
    }
    let mut builder = WebviewWindowBuilder::new(app, "settings", WebviewUrl::App("settings.html".into()));
    if let Some(script) = &section {
        builder = builder.initialization_script(script);
    }
    let builder = builder
        .title("Eavesy Settings")
        .inner_size(880.0, 680.0)
        .min_inner_size(640.0, 480.0)
        .resizable(true)
        .center();
    // Like System Settings: no title bar strip, the traffic lights sit over the
    // sidebar, and the page draws (and drags) the window's top edge.
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    let window = builder.build().map_err(|error| error.to_string())?;
    #[cfg(target_os = "linux")]
    let _ = crate::linux::windows::show_with_keyboard(&window);
    #[cfg(not(target_os = "linux"))]
    drop(window);
    Ok(())
}

#[tauri::command]
pub fn close_settings_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("settings") {
        window.close().map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn section_script_takes_only_known_sections_and_runs_once() {
        let script = section_script("machine").unwrap();
        assert!(script.contains("section: 'machine'"));
        assert!(script.contains("sessionStorage.getItem('eavesy.settings.asked')"));
        assert!(section_script("a'); alert(1); ('").is_err());
        assert!(section_script("").is_err());
    }
}
