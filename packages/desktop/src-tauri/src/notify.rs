//! OS notifications for agent events observed while the window is hidden.
//!
//! The agent loop lives in the local server process; its events reach the
//! shell only through the web UI (server → WebSocket → frontend). When the
//! frontend notices an `agent_end` / `question` event while the main window
//! has no focus (minimized, another app in front, another virtual
//! desktop), it asks the shell to show an OS notification through the
//! `notify` bridge action handled here.
//!
//! Platform paths:
//! - Windows: a WinRT toast under our own AppUserModelID (the bundle
//!   identifier), so the toast shows the Lumisca name and icon and its
//!   click returns to the app — even from another virtual desktop. A
//!   custom AUMID only displays while a Start Menu shortcut carrying it
//!   is registered, so dev runs (`target/debug|release`, which have no
//!   installer shortcut) register a shim shortcut on first use; installed
//!   builds already carry the installer's shortcut and skip that step.
//!   When the branded path is unavailable for any reason, the
//!   plugin-based toast (PowerShell-attributed, but guaranteed to show)
//!   is used as a fallback.
//! - macOS / Linux: the notification plugin default (correct attribution
//!   out of the box).
//!
//! The notification plugin is used from Rust only — never through
//! frontend IPC — so no capability entry is needed (same pattern as the
//! updater and dialog plugins).

use std::collections::HashMap;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{Mutex, OnceLock};

use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

use crate::LockRecover;

/// Longest title / body forwarded to the OS. The bridge carries them as
/// URL query parameters, so they are short by construction; the caps keep
/// a misbehaving caller from polluting the notification center.
const MAX_TITLE_CHARS: usize = 80;
const MAX_BODY_CHARS: usize = 200;

/// Longest in-app route a notification click opens. Routes are paths on
/// this app (`/agents/<id>`); anything longer is not one.
const MAX_ROUTE_CHARS: usize = 512;

/// How many notification-id → route entries are kept for notifications
/// shown through the plugin. Dismissed notifications report no action, so
/// entries are dropped when the table reaches this size.
const MAX_PENDING_ROUTES: usize = 64;

/// Window visibility reported to the frontend (`window/state`). The
/// frontend notifies whenever the window is not focused — minimized, on
/// another virtual desktop, or simply behind another app — so every field
/// is needed to tell "the user can see us" apart from "we exist but are
/// hidden".
#[derive(serde::Serialize, Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct WindowState {
    focused: bool,
    minimized: bool,
    visible: bool,
    maximized: bool,
}

/// Truncate to `max` characters on a char boundary (never splits UTF-8).
fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect()
}

/// Read the app windows' combined visibility. The page notifies only when
/// every window is out of sight or unfocused; any focused window means the
/// user can see the app. No window (shutting down) reports "not visible" so
/// the caller notifies rather than dropping the event silently.
pub(crate) fn window_state(app: &AppHandle) -> WindowState {
    let states: Vec<WindowState> = crate::window::app_windows(app)
        .iter()
        .map(|window| WindowState {
            focused: window.is_focused().unwrap_or(false),
            minimized: window.is_minimized().unwrap_or(false),
            visible: window.is_visible().unwrap_or(false),
            maximized: window.is_maximized().unwrap_or(false),
        })
        .collect();
    combine_window_states(&states)
}

fn combine_window_states(states: &[WindowState]) -> WindowState {
    if states.is_empty() {
        return WindowState {
            focused: false,
            minimized: false,
            visible: false,
            maximized: false,
        };
    }
    let visible = states.iter().any(|state| state.visible);
    WindowState {
        focused: states.iter().any(|state| state.focused),
        minimized: visible
            && states
                .iter()
                .filter(|state| state.visible)
                .all(|state| state.minimized),
        visible,
        maximized: states.iter().any(|state| state.maximized),
    }
}

