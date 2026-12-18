//! The system tray icon: the app stays reachable after its window is hidden.
//!
//! Closing the main window hides it instead of destroying it (see lib.rs), so
//! the tray is the way back to the window. The menu offers "開く" and "終了";
//! left click on Windows also opens the window, while macOS and Linux show the
//! menu on click (libappindicator does not support overriding it).

use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::AppHandle;

const OPEN_ID: &str = "tray/open";
const QUIT_ID: &str = "tray/quit";

pub(crate) fn create(app: &AppHandle) -> Result<(), String> {
    let open = MenuItem::with_id(app, OPEN_ID, "開く", true, None::<&str>)
        .map_err(|error| format!("トレイのメニューを作成できません: {error}"))?;
    let quit = MenuItem::with_id(app, QUIT_ID, "終了", true, None::<&str>)
        .map_err(|error| format!("トレイのメニューを作成できません: {error}"))?;
    let menu = Menu::with_items(app, &[&open, &quit])
        .map_err(|error| format!("トレイのメニューを作成できません: {error}"))?;
    let mut builder = TrayIconBuilder::with_id("lumisca")
        .menu(&menu)
        .tooltip("Lumisca")
        .on_menu_event(|app, event| match event.id().as_ref() {
            OPEN_ID => crate::notify::focus_main(app),
            QUIT_ID => crate::quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            #[cfg(windows)]
            if let tauri::tray::TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                button_state: tauri::tray::MouseButtonState::Up,
                ..
            } = event
            {
                crate::notify::focus_main(tray.app_handle());
            }
            #[cfg(not(windows))]
            let _ = (tray, event);
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    #[cfg(windows)]
    {
        builder = builder.show_menu_on_left_click(false);
    }
    builder
        .build(app)
        .map_err(|error| format!("トレイアイコンを作成できません: {error}"))?;
    Ok(())
}
