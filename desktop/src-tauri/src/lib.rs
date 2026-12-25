// Windows builds compile the Mac-only helpers without calling them until each one is ported.
#![cfg_attr(not(target_os = "macos"), allow(dead_code, unused_imports, unused_mut, unused_variables))]

mod agent_level;
mod agent_open;
mod agents;
mod assistant;
mod translation;
mod telemetry;
mod app_menu;
mod audio;
mod audio_upload;
mod base_url;
mod captions;
mod capture_sync;
#[cfg(target_os = "linux")]
mod linux;
mod live;
mod live_transcript;
mod live_edit;
mod live_typing;
mod local_mcp;
#[cfg(target_os = "macos")]
mod workspace_mcp;
mod visual;
mod came_from;
mod commands;
mod diagnostics;
mod fs_writer;
mod fs_watcher;
mod work_queue;
mod history_search;
#[cfg(target_os = "macos")]
mod fn_key;
mod frame;
mod front_window;
mod shortcut_conflicts;
mod hotkeys;
#[cfg(target_os = "macos")]
mod key_window;
mod hud;
mod imports;
mod install_location;
mod stray_copies;
#[cfg(target_os = "macos")]
mod cf;
mod cmd;
mod clipboard;
mod downloads;
mod cloud_pull;
mod dictate;
mod dictation;
mod mac_link;
mod machine;
mod meeting_attachments;
mod meeting_bar;
mod meeting_watch;
mod make_room;
mod moments;
mod panel;
mod permission_guide;
mod permissions;
mod placement;
mod projects;
mod recovery;
mod screen_context;
mod screenshot_watcher;
mod lazy_panel;
mod sessions;
mod performance;
mod settings;
mod settings_window;
mod security;
mod sidecar_trust;
mod sounds;
mod spotlight;
mod history;
mod store;
mod sync;
mod sqlite;
mod standby;
mod transcribe;
mod walkthrough;
mod wording;
mod walkthrough_agent;
mod learning;
mod paste_learning;
mod tray;
mod ui;
mod updates;
mod vocabulary;
mod voice_mode;
mod writing;
mod snippets;
mod form_fill;

