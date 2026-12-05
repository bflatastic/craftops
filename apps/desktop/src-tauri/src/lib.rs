//! Native shell for the CraftOps desktop client. Jobs run in the separate CraftOps service;
//! this process only hosts the webview, the tray, and keychain access.

mod menu;
mod secrets;

use tauri::WindowEvent;

/// The key a CraftOps server running on this computer leaves in its data folder (orchestrator `main.ts`), so pairing
/// with it needs no typed code. `None` when no such server is running, or when it uses a non-default data folder.
#[tauri::command]
fn local_pairing_key(app: tauri::AppHandle) -> Option<String> {
    let folder = if cfg!(any(windows, target_os = "macos")) {
        "CraftOps"
    } else {
        "craftops"
    };
    let dir = tauri::Manager::path(&app).local_data_dir().ok()?;
    std::fs::read_to_string(dir.join(folder).join("local-pairing.key")).ok()
}

/// Passed by the autostart entry so a login launch stays in the tray.
const HIDDEN_ARG: &str = "--hidden";

pub fn run() {
    tauri::Builder::default()
        // Must be the first plugin: a second launch only focuses the running window.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            menu::show_main(app)
        }))
        .plugin(
            tauri_plugin_window_state::Builder::new()
                // Visibility is ours: hide-to-tray must not make the next launch start hidden.
                // So are decorations: a state saved by a build with the native title bar must not bring it back.
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::all()
                        - tauri_plugin_window_state::StateFlags::VISIBLE
                        - tauri_plugin_window_state::StateFlags::DECORATIONS,
                )
                .build(),
        )
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .args([HIDDEN_ARG])
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .enable_macos_default_menu(false)
        .invoke_handler(tauri::generate_handler![
            secrets::secret_get,
            secrets::secret_set,
            secrets::secret_delete,
            menu::set_tray_status,
            local_pairing_key,
        ])
        .on_menu_event(menu::on_event)
        .on_window_event(|window, event| {
            // Closing hides to the tray; only the tray/app-menu "Quit" exits.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(|app| {
            menu::setup(app)?;
            // Windows and Linux get the title bar the app draws (TitleBar.tsx); macOS keeps its native one.
            #[cfg(not(target_os = "macos"))]
            if let Some(window) = tauri::Manager::get_webview_window(app, "main") {
                let _ = window.set_decorations(false);
            }
            // The window is created hidden so the restored size/position never flashes.
            if !std::env::args().any(|arg| arg == HIDDEN_ARG) {
                menu::show_main(app.handle());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to start CraftOps")
        .run(|_app, _event| {
            // Dock icon click while the window is hidden in the tray.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } = _event
            {
                menu::show_main(_app);
            }
        });
}
