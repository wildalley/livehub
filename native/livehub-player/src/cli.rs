use std::path::PathBuf;

use crate::profile::{is_valid_profile, DEFAULT_PROFILE};

pub const DEFAULT_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

#[derive(Debug, Clone)]
pub struct CliOptions {
    pub profile: String,
    pub title: String,
    pub shader_dirs: Vec<PathBuf>,
    pub hwdec: String,
    pub user_agent: String,
    pub headers: Vec<String>,
    pub platform: String,
    pub room_id: String,
    pub cookie: String,
    pub referer: String,
    pub use_config: bool,
    pub auto_downgrade: bool,
    pub probe: bool,
    pub probe_gl: bool,
    pub control_stdio: bool,
    pub headless: bool,
    pub embed: bool,
    pub ui_url: String,
    pub probe_size: (u32, u32),
    pub dump_ppm: Option<PathBuf>,
    pub duration: Option<f64>,
    pub fullscreen: bool,
    pub verbose: bool,
    pub json: bool,
    pub print_config: bool,
    pub help: bool,
    pub version: bool,
    pub urls: Vec<String>,
}

impl Default for CliOptions {
    fn default() -> Self {
        Self {
            profile: DEFAULT_PROFILE.to_string(),
            title: "LiveHub 原生播放器".to_string(),
            shader_dirs: Vec::new(),
            hwdec: "auto-safe".to_string(),
            user_agent: DEFAULT_USER_AGENT.to_string(),
            headers: Vec::new(),
            platform: String::new(),
            room_id: String::new(),
            cookie: String::new(),
            referer: String::new(),
            use_config: false,
            auto_downgrade: true,
            probe: false,
            probe_gl: false,
            control_stdio: false,
            headless: false,
            embed: false,
            ui_url: "http://127.0.0.1:8095/?embed=1&core=http://127.0.0.1:8788".to_string(),
            probe_size: (640, 360),
            dump_ppm: None,
            duration: None,
            fullscreen: false,
            verbose: false,
            json: false,
            print_config: false,
            help: false,
            version: false,
            urls: Vec::new(),
        }
    }
}

pub fn sanitize_one_line(value: &str, max: usize) -> String {
    let cleaned: String = value
        .chars()
        .map(|ch| if ch == '\r' || ch == '\n' { ' ' } else { ch })
        .take(max)
        .collect();
    cleaned.trim().to_string()
}

fn default_referer(platform: &str) -> &'static str {
    match platform {
        "bilibili" => "https://live.bilibili.com/",
        "douyu" => "https://www.douyu.com/",
        "huya" => "https://www.huya.com/",
        "douyin" => "https://live.douyin.com/",
        _ => "",
    }
}

fn encode_path_segment(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        let ch = *byte as char;
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | '~') {
            out.push(ch);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

fn extract_origin(url: &str) -> Option<String> {
    for prefix in ["https://", "http://"] {
        if let Some(rest) = url.strip_prefix(prefix) {
            let host = rest.split('/').next()?.trim();
            if !host.is_empty() {
                return Some(format!("{}{}", prefix, host));
            }
        }
    }
    None
}

pub fn build_headers(options: &CliOptions) -> Vec<String> {
    let mut headers = Vec::new();
    let platform = options.platform.trim().to_ascii_lowercase();
    let room_id = options.room_id.trim();

    let mut referer = sanitize_one_line(&options.referer, 500);
    if referer.is_empty() && platform == "huya" && !room_id.is_empty() {
        referer = format!("https://www.huya.com/{}", encode_path_segment(room_id));
    }
    if referer.is_empty() {
        referer = default_referer(&platform).to_string();
    }

    if !referer.is_empty() {
        headers.push(format!("Referer: {referer}"));
    }
    if platform == "huya" {
        let origin = extract_origin(&referer).unwrap_or_else(|| "https://www.huya.com".to_string());
        headers.push(format!("Origin: {origin}"));
    }
    if !options.cookie.trim().is_empty() {
        let cookie = options
            .cookie
            .chars()
            .filter(|ch| *ch != '\r' && *ch != '\n')
            .collect::<String>();
        headers.push(format!("Cookie: {cookie}"));
    }
    for header in &options.headers {
        let clean = sanitize_one_line(header, 500);
        if !clean.is_empty() {
            headers.push(clean);
        }
    }
    headers
}

pub(crate) fn validate_url(value: &str) -> Result<(), String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err("播放地址不能为空".to_string());
    }
    if let Some(scheme_end) = trimmed.find("://") {
        let scheme = trimmed[..scheme_end].to_ascii_lowercase();
        if !matches!(scheme.as_str(), "http" | "https" | "rtmp" | "rtsp" | "file") {
            return Err(format!("不支持的 URL 协议：{scheme}:"));
        }
    }
    Ok(())
}

