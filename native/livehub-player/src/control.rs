use std::io::{self, BufRead, BufWriter, Write};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::cli::{build_headers, validate_url, CliOptions};
use crate::danmu::{DanmuConfigPatch, DanmuItem};
use crate::player::{PlayRequest, PlayerCommand, PlayerEvent, PlayerRequest};
use crate::profile::is_valid_profile;

#[derive(Debug, Deserialize)]
struct ControlDanmuItem {
    #[serde(default)]
    text: String,
    #[serde(default)]
    color: Option<Value>,
}

fn value_to_color_string(value: Option<Value>) -> Option<String> {
    match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

#[derive(Debug, Deserialize)]
struct ControlRequest {
    #[serde(default)]
    id: Option<Value>,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    urls: Option<Vec<String>>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    profile: Option<String>,
    #[serde(default)]
    platform: Option<String>,
    #[serde(rename = "roomId", alias = "room_id", default)]
    room_id: Option<String>,
    #[serde(default)]
    cookie: Option<String>,
    #[serde(default)]
    referer: Option<String>,
    #[serde(default)]
    headers: Option<Vec<String>>,
    #[serde(rename = "userAgent", alias = "user_agent", default)]
    user_agent: Option<String>,
    #[serde(rename = "startPaused", alias = "start_paused", default)]
    start_paused: bool,
    #[serde(rename = "autoDowngrade", alias = "auto_downgrade", default)]
    auto_downgrade: Option<bool>,
    #[serde(default)]
    delta: Option<f64>,
    #[serde(default)]
    volume: Option<f64>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    color: Option<Value>,
    #[serde(default)]
    items: Option<Vec<ControlDanmuItem>>,
    #[serde(rename = "fontSize", alias = "font_size", default)]
    font_size: Option<f64>,
    #[serde(default)]
    area: Option<f64>,
    #[serde(default)]
    speed: Option<f64>,
    #[serde(rename = "maxOnScreen", alias = "max_on_screen", default)]
    max_on_screen: Option<usize>,
    #[serde(default)]
    opacity: Option<f64>,
}

#[derive(Debug)]
enum ControlAction {
    Player(PlayerCommand),
    Ping,
    Quit,
}

fn parse_request_id(value: Option<Value>) -> Result<Option<String>, String> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        Some(Value::Number(value)) => Ok(Some(value.to_string())),
        Some(Value::Bool(value)) => Ok(Some(value.to_string())),
        Some(_) => Err("id 必须是字符串、数字或布尔值".to_string()),
    }
}

fn parse_play_request(request: ControlRequest) -> Result<PlayRequest, String> {
    let ControlRequest {
        url,
        urls,
        title,
        profile,
        platform,
        room_id,
        cookie,
        referer,
        headers,
        user_agent,
        start_paused,
        auto_downgrade,
        ..
    } = request;

    let mut candidates = Vec::new();
    let mut add_url = |value: &str| -> Result<(), String> {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        validate_url(trimmed)?;
        if !candidates.contains(&trimmed.to_string()) {
            candidates.push(trimmed.to_string());
        }
        Ok(())
    };

    if let Some(values) = urls {
        for value in values {
            add_url(&value)?;
        }
    }
    if let Some(value) = url {
        add_url(&value)?;
    }
    if candidates.is_empty() {
        return Err("play 命令缺少 url 或 urls".to_string());
    }

    if let Some(name) = &profile {
        if !is_valid_profile(name) {
            return Err(format!("未知画质档位：{name}"));
        }
    }

    let header_options = CliOptions {
        platform: platform
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase(),
        room_id: room_id.unwrap_or_default(),
        cookie: cookie.unwrap_or_default(),
        referer: referer.unwrap_or_default(),
        headers: headers.unwrap_or_default(),
        user_agent: crate::cli::sanitize_one_line(
            &user_agent.unwrap_or_default(),
            500,
        ),
        ..CliOptions::default()
    };
    let headers = build_headers(&header_options);
    let title = title
        .map(|value| crate::cli::sanitize_one_line(&value, 120))
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "LiveHub 原生播放器".to_string());

    Ok(PlayRequest {
        urls: candidates,
        title,
        headers,
        start_paused,
        profile,
        auto_downgrade,
        user_agent: header_options.user_agent.clone(),
    })
}

