//! The HTTP side: which pages may open a socket, the health check, and serving the phone page.

use super::*;

/// Where the phone page lives if `VOIDMANAGER_DASHBOARD_ORIGIN` doesn't say (set it to wherever
/// `web/remote` is hosted).
const DASHBOARD_ORIGIN: &str = "https://remote.voidmanager.example";

/// `VOIDMANAGER_DASHBOARD_ORIGIN`, read once, or `DASHBOARD_ORIGIN`.
fn dashboard_origin() -> &'static str {
    static ORIGIN: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    ORIGIN.get_or_init(|| match std::env::var("VOIDMANAGER_DASHBOARD_ORIGIN") {
        Ok(origin) => origin.trim_end_matches('/').to_owned(),
        Err(_) => DASHBOARD_ORIGIN.to_owned(),
    })
}

/// Pages allowed to connect: the phone page's origin, or a local development server on any port.
pub(crate) fn origin_allowed(origin: &str) -> bool {
    if origin == dashboard_origin() {
        return true;
    }
    let Some(authority) = origin.strip_prefix("https://").or_else(|| origin.strip_prefix("http://")) else {
        return false;
    };
    let host = match authority.split_once(':') {
        None => authority,
        Some((host, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => host,
        Some(_) => return false,
    };
    matches!(host, "localhost" | "127.0.0.1")
}

/// When this relay serves the phone page itself, an https page from the same host may connect.
/// Behind a TLS proxy (Render, Fly, Railway, Caddy) the page is https though the relay speaks plain
/// http. A relay that serves no page keeps to `origin_allowed`.
pub(crate) fn same_site(origin: &str, headers: &HeaderMap) -> bool {
    if dashboard_dir().is_none() {
        return false;
    }
    let host = headers.get(header::HOST).and_then(|value| value.to_str().ok());
    match (origin.strip_prefix("https://"), host) {
        (Some(page_host), Some(host)) => page_host.eq_ignore_ascii_case(host),
        _ => false,
    }
}

/// The built phone page (`web/remote/dist`) when this relay serves it: `VOIDMANAGER_DASHBOARD_DIR`,
/// or `/dashboard`, if the folder has an index.html.
pub(crate) fn dashboard_dir() -> Option<&'static std::path::Path> {
    static DIR: std::sync::OnceLock<Option<std::path::PathBuf>> = std::sync::OnceLock::new();
    let found = DIR.get_or_init(|| {
        let dir = std::env::var_os("VOIDMANAGER_DASHBOARD_DIR").map_or_else(|| std::path::PathBuf::from("/dashboard"), std::path::PathBuf::from);
        dir.join("index.html").is_file().then_some(dir)
    });
    found.as_deref()
}

/// The type a file is served as, by its extension; None for files that aren't served.
pub(crate) fn content_type(path: &str) -> Option<&'static str> {
    const TYPES: [(&str, &str); 11] = [
        ("html", "text/html; charset=utf-8"),
        ("js", "text/javascript; charset=utf-8"),
        ("mjs", "text/javascript; charset=utf-8"),
        ("css", "text/css; charset=utf-8"),
        ("svg", "image/svg+xml"),
        ("png", "image/png"),
        ("ico", "image/x-icon"),
        ("webmanifest", "application/manifest+json"),
        ("json", "application/json"),
        ("woff2", "font/woff2"),
        ("txt", "text/plain; charset=utf-8"),
    ];
    let (_, extension) = path.rsplit_once('.')?;
    TYPES.iter().find(|(known, _)| *known == extension).map(|(_, kind)| *kind)
}

/// A request path as a file in the page's folder, or None. Only plain segments are allowed: no
/// `..`, no hidden files, no backslashes; `/` means index.html.
pub(crate) fn dashboard_file(path: &str) -> Option<String> {
    let relative = path.trim_start_matches('/');
    if relative.is_empty() {
        return Some("index.html".into());
    }
    let plain = |segment: &str| !segment.is_empty() && !segment.starts_with('.') && segment.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.@".contains(&b));
    (relative.len() <= 200 && relative.split('/').all(plain)).then(|| relative.to_owned())
}

/// Serves the page's files. Any other path gets index.html, since the page does its own routing.
pub(crate) async fn dashboard(uri: axum::http::Uri) -> Response {
    let Some(dir) = dashboard_dir() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let servable = |file: &String| content_type(file).is_some() && dir.join(file).is_file();
    let file = dashboard_file(uri.path()).filter(servable).unwrap_or_else(|| "index.html".into());
    let Ok(body) = tokio::fs::read(dir.join(&file)).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // Vite's hashed assets never change; the page itself and its manifest are always revalidated.
    let caching = if file.starts_with("assets/") { "public, max-age=31536000, immutable" } else { "no-cache" };
    let headers = [
        (header::CONTENT_TYPE, content_type(&file).unwrap_or("application/octet-stream")),
        (header::CACHE_CONTROL, caching),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::X_FRAME_OPTIONS, "DENY"),
    ];
    (headers, body).into_response()
}

/// The relay's routes: the socket, a health check, and the phone page for everything else.
pub fn router(state: Switchboard) -> Router {
    Router::new().route("/healthz", get(healthz)).route("/ws/remote", get(ws_handler)).fallback(get(dashboard)).with_state(state)
}

/// Counts only, nothing about who's connected.
pub(crate) async fn healthz(State(state): State<Switchboard>) -> impl IntoResponse {
    let (pcs, phones, rooms) = state.counts();
    let report = serde_json::json!({
        "ok": true,
        "pcs": pcs,
        "viewers": phones,
        "pairRooms": rooms,
        "connections": state.open_sockets(),
        "queuedBytes": state.bytes_waiting(),
        "controlBytes": state.control_queued(),
    });
    Json(report)
}

/// Upgrades to a WebSocket, if the page is allowed and the address has room.
pub(crate) async fn ws_handler(State(state): State<Switchboard>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    // Browsers always send an Origin; apps without one (the PC) aren't pages and are let through.
    if let Some(origin) = headers.get(header::ORIGIN) {
        let allowed = origin.to_str().is_ok_and(|origin| origin_allowed(origin) || same_site(origin, &headers));
        if !allowed {
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    let ip = state.client_ip(peer.ip(), &headers);
    let guard = match state.admit(ip) {
        Ok(guard) => guard,
        Err(status) => return status.into_response(),
    };
    ws.max_message_size(WS_MESSAGE_LIMIT)
        .max_frame_size(WS_MESSAGE_LIMIT)
        .read_buffer_size(SOCKET_BUFFER)
        .write_buffer_size(SOCKET_BUFFER)
        .max_write_buffer_size(2 * WS_MESSAGE_LIMIT)
        .on_upgrade(move |socket| handle_socket(socket, state, guard))
}