fn validate_options(options: &CliOptions) -> Result<(), String> {
    if options.help || options.version {
        return Ok(());
    }
    if !is_valid_profile(&options.profile) {
        return Err(format!(
            "未知画质档位：{}（可选：low / balanced / quality / smooth / anime / ultra）",
            options.profile
        ));
    }
    if options.probe && options.probe_gl {
        return Err("--probe 与 --probe-gl 不能同时使用".to_string());
    }
    if (options.probe || options.probe_gl) && (options.control_stdio || options.headless) {
        return Err("探针模式不能与 --control-stdio 或 --headless 同时使用".to_string());
    }
    if options.headless && !options.control_stdio {
        return Err("--headless 需要与 --control-stdio 一起使用".to_string());
    }
    if options.embed && (options.probe || options.probe_gl || options.headless) {
        return Err("--embed 不能与 --probe、--probe-gl 或 --headless 同时使用".to_string());
    }
    if options.embed {
        let url = options.ui_url.trim();
        if !url.starts_with("http://") && !url.starts_with("https://") {
            return Err("--ui-url 只支持 http:// 或 https:// 地址".to_string());
        }
    }
    if options.probe_size.0 < 64
        || options.probe_size.0 > 7680
        || options.probe_size.1 < 64
        || options.probe_size.1 > 4320
    {
        return Err("--probe-size 需在 64x64 到 7680x4320 之间".to_string());
    }
    if let Some(duration) = options.duration {
        if !duration.is_finite() || duration <= 0.0 {
            return Err("--duration 必须是正数（秒）".to_string());
        }
    }
    if options.print_config {
        return Ok(());
    }
    if options.urls.is_empty() && !options.control_stdio && !options.embed {
        return Err("缺少播放地址：请在选项后提供一个或多个 URL / 本地文件".to_string());
    }
    for url in &options.urls {
        validate_url(url)?;
    }
    Ok(())
}

fn take_value(
    args: &[String],
    index: &mut usize,
    inline: Option<String>,
    flag: &str,
) -> Result<String, String> {
    if let Some(value) = inline {
        if value.is_empty() {
            return Err(format!("{flag} 缺少参数"));
        }
        return Ok(value);
    }
    *index += 1;
    args.get(*index)
        .cloned()
        .ok_or_else(|| format!("{flag} 缺少参数"))
}

fn reject_inline(inline: Option<String>, flag: &str) -> Result<(), String> {
    if inline.is_some() {
        Err(format!("{flag} 不接受参数"))
    } else {
        Ok(())
    }
}

fn parse_size(value: &str) -> Result<(u32, u32), String> {
    let (width, height) = value
        .split_once('x')
        .or_else(|| value.split_once('X'))
        .ok_or_else(|| format!("无效尺寸：{value}（示例：640x360）"))?;
    let width = width
        .parse::<u32>()
        .map_err(|_| format!("无效宽度：{width}"))?;
    let height = height
        .parse::<u32>()
        .map_err(|_| format!("无效高度：{height}"))?;
    Ok((width, height))
}