/// Show an OS notification for a background agent event. `urgent`
/// (the ask-tool question) keeps the toast on screen longer on Windows;
/// elsewhere it is accepted and ignored. Best-effort throughout: a
/// denied or failing notification path only logs — the agent event itself
/// was already applied to the UI state, so failing the bridge would gain
/// nothing.
pub(crate) fn show_notification(
    app: &AppHandle,
    title: &str,
    body: &str,
    urgent: bool,
    route: Option<&str>,
) {
    let title = truncate(title, MAX_TITLE_CHARS);
    let body = truncate(body, MAX_BODY_CHARS);
    let route = route.and_then(valid_route);
    #[cfg(windows)]
    if !windows_toast::show(app, &title, &body, urgent, route) {
        // The branded path is unavailable (no shortcut, COM failure):
        // fall back to the plugin toast, which is attributed to
        // PowerShell but guaranteed to display.
        plugin_notification(app, &title, &body, route);
    }
    #[cfg(not(windows))]
    {
        let _ = urgent;
        plugin_notification(app, &title, &body, route);
    }
    // Flash the taskbar as well: a toast can be missed (or suppressed by
    // focus-assist), while the flashing icon persists until the user looks.
    for window in crate::window::app_windows(app) {
        let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
}

/// The notification-plugin toast. Correct attribution on macOS/Linux;
/// PowerShell-attributed on Windows (dev fallback only).
fn plugin_notification(app: &AppHandle, title: &str, body: &str, route: Option<&str>) {
    ensure_action_listener(app);
    let mut builder = app.notification().builder().title(title).body(body);
    if let Some(route) = route {
        builder = builder.id(remember_route(route));
    }
    if let Err(e) = builder.show() {
        eprintln!("[lumisca] notification failed: {e}");
    }
}

/// A click on a plugin notification brings the app forward and opens the
/// route the notification carried (tap on macOS/Windows, the notification
/// server's default action on Linux). Registered once, before the first
/// plugin notification, so the plugin reports clicks.
fn ensure_action_listener(app: &AppHandle) {
    static REGISTERED: OnceLock<()> = OnceLock::new();
    REGISTERED.get_or_init(|| {
        let handle = app.clone();
        if let Err(e) = app.notification().on_action(move |performed| {
            if !matches!(performed.action_id(), "tap" | "default") {
                return;
            }
            let route = performed
                .notification()
                .and_then(|notification| take_route(notification.id()));
            focus_with_route(&handle, route.as_deref());
        }) {
            eprintln!("[lumisca] notification listener failed: {e}");
        }
    });
}

/// The routes waiting on clicks, by the notification id the plugin reports
/// back. Plugin notifications without a route are absent (a click only
/// focuses the window).
fn pending_routes() -> &'static Mutex<HashMap<i32, String>> {
    static ROUTES: OnceLock<Mutex<HashMap<i32, String>>> = OnceLock::new();
    ROUTES.get_or_init(|| Mutex::new(HashMap::new()))
}

static NEXT_NOTIFICATION_ID: AtomicI32 = AtomicI32::new(1);

fn remember_route(route: &str) -> i32 {
    let id = NEXT_NOTIFICATION_ID.fetch_add(1, Ordering::Relaxed);
    let mut routes = pending_routes().lock_recover();
    if routes.len() >= MAX_PENDING_ROUTES {
        routes.clear();
    }
    routes.insert(id, route.to_string());
    id
}

fn take_route(id: i32) -> Option<String> {
    pending_routes().lock_recover().remove(&id)
}

/// An in-app route a notification click may open: a single leading slash,
/// no control characters, within the length cap. Anything else is dropped
/// rather than handed to the page.
fn valid_route(route: &str) -> Option<&str> {
    let ok = route.starts_with('/')
        && !route.starts_with("//")
        && !route.chars().any(char::is_control)
        && route.chars().count() <= MAX_ROUTE_CHARS;
    ok.then_some(route)
}

/// The script the page listens for to move to a route without a reload.
/// The route is a JSON string literal, so the app's own ids need no
/// escaping in the JavaScript source.
fn navigation_script(route: &str) -> String {
    let detail = serde_json::to_string(route).unwrap_or_else(|_| "\"\"".to_string());
    format!("window.dispatchEvent(new CustomEvent(\"lumisca:navigate\", {{ detail: {detail} }}));")
}

/// Restore when minimized, show, then focus. On Windows the foreground lock
/// can refuse the focus change, so the same force-activation used for
/// bridge-started caption drags runs first (see window::focus_window_for_drag).
pub(crate) fn focus_window(window: &tauri::WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.show();
    #[cfg(windows)]
    crate::window::focus_window_for_drag(window);
    let _ = window.set_focus();
}

