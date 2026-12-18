//! 进程内原生会话：替代 tools/native-core.js 的 NativeSession。
//! 播放器线程由内嵌 GLArea realize 时创建；这里通过 mpsc 通道下发 JSON 命令
//! （复用 livehub-player 的 control 校验），并把事件折叠成与 Node 版一致的状态。

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use livehub_player::cli::sanitize_one_line;
use livehub_player::control::parse_player_request;
use livehub_player::player::{PlayerEvent, PlayerRequest};
use livehub_player::profile::{is_valid_profile, normalize_profile, resolve_profile};
use serde_json::{json, Value};
use tokio::sync::oneshot;

pub const VERSION: &str = "0.4.0";
const READY_TIMEOUT: Duration = Duration::from_secs(12);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(8);
const STATUS_TIMEOUT: Duration = Duration::from_millis(1500);

#[derive(Debug)]
pub struct ApiError {
    pub status: u16,
    pub message: String,
}

impl ApiError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
}

#[derive(Clone, Default)]
struct ShaderInfo {
    requested: Vec<String>,
    found: Vec<String>,
    missing: Vec<String>,
}

impl ShaderInfo {
    fn to_json(&self) -> Value {
        json!({ "requested": self.requested, "found": self.found, "missing": self.missing })
    }
}

#[derive(Clone)]
struct RequestMeta {
    urls: Vec<String>,
    title: String,
    platform: String,
    room_id: String,
    profile: String,
    auto_downgrade: bool,
}

struct State {
    profile: String,
    auto_downgrade: bool,
    last_request: Option<RequestMeta>,
    last_status: Option<Value>,
    auto_downgraded_to: Option<String>,
    auto_downgrade_reason: Option<String>,
    last_error: Option<String>,
    started_at: Option<u64>,
    ended: bool,
    last_line: usize,
    last_line_count: usize,
    danmu_config: Option<Value>,
    shader_info: ShaderInfo,
    alive: bool,
}

type Pending = HashMap<String, oneshot::Sender<Result<(), String>>>;

