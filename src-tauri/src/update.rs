//! 设置 → 关于：检查更新与应用内更新。
//!
//! - Windows 安装包 / macOS .app：tauri-plugin-updater 读取发布里的 latest.json，校验签名后
//!   下载安装（Windows 运行安装程序并退出，macOS 替换 .app 后重启）；
//! - Android：按构建类型下载并校验 APK，页面收到 ready 后通过原生桥唤起系统安装器；
//! - Linux 裸二进制：查询 GitHub 最新发布，只提示新版并给出下载页。
//!
//! 只在页面点击“检查更新”时联网。
//! - `GET  /app/update/check`
//! - `POST /app/update/install`（仅 canInstall 时可用）
//! - `GET  /app/update/status`

use std::sync::{Arc, Mutex};
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::server::json_response;

#[cfg(any(test, target_os = "android"))]
mod android;

pub const RELEASES_PAGE: &str = "https://github.com/wildalley/livehub/releases/latest";
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
const LATEST_API: &str = "https://api.github.com/repos/wildalley/livehub/releases/latest";

#[derive(Default, Clone)]
struct Progress {
    phase: &'static str,
    downloaded: u64,
    total: Option<u64>,
    error: Option<String>,
}

#[derive(Clone)]
pub struct Updates {
    #[allow(dead_code)]
    app: AppHandle,
    progress: Arc<Mutex<Progress>>,
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    pending: Arc<Mutex<Option<tauri_plugin_updater::Update>>>,
    #[cfg(target_os = "android")]
    pending: Arc<Mutex<Option<android::Apk>>>,
}

#[cfg(any(test, not(any(target_os = "windows", target_os = "macos"))))]
/// 解析 `v1.2.3` / `1.2.3-dev`：预发布版本排在同号正式版之前。
fn parse_version(text: &str) -> Option<(u64, u64, u64, bool)> {
    let text = text.trim().trim_start_matches(['v', 'V']);
    let (core, pre) = match text.split_once(['-', '+']) {
        Some((core, _)) => (core, true),
        None => (text, false),
    };
    let mut parts = core.split('.').map(|p| p.parse::<u64>().ok());
    let major = parts.next()??;
    let minor = parts.next().flatten().unwrap_or(0);
    let patch = parts.next().flatten().unwrap_or(0);
    Some((major, minor, patch, !pre))
}

#[cfg(any(test, not(any(target_os = "windows", target_os = "macos"))))]
pub fn is_newer(latest: &str, current: &str) -> bool {
    match (parse_version(latest), parse_version(current)) {
        (Some(a), Some(b)) => a > b,
        _ => false,
    }
}

fn current_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