/// The app's last active window, falling back to main when that window is
/// gone (a closed secondary window).
fn main_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    let label = app
        .try_state::<crate::AppState>()
        .map(|state| state.last_active.lock_recover().clone())
        .unwrap_or_else(|| crate::window::MAIN_WINDOW_LABEL.to_string());
    crate::window::app_window(app, &label)
        .or_else(|_| crate::window::app_window(app, crate::window::MAIN_WINDOW_LABEL))
        .ok()
}

/// Bring the app's last active window to the front.
pub(crate) fn focus_main(app: &AppHandle) {
    if let Some(window) = main_window(app) {
        focus_window(&window);
    }
}

/// Bring the window forward and, when the notification named a route, tell
/// the page to open it.
pub(crate) fn focus_with_route(app: &AppHandle, route: Option<&str>) {
    let Some(window) = main_window(app) else {
        return;
    };
    focus_window(&window);
    let Some(route) = route.and_then(valid_route) else {
        return;
    };
    if let Err(e) = window.eval(navigation_script(route)) {
        eprintln!("[lumisca] navigation after notification failed: {e}");
    }
}

/// A second launch of the desktop app while one is running: reuse a window
/// only when it is on the user's current virtual desktop; otherwise open a
/// new window there, because showing a window on another desktop makes
/// Windows switch to that desktop. Outside Windows, and when the current
/// desktop cannot be read or no server is displayed yet, focus as before.
pub(crate) fn second_launch(app: &AppHandle) {
    #[cfg(windows)]
    if handle_second_launch_on_windows(app) {
        return;
    }
    focus_main(app);
}

/// The Windows path of `second_launch`: true when it focused a window on
/// this desktop or opened a new one here; false falls back to `focus_main`.
#[cfg(windows)]
fn handle_second_launch_on_windows(app: &AppHandle) -> bool {
    let last_active = app
        .try_state::<crate::AppState>()
        .map(|state| state.last_active.lock_recover().clone());
    let mut windows = crate::window::app_windows(app);
    // The last-active window first: when it is on this desktop it is the
    // one the user expects back. The rest keep their label order.
    if let Some(label) = last_active.as_deref() {
        windows.sort_by_key(|window| window.label() != label);
    }
    let mut read_any = false;
    for window in &windows {
        match crate::window::on_current_virtual_desktop(window) {
            Some(true) => {
                focus_window(window);
                return true;
            }
            Some(false) => read_any = true,
            None => {}
        }
    }
    // No desktop query succeeded: keep the old behavior.
    if !read_any {
        return false;
    }
    // App windows exist and none is on this desktop: open another window
    // here. Windows places a newly created window on the current virtual
    // desktop, so the user stays where they are.
    let Some((base, token)) = crate::share::displayed_endpoint(app) else {
        return false;
    };
    let endpoint = crate::server::Endpoint { base, token };
    match crate::window::open_app_window(app, &endpoint, None) {
        Ok(_) => true,
        Err(error) => {
            crate::server_log::note(
                app,
                format!("could not open a window for a second launch: {error}"),
            );
            false
        }
    }
}

/// Windows toasts under our own AppUserModelID.
///
/// `ToastNotificationManager::CreateToastNotifierWithId` only displays
/// while a Start Menu shortcut carrying the AUMID is registered — without
/// one the toast is silently dropped. Installed builds carry the
/// installer's shortcut; dev runs (`target/debug|release`) register the
/// shim below on first use instead.
#[cfg(windows)]
mod windows_toast {
    use std::path::{Component, Path, PathBuf};
    use std::sync::OnceLock;

    use tauri::AppHandle;
    use tauri_winrt_notification::{Duration, Toast};
    use windows::{
        core::{Interface, HSTRING, PWSTR},
        Win32::{
            Foundation::RPC_E_CHANGED_MODE,
            Storage::EnhancedStorage::PKEY_AppUserModel_ID,
            System::{
                Com::StructuredStorage::PROPVARIANT,
                Com::{
                    CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile,
                    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, COINIT_MULTITHREADED,
                },
                Variant::VT_LPWSTR,
            },
            UI::{
                Shell::PropertiesSystem::IPropertyStore,
                Shell::{IShellLinkW, ShellLink},
            },
        },
    };