pub struct NativeSession {
    state: Mutex<State>,
    sender: Mutex<Option<Sender<PlayerRequest>>>,
    pending: Mutex<Pending>,
    next_id: AtomicU64,
    queue: tokio::sync::Mutex<()>,
    shader_map: Mutex<BTreeMap<String, PathBuf>>,
    shader_dirs: Vec<PathBuf>,
    default_profile: String,
    fatal: Mutex<Option<String>>,
    pub ui_url: Mutex<String>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl NativeSession {
    pub fn new(
        profile: &str,
        shader_map: BTreeMap<String, PathBuf>,
        shader_dirs: Vec<PathBuf>,
    ) -> Arc<Self> {
        let profile = normalize_profile(profile).name.to_string();
        let session = Self {
            state: Mutex::new(State {
                profile: profile.clone(),
                auto_downgrade: true,
                last_request: None,
                last_status: None,
                auto_downgraded_to: None,
                auto_downgrade_reason: None,
                last_error: None,
                started_at: None,
                ended: true,
                last_line: 0,
                last_line_count: 0,
                danmu_config: None,
                shader_info: ShaderInfo::default(),
                alive: false,
            }),
            sender: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            queue: tokio::sync::Mutex::new(()),
            shader_map: Mutex::new(shader_map),
            shader_dirs,
            default_profile: profile.clone(),
            fatal: Mutex::new(None),
            ui_url: Mutex::new(String::new()),
        };
        let info = session.shader_info_for(&profile);
        session.state.lock().unwrap().shader_info = info;
        Arc::new(session)
    }

    fn shader_info_for(&self, profile: &str) -> ShaderInfo {
        let resolved = resolve_profile(profile, &self.shader_map.lock().unwrap());
        ShaderInfo {
            requested: resolved.shader_names.clone(),
            found: resolved.shader_names,
            missing: resolved.missing_shaders,
        }
    }

    pub fn shader_names(&self) -> Vec<String> {
        self.shader_map.lock().unwrap().keys().cloned().collect()
    }

    pub fn shader_dirs(&self) -> &[PathBuf] {
        &self.shader_dirs
    }

    /// 重新扫描着色器目录（如设置里下载完成后），更新档位信息并通知播放器重新套用当前档位。
    pub fn reload_shaders(&self) {
        let map = livehub_player::profile::scan_shader_dirs(&self.shader_dirs);
        *self.shader_map.lock().unwrap() = map.clone();
        let profile = self.state.lock().unwrap().profile.clone();
        let info = self.shader_info_for(&profile);
        self.state.lock().unwrap().shader_info = info;
        if let Some(sender) = self.current_sender() {
            let _ = sender.send(PlayerRequest {
                id: None,
                command: livehub_player::player::PlayerCommand::SetShaderMap(map),
            });
        }
    }

    /// 内嵌层 realize 后交出播放器命令通道。
    pub fn attach_player(&self, sender: Sender<PlayerRequest>) {
        *self.sender.lock().unwrap() = Some(sender);
        self.state.lock().unwrap().alive = true;
    }

    pub fn set_fatal(&self, message: String) {
        let mut state = self.state.lock().unwrap();
        state.last_error = Some(message.clone());
        drop(state);
        *self.fatal.lock().unwrap() = Some(message);
    }

    pub fn fatal_error(&self) -> Option<String> {
        self.fatal.lock().unwrap().clone()
    }

    /// 事件泵：独立线程消费播放器事件。
    pub fn spawn_event_pump(self: &Arc<Self>, events: Receiver<PlayerEvent>) {
        let session = Arc::clone(self);
        let _ = std::thread::Builder::new()
            .name("livehub-native-events".to_string())
            .spawn(move || {
                while let Ok(event) = events.recv() {
                    session.apply_event(event);
                }
                session.on_player_exit();
            });
    }

    fn on_player_exit(&self) {
        *self.sender.lock().unwrap() = None;
        let mut state = self.state.lock().unwrap();
        state.alive = false;
        state.ended = true;
        if let Some(status) = state.last_status.as_mut() {
            status["running"] = json!(false);
            status["idle"] = json!(true);
        }
        drop(state);
        for (_, tx) in self.pending.lock().unwrap().drain() {
            let _ = tx.send(Err("原生播放器已退出".to_string()));
        }
    }

    fn resolve(&self, id: Option<String>, result: Result<(), String>) {
        let Some(id) = id else { return };
        if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
            let _ = tx.send(result);
        }
    }

    fn apply_event(&self, event: PlayerEvent) {
        match event {
            PlayerEvent::Ack { id, ok, error } => {
                let result = if ok {
                    Ok(())
                } else {
                    Err(error.unwrap_or_else(|| "原生播放器命令失败".to_string()))
                };
                self.resolve(id, result);
            }
            PlayerEvent::Status { id, status } => {
                if let Ok(value) = serde_json::to_value(&status) {
                    self.state.lock().unwrap().last_status = Some(value);
                }
                self.resolve(id, Ok(()));
            }
            PlayerEvent::ProfileChanged {
                profile,
                shaders,
                missing_shaders,
                ..
            } => {
                let mut state = self.state.lock().unwrap();
                state.profile = normalize_profile(&profile).name.to_string();
                state.shader_info = ShaderInfo {
                    requested: shaders.clone(),
                    found: shaders,
                    missing: missing_shaders,
                };
            }
            PlayerEvent::AutoDowngradeChanged { enabled } => {
                self.state.lock().unwrap().auto_downgrade = enabled;
            }
            PlayerEvent::PlaybackStarted { line, line_count, .. } => {
                let mut state = self.state.lock().unwrap();
                state.started_at = Some(now_ms());
                state.ended = false;
                state.last_error = None;
                state.last_line = if line > 0 { line } else { 1 };
                if line_count > 0 {
                    state.last_line_count = line_count;
                }
            }
            PlayerEvent::Failover { line, line_count, .. } => {
                let mut state = self.state.lock().unwrap();
                if line > 0 {
                    state.last_line = line;
                }
                if line_count > 0 {
                    state.last_line_count = line_count;
                }
            }
            PlayerEvent::AutoDowngrade { to, reason, .. } => {
                let profile = normalize_profile(&to).name.to_string();
                let info = self.shader_info_for(&profile);
                let mut state = self.state.lock().unwrap();
                state.profile = profile.clone();
                state.auto_downgraded_to = Some(profile.clone());
                state.auto_downgrade_reason = Some(if reason.is_empty() {
                    "掉帧".to_string()
                } else {
                    reason
                });
                state.shader_info = info;
                if let Some(req) = state.last_request.as_mut() {
                    req.profile = profile;
                }
            }
            PlayerEvent::PlaybackEnded { reason } => {
                let mut state = self.state.lock().unwrap();
                state.ended = true;
                if reason.contains("失败") || reason.contains("错误") {
                    state.last_error = Some(reason);
                }
            }
            PlayerEvent::State {
                paused,
                muted,
                volume,
            } => {
                let mut state = self.state.lock().unwrap();
                if let Some(status) = state.last_status.as_mut() {
                    status["paused"] = json!(paused);
                    status["muted"] = json!(muted);
                    status["volume"] = json!(volume);
                }
            }
            PlayerEvent::Stopped => {
                let mut state = self.state.lock().unwrap();
                state.ended = true;
                if let Some(status) = state.last_status.as_mut() {
                    status["running"] = json!(false);
                    status["idle"] = json!(true);
                }
            }
        }
    }