pub fn parse_args(args: &[String]) -> Result<CliOptions, String> {
    let mut options = CliOptions::default();
    let mut index = 0usize;
    let mut positional_only = false;

    while index < args.len() {
        let arg = &args[index];
        if positional_only || arg == "-" || !arg.starts_with('-') {
            options.urls.push(arg.clone());
            index += 1;
            continue;
        }
        if arg == "--" {
            positional_only = true;
            index += 1;
            continue;
        }

        let (flag, inline) = if let Some(rest) = arg.strip_prefix("--") {
            if let Some((name, value)) = rest.split_once('=') {
                (format!("--{name}"), Some(value.to_string()))
            } else {
                (arg.clone(), None)
            }
        } else {
            (arg.clone(), None)
        };

        match flag.as_str() {
            "-h" | "--help" => {
                reject_inline(inline, &flag)?;
                options.help = true;
            }
            "-V" | "--version" => {
                reject_inline(inline, &flag)?;
                options.version = true;
            }
            "-v" | "--verbose" => {
                reject_inline(inline, &flag)?;
                options.verbose = true;
            }
            "-p" | "--profile" => {
                options.profile = take_value(args, &mut index, inline, &flag)?;
            }
            "--title" => {
                options.title = sanitize_one_line(
                    &take_value(args, &mut index, inline, &flag)?,
                    120,
                );
                if options.title.is_empty() {
                    options.title = "LiveHub 原生播放器".to_string();
                }
            }
            "--shader-dir" => {
                options
                    .shader_dirs
                    .push(PathBuf::from(take_value(args, &mut index, inline, &flag)?));
            }
            "--hwdec" => {
                options.hwdec = take_value(args, &mut index, inline, &flag)?;
            }
            "--user-agent" => {
                options.user_agent = sanitize_one_line(
                    &take_value(args, &mut index, inline, &flag)?,
                    500,
                );
                if options.user_agent.is_empty() {
                    options.user_agent = DEFAULT_USER_AGENT.to_string();
                }
            }
            "--header" => {
                options
                    .headers
                    .push(sanitize_one_line(&take_value(args, &mut index, inline, &flag)?, 500));
            }
            "--platform" => {
                options.platform = take_value(args, &mut index, inline, &flag)?
                    .trim()
                    .to_ascii_lowercase();
            }
            "--room-id" => {
                options.room_id = take_value(args, &mut index, inline, &flag)?;
            }
            "--cookie" => {
                options.cookie = take_value(args, &mut index, inline, &flag)?;
            }
            "--referer" => {
                options.referer = sanitize_one_line(
                    &take_value(args, &mut index, inline, &flag)?,
                    500,
                );
            }
            "--no-config" => {
                reject_inline(inline, &flag)?;
                options.use_config = false;
            }
            "--use-config" => {
                reject_inline(inline, &flag)?;
                options.use_config = true;
            }
            "--no-auto-downgrade" => {
                reject_inline(inline, &flag)?;
                options.auto_downgrade = false;
            }
            "--auto-downgrade" => {
                reject_inline(inline, &flag)?;
                options.auto_downgrade = true;
            }
            "--probe" => {
                reject_inline(inline, &flag)?;
                options.probe = true;
            }
            "--probe-gl" => {
                reject_inline(inline, &flag)?;
                options.probe_gl = true;
            }
            "--control-stdio" => {
                reject_inline(inline, &flag)?;
                options.control_stdio = true;
            }
            "--headless" => {
                reject_inline(inline, &flag)?;
                options.headless = true;
            }
            "--embed" => {
                reject_inline(inline, &flag)?;
                options.embed = true;
            }
            "--ui-url" => {
                let value = take_value(args, &mut index, inline, &flag)?;
                options.ui_url = sanitize_one_line(&value, 500);
                if options.ui_url.is_empty() {
                    return Err("--ui-url 不能为空".to_string());
                }
            }
            "--probe-size" => {
                let value = take_value(args, &mut index, inline, &flag)?;
                options.probe_size = parse_size(&value)?;
            }
            "--dump-ppm" => {
                options.dump_ppm = Some(PathBuf::from(take_value(
                    args,
                    &mut index,
                    inline,
                    &flag,
                )?));
            }
            "--duration" => {
                let value = take_value(args, &mut index, inline, &flag)?;
                let duration = value
                    .parse::<f64>()
                    .map_err(|_| format!("无效时长：{value}"))?;
                options.duration = Some(duration);
            }
            "--fullscreen" => {
                reject_inline(inline, &flag)?;
                options.fullscreen = true;
            }
            "--json" => {
                reject_inline(inline, &flag)?;
                options.json = true;
            }
            "--print-config" => {
                reject_inline(inline, &flag)?;
                options.print_config = true;
            }
            _ => return Err(format!("未知参数：{arg}")),
        }
        index += 1;
    }

    validate_options(&options)?;
    Ok(options)
}

pub fn help_text() -> &'static str {
    r#"LiveHub 原生播放器（libmpv render API 验证宿主）

用法：
  livehub-player [选项] <直播间 URL 或本地文件>...

模式：
  默认              创建 winit + OpenGL 窗口，由 libmpv render API 直接输出视频
  --probe           无窗口软件渲染一帧，验证 libmpv 初始化、解码和渲染链路
  --probe-gl        无窗口 EGL/OpenGL 渲染一帧，验证 libmpv GPU 渲染与 shader 链路（Linux）
      --control-stdio 从 stdin 读取 JSON Lines 控制命令，并向 stdout 输出结构化事件
      --headless      不创建窗口（需配合 --control-stdio，供 CI / 控制后端使用）
      --embed         使用 GTK + WebKit2GTK 单窗口内嵌壳（Linux，画面由 GLArea 输出）
      --ui-url <地址> 内嵌壳加载的 Web UI 地址（默认 127.0.0.1:8095 并携带核心端口）
  --print-config    只打印解析后的画质档位和 shader 配置，不启动播放器

画质与媒体：
  -p, --profile <档位>        low / balanced / quality / smooth / anime / ultra
      --shader-dir <目录>     追加 shader 搜索目录，可重复
      --hwdec <模式>          libmpv 硬解模式（默认 auto-safe；probe 强制 no）
      --[no-]auto-downgrade   丢帧时自动降低画质档位（默认开启）
      --[no-]config           是否读取用户 mpv 配置（默认不读取）
      --duration <秒>         窗口模式运行指定时间后自动退出
      --fullscreen            以全屏启动