    /// Cached result of the one-time shortcut setup: the COM work runs at
    /// most once per process, on the first background notification.
    static SHORTCUT_READY: OnceLock<bool> = OnceLock::new();

    /// Show a Lumisca-branded toast. Returns false when the branded path
    /// is unavailable (the caller falls back to the plugin toast).
    pub(super) fn show(
        app: &AppHandle,
        title: &str,
        body: &str,
        urgent: bool,
        route: Option<&str>,
    ) -> bool {
        let app_id = app.config().identifier.clone();
        if !shortcut_ready(&app_id) {
            return false;
        }
        let handle = app.clone();
        let route = route.map(str::to_owned);
        let toast = Toast::new(&app_id)
            .title(title)
            .text2(body)
            .duration(if urgent {
                Duration::Long
            } else {
                Duration::Short
            })
            .on_activated(move |_| {
                // Click — even from another virtual desktop: the OS
                // activates the app, and this restores + focuses the main
                // window on top of that activation.
                super::focus_with_route(&handle, route.as_deref());
                Ok(())
            });
        match toast.show() {
            Ok(()) => true,
            Err(e) => {
                eprintln!("[lumisca] windows toast failed: {e:?}");
                false
            }
        }
    }

    /// Whether toasts under `app_id` will display: true once a carrying
    /// shortcut is registered (or known to exist).
    fn shortcut_ready(app_id: &str) -> bool {
        *SHORTCUT_READY.get_or_init(|| ensure_shortcut(app_id))
    }

    /// Make sure a Start Menu shortcut carrying our AUMID exists.
    /// Installed builds rely on the installer's shortcut and skip the
    /// work; dev runs create the shim next to it.
    fn ensure_shortcut(app_id: &str) -> bool {
        let exe = match std::env::current_exe() {
            Ok(exe) => exe,
            Err(_) => return false,
        };
        // Production: the installer registers its shortcut; creating ours
        // next to it would duplicate the Start Menu entry.
        if !under_target_dir(&exe) {
            return true;
        }
        let link = match shortcut_path() {
            Some(link) => link,
            None => return false,
        };
        if link.exists() {
            return true;
        }
        if let Some(parent) = link.parent() {
            if std::fs::create_dir_all(parent).is_err() {
                return false;
            }
        }
        let guard = match com_guard() {
            Some(guard) => guard,
            None => return false,
        };
        // The shortcut borrows nothing: every string is copied into COM /
        // the .lnk file before this returns.
        let ok = unsafe { create_shortcut_inner(&exe, &link, app_id).is_ok() };
        if guard {
            unsafe { CoUninitialize() };
        }
        if !ok {
            eprintln!("[lumisca] notification shortcut setup failed");
        }
        ok
    }

    /// The dev shim: `%APPDATA%\Microsoft\Windows\Start Menu\Programs\
    /// Lumisca Agent\Lumisca Agent.lnk`. Deliberately distinct from the
    /// installer's `Lumisca\Lumisca.lnk` — the shim only ever exists on
    /// dev machines, pointing at the cargo-built exe.
    fn shortcut_path() -> Option<PathBuf> {
        std::env::var_os("APPDATA").map(|roaming| {
            Path::new(&roaming)
                .join("Microsoft\\Windows\\Start Menu\\Programs\\Lumisca Agent\\Lumisca Agent.lnk")
        })
    }

    /// Whether `exe` is a cargo dev build (`.../target/debug|release/`),
    /// mirroring the plugin's own heuristic for when to skip the app id.
    fn under_target_dir(exe: &Path) -> bool {
        let mut parts = exe.components().rev();
        let file_ok = matches!(parts.next(), Some(Component::Normal(_)));
        let profile_ok =
            matches!(parts.next(), Some(Component::Normal(p)) if p == "debug" || p == "release");
        let target_ok = matches!(parts.next(), Some(Component::Normal(p)) if p == "target");
        file_ok && profile_ok && target_ok
    }

