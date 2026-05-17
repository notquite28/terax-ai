//! OAuth callback server for the PKCE authorization code flow.
//!
//! Starts a temporary HTTP server on a registered localhost callback port to
//! receive the authorization code redirect from the browser.
//! Reports the code back to the frontend via a Tauri event.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

const MAX_CALLBACK_REQUEST_BYTES: usize = 16 * 1024;
const CALLBACK_CONNECTION_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
const CALLBACK_PORTS: [u16; 2] = [1455, 1457];

struct CallbackListeners {
    ipv4: TcpListener,
    ipv6: Option<TcpListener>,
    port: u16,
}

/// State for the OAuth callback server, managed by Tauri.
pub struct OAuthState {
    /// Sender to signal the callback server to shut down.
    pub shutdown_tx: tokio::sync::Mutex<Option<oneshot::Sender<()>>>,
    generation: AtomicU64,
}

impl Default for OAuthState {
    fn default() -> Self {
        Self {
            shutdown_tx: tokio::sync::Mutex::new(None),
            generation: AtomicU64::new(0),
        }
    }
}

/// Shared handle to send the first terminal result out of the callback accept loop.
type CallbackDoneTx = Arc<std::sync::Mutex<Option<oneshot::Sender<Result<(), String>>>>>;

/// Start a one-shot OAuth callback server.
///
/// Listens on IPv4 and, when available, IPv6 loopback on a registered callback port.
/// When the browser redirects with `?code=...&state=...`:
///   1. Validates the `state` parameter.
///   2. Returns a success/error HTML page to the browser.
///   3. Emits a `terax://oauth-callback` event with the result.
///
/// The server auto-shuts down after 5 minutes, or when `oauth_stop_callback_server` is called.
#[tauri::command]
pub async fn oauth_start_callback_server(
    app: AppHandle,
    state: tauri::State<'_, OAuthState>,
    expected_state: String,
) -> Result<u16, String> {
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    {
        let mut guard = state.shutdown_tx.lock().await;
        // If a previous server is still running, shut it down before binding
        // the fixed callback port again.
        if let Some(old_tx) = guard.take() {
            let _ = old_tx.send(());
        }
    }

    let listeners = bind_with_fallback().await?;
    let port = listeners.port;

    let generation = state.generation.fetch_add(1, Ordering::Relaxed) + 1;
    {
        let mut guard = state.shutdown_tx.lock().await;
        *guard = Some(shutdown_tx);
    }

    let expected = expected_state.clone();
    let app_handle = app.clone();

    tokio::spawn(async move {
        // Accept connections until a valid callback, OAuth error, explicit
        // shutdown, or timeout. Invalid local probes must not terminate the
        // one-shot server before the browser redirect arrives.
        // listen for an explicit shutdown signal or a 5-minute timeout.
        let result = tokio::select! {
            r = handle_connections(listeners, &expected, &app_handle) => r,
            _ = shutdown_rx => {
                // Explicit shutdown via oauth_stop_callback_server.
                return;
            }
            () = tokio::time::sleep(std::time::Duration::from_secs(300)) => {
                Err("OAuth login timed out after 5 minutes".to_string())
            }
        };

        match result {
            Ok(()) => {}
            Err(e) => {
                eprintln!("OAuth callback server error: {e}");
                let _ = app_handle.emit(
                    "terax://oauth-callback",
                    serde_json::json!({ "error": "OAuth callback failed", "state": expected }),
                );
            }
        }

        let oauth_state = app_handle.state::<OAuthState>();
        if oauth_state.generation.load(Ordering::Relaxed) == generation {
            let mut guard = oauth_state.shutdown_tx.lock().await;
            *guard = None;
        }
    });

    Ok(port)
}

/// Stop any running OAuth callback server.
#[tauri::command]
pub async fn oauth_stop_callback_server(state: tauri::State<'_, OAuthState>) -> Result<(), String> {
    let mut guard = state.shutdown_tx.lock().await;
    if let Some(tx) = guard.take() {
        let _ = tx.send(());
    }
    Ok(())
}

#[tauri::command]
pub async fn oauth_callback_port_available() -> bool {
    for port in CALLBACK_PORTS {
        if can_bind_callback_port(port).await {
            return true;
        }
    }
    false
}

async fn can_bind_callback_port(port: u16) -> bool {
    let Ok(ipv4) = TcpListener::bind(("127.0.0.1", port)).await else {
        return false;
    };

    match TcpListener::bind(("::1", port)).await {
        Ok(ipv6) => {
            drop(ipv6);
            drop(ipv4);
            true
        }
        Err(e) if e.kind() == std::io::ErrorKind::AddrNotAvailable => true,
        Err(_) => false,
    }
}