fn parse_control_line(line: &str) -> Result<(Option<String>, ControlAction), String> {
    let request: ControlRequest = serde_json::from_str(line)
        .map_err(|err| format!("JSON 命令格式不正确：{err}"))?;
    let id = parse_request_id(request.id.clone())?;
    let kind = request.kind.trim().to_ascii_lowercase().replace('_', "-");

    let action = match kind.as_str() {
        "ping" => ControlAction::Ping,
        "quit" => ControlAction::Quit,
        "play" => ControlAction::Player(PlayerCommand::Play(parse_play_request(request)?)),
        "set-profile" => {
            let profile = request
                .profile
                .ok_or_else(|| "set-profile 命令缺少 profile".to_string())?;
            if !is_valid_profile(&profile) {
                return Err(format!("未知画质档位：{profile}"));
            }
            ControlAction::Player(PlayerCommand::SetProfile(profile))
        }
        "cycle-profile" => ControlAction::Player(PlayerCommand::CycleProfile),
        "toggle-pause" => ControlAction::Player(PlayerCommand::TogglePause),
        "toggle-mute" => ControlAction::Player(PlayerCommand::ToggleMute),
        "adjust-volume" => {
            let delta = request
                .delta
                .ok_or_else(|| "adjust-volume 命令缺少 delta".to_string())?;
            if !delta.is_finite() {
                return Err("delta 必须是有限数字".to_string());
            }
            ControlAction::Player(PlayerCommand::AdjustVolume(delta))
        }
        "set-volume" => {
            let volume = request
                .volume
                .ok_or_else(|| "set-volume 命令缺少 volume".to_string())?;
            if !volume.is_finite() {
                return Err("volume 必须是有限数字".to_string());
            }
            ControlAction::Player(PlayerCommand::SetVolume(volume))
        }
        "set-auto-downgrade" => {
            let enabled = request
                .enabled
                .ok_or_else(|| "set-auto-downgrade 命令缺少 enabled".to_string())?;
            ControlAction::Player(PlayerCommand::SetAutoDowngrade(enabled))
        }
        "danmu" => {
            let mut items = Vec::new();
            if let Some(batch) = request.items {
                for entry in batch {
                    let text = entry.text.trim().to_string();
                    if !text.is_empty() {
                        items.push(DanmuItem {
                            text,
                            color: value_to_color_string(entry.color),
                        });
                    }
                }
            }
            if let Some(text) = request.text {
                let text = text.trim().to_string();
                if !text.is_empty() {
                    items.push(DanmuItem {
                        text,
                        color: value_to_color_string(request.color),
                    });
                }
            }
            ControlAction::Player(PlayerCommand::PushDanmu(items))
        }
        "danmu-config" => ControlAction::Player(PlayerCommand::ConfigureDanmu(DanmuConfigPatch {
            enabled: request.enabled,
            font_size: request.font_size,
            area: request.area,
            speed: request.speed,
            max_on_screen: request.max_on_screen,
            opacity: request.opacity,
        })),
        "danmu-clear" => ControlAction::Player(PlayerCommand::ClearDanmu),
        "status" => ControlAction::Player(PlayerCommand::Status),
        "stop" => ControlAction::Player(PlayerCommand::Stop),
        other => return Err(format!("未知控制命令：{other}")),
    };

    Ok((id, action))
}

/// 进程内桥接（Tauri 桌面壳）：把一条 JSON 控制命令解析为播放器请求。
/// 与 stdio 协议共用同一套校验；ping / quit 由宿主自行处理，这里视为错误。
pub fn parse_player_request(value: &Value) -> Result<PlayerRequest, String> {
    let line = serde_json::to_string(value).map_err(|err| err.to_string())?;
    match parse_control_line(&line)? {
        (id, ControlAction::Player(command)) => Ok(PlayerRequest { id, command }),
        (_, ControlAction::Ping) | (_, ControlAction::Quit) => {
            Err("进程内桥接不支持 ping / quit 命令".to_string())
        }
    }
}

enum LineMessage {
    Line(String),
    Error(String),
    Eof,
}

fn spawn_stdin_reader() -> Receiver<LineMessage> {
    let (tx, rx) = mpsc::channel();
    let _ = thread::Builder::new()
        .name("livehub-control-stdin".to_string())
        .spawn(move || {
            let stdin = io::stdin();
            for line in stdin.lock().lines() {
                match line {
                    Ok(line) => {
                        if tx.send(LineMessage::Line(line)).is_err() {
                            return;
                        }
                    }
                    Err(err) => {
                        let _ = tx.send(LineMessage::Error(err.to_string()));
                        return;
                    }
                }
            }
            let _ = tx.send(LineMessage::Eof);
        });
    rx
}

