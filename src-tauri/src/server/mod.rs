//! 进程内本地服务：托管 Web UI，并提供与 tools/proxy.js 相同的接口
//! （/proxy、/stream、/ws、/bili-qr/*、/health）。只绑定回环地址。
//!
//! 页面与代理同源，前端无需任何配置即可走代理；Android 版复用同一套服务。

mod bili;
mod douyin;
mod proxy;
mod stream;
mod ws;

use std::net::SocketAddr;

use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::Router;
use rust_embed::RustEmbed;
use serde_json::{json, Value};
use tokio::net::TcpListener;

pub const DEFAULT_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/// 打包进二进制的 Web UI（调试构建时直接读磁盘，改完刷新即可）。
#[derive(RustEmbed)]
#[folder = "../"]
#[include = "index.html"]
#[include = "js/*"]
#[include = "css/*"]
#[include = "assets/**/*"]
struct WebAssets;

/// 绑定首选端口，被占用时退回系统分配端口；返回实际端口。
pub async fn bind(preferred: u16) -> std::io::Result<TcpListener> {
    let addr = SocketAddr::from(([127, 0, 0, 1], preferred));
    match TcpListener::bind(addr).await {
        Ok(listener) => Ok(listener),
        Err(_) => TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).await,
    }
}

pub fn router() -> Router {
    Router::new()
        .route("/proxy", any(proxy::handle))
        .route("/stream", any(stream::handle))
        .route("/ws", get(ws::handle))
        .route("/health", get(health))
        .route("/douyin-room/{id}", get(douyin::handle))
        .route("/bili-qr/{action}", get(bili::handle))
        .fallback(static_file)
        .layer(axum::middleware::from_fn(preflight_layer))
}

pub async fn serve(listener: TcpListener, router: Router) {
    if let Err(err) = axum::serve(listener, router).await {
        eprintln!("[livehub] 本地服务异常退出：{err}");
    }
}

/// 任意路径的 OPTIONS 预检都直接放行（与 Node 版一致，先于静态托管处理）。
pub async fn preflight_layer(req: Request, next: axum::middleware::Next) -> Response {
    if req.method() == Method::OPTIONS {
        let mut res = StatusCode::NO_CONTENT.into_response();
        set_cors(res.headers_mut());
        return res;
    }
    next.run(req).await
}

const HOP_BY_HOP: [&str; 10] = [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "trailers",
    "transfer-encoding",
    "upgrade",
];

pub fn is_hop_by_hop(name: &str) -> bool {
    HOP_BY_HOP.contains(&name)
}

/// 复制上游响应头：去掉逐跳头与上游自带的 CORS 头。
pub fn copy_upstream_headers(src: &reqwest::header::HeaderMap) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (name, value) in src.iter() {
        let lower = name.as_str();
        if is_hop_by_hop(lower) || lower.starts_with("access-control-") {
            continue;
        }
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_str().as_bytes()),
            HeaderValue::from_bytes(value.as_bytes()),
        ) {
            out.append(name, value);
        }
    }
    out
}

fn strip_cors(headers: &mut HeaderMap) {
    let keys: Vec<HeaderName> = headers
        .keys()
        .filter(|name| name.as_str().starts_with("access-control-"))
        .cloned()
        .collect();
    for key in keys {
        headers.remove(key);
    }
}

pub fn set_cors(headers: &mut HeaderMap) {
    strip_cors(headers);
    headers.insert("access-control-allow-origin", HeaderValue::from_static("*"));
    headers.insert(
        "access-control-allow-methods",
        HeaderValue::from_static("GET, HEAD, POST, OPTIONS"),
    );
    headers.insert(
        "access-control-allow-headers",
        HeaderValue::from_static(
            "Content-Type, Range, If-Range, Referer, X-LiveHub-Proxy, X-LiveHub-Referer, \
X-LiveHub-Cookie, X-LiveHub-Origin, X-LiveHub-UA",
        ),
    );
    headers.insert(
        "access-control-expose-headers",
        HeaderValue::from_static("Date, Content-Type, Content-Length"),
    );
}

pub fn set_stream_cors(headers: &mut HeaderMap) {
    strip_cors(headers);
    headers.insert("access-control-allow-origin", HeaderValue::from_static("*"));
    headers.insert(
        "access-control-allow-methods",
        HeaderValue::from_static("GET, HEAD, OPTIONS"),
    );
    headers.insert(
        "access-control-allow-headers",
        HeaderValue::from_static("Range, If-Range"),
    );
    headers.insert(
        "access-control-expose-headers",
        HeaderValue::from_static("Accept-Ranges, Content-Length, Content-Range"),
    );
}