/// Bind on one of the registered callback ports.
///
/// OpenAI requires the callback URI to exactly match a pre-registered redirect
/// URI, so we can only use ports that are on the Codex OAuth allow-list. We try
/// the preferred port first, then the registered fallback.
///
/// We bind both IPv4 (`127.0.0.1`) and IPv6 (`::1`) loopback when available
/// to avoid browsers resolving `localhost` to the wrong address family. IPv4 is
/// required; IPv6 may be unavailable on some hosts, but if it exists and is in
/// use we reject the port instead of advertising an unsafe `localhost` URI.
async fn bind_with_fallback() -> Result<CallbackListeners, String> {
    let mut last_error = None;
    for port in CALLBACK_PORTS {
        match bind_port_with_retry(port).await {
            Ok(listeners) => return Ok(listeners),
            Err(e) => last_error = Some(e),
        }
    }

    Err(last_error.unwrap_or_else(|| {
        "OAuth callback ports are unavailable — close the conflicting process and retry".to_string()
    }))
}

async fn bind_port_with_retry(port: u16) -> Result<CallbackListeners, String> {
    let mut attempt = 0;
    let ipv4 = loop {
        match TcpListener::bind(("127.0.0.1", port)).await {
            Ok(listener) => break listener,
            Err(e) => {
                if attempt >= 9 {
                    return Err(format!(
                        "OAuth callback port {port} is in use ({e}) — close the conflicting process and retry"
                    ));
                }
                attempt += 1;
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        }
    };
    let ipv6 = match TcpListener::bind(("::1", port)).await {
        Ok(listener) => Some(listener),
        Err(e) if e.kind() == std::io::ErrorKind::AddrNotAvailable => None,
        Err(e) => {
            return Err(format!(
                "OAuth callback port {port} is in use on IPv6 loopback ({e}) — close the conflicting process and retry"
            ));
        }
    };
    Ok(CallbackListeners { ipv4, ipv6, port })
}

enum CallbackOutcome {
    Continue,
    Done,
}

/// Accept connections until a valid OAuth callback or OAuth error is received.
///
/// Each accepted connection is handled in a spawned task so that a stalled
/// local connection (browser preconnect, probe, etc.) cannot block the accept
/// loop from receiving the real browser redirect. The first terminal result
/// (success or error) is sent through a oneshot channel.
async fn handle_connections(
    listeners: CallbackListeners,
    expected_state: &str,
    app: &AppHandle,
) -> Result<(), String> {
    let (done_tx, done_rx) = oneshot::channel::<Result<(), String>>();
    let done_tx: CallbackDoneTx = Arc::new(std::sync::Mutex::new(Some(done_tx)));
    let expected = expected_state.to_string();
    let app_handle = app.clone();

    // Spawn a task that accepts connections continuously, spawning a handler
    // for each one. Only the first terminal result is forwarded.
    let accept_task = tokio::spawn(async move {
        loop {
            let mut stream = match accept_callback_connection(&listeners).await {
                Ok(s) => s,
                Err(e) => {
                    // Fatal accept error — send the error and stop.
                    let _ = done_tx.lock().unwrap().take().map(|tx| tx.send(Err(e)));
                    return;
                }
            };

            let expected = expected.clone();
            let app_handle = app_handle.clone();
            let done_tx = done_tx.clone();

            tokio::spawn(async move {
                let result = tokio::time::timeout(
                    CALLBACK_CONNECTION_TIMEOUT,
                    handle_callback_stream(&mut stream, &expected, &app_handle),
                )
                .await;

                match result {
                    Ok(Ok(CallbackOutcome::Continue)) => {}
                    Ok(Ok(CallbackOutcome::Done)) => {
                        complete_callback(&done_tx, Ok(()));
                    }
                    Ok(Err(e)) => {
                        eprintln!("Ignoring malformed OAuth callback request: {e}");
                        let _ = send_response(&mut stream, 400, "Invalid OAuth callback request.")
                            .await;
                    }
                    Err(_) => {
                        eprintln!("Ignoring timed-out OAuth callback connection");
                        let _ = send_response(&mut stream, 400, "Invalid OAuth callback request.")
                            .await;
                    }
                }
            });
        }
    });

    // Wait for the first terminal result.
    let result = done_rx.await;
    accept_task.abort(); // Stop accepting new connections.

    match result {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => Err(e),
        Err(_) => Err("OAuth callback accept loop ended unexpectedly".to_string()),
    }
}

fn complete_callback(done_tx: &CallbackDoneTx, result: Result<(), String>) {
    if let Some(tx) = done_tx.lock().unwrap().take() {
        let _ = tx.send(result);
    }
}

/// Parse one HTTP request, validate state, extract the authorization code,
/// emit an event for terminal OAuth results, and send an HTML response.
async fn handle_callback_stream(
    stream: &mut TcpStream,
    expected_state: &str,
    app: &AppHandle,
) -> Result<CallbackOutcome, String> {
    let request_bytes = read_http_headers(stream).await?;
    let request = String::from_utf8_lossy(&request_bytes);

    // Parse the request line: "GET /auth/callback?code=X&state=Y HTTP/1.1\r\n..."
    let request_line = request.lines().next().unwrap_or("");
    let mut request_parts = request_line.split_whitespace();
    let method = request_parts.next().unwrap_or("");
    let uri = request_parts.next().unwrap_or("");

    if method != "GET" {
        let _ = send_response(stream, 405, "Method not allowed.").await;
        return Ok(CallbackOutcome::Continue);
    }

    // Split path and query
    let (path, query) = match uri.split_once('?') {
        Some((p, q)) => (p, q),
        None => (uri, ""),
    };

    if path != "/auth/callback" {
        let _ = send_response(stream, 404, "Not found. Expected /auth/callback").await;
        return Ok(CallbackOutcome::Continue);
    }

    // Parse query parameters
    let params = parse_query(query);

    // Validate state
    let received_state = params.get("state").map(|s| s.as_str()).unwrap_or("");
    if received_state != expected_state {
        let _ = send_response(stream, 400, "State mismatch — authentication failed.").await;
        return Ok(CallbackOutcome::Continue);
    }

    // Check for OAuth error response
    if let Some(error) = params.get("error") {
        let description = params
            .get("error_description")
            .map(|s| s.as_str())
            .unwrap_or(error);
        let _ = send_response(stream, 400, description).await;
        let _ = app.emit(
            "terax://oauth-callback",
            serde_json::json!({ "error": description, "state": received_state }),
        );
        return Ok(CallbackOutcome::Done);
    }

    // Extract code
    match params.get("code") {
        Some(code) => {
            let _ = send_response(
                stream,
                200,
                "✅ Terax authentication successful! You can close this tab.",
            )
            .await;
            let _ = app.emit(
                "terax://oauth-callback",
                serde_json::json!({ "code": code, "state": received_state }),
            );
            Ok(CallbackOutcome::Done)
        }
        None => {
            let _ = send_response(stream, 400, "Missing authorization code.").await;
            Ok(CallbackOutcome::Continue)
        }
    }
}

async fn accept_callback_connection(listeners: &CallbackListeners) -> Result<TcpStream, String> {
    if let Some(ipv6) = &listeners.ipv6 {
        tokio::select! {
            r = listeners.ipv4.accept() => r,
            r = ipv6.accept() => r,
        }
    } else {
        listeners.ipv4.accept().await
    }
    .map(|(stream, _)| stream)
    .map_err(|e| format!("Accept failed: {e}"))
}

/// Read the HTTP request headers, handling TCP fragmentation while bounding memory use.
async fn read_http_headers(stream: &mut tokio::net::TcpStream) -> Result<Vec<u8>, String> {
    let mut request = Vec::with_capacity(1024);
    let mut buf = [0u8; 1024];
    loop {
        let n = stream
            .read(&mut buf)
            .await
            .map_err(|e| format!("Read failed: {e}"))?;
        if n == 0 {
            break;
        }
        request.extend_from_slice(&buf[..n]);
        if request.windows(4).any(|w| w == b"\r\n\r\n") {
            return Ok(request);
        }
        if request.len() > MAX_CALLBACK_REQUEST_BYTES {
            return Err("OAuth callback request headers too large".to_string());
        }
    }
    if request.is_empty() {
        Err("OAuth callback request was empty".to_string())
    } else {
        Ok(request)
    }
}

/// Query string parser using the standard URL form decoder.
fn parse_query(query: &str) -> std::collections::HashMap<String, String> {
    url::form_urlencoded::parse(query.as_bytes())
        .into_owned()
        .collect()
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

/// Send a minimal HTTP response with an HTML body.
async fn send_response(
    stream: &mut tokio::net::TcpStream,
    status: u16,
    body: &str,
) -> Result<(), String> {
    let status_text = if status == 200 {
        "OK"
    } else if status == 400 {
        "Bad Request"
    } else if status == 405 {
        "Method Not Allowed"
    } else {
        "Not Found"
    };

    let escaped_body = html_escape(body);
    let html = format!(
        r#"<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
  body {{ font-family: -apple-system, BlinkMacSystemFont, sans-serif;
         background: #1a1a2e; color: #eee; display: flex; align-items: center;
         justify-content: center; height: 100vh; margin: 0; text-align: center; }}
  h1 {{ font-size: 1.5rem; }}
</style></head><body><h1>{escaped_body}</h1></body></html>"#
    );

    let response = format!(
        "HTTP/1.1 {status} {status_text}\r\n\
         Content-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\
         \r\n\
         {html}",
        html.len()
    );

    stream
        .write_all(response.as_bytes())
        .await
        .map_err(|e| format!("Write failed: {e}"))?;
    stream
        .shutdown()
        .await
        .map_err(|e| format!("Shutdown failed: {e}"))?;

    Ok(())
}
