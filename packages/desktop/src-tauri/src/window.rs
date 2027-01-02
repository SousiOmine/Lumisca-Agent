//! Window helpers: navigation of the main webview window, the links it hands
//! to the OS instead of opening them itself, and the Win32 hack that
//! force-activates the window so a bridge-started caption drag works on the
//! first gesture even when the app is unfocused.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::{AppHandle, Manager, WebviewWindow, WebviewWindowBuilder};

use crate::server::Endpoint;
use crate::{AppState, LockRecover};

pub(crate) const MAIN_WINDOW_LABEL: &str = "main";

/// First Windows 11 build that window-vibrancy accepts for Mica (the
/// undocumented attribute before 22523, the documented one after).
#[cfg(any(windows, test))]
const MICA_MIN_BUILD: u32 = 22_000;

/// Whether this OS can composite the native Mica backdrop. False outside
/// Windows and on Windows 10, where the page keeps its CSS canvas.
pub(crate) fn mica_supported() -> bool {
    #[cfg(windows)]
    {
        supports_mica(windows_version::OsVersion::current().build)
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[cfg(any(windows, test))]
fn supports_mica(build: u32) -> bool {
    build >= MICA_MIN_BUILD
}

/// Paint the native Mica backdrop in the app's resolved theme. Mica follows
/// the immersive dark-mode flag, so the backdrop and the page must be
/// switched together. No-op outside Windows and below Windows 11.
pub(crate) fn apply_theme(window: &WebviewWindow, dark: bool) {
    #[cfg(windows)]
    {
        if mica_supported() {
            // Do not also call `window.set_theme`: that switches WebView2's
            // preferred colour scheme too, so the page's `prefers-color-scheme`
            // would stop following the OS and the "system" theme would be
            // stuck on the last explicit choice. DWM's dark-mode attribute is
            // all the backdrop needs.
            if let Err(error) = window_vibrancy::apply_mica(window, Some(dark)) {
                eprintln!("[lumisca] Mica backdrop not available: {error}");
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (window, dark);
}

/// Whether `label` names one of the app's own windows ("main" or "main-N"),
/// not the browser lab or a window Tauri created for something else.
pub(crate) fn is_app_window_label(label: &str) -> bool {
    label == MAIN_WINDOW_LABEL
        || label
            .strip_prefix("main-")
            .is_some_and(|suffix| !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()))
}

pub(crate) fn app_windows(app: &AppHandle) -> Vec<WebviewWindow> {
    let mut windows: Vec<WebviewWindow> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, _)| is_app_window_label(label))
        .map(|(_, window)| window)
        .collect();
    windows.sort_by_key(|window| window.label().to_string());
    windows
}

pub(crate) fn app_window(app: &AppHandle, label: &str) -> Result<WebviewWindow, String> {
    if !is_app_window_label(label) {
        return Err("対象のウインドウがありません".to_string());
    }
    app.get_webview_window(label)
        .ok_or_else(|| "対象のウインドウがありません".to_string())
}

/// Force-activate the window so DefWindowProc starts the caption drag on
/// the first gesture even when the app is unfocused. The drag press lands
/// in the WebView2 child process, so the app itself never gains
/// foreground rights; the classic AttachThreadInput trick grants them.
#[cfg(windows)]
pub(crate) fn focus_window_for_drag(window: &tauri::WebviewWindow) {
    use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId, SetForegroundWindow,
    };

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    unsafe {
        if SetForegroundWindow(hwnd).as_bool() {
            return;
        }
        let foreground = GetForegroundWindow();
        if foreground.0.is_null() {
            return;
        }
        let foreground_thread = GetWindowThreadProcessId(foreground, None);
        let current_thread = GetCurrentThreadId();
        if foreground_thread != current_thread {
            let _ = AttachThreadInput(current_thread, foreground_thread, true);
            let _ = SetForegroundWindow(hwnd);
            let _ = AttachThreadInput(current_thread, foreground_thread, false);
        }
    }
}

/// Whether `window` is on the user's current virtual desktop. None when
/// this system cannot say (the virtual desktop manager is unavailable), so
/// the caller keeps its old behavior then.
///
/// Windows switches to a window's desktop when the window is shown or
/// focused, so a second launch asks this before reusing a window.
#[cfg(windows)]
pub(crate) fn on_current_virtual_desktop(window: &WebviewWindow) -> Option<bool> {
    use windows::core::GUID;
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED, COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Shell::IVirtualDesktopManager;

    // CLSID_VirtualDesktopManager: the shell class is not in the windows
    // crate's metadata, and the interface is the only one the public API
    // documents.
    let clsid = GUID::from_u128(0xaa509086_5ca9_4c25_8f95_589d3c07b48a);
    let hwnd = window.hwnd().ok()?;
    let status = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let uninit = if status.is_ok() {
        status.0 == 0
    } else if status.0 == RPC_E_CHANGED_MODE.0 {
        // The calling thread already runs MTA: the shell object marshals
        // to it, so join the apartment instead of failing.
        let mta = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if !mta.is_ok() {
            return None;
        }
        mta.0 == 0
    } else {
        return None;
    };
    let result = unsafe {
        let manager: windows::core::Result<IVirtualDesktopManager> =
            CoCreateInstance(&clsid, None, CLSCTX_INPROC_SERVER);
        manager
            .ok()
            .and_then(|manager| manager.IsWindowOnCurrentVirtualDesktop(hwnd).ok())
            .map(|on| on.as_bool())
    };
    if uninit {
        unsafe { CoUninitialize() };
    }
    result
}

fn page_url(base: &url::Url, endpoint: &Endpoint, route: Option<&str>) -> url::Url {
    let mut url = base.clone();
    url.set_path("/index.html");
    url.set_query(None);
    url.set_fragment(None);
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("api", endpoint.base.trim_end_matches('/'));
        if !endpoint.token.is_empty() {
            query.append_pair("token", &endpoint.token);
        }
        if let Some(route) =
            route.filter(|route| route.starts_with('/') && !route.starts_with("//"))
        {
            query.append_pair("route", route);
        }
    }
    url
}

