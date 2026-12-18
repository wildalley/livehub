//! 设置页的画质增强文件：下载超分（FSRCNNX）与动画（Anime4K）着色器到应用数据目录。
//! 文件清单与镜像同 tools/fetch-shaders.js；补帧由 libmpv 内置完成，不需要文件。
//!
//! - `GET  /shaders/status`：各组文件是否已安装、下载任务进度；
//! - `POST /shaders/download {"group": "..."}`：后台下载一组（或 "all"）；完成后通知会话重新扫描。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};

use crate::native::NativeSession;
use crate::server::json_response;

const FSRCNNX_RELEASE: &str = "https://github.com/igv/FSRCNN-TensorFlow/releases/download/1.1/";
const FSRCNNX_COPY: &str =
    "dyphire/mpv-config@89490fdc84c42d79da3e9430f8a99bd244fd46d5/shaders/igv/";
const ANIME4K_RAW: &str = "https://raw.githubusercontent.com/bloc97/Anime4K/master/";
const ANIME4K_CDN: &str = "https://cdn.jsdelivr.net/gh/bloc97/Anime4K@master/";

struct ShaderFile {
    name: &'static str,
    /// Anime4K 仓库内的目录；None 表示 FSRCNNX
    dir: Option<&'static str>,
}

struct Group {
    id: &'static str,
    label: &'static str,
    desc: &'static str,
    files: &'static [ShaderFile],
}

const GROUPS: &[Group] = &[
    Group {
        id: "fsrcnnx_fast",
        label: "超分 · 快速",
        desc: "“超分”档使用，FSRCNNX 8 层，大多数显卡可用",
        files: &[ShaderFile { name: "FSRCNNX_x2_8-0-4-1.glsl", dir: None }],
    },
    Group {
        id: "fsrcnnx_hq",
        label: "超分 · 高质量",
        desc: "“极致”档使用，FSRCNNX 16 层，需要独立显卡；缺少时改用快速版",
        files: &[ShaderFile { name: "FSRCNNX_x2_16-0-4-1.glsl", dir: None }],
    },
    Group {
        id: "anime4k",
        label: "动画 · Anime4K",
        desc: "“动画”档使用，强化动画线条",
        files: &[
            ShaderFile { name: "Anime4K_Clamp_Highlights.glsl", dir: Some("glsl/Restore") },
            ShaderFile { name: "Anime4K_Restore_CNN_VL.glsl", dir: Some("glsl/Restore") },
            ShaderFile { name: "Anime4K_Restore_CNN_M.glsl", dir: Some("glsl/Restore") },
            ShaderFile { name: "Anime4K_Upscale_CNN_x2_VL.glsl", dir: Some("glsl/Upscale") },
            ShaderFile { name: "Anime4K_Upscale_CNN_x2_M.glsl", dir: Some("glsl/Upscale") },
            ShaderFile { name: "Anime4K_AutoDownscalePre_x2.glsl", dir: Some("glsl/Upscale") },
            ShaderFile { name: "Anime4K_AutoDownscalePre_x4.glsl", dir: Some("glsl/Upscale") },
        ],
    },
];

fn sources(file: &ShaderFile) -> Vec<String> {
    match file.dir {
        None => {
            let release = format!("{FSRCNNX_RELEASE}{}", file.name);
            vec![
                release.clone(),
                format!("https://cdn.jsdelivr.net/gh/{FSRCNNX_COPY}{}", file.name),
                format!("https://ghfast.top/{release}"),
                format!("https://gh-proxy.com/{release}"),
            ]
        }
        Some(dir) => {
            let raw = format!("{ANIME4K_RAW}{dir}/{}", file.name);
            vec![
                raw.clone(),
                format!("{ANIME4K_CDN}{dir}/{}", file.name),
                format!("https://ghfast.top/{raw}"),
                format!("https://gh-proxy.com/{raw}"),
            ]
        }
    }
}

/// 拒绝镜像返回的 HTML 错误页等：必须是带 `//!HOOK` 的 mpv 着色器。
fn validate_shader(data: &[u8]) -> Result<(), String> {
    if data.is_empty() {
        return Err("空文件".into());
    }
    let head = String::from_utf8_lossy(&data[..data.len().min(8192)]);
    let trimmed = head.trim_start().to_ascii_lowercase();
    if trimmed.starts_with("<!doctype html") || trimmed.starts_with("<html") {
        return Err("返回了 HTML 页面".into());
    }
    let has_hook = head.lines().any(|line| {
        line.trim_start()
            .strip_prefix("//!HOOK")
            .is_some_and(|rest| rest.starts_with(char::is_whitespace) && !rest.trim().is_empty())
    });
    if !has_hook {
        return Err("缺少 mpv shader hook".into());
    }
    Ok(())
}

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent("LiveHub-shader-fetch/2.0")
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(60))
            .build()
            .expect("shader http client")
    })
}