    fn current_sender(&self) -> Option<Sender<PlayerRequest>> {
        self.sender.lock().unwrap().clone()
    }

    async fn wait_ready(&self) -> Result<Sender<PlayerRequest>, ApiError> {
        let deadline = Instant::now() + READY_TIMEOUT;
        loop {
            if let Some(sender) = self.current_sender() {
                return Ok(sender);
            }
            if let Some(err) = self.fatal_error() {
                return Err(ApiError::new(503, err));
            }
            if Instant::now() >= deadline {
                return Err(ApiError::new(503, "原生播放器启动超时"));
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    fn build_request(&self, mut payload: Value, id: Option<&str>) -> Result<PlayerRequest, ApiError> {
        if let (Some(id), Some(obj)) = (id, payload.as_object_mut()) {
            obj.insert("id".to_string(), json!(id));
        }
        parse_player_request(&payload).map_err(|err| ApiError::new(400, err))
    }

    async fn send(&self, payload: Value, timeout: Duration) -> Result<(), ApiError> {
        let Some(sender) = self.current_sender() else {
            return Err(ApiError::new(409, "原生播放器未启动"));
        };
        let kind = payload["type"].as_str().unwrap_or("unknown").to_string();
        let id = format!("n{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        let request = self.build_request(payload, Some(&id))?;
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id.clone(), tx);
        if sender.send(request).is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err(ApiError::new(503, "播放器控制线程已退出"));
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(Ok(()))) => Ok(()),
            Ok(Ok(Err(err))) => Err(ApiError::new(500, err)),
            Ok(Err(_)) => Err(ApiError::new(500, "原生播放器已退出")),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(ApiError::new(500, format!("原生播放器响应超时：{kind}")))
            }
        }
    }

    fn send_fire_and_forget(&self, payload: Value) -> bool {
        let Some(sender) = self.current_sender() else {
            return false;
        };
        match self.build_request(payload, None) {
            Ok(request) => sender.send(request).is_ok(),
            Err(_) => false,
        }
    }

    pub async fn refresh_status(&self, timeout: Duration) -> Value {
        if self.current_sender().is_some() {
            let _ = self.send(json!({ "type": "status" }), timeout).await;
        }
        self.status()
    }