impl Updates {
    pub fn new(app: AppHandle) -> Self {
        Self {
            app,
            progress: Arc::new(Mutex::new(Progress {
                phase: "idle",
                ..Progress::default()
            })),
            #[cfg(any(target_os = "windows", target_os = "macos", target_os = "android"))]
            pending: Arc::new(Mutex::new(None)),
        }
    }

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    async fn check(&self) -> Result<Value, String> {
        use tauri_plugin_updater::UpdaterExt;
        let current = current_version(&self.app);
        let updater = self.app.updater().map_err(|e| format!("更新组件不可用：{e}"))?;
        let update = updater.check().await.map_err(|e| format!("检查更新失败：{e}"))?;
        let body = match &update {
            Some(update) => json!({
                "ok": true,
                "current": current,
                "available": true,
                "version": update.version,
                "notes": update.body.clone().unwrap_or_default(),
                "date": update.date.map(|d| d.to_string()),
                "canInstall": true,
                "url": RELEASES_PAGE,
            }),
            None => json!({
                "ok": true,
                "current": current,
                "available": false,
                "canInstall": true,
                "url": RELEASES_PAGE,
            }),
        };
        *self.pending.lock().unwrap() = update;
        Ok(body)
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    async fn check(&self) -> Result<Value, String> {
        let current = current_version(&self.app);
        let client = reqwest::Client::builder()
            .user_agent("LiveHub-update-check")
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| e.to_string())?;
        let res = client
            .get(LATEST_API)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
            .map_err(|e| format!("检查更新失败：{e}"))?;
        if !res.status().is_success() {
            return Err(format!("检查更新失败：HTTP {}", res.status().as_u16()));
        }
        let bytes = res.bytes().await.map_err(|e| format!("检查更新失败：{e}"))?;
        let release: Value =
            serde_json::from_slice(&bytes).map_err(|e| format!("检查更新失败：{e}"))?;
        let tag = release["tag_name"].as_str().unwrap_or_default();
        let version = tag.trim_start_matches(['v', 'V']).to_string();
        let available = is_newer(tag, &current);
        #[cfg(target_os = "android")]
        {
            let mut pending = self.pending.lock().unwrap();
            let mut progress = self.progress.lock().unwrap();
            if progress.phase == "downloading" {
                return Err("更新正在进行".into());
            }
            *pending = None;
            *progress = Progress { phase: "idle", ..Progress::default() };
            if available {
                *pending = Some(android::Apk::from_release(&release, cfg!(feature = "tv"))?);
            }
        }
        Ok(json!({
            "ok": true,
            "current": current,
            "available": available,
            "version": version,
            "notes": release["body"].as_str().unwrap_or_default(),
            "date": release["published_at"].as_str(),
            "canInstall": cfg!(target_os = "android"),
            "url": release["html_url"].as_str().unwrap_or(RELEASES_PAGE),
        }))
    }

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    fn install(&self) -> Result<(), String> {
        let update = self
            .pending
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| "请先检查更新".to_string())?;
        {
            let mut progress = self.progress.lock().unwrap();
            if matches!(progress.phase, "downloading" | "installing") {
                return Err("更新正在进行".into());
            }
            *progress = Progress {
                phase: "downloading",
                ..Progress::default()
            };
        }
        let progress = self.progress.clone();
        let app = self.app.clone();
        tauri::async_runtime::spawn(async move {
            let on_chunk = {
                let progress = progress.clone();
                move |len: usize, total: Option<u64>| {
                    let mut p = progress.lock().unwrap();
                    p.downloaded += len as u64;
                    p.total = total;
                }
            };
            let on_done = {
                let progress = progress.clone();
                move || progress.lock().unwrap().phase = "installing"
            };
            // Windows：安装程序启动后本进程会退出；macOS：替换 .app 后需要重启
            match update.download_and_install(on_chunk, on_done).await {
                Ok(()) => {
                    progress.lock().unwrap().phase = "restarting";
                    app.restart();
                }
                Err(err) => {
                    let mut p = progress.lock().unwrap();
                    p.phase = "error";
                    p.error = Some(format!("更新失败：{err}"));
                }
            }
        });
        Ok(())
    }

    #[cfg(target_os = "android")]
    fn install(&self) -> Result<(), String> {
        use tauri::Manager;
        let cache = self.app.path().app_cache_dir().map_err(|e| e.to_string())?;
        let pending = self.pending.lock().unwrap();
        let apk = pending.clone().ok_or("请先检查更新")?;
        {
            let mut progress = self.progress.lock().unwrap();
            if progress.phase == "downloading" {
                return Err("更新正在进行".into());
            }
            *progress = Progress {
                phase: "downloading",
                total: Some(apk.size),
                ..Progress::default()
            };
        }
        let progress = self.progress.clone();
        tauri::async_runtime::spawn(async move {
            let result = apk.download(&cache, &progress).await;
            let mut p = progress.lock().unwrap();
            match result {
                Ok(()) => p.phase = "ready",
                Err(err) => {
                    p.phase = "error";
                    p.error = Some(format!("更新下载失败：{err}"));
                }
            }
        });
        Ok(())
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "android")))]
    fn install(&self) -> Result<(), String> {
        Err(format!("本平台不支持应用内更新，请前往 {RELEASES_PAGE} 下载"))
    }

    fn status(&self) -> Value {
        let p = self.progress.lock().unwrap().clone();
        json!({
            "ok": true,
            "current": current_version(&self.app),
            "canInstall": cfg!(any(target_os = "windows", target_os = "macos", target_os = "android")),
            "phase": p.phase,
            "downloaded": p.downloaded,
            "total": p.total,
            "error": p.error,
        })
    }
}

async fn check(State(updates): State<Updates>) -> Response {
    match updates.check().await {
        Ok(body) => json_response(StatusCode::OK, body),
        Err(err) => json_response(
            StatusCode::BAD_GATEWAY,
            json!({ "ok": false, "error": err, "url": RELEASES_PAGE }),
        ),
    }
}

async fn install(State(updates): State<Updates>) -> Response {
    match updates.install() {
        Ok(()) => json_response(StatusCode::OK, updates.status()),
        Err(err) => json_response(StatusCode::CONFLICT, json!({ "ok": false, "error": err })),
    }
}

async fn status(State(updates): State<Updates>) -> Response {
    json_response(StatusCode::OK, updates.status())
}

pub fn router(updates: Updates) -> Router {
    Router::new()
        .route("/app/update/check", get(check))
        .route("/app/update/install", post(install))
        .route("/app/update/status", get(status))
        .layer(axum::middleware::from_fn(crate::sync::local_guard))
        .with_state(updates)
}

#[cfg(test)]
mod tests {
    use super::is_newer;

    #[test]
    fn compares_release_versions() {
        assert!(is_newer("v0.8.0", "0.7.0"));
        assert!(is_newer("v0.7.1", "0.7.0"));
        assert!(is_newer("1.0.0", "0.99.9"));
        assert!(!is_newer("v0.7.0", "0.7.0"));
        assert!(!is_newer("v0.6.9", "0.7.0"));
        // 正式版高于同号预发布，预发布不高于同号正式版
        assert!(is_newer("v0.8.0", "0.8.0-dev"));
        assert!(!is_newer("v0.8.0-dev", "0.8.0"));
        assert!(!is_newer("garbage", "0.7.0"));
    }
}
