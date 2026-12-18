//! Windows / macOS：在 Tauri 主窗口的透明 WebView 之下垫 libmpv 子视图。
//! 页面经本地 HTTP `/embed` 上报舞台矩形，这里转到 UI 主线程摆放子视图。

use std::cell::{Cell, RefCell};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc};

use livehub_player::cli::CliOptions;
use livehub_player::hosted::{self, HostParent, HostedHooks, HostedPlayer};
use livehub_player::profile::{default_shader_dirs, scan_shader_dirs};
use livehub_player::stage::{stage_rect_from_value, StageRect};
use serde_json::Value;
use tauri::window::Color;
use tauri::{AppHandle, Manager, WebviewWindow};

use super::{EmbedHandler, NativeSession};

thread_local! {
    /// 内嵌层只在 UI 主线程上存取。
    static HOSTED: RefCell<Option<HostedPlayer>> = const { RefCell::new(None) };
    /// 内嵌层就绪前页面已上报的舞台位置。
    static PENDING: Cell<Option<StageRect>> = const { Cell::new(None) };
}

/// 默认窗口底色，与 css/app.css 中暗色 --bg 一致。
pub const DEFAULT_BG: (u8, u8, u8) = (13, 14, 17);

/// 窗口底色：Windows 的窗口层忽略 alpha，WebView 层 alpha 为 0 时透明；
/// macOS 只作用于窗口层（WKWebView 已关闭背景绘制），用不透明底色免得透出桌面。
pub fn window_color((r, g, b): (u8, u8, u8)) -> Color {
    if cfg!(target_os = "windows") {
        Color(r, g, b, 0)
    } else {
        Color(r, g, b, 255)
    }
}

/// 窗口建好后调用：在 UI 主线程上创建子视图与渲染线程。失败时记为致命错误，页面改用网页播放。
pub fn attach(window: &WebviewWindow, session: Arc<NativeSession>, verbose: bool) -> tauri::Result<()> {
    // Windows 预先取 HWND；macOS 在 with_webview 回调里取 WKWebView
    #[cfg(target_os = "windows")]
    let hwnd = match window.hwnd() {
        Ok(hwnd) => hwnd.0 as isize,
        Err(err) => {
            let err = format!("获取窗口句柄失败：{err}");
            eprintln!("[livehub] 原生播放内嵌失败，改用网页播放：{err}");
            session.set_fatal(err);
            return Ok(());
        }
    };
    window.with_webview(move |platform| {
        #[cfg(target_os = "windows")]
        let parent = {
            let _ = platform;
            HostParent::Hwnd(hwnd)
        };
        #[cfg(target_os = "macos")]
        let parent = HostParent::WebView(platform.inner());

        let options = CliOptions {
            verbose,
            ..CliOptions::default()
        };
        let shader_map = scan_shader_dirs(&default_shader_dirs(&[]));
        let (events_tx, events_rx) = mpsc::channel();
        session.spawn_event_pump(events_rx);
        let for_player = session.clone();
        let for_fatal = session.clone();
        let hooks = HostedHooks {
            events: Some(events_tx),
            on_player: Some(Box::new(move |sender| for_player.attach_player(sender))),
            on_fatal: Some(Box::new(move |err| for_fatal.set_fatal(err))),
        };
        match hosted::attach(parent, &options, &shader_map, hooks) {
            Ok(mut player) => {
                if let Some(rect) = PENDING.with(Cell::take) {
                    player.set_stage(rect);
                }
                HOSTED.with(|slot| *slot.borrow_mut() = Some(player));
            }
            Err(err) => {
                eprintln!("[livehub] 原生播放内嵌失败，改用网页播放：{err}");
                session.set_fatal(err);
            }
        }
    })
}

fn apply_stage(rect: StageRect) {
    HOSTED.with(|slot| match slot.borrow_mut().as_mut() {
        Some(player) => player.set_stage(rect),
        None => PENDING.with(|pending| pending.set(Some(rect))),
    });
}

/// 退出前在主线程停止渲染线程与播放器。
pub fn shutdown() {
    let player = HOSTED.with(|slot| slot.borrow_mut().take());
    if let Some(mut player) = player {
        player.shutdown();
    }
}

fn parse_hex_rgb(value: &str) -> Option<(u8, u8, u8)> {
    let hex = value.trim().strip_prefix('#')?;
    let expanded: String = match hex.len() {
        3 => hex.chars().flat_map(|c| [c, c]).collect(),
        6 => hex.to_string(),
        _ => return None,
    };
    let channel = |i: usize| u8::from_str_radix(expanded.get(i..i + 2)?, 16).ok();
    Some((channel(0)?, channel(2)?, channel(4)?))
}

/// `/embed` 的处理器：消息带单调递增的 seq，乱序到达的旧位置直接丢弃。
pub fn embed_handler(app: AppHandle) -> EmbedHandler {
    let last_seq = Arc::new(AtomicU64::new(0));
    Arc::new(move |message: Value| {
        if let Some(seq) = message.get("seq").and_then(Value::as_u64) {
            if last_seq.fetch_max(seq, Ordering::SeqCst) >= seq {
                return;
            }
        }
        match message.get("type").and_then(Value::as_str) {
            Some("stage-rect") => {
                if let Some(rect) = stage_rect_from_value(&message) {
                    let _ = app.run_on_main_thread(move || apply_stage(rect));
                }
            }
            Some("fullscreen") => {
                if let (Some(window), Some(active)) = (
                    app.get_webview_window("main"),
                    message.get("active").and_then(Value::as_bool),
                ) {
                    let _ = window.set_fullscreen(active);
                }
            }
            Some("theme") => {
                let dark = message.get("dark").and_then(Value::as_bool).unwrap_or(true);
                let bg = message
                    .get("bg")
                    .and_then(Value::as_str)
                    .and_then(parse_hex_rgb)
                    .unwrap_or(if dark { DEFAULT_BG } else { (243, 244, 246) });
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.set_background_color(Some(window_color(bg)));
                }
            }
            _ => {}
        }
    })
}

#[cfg(test)]
mod tests {
    use super::parse_hex_rgb;

    #[test]
    fn parses_theme_colors() {
        assert_eq!(parse_hex_rgb("#0d0e11"), Some((13, 14, 17)));
        assert_eq!(parse_hex_rgb("#fff"), Some((255, 255, 255)));
        assert_eq!(parse_hex_rgb("rgb(1,2,3)"), None);
    }
}