    pub async fn play(&self, body: Value) -> Result<Value, ApiError> {
        let _guard = self.queue.lock().await;
        let volume = match body.get("volume") {
            None | Some(Value::Null) => None,
            Some(value) => Some(validate_volume(value)?),
        };
        let candidates = pick_play_candidates(&body);
        if candidates.is_empty() {
            return Err(ApiError::new(400, "缺少 url"));
        }
        let current_profile = self.state.lock().unwrap().profile.clone();
        let profile = normalize_profile(body["profile"].as_str().unwrap_or(&current_profile))
            .name
            .to_string();
        let auto_downgrade = body["autoDowngrade"].as_bool() != Some(false);
        let room_id = sanitize_one_line(&json_string(&body["roomId"]), 120);
        let title = sanitize_one_line(
            &body["title"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("直播间 {room_id}")),
            120,
        );
        let platform = sanitize_one_line(&json_string(&body["platform"]), 32);
        let play_payload = json!({
            "type": "play",
            "urls": candidates,
            "title": title,
            "profile": profile,
            "platform": platform,
            "roomId": room_id,
            "cookie": json_string(&body["cookie"]),
            "referer": sanitize_one_line(&json_string(&body["referer"]), 500),
            "userAgent": sanitize_one_line(&json_string(&body["userAgent"]), 500),
            "autoDowngrade": auto_downgrade,
        });
        // 先做一次纯校验，非法 URL 直接 400，不打断当前播放
        self.build_request(play_payload.clone(), None)?;

        self.wait_ready().await?;
        if let Some(volume) = volume {
            self.send(json!({ "type": "set-volume", "volume": volume }), COMMAND_TIMEOUT)
                .await?;
        }
        let danmu_config = self.state.lock().unwrap().danmu_config.clone();
        if let Some(config) = danmu_config {
            self.send_fire_and_forget(config);
        }

        let info = self.shader_info_for(&profile);
        {
            let mut state = self.state.lock().unwrap();
            state.last_request = Some(RequestMeta {
                urls: candidates.clone(),
                title,
                platform,
                room_id,
                profile: profile.clone(),
                auto_downgrade,
            });
            state.profile = profile;
            state.auto_downgrade = auto_downgrade;
            state.auto_downgraded_to = None;
            state.auto_downgrade_reason = None;
            state.last_error = None;
            state.last_status = None;
            state.started_at = Some(now_ms());
            state.ended = false;
            state.last_line = 1;
            state.last_line_count = candidates.len();
            state.shader_info = info;
        }

        self.send(play_payload, Duration::from_secs(10)).await?;
        Ok(self.refresh_status(STATUS_TIMEOUT).await)
    }

    pub async fn change_profile(&self, profile: &str) -> Result<Value, ApiError> {
        let _guard = self.queue.lock().await;
        if !is_valid_profile(profile) {
            return Err(ApiError::new(400, format!("未知画质档位：{profile}")));
        }
        let next = normalize_profile(profile).name.to_string();
        if self.current_sender().is_some() {
            self.send(json!({ "type": "set-profile", "profile": next }), COMMAND_TIMEOUT)
                .await?;
        }
        let info = self.shader_info_for(&next);
        {
            let mut state = self.state.lock().unwrap();
            state.profile = next.clone();
            state.auto_downgraded_to = None;
            state.auto_downgrade_reason = None;
            state.shader_info = info;
            if let Some(req) = state.last_request.as_mut() {
                req.profile = next;
            }
        }
        Ok(self.refresh_status(STATUS_TIMEOUT).await)
    }

    pub async fn set_volume(&self, value: &Value) -> Result<Value, ApiError> {
        let _guard = self.queue.lock().await;
        let volume = validate_volume(value)?;
        if self.current_sender().is_none() {
            return Err(ApiError::new(409, "原生播放器未就绪"));
        }
        self.send(json!({ "type": "set-volume", "volume": volume }), COMMAND_TIMEOUT)
            .await?;
        Ok(json!({ "ok": true, "volume": volume }))
    }

    pub async fn set_auto_downgrade(&self, enabled: bool) -> Result<Value, ApiError> {
        let _guard = self.queue.lock().await;
        {
            let mut state = self.state.lock().unwrap();
            state.auto_downgrade = enabled;
            if let Some(req) = state.last_request.as_mut() {
                req.auto_downgrade = enabled;
            }
        }
        if self.current_sender().is_some() {
            self.send(json!({ "type": "set-auto-downgrade", "enabled": enabled }), COMMAND_TIMEOUT)
                .await?;
        }
        Ok(self.status())
    }

    pub async fn stop(&self) -> Value {
        let _guard = self.queue.lock().await;
        if self.current_sender().is_some() {
            let _ = self
                .send(json!({ "type": "stop" }), Duration::from_millis(1200))
                .await;
        }
        let mut state = self.state.lock().unwrap();
        state.ended = true;
        if let Some(status) = state.last_status.as_mut() {
            status["running"] = json!(false);
            status["idle"] = json!(true);
        }
        drop(state);
        self.status()
    }

