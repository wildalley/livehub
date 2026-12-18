//! 桌面 Linux：把 Tauri 窗口里的 WebKit 视图移入 GtkOverlay，GLArea 垫在其下。

use std::sync::{mpsc, Arc};

use gtk::prelude::*;
use livehub_player::cli::CliOptions;
use livehub_player::embed::{self, EmbedHooks, EmbeddedPlayer};
use livehub_player::profile::{default_shader_dirs, scan_shader_dirs};

use super::NativeSession;

thread_local! {
    /// 内嵌层只在 GTK 主线程上存取。
    static EMBEDDED: std::cell::RefCell<Option<EmbeddedPlayer>> = const { std::cell::RefCell::new(None) };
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

