//! The sign-in callback received on this computer.
//!
//! Sign in with ChatGPT returns the browser to a loopback URL on the machine
//! running the browser. When the app shows a remote server, that machine is
//! this one, not the server that owns the OAuth verifier. This listener
//! catches the redirect and hands its URL to the page, which posts it to the
//! server as the login prompt's answer (see ProviderDetail.tsx).

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use tauri::http::StatusCode;
use tauri::{AppHandle, Manager};

use super::wire::{bridge_error, bridge_json, BridgeReply, Params};
use crate::{AppState, LockRecover};

const CALLBACK_PATH: &str = "/auth/callback";
const LISTENER_LIFETIME: Duration = Duration::from_secs(15 * 60);
const POLL_INTERVAL: Duration = Duration::from_millis(100);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

struct Listener {
    captured: Arc<Mutex<Option<String>>>,
    stop: Arc<AtomicBool>,
}

/** The listeners the page started, keyed by the id the page passes back. */
#[derive(Default)]
pub(crate) struct Registry {
    listeners: Mutex<HashMap<String, Listener>>,
}

impl Registry {
    /** Bind an ephemeral loopback port and start waiting for the redirect. */
    pub(crate) fn start(&self) -> Result<(String, String), String> {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .map_err(|e| format!("127.0.0.1の空きポートを確保できませんでした: {e}"))?;
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("コールバックの待ち受けを設定できませんでした: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("コールバックのポートを取得できませんでした: {e}"))?
            .port();
        let id = port.to_string();
        let redirect_uri = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");
        let captured = Arc::new(Mutex::new(None::<String>));
        let stop = Arc::new(AtomicBool::new(false));
        {
            let captured = Arc::clone(&captured);
            let stop = Arc::clone(&stop);
            thread::spawn(move || serve(listener, port, captured, stop));
        }
        let mut listeners = self.listeners.lock().unwrap_or_else(|e| e.into_inner());
        listeners.insert(id.clone(), Listener { captured, stop });
        Ok((id, redirect_uri))
    }

    /** The callback URL, once the browser has reached the listener. */
    pub(crate) fn take(&self, id: &str) -> Option<String> {
        let mut listeners = self.listeners.lock().unwrap_or_else(|e| e.into_inner());
        let listener = listeners.remove(id)?;
        listener.stop.store(true, Ordering::Relaxed);
        let url = listener
            .captured
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        url
    }

    /** Stop waiting without collecting a URL (a cancel or a finished flow). */
    pub(crate) fn stop(&self, id: &str) {
        let mut listeners = self.listeners.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(listener) = listeners.remove(id) {
            listener.stop.store(true, Ordering::Relaxed);
        }
    }
}

fn serve(
    listener: TcpListener,
    port: u16,
    captured: Arc<Mutex<Option<String>>>,
    stop: Arc<AtomicBool>,
) {
    let deadline = Instant::now() + LISTENER_LIFETIME;
    while !stop.load(Ordering::Relaxed) && Instant::now() < deadline {
        match listener.accept() {
            Ok((stream, _)) => {
                if handle(stream, port, &captured) {
                    return;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(POLL_INTERVAL);
            }
            Err(_) => return,
        }
    }
}

/** Read one request and answer it. The URL is stored only for the path the
 * server named; anything else (a favicon, a probe) is a 404 and the listener
 * keeps waiting. Storing before the reply lets the page read the value as
 * soon as the browser has its answer. */
fn handle(mut stream: TcpStream, port: u16, captured: &Arc<Mutex<Option<String>>>) -> bool {
    if stream.set_nonblocking(false).is_err() {
        return false;
    }
    if stream.set_read_timeout(Some(REQUEST_TIMEOUT)).is_err() {
        return false;
    }
    let Ok(read_stream) = stream.try_clone() else {
        return false;
    };
    let mut reader = BufReader::new(read_stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() {
        return false;
    }
    let Some(target) = request_line.split_whitespace().nth(1) else {
        return false;
    };
    let url = if target.starts_with("http://") || target.starts_with("https://") {
        target.to_string()
    } else {
        format!("http://127.0.0.1:{port}{target}")
    };
    let callback = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");
    let path = url.split('?').next().unwrap_or(&url);
    let ok = path == callback;
    if ok {
        *captured.lock().unwrap_or_else(|e| e.into_inner()) = Some(url);
    }
    let body = if ok {
        "<!doctype html><html lang=\"ja\"><head><meta charset=\"utf-8\"><title>ログインが完了しました</title></head><body style=\"font-family: system-ui, sans-serif; margin: 3rem; line-height: 1.7;\"><h1 style=\"font-size: 1.25rem;\">ログインが完了しました</h1><p>Lumiscaの画面に戻ってください。</p></body></html>"
    } else {
        "<!doctype html><html lang=\"ja\"><head><meta charset=\"utf-8\"><title>見つかりません</title></head><body style=\"font-family: system-ui, sans-serif; margin: 3rem; line-height: 1.7;\"><h1 style=\"font-size: 1.25rem;\">見つかりません</h1></body></html>"
    };
    let status = if ok { "200 OK" } else { "404 Not Found" };
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
    ok
}

pub(super) fn start(app: &AppHandle) -> BridgeReply {
    match app
        .state::<AppState>()
        .login_callbacks
        .lock_recover()
        .start()
    {
        Ok((id, redirect_uri)) => bridge_json(
            StatusCode::OK,
            serde_json::json!({ "id": id, "redirectUri": redirect_uri }),
        ),
        Err(error) => bridge_error(StatusCode::INTERNAL_SERVER_ERROR, error.as_str()),
    }
}

pub(super) fn take(app: &AppHandle, params: &Params) -> BridgeReply {
    let Some(id) = params.get("id") else {
        return bridge_error(StatusCode::BAD_REQUEST, "id required");
    };
    let url = app
        .state::<AppState>()
        .login_callbacks
        .lock_recover()
        .take(&id);
    bridge_json(StatusCode::OK, serde_json::json!({ "url": url }))
}

pub(super) fn stop(app: &AppHandle, params: &Params) -> BridgeReply {
    let Some(id) = params.get("id") else {
        return bridge_error(StatusCode::BAD_REQUEST, "id required");
    };
    app.state::<AppState>()
        .login_callbacks
        .lock_recover()
        .stop(&id);
    bridge_json(StatusCode::OK, serde_json::json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_listener_reports_the_documented_callback() {
        let registry = Registry::default();
        let (id, redirect_uri) = registry.start().unwrap();
        assert!(redirect_uri.starts_with("http://127.0.0.1:"));
        assert!(redirect_uri.ends_with("/auth/callback"));
        registry.stop(&id);
    }

    #[test]
    fn a_request_outside_the_callback_path_is_not_collected() {
        let registry = Registry::default();
        let (id, redirect_uri) = registry.start().unwrap();
        let port: u16 = redirect_uri
            .trim_start_matches("http://127.0.0.1:")
            .trim_end_matches("/auth/callback")
            .parse()
            .unwrap();
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .write_all(b"GET /favicon.ico HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .unwrap();
        let _ = stream.shutdown(std::net::Shutdown::Write);
        let mut response = String::new();
        BufReader::new(stream).read_line(&mut response).unwrap();
        assert!(response.starts_with("HTTP/1.1 404"));
        assert!(registry.take(&id).is_none());
    }

    #[test]
    fn the_callback_url_is_collected_with_its_query() {
        let registry = Registry::default();
        let (id, redirect_uri) = registry.start().unwrap();
        let port: u16 = redirect_uri
            .trim_start_matches("http://127.0.0.1:")
            .trim_end_matches("/auth/callback")
            .parse()
            .unwrap();
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .write_all(b"GET /auth/callback?code=abc&state=xyz HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .unwrap();
        let _ = stream.shutdown(std::net::Shutdown::Write);
        let mut response = String::new();
        BufReader::new(stream).read_line(&mut response).unwrap();
        assert!(response.starts_with("HTTP/1.1 200"));
        let expected = format!("{redirect_uri}?code=abc&state=xyz");
        assert_eq!(registry.take(&id).as_deref(), Some(expected.as_str()));
    }
}