async fn fetch_one(file: &ShaderFile) -> Result<Vec<u8>, String> {
    let mut errors = Vec::new();
    for url in sources(file) {
        let host = url::Url::parse(&url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
            .unwrap_or_default();
        let result = async {
            let res = client().get(&url).send().await.map_err(|e| e.to_string())?;
            if !res.status().is_success() {
                return Err(format!("HTTP {}", res.status().as_u16()));
            }
            let data = res.bytes().await.map_err(|e| e.to_string())?;
            validate_shader(&data)?;
            Ok::<_, String>(data.to_vec())
        }
        .await;
        match result {
            Ok(data) => return Ok(data),
            Err(err) => errors.push(format!("{host}：{err}")),
        }
    }
    Err(errors.join("；"))
}

#[derive(Default, Clone)]
struct Job {
    running: bool,
    group: String,
    done: usize,
    total: usize,
    current: String,
    error: Option<String>,
    finished_at: Option<u64>,
}

#[derive(Clone)]
pub struct ShaderStore {
    dir: PathBuf,
    session: Arc<NativeSession>,
    job: Arc<Mutex<Job>>,
}

impl ShaderStore {
    pub fn new(dir: PathBuf, session: Arc<NativeSession>) -> Self {
        Self {
            dir,
            session,
            job: Arc::new(Mutex::new(Job::default())),
        }
    }

    fn status(&self) -> Value {
        let installed = self.session.shader_names();
        let groups: Vec<Value> = GROUPS
            .iter()
            .map(|group| {
                let files: Vec<Value> = group
                    .files
                    .iter()
                    .map(|file| json!({ "name": file.name, "installed": installed.iter().any(|n| n == file.name) }))
                    .collect();
                let count = files.iter().filter(|f| f["installed"] == true).count();
                json!({
                    "id": group.id,
                    "label": group.label,
                    "desc": group.desc,
                    "files": files,
                    "installed": count == group.files.len(),
                    "partial": count > 0 && count < group.files.len(),
                })
            })
            .collect();
        let job = self.job.lock().unwrap().clone();
        json!({
            "ok": true,
            "dir": self.dir,
            "groups": groups,
            "job": {
                "running": job.running,
                "group": job.group,
                "done": job.done,
                "total": job.total,
                "current": job.current,
                "error": job.error,
                "finishedAt": job.finished_at,
            },
        })
    }

    fn start(&self, group_id: &str) -> Result<(), (StatusCode, String)> {
        let files: Vec<&'static ShaderFile> = if group_id == "all" {
            GROUPS.iter().flat_map(|g| g.files.iter()).collect()
        } else {
            GROUPS
                .iter()
                .find(|g| g.id == group_id)
                .map(|g| g.files.iter().collect())
                .ok_or((StatusCode::BAD_REQUEST, format!("未知文件组：{group_id}")))?
        };
        {
            let mut job = self.job.lock().unwrap();
            if job.running {
                return Err((StatusCode::CONFLICT, "已有下载任务在进行".into()));
            }
            *job = Job {
                running: true,
                group: group_id.to_string(),
                total: files.len(),
                ..Job::default()
            };
        }
        let store = self.clone();
        tauri::async_runtime::spawn(async move { store.run(files).await });
        Ok(())
    }

    async fn run(self, files: Vec<&'static ShaderFile>) {
        let mut failures = Vec::new();
        if let Err(err) = std::fs::create_dir_all(&self.dir) {
            failures.push(format!("无法创建目录 {}：{err}", self.dir.display()));
        } else {
            for file in files {
                self.job.lock().unwrap().current = file.name.to_string();
                match fetch_one(file).await {
                    Ok(data) => {
                        if let Err(err) = write_atomic(&self.dir.join(file.name), &data) {
                            failures.push(format!("{}：写入失败 {err}", file.name));
                        }
                    }
                    Err(err) => failures.push(format!("{}：{err}", file.name)),
                }
                self.job.lock().unwrap().done += 1;
            }
        }
        // 已下载的部分照样生效
        self.session.reload_shaders();
        let mut job = self.job.lock().unwrap();
        job.running = false;
        job.current.clear();
        job.error = (!failures.is_empty()).then(|| failures.join("\n"));
        job.finished_at = Some(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
        );
    }
}

fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("glsl.part");
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path)
}

async fn status(State(store): State<ShaderStore>) -> Response {
    json_response(StatusCode::OK, store.status())
}

async fn download(State(store): State<ShaderStore>, body: Bytes) -> Response {
    let body: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let group = body["group"].as_str().unwrap_or("all");
    match store.start(group) {
        Ok(()) => json_response(StatusCode::OK, store.status()),
        Err((code, message)) => json_response(code, json!({ "ok": false, "error": message })),
    }
}

pub fn router(store: ShaderStore) -> Router {
    Router::new()
        .route("/shaders/status", get(status))
        .route("/shaders/download", post(download))
        .layer(axum::middleware::from_fn(crate::sync::local_guard))
        .layer(axum::middleware::from_fn(crate::server::preflight_layer))
        .with_state(store)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_shader_payloads() {
        assert!(validate_shader(b"//!DESC x\n//!HOOK LUMA\nvec4 hook(){}").is_ok());
        assert!(validate_shader(b"<!DOCTYPE html><html>").is_err());
        assert!(validate_shader(b"").is_err());
        assert!(validate_shader(b"plain text").is_err());
    }

    #[test]
    fn every_file_has_mirrors() {
        for group in GROUPS {
            for file in group.files {
                let urls = sources(file);
                assert_eq!(urls.len(), 4);
                assert!(urls.iter().all(|u| u.ends_with(file.name)));
            }
        }
    }
}