    pub fn push_danmu(&self, items: &[Value]) -> Value {
        let mut clean = Vec::new();
        for entry in items {
            if clean.len() >= 40 {
                break;
            }
            let text = match &entry["text"] {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                _ => continue,
            };
            let text = sanitize_one_line(&text, 120);
            if text.is_empty() {
                continue;
            }
            let mut item = json!({ "text": text });
            match &entry["color"] {
                Value::Null => {}
                Value::String(s) => item["color"] = json!(s),
                other => item["color"] = json!(other.to_string()),
            }
            clean.push(item);
        }
        if clean.is_empty() {
            return json!({ "ok": true, "sent": 0 });
        }
        let count = clean.len();
        let sent = self.send_fire_and_forget(json!({ "type": "danmu", "items": clean }));
        json!({ "ok": true, "sent": if sent { count } else { 0 } })
    }

    pub fn set_danmu_config(&self, cfg: &Value) -> Value {
        let mut payload = json!({ "type": "danmu-config" });
        if let Some(enabled) = cfg["enabled"].as_bool() {
            payload["enabled"] = json!(enabled);
        }
        for key in ["fontSize", "area", "speed", "opacity"] {
            if let Some(value) = number_like(&cfg[key]) {
                payload[key] = json!(value);
            }
        }
        if let Some(value) = number_like(&cfg["maxOnScreen"]) {
            payload["maxOnScreen"] = json!(value.round().max(0.0) as u64);
        }
        {
            let mut state = self.state.lock().unwrap();
            let merged = match state.danmu_config.take() {
                Some(Value::Object(mut prev)) => {
                    if let Value::Object(next) = payload.clone() {
                        prev.extend(next);
                    }
                    Value::Object(prev)
                }
                _ => payload.clone(),
            };
            state.danmu_config = Some(merged);
        }
        self.send_fire_and_forget(payload);
        json!({ "ok": true })
    }

    pub fn clear_danmu(&self) -> Value {
        self.send_fire_and_forget(json!({ "type": "danmu-clear" }));
        json!({ "ok": true })
    }

    pub fn health(&self) -> (u16, Value) {
        let shaders: Vec<String> = self.shader_names();
        if let Some(err) = self.fatal_error() {
            return (
                503,
                json!({
                    "ok": false,
                    "name": "livehub-native-core",
                    "version": VERSION,
                    "backend": "libmpv-native",
                    "desktop": true,
                    "error": err,
                }),
            );
        }
        (
            200,
            json!({
                "ok": true,
                "name": "livehub-native-core",
                "version": VERSION,
                "backend": "libmpv-native",
                "shell": "tauri",
                "capabilities": { "nativeDanmu": true },
                "mpv": {
                    "path": "in-process",
                    "available": true,
                    "version": format!("livehub-player {}", env!("CARGO_PKG_VERSION")),
                    "error": "",
                },
                "desktop": true,
                "uiUrl": self.ui_url.lock().unwrap().clone(),
                "defaultProfile": self.default_profile,
                "shaderDirs": self.shader_dirs,
                "shaders": shaders,
            }),
        )
    }

    pub fn profiles(&self) -> Value {
        let map = self.shader_map.lock().unwrap().clone();
        let list: Vec<Value> = livehub_player::profile::PROFILE_ORDER
            .iter()
            .map(|name| {
                let resolved = resolve_profile(name, &map);
                json!({
                    "name": name,
                    "label": resolved.label,
                    "shaders": resolved.shader_names,
                    "missingShaders": resolved.missing_shaders,
                    "interruptive": false,
                })
            })
            .collect();
        let shaders: Vec<String> = map.keys().cloned().collect();
        json!({
            "ok": true,
            "defaultProfile": self.default_profile,
            "profiles": list,
            "shaders": shaders,
        })
    }

