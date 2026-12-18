//! 桌面端进程内 libmpv 内嵌播放。
//! - Linux（`linux`）：把 Tauri 窗口里的 WebKit 视图移入 GtkOverlay，GLArea 垫在其下；
//! - Windows / macOS（`hosted`）：在透明 WebView 之下放原生子视图，libmpv 在渲染线程绘制；
//! - `router`：与 tools/native-core.js 相同的本地 HTTP API（/health /play /status …），
//!   Windows / macOS 的页面另经 `/embed` 上报舞台位置。

#[cfg(any(target_os = "windows", target_os = "macos"))]
mod hosted;
#[cfg(target_os = "linux")]
mod linux;
mod session;

use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::Response;
use axum::routing::{get, post};
use axum::body::Bytes;
use axum::Router;
use livehub_player::profile::{default_shader_dirs, scan_shader_dirs};
use serde_json::{json, Value};

#[cfg(any(target_os = "windows", target_os = "macos"))]
pub use hosted::{attach as attach_hosted, embed_handler, shutdown as shutdown_hosted, window_color, DEFAULT_BG};
#[cfg(target_os = "linux")]
pub use linux::{embed_into_window, shutdown_embedded};
pub use session::NativeSession;
use session::ApiError;

use crate::server::json_response;

/// `extra`：额外的着色器目录（应用数据目录下由设置页下载的文件），排在最前。
pub fn create_session(extra: &[std::path::PathBuf]) -> Arc<NativeSession> {
    let shader_dirs = default_shader_dirs(extra);
    let shader_map = scan_shader_dirs(&shader_dirs);
    NativeSession::new("balanced", shader_map, shader_dirs)
}

type Shared = State<Arc<NativeSession>>;

fn reply(result: Result<Value, ApiError>) -> Response {
    match result {
        Ok(body) => json_response(StatusCode::OK, body),
        Err(err) => {
            eprintln!("[native-core] {}", err.message);
            json_response(
                StatusCode::from_u16(err.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                json!({ "ok": false, "error": err.message }),
            )
        }
    }
}

/// 与 native-core.js readJson 一致：空体为 {}，超过 64KB 413，非法 JSON 400。
fn read_json(body: &Bytes) -> Result<Value, ApiError> {
    if body.len() > 64 * 1024 {
        return Err(ApiError::new(413, "请求体过大"));
    }
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(json!({}));
    }
    match serde_json::from_slice::<Value>(body) {
        Ok(value) if value.is_object() => Ok(value),
        Ok(_) => Ok(json!({})),
        Err(_) => Err(ApiError::new(400, "JSON 格式不正确")),
    }
}

macro_rules! json_body {
    ($body:expr) => {
        match read_json(&$body) {
            Ok(value) => value,
            Err(err) => return reply(Err(err)),
        }
    };
}

/// 页面经 HTTP 上报的内嵌消息（舞台位置、全屏等），由宿主转到 UI 主线程处理。
pub type EmbedHandler = Arc<dyn Fn(Value) + Send + Sync>;

pub fn router(session: Arc<NativeSession>, embed: Option<EmbedHandler>) -> Router {
    let embed_route = post(move |body: Bytes| {
        let embed = embed.clone();
        async move {
            let body = json_body!(body);
            match embed {
                Some(handler) => {
                    handler(body);
                    json_response(StatusCode::OK, json!({ "ok": true }))
                }
                None => json_response(
                    StatusCode::NOT_FOUND,
                    json!({ "ok": false, "error": "本平台经 WebKit 消息通道内嵌" }),
                ),
            }
        }
    });
    Router::new()
        .route(
            "/",
            get(|| async {
                json_response(
                    StatusCode::OK,
                    json!({
                        "ok": true,
                        "name": "livehub-native-core",
                        "version": session::VERSION,
                        "backend": "libmpv-native",
                        "routes": ["/health", "/profiles", "/status", "/diagnostics", "/play", "/profile",
                                   "/volume", "/auto-downgrade", "/danmu", "/danmu-config", "/danmu-clear", "/embed", "/stop"],
                    }),
                )
            }),
        )
        .route(
            "/health",
            get(|State(s): Shared| async move {
                let (code, body) = s.health();
                json_response(StatusCode::from_u16(code).unwrap_or(StatusCode::OK), body)
            }),
        )
        .route(
            "/profiles",
            get(|State(s): Shared| async move { json_response(StatusCode::OK, s.profiles()) }),
        )
        .route(
            "/status",
            get(|State(s): Shared| async move {
                json_response(StatusCode::OK, s.refresh_status(std::time::Duration::from_millis(1200)).await)
            }),
        )
        .route(
            "/diagnostics",
            get(|State(s): Shared| async move { json_response(StatusCode::OK, s.diagnostics()) }),
        )
        .route(
            "/play",
            post(|State(s): Shared, body: Bytes| async move {
                if let Some(err) = s.fatal_error() {
                    return reply(Err(ApiError::new(503, err)));
                }
                reply(s.play(json_body!(body)).await)
            }),
        )
        .route(
            "/profile",
            post(|State(s): Shared, body: Bytes| async move {
                let body = json_body!(body);
                let profile = body["profile"].as_str().unwrap_or("").to_string();
                reply(s.change_profile(&profile).await)
            }),
        )
        .route(
            "/volume",
            post(|State(s): Shared, body: Bytes| async move {
                let body = json_body!(body);
                reply(s.set_volume(&body["volume"]).await)
            }),
        )
        .route(
            "/danmu",
            post(|State(s): Shared, body: Bytes| async move {
                let body = json_body!(body);
                let items = match body["items"].as_array() {
                    Some(items) => items.clone(),
                    None if !body["text"].is_null() => vec![body.clone()],
                    None => Vec::new(),
                };
                json_response(StatusCode::OK, s.push_danmu(&items))
            }),
        )
        .route(
            "/danmu-config",
            post(|State(s): Shared, body: Bytes| async move {
                let body = json_body!(body);
                json_response(StatusCode::OK, s.set_danmu_config(&body))
            }),
        )
        .route(
            "/danmu-clear",
            post(|State(s): Shared| async move { json_response(StatusCode::OK, s.clear_danmu()) }),
        )
        .route(
            "/auto-downgrade",
            post(|State(s): Shared, body: Bytes| async move {
                let body = json_body!(body);
                match body["enabled"].as_bool() {
                    Some(enabled) => reply(s.set_auto_downgrade(enabled).await),
                    None => reply(Err(ApiError::new(400, "enabled 必须是布尔值"))),
                }
            }),
        )
        .route("/embed", embed_route)
        .route(
            "/stop",
            post(|State(s): Shared| async move { json_response(StatusCode::OK, s.stop().await) }),
        )
        .route(
            // 桌面壳里退出由窗口负责；保留接口只停止播放
            "/quit",
            post(|State(s): Shared| async move {
                s.stop().await;
                json_response(StatusCode::OK, json!({ "ok": true, "quitting": false }))
            }),
        )
        .fallback(|| async { json_response(StatusCode::NOT_FOUND, json!({ "ok": false, "error": "not found" })) })
        .layer(axum::middleware::from_fn(crate::server::preflight_layer))
        .with_state(session)
}