pub(crate) fn navigate_window(
    window: &WebviewWindow,
    endpoint: &Endpoint,
    route: Option<&str>,
) -> Result<String, String> {
    let base = window
        .url()
        .map_err(|e| format!("現在のURLを読めません: {e}"))?;
    let url = page_url(&base, endpoint, route);
    window
        .navigate(url.clone())
        .map_err(|e| format!("画面遷移に失敗しました: {e}"))?;
    Ok(url.to_string())
}

/// Navigate every app window to the bundled UI for one server. All windows
/// show the same connection, so switching servers moves every one of them.
///
/// The UI is part of the app (Tauri serves it from the frontend directory),
/// not a page the server sent: the window stays on the app's own origin and
/// reaches the server through `window.__LUMISCA_API__`. The server's origin
/// and token travel in the launch URL, which the page adopts and drops
/// before its first render (see packages/web/src/desktop.ts).
///
/// The origin is read from each window itself instead of being spelled here:
/// Tauri addresses the bundle as `tauri://localhost` on macOS and Linux and
/// `http://tauri.localhost` on Windows.
pub(crate) fn navigate_app(app: &AppHandle, endpoint: &Endpoint) -> Result<String, String> {
    let windows = app_windows(app);
    let mut page = None;
    for window in &windows {
        let url = navigate_window(window, endpoint, None)?;
        if page.is_none() {
            page = Some(url);
        }
    }
    page.ok_or_else(|| "メインウインドウがありません".to_string())
}

/// Open another app window on the same server, starting at `route` when it
/// names a path. The new window loads the bundled UI directly; its own page
/// carries the same server and token as the window it came from.
pub(crate) fn open_app_window(
    app: &AppHandle,
    endpoint: &Endpoint,
    route: Option<&str>,
) -> Result<String, String> {
    let label = next_window_label(app);
    let base = app_windows(app)
        .into_iter()
        .find_map(|window| window.url().ok())
        .ok_or_else(|| "現在のURLを読めません".to_string())?;
    let url = page_url(&base, endpoint, route);
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == MAIN_WINDOW_LABEL)
        .ok_or_else(|| "メインウインドウの定義がありません".to_string())?
        .clone();
    config.label = label.clone();
    config.visible = false;
    let state = app.state::<AppState>();
    let script = match state.bridge.lock_recover().as_ref() {
        Some(bridge) => {
            crate::bridge_server::main_window_initialization_script(&bridge.origin(), &label)
        }
        None => String::new(),
    };
    let links = app.clone();
    let shown = Arc::new(AtomicBool::new(false));
    let show_on_load = shown.clone();
    let mut builder = WebviewWindowBuilder::from_config(app, &config)
        .map_err(|e| format!("ウインドウを作成できません: {e}"))?
        .on_new_window(move |url, _features| {
            if opens_externally(&url) {
                if let Err(error) = open_externally(&url) {
                    eprintln!("[lumisca] link not opened: {error}");
                    crate::server_log::note(&links, format!("could not open a link: {error}"));
                }
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .on_page_load(move |window, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Finished
                && payload.url().path() == "/index.html"
                && !show_on_load.swap(true, Ordering::Relaxed)
            {
                let _ = window.show();
            }
        });
    if !script.is_empty() {
        builder = builder.initialization_script(script);
    }
    let window = builder
        .build()
        .map_err(|e| format!("ウインドウを作成できません: {e}"))?;
    apply_theme(&window, false);
    if let Err(error) = window
        .navigate(url)
        .map_err(|e| format!("画面遷移に失敗しました: {e}"))
    {
        let _ = window.destroy();
        return Err(error);
    }
    Ok(label)
}

fn next_window_label(app: &AppHandle) -> String {
    let mut index = 2u64;
    loop {
        let label = format!("main-{index}");
        if app.get_webview_window(&label).is_none() {
            return label;
        }
        index += 1;
    }
}

/// Whether a URL the page asked to open belongs outside the app window.
///
/// http(s) and mailto only: the links are model output, so a scheme that
/// names a local file or runs code must never reach the OS handler. The
/// window has no address bar, tabs or back button either, so a page it
/// opened itself would leave the reader no way back to the conversation.
pub(crate) fn opens_externally(url: &url::Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "mailto")
}

