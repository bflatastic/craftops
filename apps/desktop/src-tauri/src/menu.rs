//! Native menu, system tray, and the `menu` event the frontend listens to.

use tauri::{
    menu::{
        Menu, MenuBuilder, MenuEvent, MenuItem, MenuItemBuilder, SubmenuBuilder, WINDOW_SUBMENU_ID,
    },
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Emitter, Manager, State, Wry,
};

/// Pages with established macOS shortcuts, Cmd+1..9 then Cmd+0.
const PAGES: [(&str, &str); 10] = [
    ("overview", "Overview"),
    ("inbox", "Inbox"),
    ("tasks", "Tasks"),
    ("pull-requests", "Pull Requests"),
    ("agents", "Agents"),
    ("repositories", "Repositories"),
    ("activity", "Activity"),
    ("usage", "Usage"),
    ("rules", "Rules"),
    ("settings", "Settings"),
];
const PAUSE: &str = "pause-toggle";

/// Handles `set_tray_status` keeps in sync with the service state.
pub struct Shell {
    tray: TrayIcon<Wry>,
    status: MenuItem<Wry>,
    pause: Vec<MenuItem<Wry>>,
}

pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn setup(app: &App) -> tauri::Result<()> {
    let status = MenuItemBuilder::with_id("status", "CraftOps")
        .enabled(false)
        .build(app)?;
    let tray_pause = MenuItemBuilder::with_id(PAUSE, pause_label(false)).build(app)?;
    let mut pause = vec![tray_pause.clone()];

    // macOS needs an app menu (and its Edit menu for clipboard shortcuts in the webview).
    // Windows and Linux get no menu bar: accelerators never reach it while the webview has
    // focus, so the frontend binds the same shortcuts and the tray covers the native entries.
    if cfg!(target_os = "macos") {
        let menu_pause = MenuItemBuilder::with_id(PAUSE, pause_label(false))
            .accelerator("CmdOrCtrl+Shift+P")
            .build(app)?;
        app.set_menu(app_menu(app.handle(), &menu_pause)?)?;
        pause.push(menu_pause);
    }

    let tray_menu = MenuBuilder::new(app)
        .item(&status)
        .separator()
        .text("open", "Open CraftOps")
        .item(&tray_pause)
        .separator()
        .text("quit", "Quit CraftOps")
        .build()?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("CraftOps")
        .menu(&tray_menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    app.manage(Shell {
        tray: tray.build(app)?,
        status,
        pause,
    });
    Ok(())
}

fn app_menu(app: &AppHandle, pause: &MenuItem<Wry>) -> tauri::Result<Menu<Wry>> {
    let item = |id: &str, text: &str, accelerator: &str| {
        MenuItemBuilder::with_id(id, text)
            .accelerator(accelerator)
            .build(app)
    };
    let mut view = SubmenuBuilder::new(app, "View")
        .item(&item("command-palette", "Command Palette…", "CmdOrCtrl+K")?)
        .separator();
    for (index, (slug, label)) in PAGES.iter().enumerate() {
        let accelerator = format!("CmdOrCtrl+{}", (index + 1) % 10);
        view = view.item(&item(&format!("navigate:{slug}"), label, &accelerator)?);
        // Workspace follows Overview in the sidebar without shifting any numbered shortcut.
        if *slug == "overview" {
            view = view.text("navigate:workspace", "Workspace");
        }
    }
    MenuBuilder::new(app)
        .item(
            &SubmenuBuilder::new(app, "CraftOps")
                .about(None)
                .separator()
                .item(&item("settings", "Settings…", "CmdOrCtrl+,")?)
                .separator()
                .services()
                .separator()
                .hide()
                .hide_others()
                .show_all()
                .separator()
                .quit()
                .build()?,
        )
        .item(
            &SubmenuBuilder::new(app, "File")
                .item(pause)
                .separator()
                .close_window()
                .build()?,
        )
        .item(
            &SubmenuBuilder::new(app, "Edit")
                .undo()
                .redo()
                .separator()
                .cut()
                .copy()
                .paste()
                .select_all()
                .build()?,
        )
        .item(&view.separator().fullscreen().build()?)
        .item(
            &SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "Window")
                .minimize()
                .maximize()
                .separator()
                .bring_all_to_front()
                .build()?,
        )
        .build()
}

/// Every app-menu and tray-menu click lands here; only contract payloads are emitted.
pub fn on_event(app: &AppHandle, event: MenuEvent) {
    match event.id().as_ref() {
        "open" => show_main(app),
        "quit" => app.exit(0),
        PAUSE => {
            let _ = app.emit("menu", PAUSE);
        }
        id if id == "command-palette" || id == "settings" || id.starts_with("navigate:") => {
            show_main(app);
            let _ = app.emit("menu", id);
        }
        _ => {}
    }
}

fn pause_label(paused: bool) -> &'static str {
    if paused {
        "Resume Automation"
    } else {
        "Pause Automation"
    }
}

fn status_line(paused: bool, attention: u32, running: u32) -> String {
    let state = match (paused, running) {
        (true, _) => "Paused".to_string(),
        (false, 0) => "Idle".to_string(),
        (false, 1) => "1 agent running".to_string(),
        (false, n) => format!("{n} agents running"),
    };
    match attention {
        0 => format!("CraftOps — {state}"),
        1 => format!("CraftOps — {state} · 1 needs attention"),
        n => format!("CraftOps — {state} · {n} need attention"),
    }
}

#[tauri::command]
pub fn set_tray_status(
    shell: State<'_, Shell>,
    paused: bool,
    attention: u32,
    running: u32,
) -> Result<(), String> {
    let line = status_line(paused, attention, running);
    // Linux trays have no tooltip, so the same line is also the first menu entry.
    let _ = shell.tray.set_tooltip(Some(&line));
    shell.status.set_text(&line).map_err(|e| e.to_string())?;
    for item in &shell.pause {
        item.set_text(pause_label(paused))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::status_line;

    #[test]
    fn status_lines() {
        assert_eq!(status_line(false, 0, 0), "CraftOps — Idle");
        assert_eq!(
            status_line(false, 1, 1),
            "CraftOps — 1 agent running · 1 needs attention"
        );
        assert_eq!(
            status_line(false, 3, 2),
            "CraftOps — 2 agents running · 3 need attention"
        );
        assert_eq!(status_line(true, 0, 2), "CraftOps — Paused");
        assert_eq!(
            status_line(true, 3, 0),
            "CraftOps — Paused · 3 need attention"
        );
    }
}