    /// Make COM usable on this thread (the bridge runs off the main
    /// thread, whose apartment is unknown). Returns whether the matching
    /// `CoUninitialize` is ours to call: `Some(true)` after `S_OK`,
    /// `Some(false)` after `S_FALSE` (already initialized, not ours),
    /// `None` when COM is unusable here. `CoInitializeEx` returns the
    /// status directly (not a `Result`): success is `S_OK`/`S_FALSE`,
    /// anything else is an `HRESULT` error.
    fn com_guard() -> Option<bool> {
        let status = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        if status.is_ok() {
            return Some(status.0 == 0);
        }
        if status.0 == RPC_E_CHANGED_MODE.0 {
            // The thread already runs MTA (e.g. a WebView thread): join
            // it instead of failing — the shell-link object marshals fine.
            let mta = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            if mta.is_ok() {
                return Some(mta.0 == 0);
            }
        }
        None
    }

    /// Create the .lnk with our AUMID stamped through its property store.
    /// Caller holds COM initialized.
    unsafe fn create_shortcut_inner(
        exe: &Path,
        link: &Path,
        app_id: &str,
    ) -> windows::core::Result<()> {
        let exe_str = HSTRING::from(exe.to_string_lossy().as_ref());
        let link_str = HSTRING::from(link.to_string_lossy().as_ref());
        let workdir = exe
            .parent()
            .map(|p| HSTRING::from(p.to_string_lossy().as_ref()))
            .unwrap_or_default();
        let shell_link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
        shell_link.SetPath(&exe_str)?;
        shell_link.SetWorkingDirectory(&workdir)?;
        shell_link.SetDescription(&HSTRING::from("Lumisca"))?;
        shell_link.SetIconLocation(&exe_str, 0)?;
        let store: IPropertyStore = shell_link.cast()?;
        // NUL-terminated UTF-16 borrowed for the duration of SetValue
        // (which copies it); never PropVariantClear this — the buffer is
        // ours, not CoTaskMemAlloc'd.
        let wide: Vec<u16> = app_id.encode_utf16().chain(std::iter::once(0)).collect();
        let mut value = PROPVARIANT::default();
        // Union fields behind ManuallyDrop need the explicit deref to
        // assign through (the compiler rejects the auto-deref).
        (*value.Anonymous.Anonymous).vt = VT_LPWSTR;
        (*value.Anonymous.Anonymous).Anonymous.pwszVal = PWSTR(wide.as_ptr() as *mut u16);
        store.SetValue(&PKEY_AppUserModel_ID as *const _, &value as *const _)?;
        store.Commit()?;
        let file: IPersistFile = shell_link.cast()?;
        file.Save(&link_str, true)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        combine_window_states, navigation_script, remember_route, take_route, valid_route,
        WindowState, MAX_ROUTE_CHARS,
    };

    #[test]
    fn only_app_routes_are_navigated_to() {
        assert_eq!(valid_route("/agents/abc"), Some("/agents/abc"));
        assert_eq!(valid_route("/code/s/123"), Some("/code/s/123"));
        assert_eq!(valid_route("https://example.com"), None);
        assert_eq!(valid_route("//example.com"), None);
        assert_eq!(valid_route("/agents/a\nb"), None);
        assert_eq!(
            valid_route(&format!("/{}", "a".repeat(MAX_ROUTE_CHARS))),
            None
        );
    }

    #[test]
    fn the_navigation_script_carries_the_route_as_a_json_string() {
        assert_eq!(
            navigation_script("/agents/a\"b"),
            "window.dispatchEvent(new CustomEvent(\"lumisca:navigate\", { detail: \"/agents/a\\\"b\" }));"
        );
    }

    #[test]
    fn a_notification_route_is_taken_once() {
        let id = remember_route("/agents/abc");
        assert_eq!(take_route(id).as_deref(), Some("/agents/abc"));
        assert_eq!(take_route(id), None);
    }

    fn state(focused: bool, minimized: bool, visible: bool) -> WindowState {
        WindowState {
            focused,
            minimized,
            visible,
            maximized: false,
        }
    }

    #[test]
    fn any_visible_or_focused_window_means_the_app_is_not_hidden() {
        assert_eq!(
            combine_window_states(&[state(false, false, true), state(true, false, true)]),
            state(true, false, true)
        );
        assert_eq!(
            combine_window_states(&[state(false, true, true), state(false, true, true)]),
            state(false, true, true)
        );
    }

    #[test]
    fn hidden_and_empty_windows_report_hidden() {
        assert_eq!(combine_window_states(&[]), state(false, false, false));
        assert_eq!(
            combine_window_states(&[state(false, false, false)]),
            state(false, false, false)
        );
    }
}
