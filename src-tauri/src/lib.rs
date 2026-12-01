mod acl;
mod backup;
mod cobian;
mod cobianmigrate;
mod simpleconfig;
mod commands;
mod core;
mod drives;
mod elevation;
mod engine;
mod filterlist;
mod filters;
mod manifest;
mod model;
mod filtercheck;
mod protocol;
mod regexcheck;
mod schedule;
mod store;
mod tasklist;
mod tray;
mod updater;
mod verify;
mod vss;

use crate::core::Core;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::webview::PageLoadEvent;
use tauri::{Manager, WindowEvent};
use tauri_plugin_autostart::MacosLauncher;

/// Passed by the autostart entry so the app starts straight to the tray.
const HIDDEN_ARG: &str = "--hidden";

/// Whether the main window still has to be shown once its page has loaded (normal, non-tray start).
static SHOW_ON_LOAD: AtomicBool = AtomicBool::new(false);

/// Lays the native title bar out right-to-left (icon and title on the right, buttons on the
/// left), as on Hebrew Windows. NOINHERITLAYOUT keeps the webview child windows unmirrored.
/// tao rewrites the extended style whenever the window is shown/hidden/maximized, so a
/// subclass puts the two bits back into every extended-style change.
fn mirror_title_bar(window: &tauri::WebviewWindow) {
    #[link(name = "user32")]
    extern "system" {
        fn GetWindowLongPtrW(hwnd: isize, index: i32) -> isize;
        fn SetWindowLongPtrW(hwnd: isize, index: i32, value: isize) -> isize;
        fn SetWindowPos(hwnd: isize, after: isize, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
    }
    #[link(name = "comctl32")]
    extern "system" {
        fn SetWindowSubclass(hwnd: isize, proc: SubclassProc, id: usize, data: usize) -> i32;
        fn DefSubclassProc(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
    }
    type SubclassProc = unsafe extern "system" fn(isize, u32, usize, isize, usize, usize) -> isize;
    #[repr(C)]
    struct StyleStruct {
        old: u32,
        new: u32,
    }
    const GWL_EXSTYLE: i32 = -20;
    const WM_STYLECHANGING: u32 = 0x007C;
    const RTL: u32 = 0x0040_0000 | 0x0010_0000; // WS_EX_LAYOUTRTL | WS_EX_NOINHERITLAYOUT
    // SWP_NOSIZE | SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED
    const FLAGS: u32 = 0x1 | 0x2 | 0x4 | 0x10 | 0x20;

    unsafe extern "system" fn keep_rtl(hwnd: isize, msg: u32, wparam: usize, lparam: isize, _: usize, _: usize) -> isize {
        if msg == WM_STYLECHANGING && wparam as i32 == GWL_EXSTYLE {
            (*(lparam as *mut StyleStruct)).new |= RTL;
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    let Ok(hwnd) = window.hwnd() else { return };
    let hwnd = hwnd.0 as isize;
    unsafe {
        SetWindowSubclass(hwnd, keep_rtl, 1, 0);
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | RTL as isize);
        SetWindowPos(hwnd, 0, 0, 0, 0, 0, FLAGS);
    }
}

/// The app started again as admin (`acl::delete_elevated`: delete backup folders, `vss::copy_open_files`:
/// copy open files from a shadow copy; `elevation`: the permanent permission's task, setting it up
/// or removing it, also from the uninstaller): does that and exits, before anything else (single
/// instance, window) starts.
pub fn elevated_delete_if_asked() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some(acl::DELETE_SWITCH) => std::process::exit(acl::elevated_main(&args[1..])),
        Some(vss::SWITCH) => std::process::exit(vss::elevated_main(&args[1..])),
        Some(elevation::TASK_SWITCH) => std::process::exit(elevation::task_main(&args[1..])),
        Some(elevation::INSTALL_SWITCH) => std::process::exit(elevation::install_main(&args[1..])),
        Some(elevation::REMOVE_SWITCH) => std::process::exit(elevation::remove_main(&args[1..])),
        Some(elevation::UNINSTALL_SWITCH) => std::process::exit(elevation::uninstall_main()),
        _ => {}
    }
}

pub fn run() {
    tauri::Builder::default()
        // Started again: by the user, or by a click on a notification (its `backuper://` address).
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| core::reopened(app, &args)))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![HIDDEN_ARG]),
        ))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let handle = app.handle().clone();
            let store = store::Store::open(app.path().app_data_dir()?);
            let core = Core::new(handle.clone(), store);
            app.manage(core.clone());

            // Keep the Windows startup entry in line with the user's choice.
            let start_with_windows = core.store.lock().unwrap().settings.start_with_windows;
            let _ = commands::apply_autostart(&handle, start_with_windows);
            // A click on a notification opens `backuper://`, which has to start this exe.
            protocol::register();

            if let Some(w) = app.get_webview_window("main") {
                mirror_title_bar(&w);
            }
            tray::create(&handle)?;
            // Started hidden, the window may stay closed for a while; the notice waits there too.
            let notice = {
                let s = core.store.lock().unwrap();
                s.notice.clone().map(|n| (n, s.settings.sound_failure.clone()))
            };
            if let Some((n, sound)) = notice {
                // The notice itself is a dialog in the window.
                crate::core::toast(&handle, n.title, n.message, &sound, core::ToastTarget::Window);
            }
            core.start();
            let updates = updater::Updates::new(handle.clone(), core.clone());
            app.manage(updates.clone());
            updates.start();
            // An update installed from the tray restarts into the tray, whatever the original args.
            let hidden = match updater::after_update(&handle, &core) {
                Some(hidden) => hidden,
                None => std::env::args().any(|a| a == HIDDEN_ARG),
            };
            // Started by a click on a notification of an earlier run of the app.
            let args: Vec<String> = std::env::args().collect();
            if let Some(target) = protocol::from_args(&args) {
                SHOW_ON_LOAD.store(true, Ordering::SeqCst);
                core::activated(&handle, &target);
            } else if !hidden {
                SHOW_ON_LOAD.store(true, Ordering::SeqCst);
                tray::show_main(&handle);
            }
            Ok(())
        })
        // Showing during setup can lose to the window that launched us (e.g. the installer's
        // finish page), so show and bring it to the front again once the page has loaded.
        .on_page_load(|webview, payload| {
            if payload.event() == PageLoadEvent::Finished
                && webview.label() == "main"
                && SHOW_ON_LOAD.swap(false, Ordering::SeqCst)
            {
                tray::show_main(webview.app_handle());
            }
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let core = window.state::<Arc<Core>>();
                if core.store.lock().unwrap().settings.close_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_snapshot,
            commands::grant_admin_permission,
            commands::revoke_admin_permission,
            commands::check_admin_permission,
            commands::save_tasks,
            commands::delete_tasks,
            commands::reorder_tasks,
            commands::run_tasks,
            commands::resume_task,
            commands::dismiss_paused,
            commands::set_full_next,
            commands::mark_status_seen,
            commands::cancel_task,
            commands::skip_totals_scan,
            commands::get_history,
            commands::clear_history,
            commands::read_log,
            commands::list_backups,
            commands::delete_backup,
            commands::folder_size,
            commands::folders_among,
            commands::disk_space,
            commands::full_space,
            commands::verify_estimate,
            commands::open_path,
            commands::preview_schedule,
            commands::check_regex,
            commands::check_filters,
            commands::save_settings,
            commands::set_autostart,
            commands::import_tasks,
            commands::export_tasks,
            commands::export_filters,
            commands::import_filters,
            commands::list_task_snapshots,
            commands::dismiss_notice,
            commands::answer_drive_prompts,
            commands::retry_delete,
            commands::backup_open_files,
            commands::dismiss_delete_problems,
            commands::test_sound,
            commands::check_updates,
            commands::install_update,
            commands::dismiss_update_prompt,
            commands::dismiss_navigate,
            commands::set_unsaved,
            commands::find_cobian_lists,
            commands::plan_cobian_takeover,
            commands::take_over_cobian,
            commands::decline_cobian_takeover,
            commands::plan_cobian_restore,
            commands::restore_cobian_names,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