use tauri::{Emitter, Manager};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Claude Code hooks run this binary; they must not start the app.
    if agents::hook::maybe_run() { return; }
    #[cfg(target_os = "macos")]
    if workspace_mcp::maybe_run() { return; }
    if walkthrough_agent::maybe_run() { return; }
    #[cfg(target_os = "linux")]
    linux::choose_display();
    let _error_reporting = telemetry::init();
    #[cfg(target_os = "macos")]
    match install_location::open_existing_installation() {
        Ok(true) => return,
        Ok(false) => {}
        Err(message) => {
            install_location::show_launch_error(&message);
            return;
        }
    }
    // Before Eavesy comes forward as it starts, so it can give the keyboard back.
    #[cfg(target_os = "macos")]
    app_menu::note_activated(std::ptr::null_mut());
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            hotkeys::show_launcher(app);
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_os::init())
        .manage(fs_watcher::WatcherManager::default())
        .manage(screenshot_watcher::ScreenshotWatcher::default())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build());

    #[cfg(target_os = "macos")]
    {
        builder = builder.plugin(tauri_nspanel::init());
    }

    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    builder
        .manage(audio::Captures::default())
        .invoke_handler(tauri::generate_handler![
            audio::start_capture,
            #[cfg(target_os = "macos")]
            agent_level::agent_levels,
            #[cfg(target_os = "macos")]
            agent_level::set_agent_level,
            live_transcript::live_transcript,
            commands::set_live_captions,
            commands::set_snapshots,
            store::mark_recording,
            performance::set_delivery_mode,
            writing::change_writing,
            performance::recording_bytes,
            performance::original_transcript,
            performance::note_offsets,
            commands::set_type_as_you_talk,
            agents::agents_state,
            agents::defaults::agent_defaults,
            agents::connect::claude_code_status,
            agents::connect::connect_claude_code,
            agents::connect::sign_in_claude_code,
            agents::connect::connect_computer,
            agents::agents_send,
            agents::agents_decide,
            agents::agents_later,
            agents::agents_dismiss,
            agents::agents_repeat,
            agents::agents_edit,
            agents::agents_edit_done,
            agents::agents_left,
            agents::agents_typing,
            agents::agents_talk,
            agents::agents_rendered,
            agents::agents_open,
            agents::set_agent_speak_finished,
            agents::set_agent_voice,
            agents::set_agent_codex,
            agents::set_agent_hold,
            agents::remote::agents_answer,
            agents::remote::set_agent_messages,
            mac_link::set_cloud_access,
            machine::machine_inventory,
            machine::machine_clean,
            machine::machine_worktree_details,
            machine::machine_worktree_size,
            machine::machine_repo_prs,
            machine::machine_open_worktree,
            machine::machine_open_pr,
            assistant::assistant_state,
            assistant::set_assistant_mode,
            assistant::set_trusted_agent_folders,
            assistant::assistant_card_decide,
            assistant::assistant_activity,
            assistant::thread::assistant_thread,
            assistant::thread::assistant_send,
            assistant::thread::assistant_stop,
            assistant::thread::assistant_repeat,
            assistant::style::set_assistant_style,
            assistant::style::set_assistant_voice,
            assistant::style::assistant_voices,
            assistant::memory::assistant_memory,
            assistant::memory::assistant_forget,
            assistant::memory::assistant_forget_all,
            assistant::memory::set_assistant_memory,
            assistant::memory::open_assistant_memory,
            assistant::memory::assistant_undo_merge,
            assistant::memory::assistant_keep_merge,
            assistant::thread::set_assistant_off_record,
            assistant::thread::assistant_dont_remember,
            assistant::thread::assistant_taught,
            assistant::rules::assistant_rules,
            assistant::rules::add_assistant_rule,
            assistant::rules::remove_assistant_rule,
            assistant::rules::add_assistant_instruction,
            assistant::rules::remove_assistant_instruction,
            assistant::rules::accept_assistant_rule_change,
            assistant::rules::discard_assistant_rule_change,
            assistant::rules::open_assistant_rules,
            assistant::voice::hud_assistant,
            assistant::voice::assistant_talk,
            assistant::voice::assistant_open,
            assistant::thread::assistant_clear,
            assistant::brief::assistant_briefs,
            assistant::brief::assistant_forget_brief,
            assistant::brief::assistant_forget_briefs,
            commands::set_capture_sounds,
            meeting_watch::set_auto_record_meetings,
            meeting_watch::answer_meeting_prompt,
            meeting_bar::menu_bar_meeting,
            meeting_bar::open_meeting_link,
            meeting_bar::close_meeting_card,
            meeting_bar::fit_meeting_card,
            commands::set_hud_look,
            commands::set_hud_style,
            commands::set_hud_visibility,
            commands::resize_meeting_control,
            commands::hud_options,
            commands::hud_capture_menu,
            commands::hud_expand,
            commands::hud_meeting_open,
            commands::hud_ask_eavesy,
            commands::focus_hud_input,
            commands::release_hud_input,
            sessions::sessions_badge,
            sessions::sessions_overview,
            sessions::sessions_focus,
            sessions::toggle_overview,
            sessions::close_overview,
            sessions::fit_overview,
            sessions::overview_ready,
            commands::set_dictation_in_panel,
            commands::ack_dictation_text,
            audio::start_screen_capture,
            audio::skip_screen_countdown,
            audio::set_screen_recording_paused,
            audio::cancel_screen_countdown,
            audio::stop_capture,
            audio::cancel_capture,
            audio::capture_state,
            audio::check_permissions,
            visual::capture_screenshot,
            visual::capture_media,
            visual::capture_thumbnail,
            visual::copy_capture_media,
            screen_context::capture_screen_context,
            screen_context::save_screen_context,
            screen_context::discard_screen_context,
            walkthrough::recording_context,
            walkthrough::retry_walkthrough,
            walkthrough::recording_moments,
            moments::toggle_marking,
            moments::set_marking_tool,
            moments::stop_marking,
            moments::mark_element,
            moments::mark_area,
            moments::undo_mark,
            moments::marking_state,
            visual::paste_clip,
            imports::import_files,
            imports::save_image_bytes,
            imports::save_note,
            imports::paste_to_composer,
            imports::delete_capture,
            imports::open_recordings_folder,
            clipboard::clipboard_list,
            clipboard::clipboard_item,
            clipboard::clipboard_use,
            clipboard::clipboard_use_capture,
            clipboard::capture_library_id,
            clipboard::clipboard_save,
            clipboard::downloads_list,
            clipboard::download_item,
            clipboard::clipboard_use_download,
            clipboard::clipboard_drag_download,
            clipboard::clipboard_drag_capture,
            clipboard::clipboard_drag_clip,
            clipboard::clipboard_delete,
            clipboard::clipboard_restore,
            clipboard::clipboard_clear,
            clipboard::show_clipboard,
            clipboard::hide_clipboard,
            clipboard::clipboard_ready,
            clipboard::set_clipboard_history,
            clipboard::set_clipboard_exclusions,
            clipboard::clipboard_extract,
            clipboard::clipboard_combine,
            spotlight::spotlight_snapshot,
            spotlight::spotlight_refresh_apps,
            spotlight::spotlight_search_files,
            spotlight::spotlight_open_app,
            spotlight::spotlight_open_file,
            spotlight::spotlight_open_url,
            spotlight::spotlight_toggle_favorite,
            spotlight::spotlight_record_usage,
            spotlight::spotlight_hide,
            spotlight::spotlight_show,
            spotlight::spotlight_fit,
            spotlight::export_activity,
            local_mcp::get_local_mcp_info,
            local_mcp::set_workspace_stdio,
            local_mcp::set_agent_secrets,
            screenshot_watcher::get_screenshot_folder,
            screenshot_watcher::set_auto_import_screenshots,
            fs_writer::write_meeting_folder,
            fs_writer::set_root_folder,
            fs_writer::reveal_in_finder,
            commands::copy_text,
            translation::translation_request,
            commands::paste_to_frontmost,
            learning::dictionary_request,
            learning::snippets_request,
            learning::correct_recording,
            commands::hide_panel,
            commands::list_recordings,
            commands::cancel_history_search,
            commands::get_recording,
            commands::get_settings,
            commands::set_launcher_position,
            commands::get_setup_status,
            commands::complete_setup,
            commands::setup_step_shown,
            commands::set_hotkey,
            store::dictation_draft,
            hotkeys::save_app_shortcut,
            hotkeys::test_shortcut,
            hotkeys::shortcut_errors,
            commands::check_hotkey,
            commands::check_all_hotkeys,
            commands::release_system_shortcut,
            commands::get_hotkey_defaults,
            commands::reset_hotkey,
            commands::reset_all_hotkeys,
            commands::fn_status,
            commands::open_keyboard_settings,
            commands::set_panel_pinned,
            commands::get_hud_state,
            commands::save_preview_transcript,
            commands::focus_preview_editor,
            commands::release_preview_editor,
            commands::update_live_preview_edit,
            commands::sync_status,
            commands::show_settings,
            settings_window::close_settings_window,
            commands::pair_device,
            commands::show_launcher,
            commands::show_capture,
            commands::show_launcher_search,
            commands::dismiss_hud,
            commands::peek_hud,
            commands::restyle_dictation,
            commands::replace_dictation,
            commands::hud_painted,
            commands::close_hud,
            commands::tuck_hud,
            commands::account_info,
            projects::list_projects,
            projects::account_call,
            projects::agent_transcript,
            projects::meeting_overview,
            projects::ask_meeting,
            projects::set_project_choice,
            front_window::front_window,
            commands::disconnect_account,
            commands::open_web_app,
            commands::open_meeting,
            commands::show_setup,
            commands::cancel_pairing,
            commands::open_privacy_settings,
            commands::relaunch_app,
            commands::show_notice,
            commands::suspend_hotkeys,
            panel::resize_panel,
            panel::set_setup_layout,
            updates::install_update,
            updates::check_for_updates,
            updates::get_app_info,
            permissions::request_microphone,
            permissions::request_speech,
            permissions::request_screen,
            permissions::request_accessibility,
            permissions::request_input_monitoring,
            permissions::request_notifications,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            assistant::init(&handle);
            // Check the capture engine's signature now, off the main thread, so the first capture doesn't wait.
            if let Some(engine) = std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.join(audio::ENGINE))).filter(|path| path.exists()) {
                sidecar_trust::warm(engine);
            }

            // Before any portal is asked for anything: they know Eavesy by this file.
            #[cfg(target_os = "linux")]
            {
                linux::paste::install(app.handle());
                if let Err(error) = linux::desktop_entry::install() {
                    telemetry::capture("linux.desktop_entry", &error);
                }
            }

            if let Err(error) = sqlite::initialize(&handle) {
                telemetry::capture("sqlite.initialize", &error);
                return Err(std::io::Error::other(error).into());
            }
            // Eavesy's conversation, as it was when the app last quit.
            assistant::thread::restore(&handle);

            if let Err(e) = panel::install(&handle) {
                telemetry::capture("panel.install", &e);
            }

            #[cfg(not(target_os = "macos"))]
            if let Some(win) = handle.get_webview_window("main") {
                let app_for_blur = handle.clone();
                win.on_window_event(move |event| {
                    if let tauri::WindowEvent::Focused(false) = event {
                        if !panel::is_pinned() {
                            let _ = panel::hide(&app_for_blur);
                        }
                    }
                });
            }

            if let Some(win) = handle.get_webview_window("hud") {
                let app_for_geometry = handle.clone();
                win.on_window_event(move |event| {
                    match event {
                        tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                            hud::geometry_changed(&app_for_geometry);
                        }
                        tauri::WindowEvent::DragDrop(drop_event) => match drop_event {
                            tauri::DragDropEvent::Enter { .. } => {
                                let _ = app_for_geometry.emit_to("hud", "hud:drag", true);
                            }
                            tauri::DragDropEvent::Leave => {
                                let _ = app_for_geometry.emit_to("hud", "hud:drag", false);
                            }
                            tauri::DragDropEvent::Drop { paths, .. } => {
                                let _ = app_for_geometry.emit_to("hud", "hud:drag", false);
                                let app_for_drop = app_for_geometry.clone();
                                let paths = paths.clone();
                                tauri::async_runtime::spawn_blocking(move || {
                                    let mut added = 0usize;
                                    let mut images = 0usize;
                                    let mut first_error: Option<String> = None;
                                    for path in &paths {
                                        let is_image = imports::classify(path) == Some(imports::Kind::Image);
                                        match imports::import_path(&app_for_drop, path, false) {
                                            Ok(_) => {
                                                added += 1;
                                                if is_image { images += 1; }
                                            }
                                            Err(err) if first_error.is_none() => first_error = Some(err),
                                            Err(_) => {}
                                        }
                                    }
                                    if added > 0 {
                                        let _ = app_for_drop.emit("recordings:updated", ());
                                    }
                                    let _ = app_for_drop.emit_to(
                                        "hud",
                                        "hud:dropped",
                                        serde_json::json!({ "added": added, "images": images, "error": first_error }),
                                    );
                                });
                            }
                            _ => {}
                        },
                        _ => {}
                    }
                });
            }

            install_location::refresh_icon();
            hud::set_state(&handle, hud::HudState::idle());

            if let Err(e) = app_menu::install(&handle) {
                telemetry::capture("app_menu.install", &e.to_string());
            }

            if let Err(e) = tray::install(&handle) {
                telemetry::capture("tray.install", &e.to_string());
            }

            let settings = settings::load(&handle);

            match fs_writer::recordings_root(&handle).and_then(|root| {
                handle
                    .state::<fs_watcher::WatcherManager>()
                    .replace(handle.clone(), root)
                    .map_err(|error| error.to_string())
            }) {
                Ok(()) => {}
                Err(error) => {
                    telemetry::capture("filesystem.watch.start", &error);
                }
            }
            screenshot_watcher::start(&handle);
            clipboard::start(&handle);
            if let Err(e) = spotlight::install(&handle) {
                telemetry::capture("spotlight.install", &e);
            }
            spotlight::warm_cache(handle.clone());
            local_mcp::spawn(handle.clone());
            sessions::start(&handle);
            walkthrough::recover(&handle);
            // A spare capture engine, so the first dictation does not wait for one.
            audio::prepare_standby(&handle);
            audio::prepare_speech_model(&handle);
            let (settings, moved) = hotkeys::migrate_defaults(&handle, settings);
            let failures = hotkeys::register_all(&handle, &settings);
            #[cfg(target_os = "macos")]
            hotkeys::watch_apps(&handle);
            let notes = moved;
            if let Some(body) = hotkeys::startup_notice(&failures, &notes) {
                if !failures.is_empty() { telemetry::capture("hotkeys.register", &body); }
                use tauri_plugin_notification::NotificationExt;
                let title = match failures.len() {
                    0 => "Eavesy changed a shortcut",
                    1 => "Eavesy couldn't set a shortcut",
                    _ => "Eavesy couldn't set your shortcuts",
                };
                let _ = handle.notification().builder().title(title).body(body).show();
            }
            hotkeys::notice_app_conflicts(&handle);
            hotkeys::report_bindings(&handle, &failures);

            let location = install_location::label();
            telemetry::track(
                "app_launched",
                serde_json::json!({
                    "install_location": location,
                    "previous_version": telemetry::previous_version(location),
                    "setup_completed": settings.setup_completed,
                    "paired": settings::device_token(&handle).is_some(),
                }),
            );

            // Signed in or not: some permissions restart Eavesy partway through setup.
            if !settings.setup_completed {
                hotkeys::show_launcher(&handle);
            }

            #[cfg(target_os = "macos")]
            install_location::offer_move_on_launch(&handle);
            #[cfg(target_os = "macos")]
            stray_copies::clean_up_in_background();
            #[cfg(desktop)]
            updates::check_in_background(&handle);
            vocabulary::refresh(&handle);
            agents::start(&handle);

            tauri::async_runtime::spawn(live_transcript::run(handle.clone()));
            meeting_watch::start(&handle);
            tauri::async_runtime::spawn(live::run(handle.clone()));
            tauri::async_runtime::spawn(mac_link::run(handle.clone()));
            let sync_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = sync::run(sync_handle).await {
                    telemetry::capture("sync.run", &format!("{e:?}"));
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while running Eavesy")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            match event {
                tauri::RunEvent::Reopen { .. } => hotkeys::show_launcher(app),
                tauri::RunEvent::Ready => app_menu::go_back_when_idle(app),
                tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::Destroyed, .. } if label == "settings" => {
                    app_menu::go_back_when_idle(app);
                }
                _ => {}
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (app, event);
        });
}