平台请求头：
      --platform <平台>       bilibili / douyu / huya / douyin
      --room-id <房间号>      用于虎牙房间级 Referer
      --referer <地址>        显式覆盖 Referer
      --cookie <cookies>      请求 Cookie
      --user-agent <UA>       覆盖默认 User-Agent
      --header <Header: v>    追加自定义请求头，可重复

探针与调试：
      --probe-size <WxH>      探针渲染目标尺寸（默认 640x360）
      --dump-ppm <文件>       把探针渲染结果保存为 PPM
  -v, --verbose               输出更详细的 mpv 日志与状态
      --json                  探针/配置输出为 JSON

快捷键：
  Esc / Q      退出                 Space  暂停/继续
  M            静音切换             C      循环切换画质档位
  1..6         low..ultra           F      切换全屏
  ↑ / ↓        音量 +/- 5           H      打印快捷键

示例：
  livehub-player --profile quality --platform bilibili "https://..."
  livehub-player --profile ultra --shader-dir tools/shaders "https://..."
  livehub-player --probe /tmp/lh-smoke.mp4 --dump-ppm /tmp/lh-probe.ppm
  livehub-player --probe-gl -p quality --shader-dir tools/shaders /tmp/lh-smoke.mp4
  livehub-player --headless --control-stdio </tmp/commands.jsonl
"#
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(values: &[&str]) -> Result<CliOptions, String> {
        let owned: Vec<String> = values.iter().map(|value| value.to_string()).collect();
        parse_args(&owned)
    }

    #[test]
    fn parses_profile_url_and_inline_values() {
        let options = parse(&[
            "--profile=quality",
            "--platform",
            "bilibili",
            "--duration",
            "3.5",
            "https://example.com/live.flv",
        ])
        .expect("valid cli");
        assert_eq!(options.profile, "quality");
        assert_eq!(options.platform, "bilibili");
        assert_eq!(options.duration, Some(3.5));
        assert_eq!(options.urls, vec!["https://example.com/live.flv"]);
    }

    #[test]
    fn rejects_unknown_profile_and_bad_protocol() {
        assert!(parse(&["--profile", "cinema", "https://example.com/a.flv"]).is_err());
        assert!(parse(&["ftp://example.com/a.flv"]).is_err());
        assert!(parse(&["--probe-size", "1x1", "--probe", "a.mp4"]).is_err());
    }

    #[test]
    fn build_headers_matches_platform_rules() {
        let options = CliOptions {
            platform: "huya".to_string(),
            room_id: "518518".to_string(),
            cookie: "A=1\r\nB=2".to_string(),
            ..CliOptions::default()
        };
        assert_eq!(
            build_headers(&options),
            vec![
                "Referer: https://www.huya.com/518518",
                "Origin: https://www.huya.com",
                "Cookie: A=1B=2"
            ]
        );

        let bilibili = CliOptions {
            platform: "bilibili".to_string(),
            cookie: "SESSDATA=abc".to_string(),
            ..CliOptions::default()
        };
        assert_eq!(
            build_headers(&bilibili),
            vec![
                "Referer: https://live.bilibili.com/",
                "Cookie: SESSDATA=abc"
            ]
        );
    }

    #[test]
    fn print_config_does_not_require_url() {
        let options = parse(&["--print-config", "--profile", "ultra"]).expect("valid print config");
        assert!(options.print_config);
        assert_eq!(options.profile, "ultra");
    }

    #[test]
    fn parses_probe_gl_and_rejects_mixed_probe_modes() {
        let options = parse(&["--probe-gl", "smoke.mp4"]).expect("valid gl probe");
        assert!(options.probe_gl);
        assert!(!options.probe);
        assert!(parse(&["--probe", "--probe-gl", "smoke.mp4"]).is_err());
    }

    #[test]
    fn validates_control_stdio_and_headless_modes() {
        let options = parse(&["--control-stdio", "--headless"]).expect("valid headless control");
        assert!(options.control_stdio);
        assert!(options.headless);
        assert!(parse(&["--headless", "smoke.mp4"]).is_err());
        assert!(parse(&["--probe", "--control-stdio", "smoke.mp4"]).is_err());
    }

    #[test]
    fn parses_embed_shell_options_without_initial_url() {
        let options = parse(&[
            "--embed",
            "--ui-url",
            "http://127.0.0.1:8095/?embed=1",
            "--control-stdio",
        ])
        .expect("valid embed cli");
        assert!(options.embed);
        assert!(options.control_stdio);
        assert_eq!(options.ui_url, "http://127.0.0.1:8095/?embed=1");
        assert!(options.urls.is_empty());

        assert!(parse(&["--embed", "--probe"]).is_err());
        assert!(parse(&["--embed", "--headless", "--control-stdio"]).is_err());
        assert!(parse(&["--embed", "--ui-url", "file:///tmp/ui.html"]).is_err());
    }
}
