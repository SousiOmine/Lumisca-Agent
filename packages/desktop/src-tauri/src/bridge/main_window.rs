//! The app windows: their custom title bar controls, the folder picker whose
//! sheet hangs off them, opening another window and the close that ends the
//! app.
//!
//! Each window is undecorated (tauri.conf.json), so the page draws its own
//! title bar and drives these. The page names its window in the `window`
//! parameter the initialization script's `__LUMISCA_WINDOW__` supplies; a
//! request without it (the splash) targets `main`. They go through the same
//! key gate as every other action: the displayed server's page carries the
//! key, and the splash page runs while no token exists yet, when the gate is
//! open.
//!
//! The app page is served from http://127.0.0.1 (or a remote server), so it
//! has no Tauri IPC and `data-tauri-drag-region` cannot work; dragging goes
//! through the bridge instead.

use tauri::http::StatusCode;
use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use super::wire::{bridge_error, bridge_json, BridgeReply, Params};
use crate::window;

fn ok() -> BridgeReply {
    bridge_json(StatusCode::OK, serde_json::json!({ "ok": true }))
}

fn target_window(app: &AppHandle, params: &Params) -> Result<WebviewWindow, BridgeReply> {
    let label = params
        .get("window")
        .unwrap_or_else(|| window::MAIN_WINDOW_LABEL.to_string());
    window::app_window(app, &label)
        .map_err(|message| bridge_error(StatusCode::BAD_REQUEST, &message))
}

pub(super) fn minimize(app: &AppHandle, params: &Params) -> BridgeReply {
    match target_window(app, params) {
        Ok(window) => {
            let _ = window.minimize();
            ok()
        }
        Err(reply) => reply,
    }
}

pub(super) fn toggle_maximize(app: &AppHandle, params: &Params) -> BridgeReply {
    match target_window(app, params) {
        Ok(window) => {
            let maximized = window.is_maximized().unwrap_or(false);
            let _ = if maximized {
                window.unmaximize()
            } else {
                window.maximize()
            };
            ok()
        }
        Err(reply) => reply,
    }
}

pub(super) fn close(app: &AppHandle, params: &Params) -> BridgeReply {
    match target_window(app, params) {
        Ok(window) => {
            let _ = window.close();
            ok()
        }
        Err(reply) => reply,
    }
}

pub(super) fn start_drag(app: &AppHandle, params: &Params) -> BridgeReply {
    match target_window(app, params) {
        Ok(window) => {
            // DefWindowProc starts the caption drag only on the active
            // window; force the activation first so the first drag on
            // an unfocused window moves it instead of merely
            // activating it.
            #[cfg(windows)]
            crate::window::focus_window_for_drag(&window);
            let _ = window.start_dragging();
            ok()
        }
        Err(reply) => reply,
    }
}

/// Match the native Mica backdrop to the scheme the page resolved (the
/// reader's choice or the OS scheme while "system" is active).
pub(super) fn theme(app: &AppHandle, params: &Params) -> BridgeReply {
    let dark = match params.get("scheme").as_deref() {
        Some("dark") => true,
        Some("light") => false,
        _ => {
            return bridge_error(StatusCode::BAD_REQUEST, "scheme must be light or dark");
        }
    };
    match target_window(app, params) {
        Ok(window) => {
            crate::window::apply_theme(&window, dark);
            ok()
        }
        Err(reply) => reply,
    }
}

/// Open another window on the displayed server, at `route` when it names one.
pub(super) fn new_window(app: &AppHandle, params: &Params) -> BridgeReply {
    let Some((base, token)) = crate::share::displayed_endpoint(app) else {
        return bridge_error(StatusCode::CONFLICT, "no server displayed");
    };
    let endpoint = crate::server::Endpoint { base, token };
    let route = params.get("route");
    match window::open_app_window(app, &endpoint, route.as_deref()) {
        Ok(_) => bridge_json(StatusCode::OK, serde_json::json!({ "ok": true })),
        Err(message) => bridge_error(StatusCode::INTERNAL_SERVER_ERROR, &message),
    }
}

pub(super) fn quit(app: &AppHandle) -> BridgeReply {
    crate::quit(app);
    ok()
}

/// Open the OS folder picker; the picked path is on THIS machine, so the
/// frontend only offers this for local workspaces.
///
/// `blocking_pick_folder` blocks the CALLING thread until the user answers,
/// so this must not run on the main thread: on macOS the picker is a sheet
/// whose completion arrives through the main run loop, and a blocked main
/// thread would freeze it unanswered. The bridge registration in lib.rs
/// answers every request from a blocking worker precisely so this stays off
/// the main thread.
pub(super) fn pick_folder(app: &AppHandle, params: &Params) -> BridgeReply {
    let picked = match target_window(app, params) {
        Ok(window) => window
            .dialog()
            .file()
            .set_title("フォルダーの選択")
            .blocking_pick_folder(),
        Err(_) => app
            .dialog()
            .file()
            .set_title("フォルダーの選択")
            .blocking_pick_folder(),
    };
    let path = picked
        .and_then(|p| p.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned());
    bridge_json(StatusCode::OK, serde_json::json!({ "path": path }))
}
