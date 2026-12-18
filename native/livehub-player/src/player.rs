use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::cli::{build_headers, CliOptions, DEFAULT_USER_AGENT};
use crate::danmu::{
    DanmuConfigPatch, DanmuItem, DanmuOverlay, DANMU_OVERLAY_ID, DANMU_RES_X, DANMU_RES_Y,
};
use crate::mpv_ffi::{
    EndFileInfo, MpvCore, MpvError, MPV_END_FILE_REASON_EOF, MPV_END_FILE_REASON_ERROR,
    MPV_END_FILE_REASON_QUIT, MPV_END_FILE_REASON_STOP, MPV_EVENT_END_FILE,
    MPV_EVENT_FILE_LOADED, MPV_EVENT_LOG_MESSAGE, MPV_EVENT_NONE, MPV_EVENT_SHUTDOWN,
    MPV_EVENT_VIDEO_RECONFIG,
};
use crate::profile::{
    downgrade_profile, is_valid_profile, next_profile, normalize_profile, resolve_profile,
    ResolvedProfile,
};

const STATUS_INTERVAL: Duration = Duration::from_secs(2);
const DOWNGRADE_GRACE: Duration = Duration::from_secs(6);
const DOWNGRADE_COOLDOWN: Duration = Duration::from_secs(6);
const DANMU_FRAME_INTERVAL: Duration = Duration::from_micros(16_667);

#[derive(Debug, Clone)]
pub struct PlayRequest {
    pub urls: Vec<String>,
    pub title: String,
    pub headers: Vec<String>,
    pub user_agent: String,
    pub start_paused: bool,
    pub profile: Option<String>,
    pub auto_downgrade: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct PlayerRequest {
    pub id: Option<String>,
    pub command: PlayerCommand,
}

pub struct RenderTelemetry {
    render_width: AtomicI64,
    render_height: AtomicI64,
    render_fps_x10: AtomicI64,
    display_hz_x10: AtomicI64,
    counter: Mutex<(Instant, u32)>,
}

impl RenderTelemetry {
    pub fn new() -> Self {
        Self {
            render_width: AtomicI64::new(0),
            render_height: AtomicI64::new(0),
            render_fps_x10: AtomicI64::new(0),
            display_hz_x10: AtomicI64::new(0),
            counter: Mutex::new((Instant::now(), 0)),
        }
    }

    pub fn set_display_hz(&self, hz: f64) {
        if hz.is_finite() && hz >= 20.0 && hz <= 500.0 {
            self.display_hz_x10
                .store((hz * 10.0).round() as i64, Ordering::Relaxed);
        }
    }

    pub fn record_frame(&self, width: u32, height: u32) {
        if width > 0 {
            self.render_width.store(width as i64, Ordering::Relaxed);
        }
        if height > 0 {
            self.render_height.store(height as i64, Ordering::Relaxed);
        }
        if let Ok(mut guard) = self.counter.lock() {
            guard.1 = guard.1.saturating_add(1);
            let elapsed = guard.0.elapsed().as_secs_f64();
            if elapsed >= 0.75 {
                let fps = (guard.1 as f64) / elapsed;
                self.render_fps_x10
                    .store((fps * 10.0).round() as i64, Ordering::Relaxed);
                guard.0 = Instant::now();
                guard.1 = 0;
            }
        }
    }