pub fn spawn_stdio_bridge(
    sender: Sender<PlayerRequest>,
    events: Receiver<PlayerEvent>,
    deadline: Option<Instant>,
    on_exit: Option<Box<dyn Fn() + Send + 'static>>,
) -> JoinHandle<()> {
    thread::Builder::new()
        .name("livehub-control-stdio".to_string())
        .spawn(move || run_bridge(sender, events, deadline, on_exit))
        .expect("spawn stdio control bridge")
}

fn write_json(out: &mut BufWriter<io::StdoutLock<'_>>, value: &Value) -> bool {
    serde_json::to_writer(&mut *out, value).is_ok()
        && writeln!(out).is_ok()
        && out.flush().is_ok()
}

fn write_error(out: &mut BufWriter<io::StdoutLock<'_>>, id: Option<&str>, message: &str) {
    let value = json!({
        "type": "error",
        "id": id,
        "message": message,
    });
    let _ = write_json(out, &value);
}

fn notify_exit(on_exit: &Option<Box<dyn Fn() + Send + 'static>>) {
    if let Some(callback) = on_exit {
        callback();
    }
}

fn run_bridge(
    sender: Sender<PlayerRequest>,
    events: Receiver<PlayerEvent>,
    deadline: Option<Instant>,
    on_exit: Option<Box<dyn Fn() + Send + 'static>>,
) {
    let lines = spawn_stdin_reader();
    let stdout = io::stdout();
    let mut out = BufWriter::new(stdout.lock());
    let ready = json!({
        "type": "ready",
        "protocol": 1,
        "version": env!("CARGO_PKG_VERSION"),
    });
    if !write_json(&mut out, &ready) {
        return;
    }

    let mut quit_requested_at: Option<Instant> = None;

    loop {
        loop {
            match events.try_recv() {
                Ok(event) => {
                    let Ok(value) = serde_json::to_value(&event) else {
                        continue;
                    };
                    if !write_json(&mut out, &value) {
                        return;
                    }
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    notify_exit(&on_exit);
                    return;
                }
            }
        }

        if let Some(requested_at) = quit_requested_at {
            if requested_at.elapsed() >= Duration::from_secs(2) {
                notify_exit(&on_exit);
                return;
            }
            thread::sleep(Duration::from_millis(10));
            continue;
        }

        if let Some(deadline) = deadline {
            if Instant::now() >= deadline {
                if sender
                    .send(PlayerRequest {
                        id: None,
                        command: PlayerCommand::Quit,
                    })
                    .is_err()
                {
                    notify_exit(&on_exit);
                    return;
                }
                quit_requested_at = Some(Instant::now());
                continue;
            }
        }

        match lines.recv_timeout(Duration::from_millis(25)) {
            Ok(LineMessage::Line(line)) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let (id, action) = match parse_control_line(trimmed) {
                    Ok(parsed) => parsed,
                    Err(err) => {
                        let fallback_id = serde_json::from_str::<Value>(trimmed)
                            .ok()
                            .and_then(|value| {
                                value
                                    .get("id")
                                    .and_then(|value| value.as_str())
                                    .map(str::to_string)
                            });
                        write_error(&mut out, fallback_id.as_deref(), &err);
                        continue;
                    }
                };

                match action {
                    ControlAction::Ping => {
                        let pong = json!({"type": "pong", "id": id});
                        if !write_json(&mut out, &pong) {
                            return;
                        }
                    }
                    ControlAction::Quit => {
                        if sender
                            .send(PlayerRequest {
                                id,
                                command: PlayerCommand::Quit,
                            })
                            .is_err()
                        {
                            notify_exit(&on_exit);
                            return;
                        }
                        quit_requested_at = Some(Instant::now());
                    }
                    ControlAction::Player(command) => {
                        if sender
                            .send(PlayerRequest {
                                id: id.clone(),
                                command,
                            })
                            .is_err()
                        {
                            write_error(&mut out, id.as_deref(), "播放器控制线程已退出");
                            notify_exit(&on_exit);
                            return;
                        }
                    }
                }
            }
            Ok(LineMessage::Error(err)) => {
                write_error(&mut out, None, &format!("读取 stdin 失败：{err}"));
                let _ = sender.send(PlayerRequest {
                    id: None,
                    command: PlayerCommand::Quit,
                });
                quit_requested_at = Some(Instant::now());
            }
            Ok(LineMessage::Eof) => {
                let _ = sender.send(PlayerRequest {
                    id: None,
                    command: PlayerCommand::Quit,
                });
                quit_requested_at = Some(Instant::now());
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                notify_exit(&on_exit);
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::player::PlayerStatus;

    #[test]
    fn parses_play_command_with_headers_and_profile() {
        let line = r#"{
            "id": 7,
            "type": "play",
            "urls": ["https://example.com/a.flv", "https://example.com/b.flv"],
            "profile": "quality",
            "platform": "bilibili",
            "cookie": "SESSDATA=abc",
            "userAgent": "LiveHubTest/1.0",
            "title": "测试",
            "autoDowngrade": false
        }"#;
        let (id, action) = parse_control_line(line).expect("valid play command");
        assert_eq!(id.as_deref(), Some("7"));
        match action {
            ControlAction::Player(PlayerCommand::Play(request)) => {
                assert_eq!(request.urls.len(), 2);
                assert_eq!(request.profile.as_deref(), Some("quality"));
                assert_eq!(request.auto_downgrade, Some(false));
                assert_eq!(request.user_agent, "LiveHubTest/1.0");
                assert_eq!(request.title, "测试");
                assert!(request
                    .headers
                    .contains(&"Referer: https://live.bilibili.com/".to_string()));
                assert!(request.headers.contains(&"Cookie: SESSDATA=abc".to_string()));
            }
            other => panic!("unexpected action: {other:?}"),
        }
    }

    #[test]
    fn parses_control_commands_and_rejects_invalid_input() {
        assert!(matches!(
            parse_control_line(r#"{"type":"toggle-pause"}"#),
            Ok((None, ControlAction::Player(PlayerCommand::TogglePause)))
        ));
        assert!(parse_control_line(r#"{"type":"set-profile","profile":"cinema"}"#).is_err());
        assert!(parse_control_line(r#"{"type":"play"}"#).is_err());
        assert!(parse_control_line(r#"{"type":"unknown"}"#).is_err());
        assert!(parse_control_line(r#"{"type":"adjust-volume"}"#).is_err());
        assert!(matches!(
            parse_control_line(r##"{"type":"danmu","items":[{"text":"666","color":"#ff0000"}]}"##),
            Ok((None, ControlAction::Player(PlayerCommand::PushDanmu(items)))) if items.len() == 1 && items[0].text == "666"
        ));
        assert!(matches!(
            parse_control_line(r#"{"type":"danmu-config","enabled":true,"fontSize":26,"area":0.5,"speed":1.2,"maxOnScreen":20,"opacity":0.9}"#),
            Ok((None, ControlAction::Player(PlayerCommand::ConfigureDanmu(_))))
        ));
        assert!(matches!(
            parse_control_line(r#"{"type":"danmu-clear"}"#),
            Ok((None, ControlAction::Player(PlayerCommand::ClearDanmu)))
        ));
    }

    #[test]
    fn serializes_structured_events_as_json_lines() {
        let event = PlayerEvent::ProfileChanged {
            profile: "quality".to_string(),
            label: "高质量超分".to_string(),
            shaders: vec!["FSRCNNX_x2_8-0-4-1.glsl".to_string()],
            missing_shaders: vec![],
            auto_downgrade: true,
        };
        let value = serde_json::to_value(event).expect("serialize event");
        assert_eq!(value["type"], "profile_changed");
        assert_eq!(value["profile"], "quality");

        let status = PlayerStatus {
            running: true,
            idle: false,
            profile: "balanced".to_string(),
            profile_label: "均衡".to_string(),
            auto_downgrade: true,
            title: Some("测试".to_string()),
            line: 1,
            line_count: 2,
            paused: false,
            muted: false,
            volume: 100.0,
            time: Some(1.5),
            drop: Some(0),
            decoder_drop: Some(0),
            vfps: Some(30.0),
            cfps: Some(30.0),
            dfps: Some(60.0),
            render_fps: Some(60.0),
            width: Some(1920),
            height: Some(1080),
            render_width: Some(2560),
            render_height: Some(1440),
            interpolation: true,
            interpolation_active: true,
            tscale: "oversample".to_string(),
            scale: "ewa_lanczossharp".to_string(),
            video_sync: "display-resample".to_string(),
            hwdec: "vaapi".to_string(),
            video_codec: "h264".to_string(),
            audio_codec: "aac".to_string(),
            video_bitrate: Some(4200000.0),
            cache: Some(1.2),
            playback_speed: Some(1.0),
            speed: Some(1000000),
            shaders: vec![],
            missing_shaders: vec![],
        };
        let value = serde_json::to_value(PlayerEvent::Status { id: Some("s1".to_string()), status })
            .expect("serialize status");
        assert_eq!(value["type"], "status");
        assert_eq!(value["id"], "s1");
        assert_eq!(value["status"]["autoDowngrade"], true);
        assert_eq!(value["status"]["lineCount"], 2);
    }
}