    pub fn diagnostics(&self) -> Value {
        let status = self.status();
        let state = self.state.lock().unwrap();
        json!({
            "ok": true,
            "version": VERSION,
            "backend": "libmpv-native",
            "shell": "tauri",
            "platform": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "desktop": true,
            "alive": state.alive,
            "ready": state.alive,
            "profile": state.profile,
            "autoDowngrade": state.auto_downgrade,
            "shaders": state.shader_info.to_json(),
            "lastError": state.last_error.as_ref().map(|e| redact(e)),
            "crashEvents": [],
            "stderrTail": [],
            "status": {
                "running": status["running"],
                "profile": status["profile"],
                "platform": status["platform"],
                "line": status["line"],
                "lineCount": status["lineCount"],
                "last": status["last"],
            },
        })
    }

    /// 与 native-core.js status() 字段一一对应，前端无需区分宿主。
    pub fn status(&self) -> Value {
        let state = self.state.lock().unwrap();
        let empty = json!({});
        let s = state.last_status.as_ref().unwrap_or(&empty);
        let req = state.last_request.as_ref();
        let pos = |key: &str| s[key].as_u64().filter(|v| *v > 0).map(|v| v as usize);
        let line = pos("line")
            .or(Some(state.last_line).filter(|v| *v > 0))
            .unwrap_or(if req.is_some() { 1 } else { 0 });
        let line_count = pos("lineCount")
            .or(Some(state.last_line_count).filter(|v| *v > 0))
            .unwrap_or_else(|| req.map(|r| r.urls.len()).unwrap_or(0));
        let line_url = req
            .map(|r| {
                if line > 0 {
                    r.urls.get(line - 1).cloned()
                } else {
                    None
                }
                .or_else(|| r.urls.first().cloned())
                .unwrap_or_default()
            })
            .unwrap_or_default();
        let alive_and_playing = state.alive && !state.ended;
        let running = alive_and_playing
            && match s.get("running").and_then(Value::as_bool) {
                Some(value) => value,
                None => req.is_some(),
            };
        let opt = |key: &str| s.get(key).cloned().unwrap_or(Value::Null);
        let text = |key: &str| json!(s[key].as_str().unwrap_or(""));
        let elapsed = match (state.started_at, running) {
            (Some(started), true) => json!(((now_ms().saturating_sub(started)) as f64 / 1000.0).round()),
            _ => Value::Null,
        };
        json!({
            "ok": true,
            "backend": "libmpv-native",
            "running": running,
            "pid": std::process::id(),
            "profile": state.profile,
            "profileLabel": normalize_profile(&state.profile).label,
            "autoDowngrade": state.auto_downgrade,
            "autoDowngradedTo": state.auto_downgraded_to,
            "autoDowngradeReason": state.auto_downgrade_reason,
            "startedAt": state.started_at,
            "elapsedSec": elapsed,
            "title": req.map(|r| json!(r.title)).unwrap_or_else(|| opt("title")),
            "platform": req.map(|r| json!(r.platform)).unwrap_or(Value::Null),
            "roomId": req.map(|r| json!(r.room_id)).unwrap_or(Value::Null),
            "line": line,
            "lineCount": line_count,
            "lineUrl": line_url,
            "shaders": state.shader_info.to_json(),
            "last": {
                "time": opt("time"),
                "drop": opt("drop"),
                "decoderDrop": opt("decoderDrop"),
                "vfps": opt("vfps"),
                "cfps": opt("cfps"),
                "dfps": opt("dfps"),
                "renderFps": opt("renderFps"),
                "width": opt("width"),
                "height": opt("height"),
                "renderWidth": opt("renderWidth"),
                "renderHeight": opt("renderHeight"),
                "interpolation": s["interpolation"].as_bool().unwrap_or(false),
                "interpolationActive": s["interpolationActive"].as_bool().unwrap_or(false),
                "tscale": text("tscale"),
                "scale": text("scale"),
                "videoSync": text("videoSync"),
                "hwdec": text("hwdec"),
                "videoCodec": text("videoCodec"),
                "audioCodec": text("audioCodec"),
                "videoBitrate": opt("videoBitrate"),
                "idle": s.get("idle").and_then(Value::as_bool).unwrap_or(!running),
                "cache": opt("cache"),
                "playbackSpeed": opt("playbackSpeed"),
                "speed": opt("speed"),
            },
            "paused": s["paused"].as_bool().unwrap_or(false),
            "muted": s["muted"].as_bool().unwrap_or(false),
            "volume": s.get("volume").filter(|v| !v.is_null()).cloned().unwrap_or(json!(100)),
            "lastError": state.last_error,
        })
    }
}