    pub fn snapshot(&self) -> (Option<i64>, Option<i64>, Option<f64>, Option<f64>) {
        let w = self.render_width.load(Ordering::Relaxed);
        let h = self.render_height.load(Ordering::Relaxed);
        let fps10 = self.render_fps_x10.load(Ordering::Relaxed);
        let hz10 = self.display_hz_x10.load(Ordering::Relaxed);
        (
            (w > 0).then_some(w),
            (h > 0).then_some(h),
            (fps10 > 0).then_some((fps10 as f64) / 10.0),
            (hz10 > 0).then_some((hz10 as f64) / 10.0),
        )
    }
}

#[derive(Debug, Clone)]
pub enum PlayerCommand {
    Play(PlayRequest),
    SetProfile(String),
    CycleProfile,
    TogglePause,
    ToggleMute,
    AdjustVolume(f64),
    SetVolume(f64),
    SetAutoDowngrade(bool),
    SetDisplayFps(f64),
    /// 着色器文件变化（如设置里下载完成）后替换查找表，并重新套用当前档位。
    SetShaderMap(BTreeMap<String, PathBuf>),
    PushDanmu(Vec<DanmuItem>),
    ConfigureDanmu(DanmuConfigPatch),
    ClearDanmu,
    Status,
    Stop,
    Quit,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerStatus {
    pub running: bool,
    pub idle: bool,
    pub profile: String,
    pub profile_label: String,
    pub auto_downgrade: bool,
    pub title: Option<String>,
    pub line: usize,
    pub line_count: usize,
    pub paused: bool,
    pub muted: bool,
    pub volume: f64,
    pub time: Option<f64>,
    pub drop: Option<i64>,
    pub decoder_drop: Option<i64>,
    pub vfps: Option<f64>,
    pub cfps: Option<f64>,
    pub dfps: Option<f64>,
    pub render_fps: Option<f64>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub render_width: Option<i64>,
    pub render_height: Option<i64>,
    pub interpolation: bool,
    pub interpolation_active: bool,
    pub tscale: String,
    pub scale: String,
    pub video_sync: String,
    pub hwdec: String,
    pub video_codec: String,
    pub audio_codec: String,
    pub video_bitrate: Option<f64>,
    pub cache: Option<f64>,
    pub playback_speed: Option<f64>,
    pub speed: Option<i64>,
    pub shaders: Vec<String>,
    pub missing_shaders: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PlayerEvent {
    Ack {
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    ProfileChanged {
        profile: String,
        label: String,
        shaders: Vec<String>,
        missing_shaders: Vec<String>,
        auto_downgrade: bool,
    },
    AutoDowngradeChanged {
        enabled: bool,
    },
    PlaybackStarted {
        profile: String,
        line: usize,
        line_count: usize,
    },
    Failover {
        reason: String,
        line: usize,
        line_count: usize,
    },
    AutoDowngrade {
        from: String,
        to: String,
        reason: String,
    },
    PlaybackEnded {
        reason: String,
    },
    State {
        paused: bool,
        muted: bool,
        volume: f64,
    },
    Status {
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        status: PlayerStatus,
    },
    Stopped,
}

#[derive(Clone)]
pub struct PlayerOptions {
    pub profile: String,
    pub shader_map: BTreeMap<String, PathBuf>,
    pub auto_downgrade: bool,
    pub verbose: bool,
    pub user_agent: String,
    pub events: Option<Sender<PlayerEvent>>,
    pub telemetry: Option<Arc<RenderTelemetry>>,
}

pub struct PlayerHandle {
    tx: Sender<PlayerRequest>,
    join: Option<JoinHandle<()>>,
}

impl PlayerHandle {
    pub fn send(&self, command: PlayerCommand) -> bool {
        self.send_request(None, command)
    }

    pub fn send_request(&self, id: Option<String>, command: PlayerCommand) -> bool {
        self.tx.send(PlayerRequest { id, command }).is_ok()
    }

    pub fn sender(&self) -> Sender<PlayerRequest> {
        self.tx.clone()
    }

    pub fn shutdown(&mut self) {
        let _ = self.send_request(None, PlayerCommand::Quit);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

impl Drop for PlayerHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoreOutput {
    Window,
    Probe,
    Headless,
}

pub fn build_core(options: &CliOptions, output: CoreOutput) -> Result<MpvCore, String> {
    let core = MpvCore::new()?;

    let apply = |name: &str, value: &str| -> Result<(), String> {
        core.set_option_string(name, value)
            .map_err(|err| format!("设置 mpv 选项 {name}={value} 失败：{err}"))
    };

    apply("config", if options.use_config { "yes" } else { "no" })?;
    apply(
        "vo",
        match output {
            CoreOutput::Window | CoreOutput::Probe => "libmpv",
            CoreOutput::Headless => "null",
        },
    )?;
    apply(
        "hwdec",
        if matches!(output, CoreOutput::Probe | CoreOutput::Headless) {
            "no"
        } else {
            &options.hwdec
        },
    )?;
    apply("cache", "yes")?;
    apply("cache-pause-initial", "no")?;
    apply("cache-pause-wait", "0.4")?;
    apply("demuxer-max-bytes", "32MiB")?;
    apply("demuxer-max-back-bytes", "4MiB")?;
    apply("demuxer-lavf-probesize", "65536")?;
    apply("demuxer-lavf-analyzeduration", "0.6")?;
    apply("display-fps-override", "60")?;
    apply("network-timeout", "15")?;
    apply("keep-open", "no")?;
    apply("osc", "no")?;
    apply("osd-level", "0")?;
    apply("terminal", "no")?;
    apply("audio-display", "no")?;
    apply("load-scripts", if options.use_config { "yes" } else { "no" })?;
    apply(
        "user-agent",
        if options.user_agent.is_empty() {
            DEFAULT_USER_AGENT
        } else {
            &options.user_agent
        },
    )?;
    apply(
        "title",
        if options.title.is_empty() {
            "LiveHub 原生播放器"
        } else {
            &options.title
        },
    )?;
    apply(
        "force-media-title",
        if options.title.is_empty() {
            "LiveHub 原生播放器"
        } else {
            &options.title
        },
    )?;

    match output {
        CoreOutput::Probe => {
            let _ = core.set_option_string("ao", "null");
            let _ = core.set_option_string("aid", "no");
        }
        CoreOutput::Headless => {
            let _ = core.set_option_string("ao", "null");
        }
        CoreOutput::Window => {}
    }

    core.initialize()
        .map_err(|err| format!("mpv_initialize 失败：{err}"))?;
    core.request_log_messages(if options.verbose { "v" } else { "info" })
        .map_err(|err| format!("开启 mpv 日志失败：{err}"))?;
    Ok(core)
}

pub fn apply_headers(core: &MpvCore, headers: &[String]) -> Result<(), MpvError> {
    core.command(&["change-list", "http-header-fields", "clr", ""])?;
    for header in headers {
        core.command(&["change-list", "http-header-fields", "append", header])?;
    }
    Ok(())
}

fn prepare_runtime_shader(shader: &PathBuf) -> PathBuf {
    let Some(file_name) = shader.file_name().and_then(|n| n.to_str()) else {
        return shader.clone();
    };
    // FSRCNNX 上游默认带 `OUTPUT.w LUMA.w / 1.300 >` 守卫，1080p 屏幕全屏播 1080p 时会被跳过；
    // 用户主动选择「超清超分 / 极致」时放宽为始终执行 2× CNN 超采样，避免原文件被修改。
    if !file_name.starts_with("FSRCNNX_x2_") {
        return shader.clone();
    }
    let Ok(content) = std::fs::read_to_string(shader) else {
        return shader.clone();
    };
    let guard = "//!WHEN OUTPUT.w LUMA.w / 1.300 > OUTPUT.h LUMA.h / 1.300 > *";
    if !content.contains(guard) {
        return shader.clone();
    }
    let patched = content.replace(guard, "//!WHEN OUTPUT.w 0 >");
    let dir = std::env::temp_dir().join("livehub-shaders");
    if std::fs::create_dir_all(&dir).is_err() {
        return shader.clone();
    }
    let dest = dir.join(file_name);
    let needs_write = std::fs::read_to_string(&dest)
        .map(|existing| existing != patched)
        .unwrap_or(true);
    if needs_write && std::fs::write(&dest, patched).is_err() {
        return shader.clone();
    }
    dest
}

pub fn configure_profile(
    core: &MpvCore,
    resolved: &ResolvedProfile,
) -> Result<Vec<String>, String> {
    let mut warnings = Vec::new();

    for (key, value) in resolved.property_pairs() {
        if let Err(err) = core.set_property_string(key, value) {
            warnings.push(format!("{key}={value}: {err}"));
        }
    }
    if let Err(err) = core.set_property_string("cache-secs", &resolved.cache_secs.to_string()) {
        warnings.push(format!("cache-secs: {err}"));
    }
    if let Err(err) = core.set_property_string(
        "demuxer-readahead-secs",
        &resolved.readahead_secs.to_string(),
    ) {
        warnings.push(format!("demuxer-readahead-secs: {err}"));
    }

    core.command(&["change-list", "glsl-shaders", "clr", ""])
        .map_err(|err| format!("清空 glsl-shaders 失败：{err}"))?;
    for shader in &resolved.shader_paths {
        let runtime_shader = prepare_runtime_shader(shader);
        let value = runtime_shader.to_string_lossy();
        core.command(&["change-list", "glsl-shaders", "append", &value])
            .map_err(|err| format!("加载 shader {} 失败：{err}", shader.display()))?;
    }
    Ok(warnings)
}

pub fn spawn_player(core: MpvCore, options: PlayerOptions) -> PlayerHandle {
    let (tx, rx) = mpsc::channel();
    let join = thread::Builder::new()
        .name("livehub-mpv-core".to_string())
        .spawn(move || run_player_loop(core, options, rx))
        .expect("spawn mpv control thread");
    PlayerHandle {
        tx,
        join: Some(join),
    }
}

pub fn initial_play_request(options: &CliOptions) -> PlayRequest {
    PlayRequest {
        urls: options.urls.clone(),
        title: options.title.clone(),
        headers: build_headers(options),
        user_agent: options.user_agent.clone(),
        start_paused: false,
        profile: None,
        auto_downgrade: None,
    }
}

#[derive(Debug, Clone, Copy)]
struct DropSample {
    at: Instant,
    drop: i64,
    vfps: Option<f64>,
    cfps: Option<f64>,
}

struct Player {
    core: MpvCore,
    shader_map: BTreeMap<String, PathBuf>,
    profile: String,
    auto_downgrade: bool,
    verbose: bool,
    default_user_agent: String,
    candidates: Vec<String>,
    candidate_index: usize,
    headers: Vec<String>,
    started_at: Option<Instant>,
    drop_samples: VecDeque<DropSample>,
    last_downgrade: Option<Instant>,
    current_title: Option<String>,
    catchup_active: bool,
    danmu: DanmuOverlay,
    telemetry: Option<Arc<RenderTelemetry>>,
    events: Option<Sender<PlayerEvent>>,
}

impl Player {
    fn new(core: MpvCore, options: PlayerOptions) -> Self {
        Self {
            core,
            shader_map: options.shader_map,
            profile: normalize_profile(&options.profile).name.to_string(),
            auto_downgrade: options.auto_downgrade,
            verbose: options.verbose,
            default_user_agent: options.user_agent.clone(),
            candidates: Vec::new(),
            candidate_index: 0,
            headers: Vec::new(),
            started_at: None,
            drop_samples: VecDeque::new(),
            last_downgrade: None,
            current_title: None,
            catchup_active: false,
            danmu: DanmuOverlay::new(),
            telemetry: options.telemetry,
            events: options.events,
        }
    }

    fn danmu_active(&self) -> bool {
        self.danmu.has_active()
    }

    fn clear_danmu_overlay(&mut self) {
        if self.danmu.clear() {
            let _ = self
                .core
                .set_osd_overlay(DANMU_OVERLAY_ID, "none", "", DANMU_RES_X, DANMU_RES_Y);
            self.danmu.mark_visible(false);
        }
    }

    fn tick_danmu(&mut self, now: Instant) {
        match self.danmu.render_ass(now) {
            Some(ass) => {
                match self.core.set_osd_overlay(
                    DANMU_OVERLAY_ID,
                    "ass-events",
                    &ass,
                    DANMU_RES_X,
                    DANMU_RES_Y,
                ) {
                    Ok(()) => {
                        self.danmu.mark_visible(true);
                    }
                    Err(err) => {
                        self.warn(&format!("更新原生弹幕叠层失败：{err}"));
                    }
                }
            }
            None => {
                if self.danmu.overlay_visible() {
                    if let Err(err) = self.core.set_osd_overlay(
                        DANMU_OVERLAY_ID,
                        "none",
                        "",
                        DANMU_RES_X,
                        DANMU_RES_Y,
                    ) {
                        self.warn(&format!("清空原生弹幕叠层失败：{err}"));
                    }
                    self.danmu.mark_visible(false);
                }
            }
        }
    }

    fn info(&self, message: &str) {
        if self.events.is_some() {
            eprintln!("[livehub-native] {message}");
        } else {
            println!("[livehub-native] {message}");
        }
    }

    fn warn(&self, message: &str) {
        eprintln!("[livehub-native] {message}");
    }

    fn emit(&self, event: PlayerEvent) {
        if let Some(events) = &self.events {
            let _ = events.send(event);
        }
    }

    fn emit_state(&self) {
        self.emit(PlayerEvent::State {
            paused: self.core.get_property_flag("pause").unwrap_or(false),
            muted: self.core.get_property_flag("mute").unwrap_or(false),
            volume: self.core.get_property_double("volume").unwrap_or(100.0),
        });
    }

    fn handle_command(&mut self, request: PlayerRequest) -> bool {
        let PlayerRequest { id, command } = request;
        if let PlayerCommand::Status = command {
            let status = self.status_snapshot();
            self.emit(PlayerEvent::Status { id, status });
            return true;
        }

        let result = self.execute_command(command);
        match result {
            Ok(keep_running) => {
                if let Some(id) = id {
                    self.emit(PlayerEvent::Ack {
                        id: Some(id),
                        ok: true,
                        error: None,
                    });
                }
                keep_running
            }
            Err(err) => {
                self.warn(&err);
                if let Some(id) = id {
                    self.emit(PlayerEvent::Ack {
                        id: Some(id),
                        ok: false,
                        error: Some(err),
                    });
                }
                true
            }
        }
    }

    fn execute_command(&mut self, command: PlayerCommand) -> Result<bool, String> {
        match command {
            PlayerCommand::Play(request) => {
                self.play(request)?;
                Ok(true)
            }
            PlayerCommand::SetProfile(name) => {
                self.switch_profile(&name)?;
                Ok(true)
            }
            PlayerCommand::SetShaderMap(map) => {
                self.shader_map = map;
                if let Err(err) = self.apply_current_profile() {
                    self.info(&format!("着色器更新后重新套用档位失败：{err}"));
                }
                Ok(true)
            }
            PlayerCommand::CycleProfile => {
                let next = next_profile(&self.profile).to_string();
                self.switch_profile(&next)?;
                Ok(true)
            }
            PlayerCommand::TogglePause => {
                let current = self.core.get_property_flag("pause").unwrap_or(false);
                self.core
                    .set_property_flag("pause", !current)
                    .map_err(|err| format!("切换暂停失败：{err}"))?;
                self.emit_state();
                Ok(true)
            }
            PlayerCommand::ToggleMute => {
                let current = self.core.get_property_flag("mute").unwrap_or(false);
                self.core
                    .set_property_flag("mute", !current)
                    .map_err(|err| format!("切换静音失败：{err}"))?;
                self.emit_state();
                Ok(true)
            }
            PlayerCommand::AdjustVolume(delta) => {
                if !delta.is_finite() {
                    return Err("音量增量必须是有限数字".to_string());
                }
                let current = self.core.get_property_double("volume").unwrap_or(100.0);
                let next = (current + delta).clamp(0.0, 100.0);
                self.core
                    .set_property_double("volume", next)
                    .map_err(|err| format!("调整音量失败：{err}"))?;
                self.emit_state();
                Ok(true)
            }
            PlayerCommand::SetVolume(volume) => {
                if !volume.is_finite() {
                    return Err("音量必须是有限数字".to_string());
                }
                let next = volume.clamp(0.0, 100.0);
                self.core
                    .set_property_double("volume", next)
                    .map_err(|err| format!("设置音量失败：{err}"))?;
                self.emit_state();
                Ok(true)
            }
            PlayerCommand::SetAutoDowngrade(enabled) => {
                self.auto_downgrade = enabled;
                if !enabled {
                    self.drop_samples.clear();
                }
                self.emit(PlayerEvent::AutoDowngradeChanged { enabled });
                Ok(true)
            }
            PlayerCommand::SetDisplayFps(hz) => {
                if hz.is_finite() && (20.0..=500.0).contains(&hz) {
                    if let Err(err) = self.core.set_property_double("display-fps-override", hz) {
                        let _ = self.core.set_property_double("override-display-fps", hz);
                        if self.verbose {
                            self.warn(&format!("设置 display-fps-override={hz:.1} 失败：{err}"));
                        }
                    }
                    if let Some(telemetry) = &self.telemetry {
                        telemetry.set_display_hz(hz);
                    }
                }
                Ok(true)
            }
            PlayerCommand::PushDanmu(items) => {
                let now = Instant::now();
                if self.danmu.push_items(items, now) {
                    self.tick_danmu(now);
                }
                Ok(true)
            }
            PlayerCommand::ConfigureDanmu(patch) => {
                let now = Instant::now();
                if self.danmu.apply_config(patch, now) {
                    self.tick_danmu(now);
                }
                Ok(true)
            }
            PlayerCommand::ClearDanmu => {
                self.clear_danmu_overlay();
                Ok(true)
            }
            PlayerCommand::Stop => {
                self.clear_danmu_overlay();
                self.core
                    .command(&["stop"])
                    .map_err(|err| format!("停止播放失败：{err}"))?;
                self.started_at = None;
                self.drop_samples.clear();
                self.emit(PlayerEvent::Stopped);
                Ok(true)
            }
            PlayerCommand::Quit => Ok(false),
            PlayerCommand::Status => unreachable!("status is handled before execute_command"),
        }
    }

    fn play(&mut self, request: PlayRequest) -> Result<(), String> {
        let PlayRequest {
            urls,
            title,
            headers,
            user_agent,
            start_paused,
            profile,
            auto_downgrade,
        } = request;

        let mut candidates = Vec::new();
        for url in urls {
            let url = url.trim().to_string();
            if !url.is_empty() && !candidates.contains(&url) {
                candidates.push(url);
            }
        }
        if candidates.is_empty() {
            return Err("播放请求缺少 URL".to_string());
        }

        if let Some(requested) = profile {
            if !is_valid_profile(&requested) {
                return Err(format!("未知画质档位：{requested}"));
            }
            self.profile = normalize_profile(&requested).name.to_string();
        }
        if let Some(enabled) = auto_downgrade {
            self.auto_downgrade = enabled;
            if !enabled {
                self.drop_samples.clear();
            }
        }

        self.candidates = candidates;
        self.candidate_index = 0;
        self.headers = headers;
        self.current_title = if title.is_empty() { None } else { Some(title.clone()) };
        self.clear_danmu_overlay();
        self.catchup_active = false;
        let _ = self.core.set_property_double("speed", 1.0);
        self.drop_samples.clear();
        self.last_downgrade = None;

        let _ = self.core.set_property_string("force-media-title", &title);
        let selected_agent = if user_agent.is_empty() {
            &self.default_user_agent
        } else {
            &user_agent
        };
        if !selected_agent.is_empty() {
            if let Err(err) = self.core.set_property_string("user-agent", selected_agent) {
                self.warn(&format!("设置 User-Agent 失败：{err}"));
            }
        }
        if let Err(err) = apply_headers(&self.core, &self.headers) {
            self.warn(&format!("设置请求头失败：{err}"));
        }
        self.apply_current_profile()?;
        self.core
            .set_property_flag("pause", start_paused)
            .map_err(|err| format!("设置初始暂停状态失败：{err}"))?;
        self.load_current_candidate();
        self.emit_state();
        Ok(())
    }

    fn apply_current_profile(&mut self) -> Result<(), String> {
        let resolved = resolve_profile(&self.profile, &self.shader_map);
        let warnings = configure_profile(&self.core, &resolved)?;

        let shader_summary = if resolved.shader_names.is_empty() {
            "无".to_string()
        } else {
            resolved.shader_names.join(" + ")
        };
        self.info(&format!(
            "档位 {}（{}），shader: {}",
            resolved.name, resolved.label, shader_summary
        ));
        if !resolved.missing_shaders.is_empty() {
            self.warn(&format!(
                "缺少 shader：{}（可运行 node tools/fetch-shaders.js）",
                resolved.missing_shaders.join(", ")
            ));
        }
        if self.verbose {
            for warning in warnings {
                self.warn(&format!("档位属性警告：{warning}"));
            }
        }

        self.emit(PlayerEvent::ProfileChanged {
            profile: resolved.name.clone(),
            label: resolved.label.clone(),
            shaders: resolved.shader_names.clone(),
            missing_shaders: resolved.missing_shaders.clone(),
            auto_downgrade: self.auto_downgrade,
        });
        Ok(())
    }

    fn switch_profile(&mut self, requested: &str) -> Result<(), String> {
        if !is_valid_profile(requested) {
            return Err(format!("未知画质档位：{requested}"));
        }
        let previous = self.profile.clone();
        self.profile = normalize_profile(requested).name.to_string();
        if let Err(err) = self.apply_current_profile() {
            self.profile = previous;
            return Err(err);
        }
        self.drop_samples.clear();
        Ok(())
    }

    fn load_current_candidate(&mut self) {
        let Some(url) = self.candidates.get(self.candidate_index).cloned() else {
            return;
        };
        let position = self.candidate_index + 1;
        let total = self.candidates.len();
        match self.core.command(&["loadfile", &url, "replace"]) {
            Ok(()) => {
                self.info(&format!(
                    "开始播放（线路 {position}/{total}，档位 {}）",
                    self.profile
                ));
                self.started_at = Some(Instant::now());
                self.drop_samples.clear();
                self.emit(PlayerEvent::PlaybackStarted {
                    profile: self.profile.clone(),
                    line: position,
                    line_count: total,
                });
            }
            Err(err) => {
                self.warn(&format!("loadfile 失败：{err}"));
                self.try_failover("loadfile 失败");
            }
        }
    }

    fn try_failover(&mut self, reason: &str) -> bool {
        if self.candidate_index + 1 < self.candidates.len() {
            self.candidate_index += 1;
            let position = self.candidate_index + 1;
            let total = self.candidates.len();
            self.info(&format!(
                "{reason}，切换第 {position}/{total} 条线路"
            ));
            self.emit(PlayerEvent::Failover {
                reason: reason.to_string(),
                line: position,
                line_count: total,
            });
            if let Err(err) = apply_headers(&self.core, &self.headers) {
                self.warn(&format!("切换线路时设置请求头失败：{err}"));
            }
            self.load_current_candidate();
            true
        } else {
            false
        }
    }

    fn handle_event(&mut self, event: *mut crate::mpv_ffi::MpvEvent) -> bool {
        if event.is_null() {
            return true;
        }
        let event_id = unsafe { (*event).event_id };
        if event_id == MPV_EVENT_NONE {
            return true;
        }
        if event_id == MPV_EVENT_LOG_MESSAGE {
            if let Some(message) = MpvCore::log_message(event) {
                let text = message.text.trim_end();
                let should_print = message.log_level <= 30
                    || (self.verbose && message.log_level <= 40);
                if should_print && !text.is_empty() {
                    eprintln!("[mpv:{}] {}", message.prefix, text);
                }
            }
            return true;
        }
        if event_id == MPV_EVENT_END_FILE {
            if let Some(info) = MpvCore::end_file_info(event) {
                return self.handle_end_file(info);
            }
            return true;
        }
        if event_id == MPV_EVENT_FILE_LOADED && self.verbose {
            self.info("文件已加载，开始解码");
        }
        if event_id == MPV_EVENT_VIDEO_RECONFIG && self.verbose {
            self.info("视频输出已重新配置");
        }
        if event_id == MPV_EVENT_SHUTDOWN {
            return false;
        }
        true
    }

    fn handle_end_file(&mut self, info: EndFileInfo) -> bool {
        if matches!(
            info.reason,
            MPV_END_FILE_REASON_STOP | MPV_END_FILE_REASON_QUIT
        ) {
            return true;
        }
        if info.reason == MPV_END_FILE_REASON_ERROR {
            let err = MpvError::new(info.error);
            let reason = format!("线路错误（{err}）");
            if !self.try_failover(&reason) {
                let message = format!("播放失败：{err}");
                self.warn(&message);
                self.started_at = None;
                self.emit(PlayerEvent::PlaybackEnded { reason: message });
            }
        } else if info.reason == MPV_END_FILE_REASON_EOF {
            if !self.try_failover("直播流结束") {
                if self.verbose {
                    self.info("播放结束");
                }
                self.started_at = None;
                self.emit(PlayerEvent::PlaybackEnded {
                    reason: "end_of_file".to_string(),
                });
            }
        }
        true
    }

    fn status_snapshot(&self) -> PlayerStatus {
        let time = self.core.get_property_double("time-pos");
        let idle = self
            .core
            .get_property_flag("idle-active")
            .unwrap_or(time.is_none());
        let resolved = resolve_profile(&self.profile, &self.shader_map);
        let (tel_w, tel_h, render_fps, tel_hz) = self
            .telemetry
            .as_ref()
            .map(|t| t.snapshot())
            .unwrap_or((None, None, None, None));
        let osd_w = self.core.get_property_i64("osd-width").filter(|&v| v > 0);
        let osd_h = self.core.get_property_i64("osd-height").filter(|&v| v > 0);
        let dfps = self
            .core
            .get_property_double("display-fps")
            .filter(|&v| v.is_finite() && v > 0.0)
            .or_else(|| {
                self.core
                    .get_property_double("display-fps-override")
                    .filter(|&v| v.is_finite() && v > 0.0)
            })
            .or(tel_hz);
        let interpolation = self.core.get_property_flag("interpolation").unwrap_or(false);
        let display_sync_active = self
            .core
            .get_property_flag("display-sync-active")
            .unwrap_or(false);
        let interpolation_active = interpolation && display_sync_active;
        PlayerStatus {
            running: !idle,
            idle,
            profile: self.profile.clone(),
            profile_label: normalize_profile(&self.profile).label.to_string(),
            auto_downgrade: self.auto_downgrade,
            title: self.current_title.clone(),
            line: if self.candidates.is_empty() {
                0
            } else {
                self.candidate_index + 1
            },
            line_count: self.candidates.len(),
            paused: self.core.get_property_flag("pause").unwrap_or(false),
            muted: self.core.get_property_flag("mute").unwrap_or(false),
            volume: self.core.get_property_double("volume").unwrap_or(100.0),
            time,
            drop: self.core.get_property_i64("frame-drop-count"),
            decoder_drop: self.core.get_property_i64("decoder-frame-drop-count"),
            vfps: self.core.get_property_double("estimated-vf-fps"),
            cfps: self.core.get_property_double("container-fps"),
            dfps,
            render_fps: if idle { None } else { render_fps },
            width: self.core.get_property_i64("width"),
            height: self.core.get_property_i64("height"),
            render_width: osd_w.or(tel_w),
            render_height: osd_h.or(tel_h),
            interpolation,
            interpolation_active,
            tscale: self.core.get_property_string("tscale").unwrap_or_default(),
            scale: self.core.get_property_string("scale").unwrap_or_default(),
            video_sync: self
                .core
                .get_property_string("video-sync")
                .unwrap_or_default(),
            hwdec: self
                .core
                .get_property_string("hwdec-current")
                .unwrap_or_default(),
            video_codec: self
                .core
                .get_property_string("video-codec")
                .or_else(|| self.core.get_property_string("video-format"))
                .unwrap_or_default(),
            audio_codec: self
                .core
                .get_property_string("audio-codec-name")
                .unwrap_or_default(),
            video_bitrate: self.core.get_property_double("video-bitrate"),
            cache: self.core.get_property_double("demuxer-cache-duration"),
            playback_speed: self.core.get_property_double("speed"),
            speed: self.core.get_property_i64("cache-speed"),
            shaders: resolved.shader_names,
            missing_shaders: resolved.missing_shaders,
        }
    }

    fn sample_and_print_stats(&mut self) {
        let status = self.status_snapshot();

        if self.events.is_some() {
            self.emit(PlayerEvent::Status { id: None, status: status.clone() });
        } else if !status.idle && status.time.is_some() {
            let width = status.width.unwrap_or(0);
            let height = status.height.unwrap_or(0);
            println!(
                "[status] t={:.1}s drop={} ddrop={} vfps={} cfps={} dfps={} {}x{} hw={} cache={} speed={} profile={}{}",
                status.time.unwrap_or(0.0),
                status.drop.unwrap_or(0),
                status.decoder_drop.unwrap_or(0),
                format_opt(status.vfps, 1),
                format_opt(status.cfps, 1),
                format_opt(status.dfps, 1),
                width,
                height,
                if status.hwdec.is_empty() { "-" } else { &status.hwdec },
                format_opt(status.cache, 2),
                status.speed.unwrap_or(0),
                status.profile,
                if status.paused { " paused" } else { "" }
            );
        } else if self.verbose {
            println!("[status] idle profile={}", status.profile);
        }

        // 直播低延迟自动追帧：平滑吃掉开播 GOP 突发或网络抖动积累的前向缓冲
        if !status.idle && !status.paused {
            let target = normalize_profile(&self.profile).cache_secs;
            if let Some(buf) = status.cache {
                if buf > target + 1.6 {
                    let rate = if buf > target + 4.5 { 1.12 } else { 1.07 };
                    if self.core.set_property_double("speed", rate).is_ok() {
                        self.catchup_active = true;
                    }
                } else if self.catchup_active && buf <= target + 0.35 {
                    let _ = self.core.set_property_double("speed", 1.0);
                    self.catchup_active = false;
                }
            }
        } else if self.catchup_active {
            let _ = self.core.set_property_double("speed", 1.0);
            self.catchup_active = false;
        }

        if !self.auto_downgrade || status.idle {
            return;
        }
        let Some(started_at) = self.started_at else {
            return;
        };
        if started_at.elapsed() < DOWNGRADE_GRACE {
            return;
        }
        if let Some(last) = self.last_downgrade {
            if last.elapsed() < DOWNGRADE_COOLDOWN {
                return;
            }
        }
        let Some(drop) = status.drop else {
            return;
        };

        self.drop_samples.push_back(DropSample {
            at: Instant::now(),
            drop,
            vfps: status.vfps,
            cfps: status.cfps,
        });
        while self.drop_samples.len() > 8 {
            self.drop_samples.pop_front();
        }
        if self.drop_samples.len() < 4 {
            return;
        }
        let first = self.drop_samples.front().copied().unwrap();
        let last = self.drop_samples.back().copied().unwrap();
        let dt = last.at.duration_since(first.at).as_secs_f64();
        if dt < 3.0 {
            return;
        }
        let delta = last.drop - first.drop;
        if delta < 0 {
            return;
        }
        let fps = last.cfps.or(last.vfps).unwrap_or(30.0);
        let threshold = 12.0_f64.max(fps * dt * 0.06);
        if (delta as f64) <= threshold {
            return;
        }
        let Some(next) = downgrade_profile(&self.profile) else {
            return;
        };
        let reason = format!("丢帧 {delta} 帧 / {dt:.1}s");
        let from = self.profile.clone();
        let next = next.to_string();
        if let Err(err) = self.switch_profile(&next) {
            self.warn(&err);
            return;
        }
        self.last_downgrade = Some(Instant::now());
        self.info(&format!("自动降档 -> {next}（{reason}）"));
        self.emit(PlayerEvent::AutoDowngrade {
            from,
            to: next,
            reason,
        });
    }
}

fn format_opt(value: Option<f64>, precision: usize) -> String {
    match value {
        Some(number) => format!("{number:.precision$}"),
        None => "-".to_string(),
    }
}

fn run_player_loop(core: MpvCore, options: PlayerOptions, rx: Receiver<PlayerRequest>) {
    let mut player = Player::new(core, options);
    let mut next_stats = Instant::now() + STATUS_INTERVAL;
    let mut next_danmu = Instant::now() + DANMU_FRAME_INTERVAL;

    loop {
        for _ in 0..64 {
            let event = player.core.wait_event(0.0);
            let event_id = if event.is_null() {
                MPV_EVENT_NONE
            } else {
                unsafe { (*event).event_id }
            };
            if event_id == MPV_EVENT_NONE {
                break;
            }
            if !player.handle_event(event) {
                let _ = player.core.command(&["quit"]);
                return;
            }
        }

        let wait = if player.danmu_active() {
            next_danmu
                .saturating_duration_since(Instant::now())
                .min(DANMU_FRAME_INTERVAL)
        } else {
            Duration::from_millis(40)
        };

        match rx.recv_timeout(wait) {
            Ok(command) => {
                if !player.handle_command(command) {
                    let _ = player.core.command(&["quit"]);
                    return;
                }
                // 快速排空本轮已到达的批量命令（例如弹幕、音量、状态查询）
                for _ in 0..32 {
                    match rx.try_recv() {
                        Ok(next_cmd) => {
                            if !player.handle_command(next_cmd) {
                                let _ = player.core.command(&["quit"]);
                                return;
                            }
                        }
                        Err(_) => break,
                    }
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                let _ = player.core.command(&["quit"]);
                return;
            }
        }

        let now = Instant::now();
        if player.danmu_active() {
            if now >= next_danmu {
                player.tick_danmu(now);
                next_danmu = now + DANMU_FRAME_INTERVAL;
            }
        } else {
            next_danmu = now + DANMU_FRAME_INTERVAL;
        }
        if now >= next_stats {
            player.sample_and_print_stats();
            next_stats = now + STATUS_INTERVAL;
        }
    }
}