pub fn json_response(status: StatusCode, body: Value) -> Response {
    let mut res = (status, body.to_string()).into_response();
    let headers = res.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    set_cors(headers);
    res
}

/// 去掉换行并截断，防止请求头注入（与 sanitizeHeaderValue 一致）。
pub fn sanitize_header_value(value: &str) -> String {
    let mut out = String::new();
    let mut in_break = false;
    for ch in value.chars() {
        if ch == '\r' || ch == '\n' {
            if !in_break {
                out.push(' ');
            }
            in_break = true;
        } else {
            out.push(ch);
            in_break = false;
        }
    }
    out.trim().chars().take(512).collect()
}

/// Cookie 只去掉换行（长度不截断：B站 SESSDATA 等组合可能超过 512 字节）。
pub fn sanitize_cookie(value: &str) -> String {
    value.replace(['\r', '\n'], "")
}

/// reqwest 错误链拼成一行，便于页面日志定位（超时 / DNS / TLS 等）。
pub fn describe_reqwest_error(err: &reqwest::Error) -> String {
    use std::error::Error as _;
    let mut message = err.to_string();
    let mut source = err.source();
    while let Some(inner) = source {
        message.push_str(": ");
        message.push_str(&inner.to_string());
        source = inner.source();
    }
    message
}

pub fn header_str(headers: &HeaderMap, name: &str) -> String {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string()
}

/// 与 JS encodeURIComponent 相同的转义规则。
pub fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(byte, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')');
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

async fn health() -> Response {
    json_response(
        StatusCode::OK,
        json!({
            "ok": true,
            "name": "livehub-proxy",
            "version": "1.2",
            "shell": "tauri",
            "features": ["proxy", "stream", "ws", "bili-qr"],
        }),
    )
}

async fn static_file(req: Request) -> Response {
    if req.method() != Method::GET && req.method() != Method::HEAD {
        return not_found();
    }
    let path = req.uri().path();
    let path = if path == "/" { "index.html" } else { path.trim_start_matches('/') };
    // rust-embed 只包含白名单文件，不存在目录穿越问题；仍拒绝明显的 .. 片段
    if path.split('/').any(|seg| seg == "..") {
        return (StatusCode::FORBIDDEN, "403 Forbidden").into_response();
    }
    // 开发时可用 LIVEHUB_WEB_ROOT=<仓库根目录> 直接读磁盘，改前端无需重新编译
    let data: Vec<u8> = match std::env::var_os("LIVEHUB_WEB_ROOT") {
        Some(root) => match std::fs::read(std::path::Path::new(&root).join(path)) {
            Ok(bytes) if WebAssets::get(path).is_some() || path.starts_with("assets/") => bytes,
            _ => return not_found(),
        },
        None => match WebAssets::get(path) {
            Some(file) => file.data.into_owned(),
            None => return not_found(),
        },
    };
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let mut content_type = mime.essence_str().to_string();
    if content_type.starts_with("text/") || content_type.ends_with("javascript") {
        content_type.push_str("; charset=utf-8");
    }
    let body = if req.method() == Method::HEAD {
        Body::empty()
    } else {
        Body::from(data)
    };
    let mut res = Response::new(body);
    let headers = res.headers_mut();
    if let Ok(value) = HeaderValue::from_str(&content_type) {
        headers.insert(header::CONTENT_TYPE, value);
    }
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store, no-cache, must-revalidate"),
    );
    res
}

fn not_found() -> Response {
    json_response(
        StatusCode::NOT_FOUND,
        json!({
            "error": "not found",
            "routes": ["/proxy?url=", "/stream?url=", "/ws?target=", "/health"],
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_like_encode_uri_component() {
        assert_eq!(
            encode_uri_component("https://a.b/c?d=1&e=中 f"),
            "https%3A%2F%2Fa.b%2Fc%3Fd%3D1%26e%3D%E4%B8%AD%20f"
        );
        assert_eq!(encode_uri_component("-_.!~*'()"), "-_.!~*'()");
    }

    #[test]
    fn sanitizes_header_values() {
        assert_eq!(sanitize_header_value(" a\r\nb \n"), "a b");
        assert_eq!(sanitize_header_value(&"x".repeat(600)).len(), 512);
    }

    #[test]
    fn embeds_the_web_ui() {
        assert!(WebAssets::get("index.html").is_some());
        assert!(WebAssets::get("js/app.js").is_some());
        assert!(WebAssets::get("js/flv-1.6.2.min.js").is_some());
        assert!(WebAssets::get("js/hls-1.5.13.min.js").is_some());
        assert!(WebAssets::get("css/app.css").is_some());
        assert!(WebAssets::get("native/livehub-player/Cargo.toml").is_none());
    }
}