/// Open `url` with the OS: the browser for http(s), the mail client for
/// mailto.
///
/// Returns once the handler is started. Waiting for it would hold the
/// webview's callback until the browser exits, and the child is reaped on a
/// thread of its own so a click does not leave a zombie behind.
pub(crate) fn open_externally(url: &url::Url) -> Result<(), String> {
    spawn_external(url.as_str()).map_err(|e| format!("{url}: {e}"))
}

/// The URL reaches the handler as one argument of a program, never as a
/// shell word: its content is the model's.
#[cfg(unix)]
fn spawn_external(url: &str) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(not(target_os = "macos"))]
    let program = "xdg-open";

    let mut child = std::process::Command::new(program)
        .arg(url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(windows)]
fn spawn_external(url: &str) -> std::io::Result<()> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let operation = HSTRING::from("open");
    let target = HSTRING::from(url);
    // ShellExecuteW passes the URL to the registered handler as one string.
    // `cmd /C start` would re-parse it as a command line, where `&` and `|`
    // in model output become operators.
    let opened = unsafe {
        ShellExecuteW(
            None,
            &operation,
            &target,
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    // Anything above 32 is a handle; 32 and below are error codes.
    if (opened.0 as isize) <= 32 {
        return Err(std::io::Error::other(format!(
            "ShellExecuteW returned {}",
            opened.0 as isize
        )));
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
fn spawn_external(_url: &str) -> std::io::Result<()> {
    Err(std::io::Error::other(
        "opening a link is not supported on this platform",
    ))
}

#[cfg(test)]
mod tests {
    use super::{is_app_window_label, opens_externally, page_url};
    use crate::server::Endpoint;

    #[test]
    fn app_window_labels_exclude_the_browser_lab() {
        assert!(is_app_window_label("main"));
        assert!(is_app_window_label("main-2"));
        assert!(!is_app_window_label("browser-lab"));
        assert!(!is_app_window_label("main-"));
        assert!(!is_app_window_label("main-x"));
    }

    #[test]
    fn mica_needs_windows_11() {
        assert!(!super::supports_mica(21_999));
        assert!(super::supports_mica(22_000));
    }

    #[test]
    fn links_to_the_web_and_the_mail_client_open_outside() {
        for url in [
            "https://example.com/a?b=1",
            "http://127.0.0.1:8000/code",
            "mailto:someone@example.com",
        ] {
            assert!(opens_externally(&url.parse().unwrap()), "{url}");
        }
    }

    #[test]
    fn a_page_url_keeps_the_base_origin_and_carries_the_server() {
        let base: url::Url = "http://tauri.localhost/index.html?api=old".parse().unwrap();
        let endpoint = Endpoint {
            base: "http://127.0.0.1:8000/".into(),
            token: "t".into(),
        };
        let url = page_url(&base, &endpoint, Some("/s/abc"));
        assert_eq!(url.origin().ascii_serialization(), "http://tauri.localhost");
        assert_eq!(url.path(), "/index.html");
        let query: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(
            query.get("api").map(String::as_str),
            Some("http://127.0.0.1:8000")
        );
        assert_eq!(query.get("token").map(String::as_str), Some("t"));
        assert_eq!(query.get("route").map(String::as_str), Some("/s/abc"));
    }

    #[test]
    fn a_route_off_the_app_is_dropped() {
        let base: url::Url = "http://tauri.localhost/".parse().unwrap();
        let endpoint = Endpoint {
            base: "http://127.0.0.1:8000".into(),
            token: String::new(),
        };
        let url = page_url(&base, &endpoint, Some("//evil.example"));
        let query: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert!(!query.contains_key("route"));
    }

    #[test]
    fn other_schemes_never_reach_the_os() {
        for url in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,hi",
            "about:blank",
        ] {
            assert!(!opens_externally(&url.parse().unwrap()), "{url}");
        }
    }
}