fn json_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

fn number_like(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
    .filter(|v| v.is_finite())
}

fn validate_volume(value: &Value) -> Result<f64, ApiError> {
    match value.as_f64() {
        Some(v) if v.is_finite() && (0.0..=100.0).contains(&v) => Ok(v),
        _ => Err(ApiError::new(400, "音量必须是 0 到 100 之间的数字")),
    }
}

pub fn pick_play_candidates(body: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |value: &Value| {
        if let Some(url) = value.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            if !out.iter().any(|existing| existing == url) {
                out.push(url.to_string());
            }
        }
    };
    if let Some(list) = body["urls"].as_array() {
        list.iter().for_each(&mut add);
    }
    add(&body["url"]);
    out
}

fn redact(line: &str) -> String {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(r#"(?i)(SESSDATA|Cookie|Authorization)\s*[:=]\s*[^\s;,&"']+"#).expect("regex")
    });
    re.replace_all(line, "$1=[REDACTED]").chars().take(300).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session() -> Arc<NativeSession> {
        NativeSession::new("balanced", BTreeMap::new(), Vec::new())
    }

    #[test]
    fn picks_unique_candidates_in_order() {
        let body = json!({ "urls": [" https://a/1.flv ", "https://a/2.flv", "https://a/1.flv"], "url": "https://a/3.flv" });
        assert_eq!(
            pick_play_candidates(&body),
            vec!["https://a/1.flv", "https://a/2.flv", "https://a/3.flv"]
        );
        assert!(pick_play_candidates(&json!({ "url": "  " })).is_empty());
    }

    #[test]
    fn idle_status_matches_node_shape() {
        let status = session().status();
        assert_eq!(status["running"], json!(false));
        assert_eq!(status["profile"], json!("balanced"));
        assert_eq!(status["line"], json!(0));
        assert_eq!(status["volume"], json!(100));
        assert_eq!(status["last"]["idle"], json!(true));
        assert!(status["last"]["renderFps"].is_null());
    }

    #[test]
    fn events_fold_into_status() {
        let s = session();
        s.state.lock().unwrap().alive = true;
        s.state.lock().unwrap().last_request = Some(RequestMeta {
            urls: vec!["https://a/1.flv".into(), "https://a/2.flv".into()],
            title: "t".into(),
            platform: "douyu".into(),
            room_id: "1".into(),
            profile: "ultra".into(),
            auto_downgrade: true,
        });
        s.apply_event(PlayerEvent::PlaybackStarted { profile: "ultra".into(), line: 1, line_count: 2 });
        s.apply_event(PlayerEvent::Failover { reason: "x".into(), line: 2, line_count: 2 });
        s.apply_event(PlayerEvent::AutoDowngrade { from: "ultra".into(), to: "quality".into(), reason: String::new() });
        let status = s.status();
        assert_eq!(status["running"], json!(true));
        assert_eq!(status["line"], json!(2));
        assert_eq!(status["lineUrl"], json!("https://a/2.flv"));
        assert_eq!(status["profile"], json!("quality"));
        assert_eq!(status["autoDowngradeReason"], json!("掉帧"));
        s.apply_event(PlayerEvent::PlaybackEnded { reason: "播放失败：403".into() });
        let status = s.status();
        assert_eq!(status["running"], json!(false));
        assert_eq!(status["lastError"], json!("播放失败：403"));
    }

    #[test]
    fn danmu_is_cleaned_and_capped() {
        let s = session();
        let items: Vec<Value> = (0..50).map(|i| json!({ "text": format!("弹幕{i}\n") })).collect();
        // 未连接播放器：清洗后发送失败，sent = 0
        assert_eq!(s.push_danmu(&items), json!({ "ok": true, "sent": 0 }));
        assert_eq!(s.push_danmu(&[json!({ "text": "  " })]), json!({ "ok": true, "sent": 0 }));
    }

    #[test]
    fn redacts_secrets() {
        assert_eq!(redact("Cookie: SESSDATA=abc; x"), "Cookie=[REDACTED]; x");
    }
}
