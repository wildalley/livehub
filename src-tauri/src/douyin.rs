//! 抖音桥：隐藏窗口里运行官方 www.douyin.com，由页面自身的安全 SDK 给请求签名
//! （a_bogus / msToken），登录也直接使用官方页面的扫码流程。
//!
//! 主界面 → GET/POST /douyin/api?url=/aweme/v1/web/...（本地服务）
//!        → 在隐藏页内执行 XHR → 页面经 Tauri IPC（仅允许 douyin_reply 一个命令）回传
//!        → 原样返回 JSON 给主界面。
//! 只读：桥只放行 /aweme/v1/web/ 与 /webcast/ 下的接口，且不提供点赞 / 收藏等写操作。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;
use axum::routing::{any, get, post};
use axum::Router;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tokio::sync::{oneshot, Notify};

use crate::server::json_response;

pub const WINDOW_LABEL: &str = "douyin";
const HOME_URL: &str = "https://www.douyin.com/";
const READY_TIMEOUT: Duration = Duration::from_secs(25);
const REPLY_TIMEOUT: Duration = Duration::from_secs(20);

const BRIDGE_JS: &str = r#"
(function () {
  if (window.__lhDy || window.top !== window) return;
  if (!/(^|\.)douyin\.com$/i.test(location.hostname)) return;
  // 抖音安全 SDK 会在加载后接管 fetch / XHR；回传优先走页面脚本无法拦截的原生消息通道
  function reply(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.livehubDy) {
        handlers.livehubDy.postMessage(JSON.stringify(payload));
        return;
      }
    } catch (e) { /* 回退到 Tauri IPC */ }
    try {
      window.__TAURI_INTERNALS__.invoke('douyin_reply', { payload: payload });
    } catch (e) { /* IPC 未就绪 */ }
  }
  function send(id, url, method, body) {
    var done = false;
    function finish(payload) { if (done) return; done = true; payload.type = 'reply'; payload.id = id; reply(payload); }
    try {
      var xhr = new XMLHttpRequest();
      xhr.open(method || 'GET', url, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Accept', 'application/json, text/plain, */*');
      if (body) xhr.setRequestHeader('Content-Type', 'application/x-www-form-urlencoded; charset=UTF-8');
      xhr.onload = function () { finish({ status: xhr.status, body: xhr.responseText }); };
      xhr.onerror = function () { finish({ status: 0, error: '网络错误（XHR error）' }); };
      xhr.onabort = function () { finish({ status: 0, error: '请求被中止' }); };
      xhr.send(body || null);
      setTimeout(function () {
        finish({ status: 0, error: '页面内请求超时（readyState=' + xhr.readyState + '）' });
      }, 15000);
    } catch (e) {
      finish({ status: 0, error: '页面内请求异常：' + (e && e.message ? e.message : String(e)) });
    }
  }
  function probe(id) {
    var sdk = Object.keys(window).filter(function (k) { return /bdms|acrawler|byted|secsdk|webmssdk/i.test(k); });
    reply({ type: 'reply', id: id, status: 200, body: JSON.stringify({
      href: location.href, title: document.title, readyState: document.readyState,
      bodyLength: document.body ? document.body.innerHTML.length : 0,
      ua: navigator.userAgent, sdk: sdk, xhrPatched: String(XMLHttpRequest.prototype.open).indexOf('[native code]') < 0,
      fetchPatched: String(window.fetch).indexOf('[native code]') < 0
    }) });
  }
  window.__lhDy = { fetch: send, probe: probe };
  // 等安全 SDK 完成挂载后再报告就绪，避免首批请求未签名
  function ready() { reply({ type: 'ready', href: location.href }); }
  if (document.readyState === 'complete') setTimeout(ready, 1500);
  else window.addEventListener('load', function () { setTimeout(ready, 1500); });
})();
"#;

pub struct DouyinBridge {
    app: Mutex<Option<AppHandle>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
    next_id: AtomicU64,
    ready: AtomicBool,
    ready_notify: Notify,
    self_ref: Mutex<std::sync::Weak<DouyinBridge>>,
}

impl DouyinBridge {
    pub fn new() -> Arc<Self> {
        let bridge = Arc::new(Self {
            app: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            ready: AtomicBool::new(false),
            ready_notify: Notify::new(),
            self_ref: Mutex::new(std::sync::Weak::new()),
        });
        *bridge.self_ref.lock().unwrap() = Arc::downgrade(&bridge);
        bridge
    }

    pub fn set_app(&self, app: AppHandle) {
        *self.app.lock().unwrap() = Some(app);
    }

    fn app(&self) -> Result<AppHandle, String> {
        self.app
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| "抖音桥尚未初始化".to_string())
    }

    pub fn on_reply(&self, payload: Value) {
        match payload["type"].as_str() {
            Some("ready") => {
                self.ready.store(true, Ordering::SeqCst);
                self.ready_notify.notify_waiters();
            }
            Some("reply") => {
                if let Some(id) = payload["id"].as_u64() {
                    if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
                        let _ = tx.send(payload);
                    }
                }
            }
            _ => {}
        }
    }

    /// 取得（必要时创建）隐藏的抖音窗口。
    fn window(&self) -> Result<WebviewWindow, String> {
        let app = self.app()?;
        if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
            return Ok(window);
        }
        self.ready.store(false, Ordering::SeqCst);
        let url = HOME_URL.parse().map_err(|err| format!("{err}"))?;
        let builder = WebviewWindowBuilder::new(&app, WINDOW_LABEL, WebviewUrl::External(url))
            .initialization_script(BRIDGE_JS)
            .visible(false);
        #[cfg(desktop)]
        let builder = builder
            .title("抖音登录 · LiveHub")
            .inner_size(1100.0, 760.0);
        let window = builder.build().map_err(|err| format!("创建抖音窗口失败：{err}"))?;
        #[cfg(target_os = "linux")]
        self.attach_native_channel(&window);
        // 关闭按钮只隐藏窗口，保留登录状态与已加载的 SDK
        let for_close = window.clone();
        window.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = for_close.hide();
            }
        });
        Ok(window)
    }

    /// Linux：在抖音 WebView 上注册独立的 WebKit 消息通道（livehubDy）。
    #[cfg(target_os = "linux")]
    fn attach_native_channel(&self, window: &WebviewWindow) {
        let Some(bridge) = self.self_ref.lock().unwrap().upgrade() else {
            return;
        };
        let _ = window.with_webview(move |platform| {
            use webkit2gtk::{UserContentManagerExt, WebViewExt};
            let Some(manager) = platform.inner().user_content_manager() else {
                return;
            };
            if !manager.register_script_message_handler("livehubDy") {
                eprintln!("[livehub] 抖音消息通道注册失败");
                return;
            }
            manager.connect_script_message_received(Some("livehubDy"), move |_, result| {
                let Some(value) = result.js_value() else { return };
                if let Ok(payload) = serde_json::from_str::<Value>(&value.to_string()) {
                    bridge.on_reply(payload);
                }
            });
        });
    }

    async fn wait_ready(&self) -> Result<WebviewWindow, String> {
        let window = self.window()?;
        if self.ready.load(Ordering::SeqCst) {
            return Ok(window);
        }
        let waited = tokio::time::timeout(READY_TIMEOUT, async {
            loop {
                let notified = self.ready_notify.notified();
                if self.ready.load(Ordering::SeqCst) {
                    return;
                }
                notified.await;
            }
        })
        .await;
        match waited {
            Ok(()) => Ok(window),
            Err(_) => Err("抖音页面加载超时，请检查网络".to_string()),
        }
    }

    /// 在官方页面内发起请求；返回 (HTTP 状态, 响应文本)。
    pub async fn request(&self, url: &str, method: &str, body: Option<String>) -> Result<(u16, String), String> {
        let window = self.wait_ready().await?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let script = if method == "PROBE" {
            format!("window.__lhDy && window.__lhDy.probe({id});")
        } else { format!(
            "window.__lhDy && window.__lhDy.fetch({id}, {}, {}, {});",
            serde_json::to_string(url).unwrap_or_default(),
            serde_json::to_string(method).unwrap_or_default(),
            serde_json::to_string(&body).unwrap_or_else(|_| "null".to_string()),
        ) };
        if let Err(err) = window.eval(&script) {
            self.pending.lock().unwrap().remove(&id);
            return Err(format!("调用抖音页面失败：{err}"));
        }
        match tokio::time::timeout(REPLY_TIMEOUT, rx).await {
            Ok(Ok(reply)) => {
                if let Some(err) = reply["error"].as_str() {
                    return Err(err.to_string());
                }
                let status = reply["status"].as_u64().unwrap_or(0) as u16;
                Ok((status, reply["body"].as_str().unwrap_or("").to_string()))
            }
            _ => {
                self.pending.lock().unwrap().remove(&id);
                Err("抖音页面无响应".to_string())
            }
        }
    }

    pub fn show_login(&self) -> Result<(), String> {
        let window = self.window()?;
        window.show().map_err(|err| err.to_string())?;
        let _ = window.unminimize();
        let _ = window.set_focus();
        Ok(())
    }

    pub fn hide(&self) {
        if let Ok(app) = self.app() {
            if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
                let _ = window.hide();
            }
        }
    }

    /// 退出登录 / 换号：重新载入首页（cookie 由官方页面自行管理）。
    pub fn reload(&self) -> Result<(), String> {
        let window = self.window()?;
        self.ready.store(false, Ordering::SeqCst);
        window
            .navigate(HOME_URL.parse().map_err(|err| format!("{err}"))?)
            .map_err(|err| err.to_string())
    }
}

/// 只允许抖音站内只读接口，防止桥被用来访问任意地址。
pub fn validate_api_path(raw: &str) -> Result<String, String> {
    let url = if raw.starts_with('/') {
        url::Url::parse(HOME_URL).and_then(|base| base.join(raw))
    } else {
        url::Url::parse(raw)
    }
    .map_err(|_| "无效的抖音接口地址".to_string())?;
    if url.scheme() != "https" || url.host_str() != Some("www.douyin.com") {
        return Err("只允许 www.douyin.com 接口".to_string());
    }
    let path = url.path();
    if !(path.starts_with("/aweme/v1/web/") || path.starts_with("/webcast/")) {
        return Err("只允许抖音只读数据接口".to_string());
    }
    const WRITE_HINTS: [&str; 6] = ["/commit/", "/digg", "/collect/action", "/follow/action", "/delete", "/report"];
    if WRITE_HINTS.iter().any(|hint| path.contains(hint)) {
        return Err("抖音桥不提供写操作".to_string());
    }
    let mut out = path.to_string();
    if let Some(query) = url.query() {
        out.push('?');
        out.push_str(query);
    }
    Ok(out)
}

#[tauri::command]
pub fn douyin_reply(bridge: tauri::State<'_, Arc<DouyinBridge>>, payload: Value) {
    bridge.on_reply(payload);
}

type Shared = State<Arc<DouyinBridge>>;

async fn api(
    State(bridge): Shared,
    Query(query): Query<HashMap<String, String>>,
    method: Method,
    body: Bytes,
) -> Response {
    let Some(raw) = query.get("url") else {
        return json_response(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "missing url" }));
    };
    let path = match validate_api_path(raw) {
        Ok(path) => path,
        Err(err) => return json_response(StatusCode::FORBIDDEN, json!({ "ok": false, "error": err })),
    };
    let (method, body) = if method == Method::POST {
        ("POST", Some(String::from_utf8_lossy(&body).into_owned()).filter(|b| !b.is_empty()))
    } else {
        ("GET", None)
    };
    match bridge.request(&path, method, body).await {
        Ok((status, text)) => {
            if text.trim().is_empty() {
                // 空响应：通常是风控拦截或未登录
                return json_response(
                    StatusCode::BAD_GATEWAY,
                    json!({ "ok": false, "status": status, "error": "抖音返回空内容（可能需要登录或触发了验证）" }),
                );
            }
            match serde_json::from_str::<Value>(&text) {
                Ok(value) => json_response(StatusCode::OK, value),
                Err(_) => json_response(
                    StatusCode::BAD_GATEWAY,
                    json!({ "ok": false, "status": status, "error": "抖音返回非 JSON 内容" }),
                ),
            }
        }
        Err(err) => json_response(StatusCode::BAD_GATEWAY, json!({ "ok": false, "error": err })),
    }
}

pub fn router(bridge: Arc<DouyinBridge>) -> Router {
    Router::new()
        .route("/douyin/api", any(api))
        .route(
            "/douyin/login",
            post(|State(b): Shared| async move {
                match b.show_login() {
                    Ok(()) => json_response(StatusCode::OK, json!({ "ok": true })),
                    Err(err) => json_response(StatusCode::INTERNAL_SERVER_ERROR, json!({ "ok": false, "error": err })),
                }
            }),
        )
        .route(
            "/douyin/hide",
            post(|State(b): Shared| async move {
                b.hide();
                json_response(StatusCode::OK, json!({ "ok": true }))
            }),
        )
        .route(
            "/douyin/reload",
            post(|State(b): Shared| async move {
                match b.reload() {
                    Ok(()) => json_response(StatusCode::OK, json!({ "ok": true })),
                    Err(err) => json_response(StatusCode::INTERNAL_SERVER_ERROR, json!({ "ok": false, "error": err })),
                }
            }),
        )
        .route(
            "/douyin/probe",
            get(|State(b): Shared| async move {
                match b.request("", "PROBE", None).await {
                    Ok((_, text)) => json_response(
                        StatusCode::OK,
                        serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text })),
                    ),
                    Err(err) => json_response(StatusCode::BAD_GATEWAY, json!({ "ok": false, "error": err })),
                }
            }),
        )
        .route(
            "/douyin/health",
            get(|| async { json_response(StatusCode::OK, json!({ "ok": true, "bridge": "webview" })) }),
        )
        .with_state(bridge)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_read_only_douyin_paths() {
        assert_eq!(
            validate_api_path("/aweme/v1/web/tab/feed/?count=10&aid=6383").unwrap(),
            "/aweme/v1/web/tab/feed/?count=10&aid=6383"
        );
        assert_eq!(
            validate_api_path("https://www.douyin.com/webcast/web/feed/follow/?scene=a").unwrap(),
            "/webcast/web/feed/follow/?scene=a"
        );
    }

    #[test]
    fn rejects_other_hosts_paths_and_writes() {
        assert!(validate_api_path("https://evil.example/aweme/v1/web/x").is_err());
        assert!(validate_api_path("http://www.douyin.com/aweme/v1/web/x").is_err());
        assert!(validate_api_path("/passport/web/logout/").is_err());
        assert!(validate_api_path("/aweme/v1/web/commit/item/digg/").is_err());
        assert!(validate_api_path("/aweme/v1/web/aweme/collect/action/").is_err());
        assert!(validate_api_path("//evil.example/aweme/v1/web/x").is_err());
    }
}
