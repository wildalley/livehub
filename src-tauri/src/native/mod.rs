//! 桌面 Linux：进程内 libmpv 内嵌播放。
//! - `embed_into_window`：把 Tauri 窗口里的 WebKit 视图移入 GtkOverlay，GLArea 垫在其下；
//! - `router`：与 tools/native-core.js 相同的本地 HTTP API（/health /play /status …）。

mod session;

use std::sync::{mpsc, Arc};

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::Response;
use axum::routing::{get, post};
use axum::body::Bytes;
use axum::Router;
use gtk::prelude::*;
use livehub_player::cli::CliOptions;
use livehub_player::embed::{self, EmbedHooks, EmbeddedPlayer};
use livehub_player::profile::{default_shader_dirs, scan_shader_dirs};
use serde_json::{json, Value};

pub use session::NativeSession;
use session::ApiError;

use crate::server::json_response;

thread_local! {
    /// 内嵌层只在 GTK 主线程上存取。
    static EMBEDDED: std::cell::RefCell<Option<EmbeddedPlayer>> = const { std::cell::RefCell::new(None) };
}

pub fn create_session() -> Arc<NativeSession> {
    let shader_dirs = default_shader_dirs(&[]);
    let shader_map = scan_shader_dirs(&shader_dirs);
    NativeSession::new("balanced", shader_map, shader_dirs)
}

/// 在 GTK 主线程上调用：重排 Tauri 窗口的控件树并启动内嵌播放层。
pub fn embed_into_window(
    webview: &webkit2gtk::WebView,
    session: Arc<NativeSession>,
    verbose: bool,
) -> Result<(), String> {
    let parent = webview
        .parent()
        .and_then(|widget| widget.downcast::<gtk::Box>().ok())
        .ok_or_else(|| "未找到 WebView 的 GTK 容器".to_string())?;
    let window = webview
        .toplevel()
        .and_then(|widget| widget.downcast::<gtk::Window>().ok())
        .ok_or_else(|| "未找到 WebView 所在的 GTK 窗口".to_string())?;

    let options = CliOptions {
        embed: true,
        verbose,
        ..CliOptions::default()
    };
    let shader_dirs = default_shader_dirs(&[]);
    let shader_map = scan_shader_dirs(&shader_dirs);

    let (events_tx, events_rx) = mpsc::channel();
    session.spawn_event_pump(events_rx);
    let for_player = session.clone();
    let for_fatal = session.clone();
    let hooks = EmbedHooks {
        events: Some(events_tx),
        on_player: Some(Box::new(move |sender| for_player.attach_player(sender))),
        on_fatal: Some(Box::new(move |err| for_fatal.set_fatal(err))),
        on_exit: None,
    };

    parent.remove(webview);
    let embedded = match embed::attach(&window, webview, &options, &shader_map, hooks) {
        Ok(embedded) => embedded,
        Err(err) => {
            // 例如缺少 libmpv：把 WebView 放回原处，页面照常以网页播放工作
            parent.pack_start(webview, true, true, 0);
            webview.show();
            return Err(err);
        }
    };
    parent.pack_start(embedded.overlay(), true, true, 0);
    embedded.overlay().show_all();
    embedded.hide_stage();
    EMBEDDED.with(|slot| *slot.borrow_mut() = Some(embedded));
    Ok(())
}

/// 退出前在主线程释放 libmpv 渲染上下文与播放器线程。
pub fn shutdown_embedded() {
    EMBEDDED.with(|slot| {
        if let Some(embedded) = slot.borrow_mut().take() {
            embedded.shutdown();
        }
    });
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

pub fn router(session: Arc<NativeSession>) -> Router {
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
                                   "/volume", "/auto-downgrade", "/danmu", "/danmu-config", "/danmu-clear", "/stop"],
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
