#![recursion_limit = "256"]
//! LiveHub Tauri 2 外壳。
//!
//! 单进程：本地服务（Web UI + 代理）与 libmpv 原生播放都在这里运行，
//! 不再需要 Node 运行时。桌面端把 libmpv 画面垫在透明 WebView 之下实现单窗口原生播放：
//! Linux 用 GtkGLArea，Windows / macOS 用原生子视图；Android 使用 Media3 / 网页播放。

#[cfg(desktop)]
mod douyin;
mod server;
#[cfg(desktop)]
mod shaders;
mod sync;
mod update;
#[cfg(desktop)]
mod native;
#[cfg(desktop)]
mod window;

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

/// 与 Node 版保持一致的首选端口；被占用时自动换成空闲端口。
const WEB_PORT: u16 = 8095;
#[cfg(desktop)]
const NATIVE_PORT: u16 = 8788;

/// 启动参数里的页面深链，例如 `livehub '#/watch?platform=huya&room=333003'`。
fn start_hash() -> String {
    std::env::args()
        .skip(1)
        .find(|arg| arg.starts_with("#/"))
        .filter(|arg| !arg.chars().any(char::is_whitespace))
        .unwrap_or_default()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let verbose = std::env::var_os("LIVEHUB_VERBOSE").is_some();
    let hash = start_hash();

    let builder = tauri::Builder::default();
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    // 抖音桥（实验）：依赖多窗口，仅桌面端
    #[cfg(desktop)]
    let douyin_bridge = douyin::DouyinBridge::new();
    #[cfg(desktop)]
    let builder = builder
        .manage(douyin_bridge.clone())
        .invoke_handler(tauri::generate_handler![douyin::douyin_reply]);

    let app = builder
        .setup(move |app| {
            let web = tauri::async_runtime::block_on(server::bind(WEB_PORT))?;
            let web_port = web.local_addr()?.port();
            // 多设备收藏同步：状态存应用数据目录；本地接口挂在回环服务上，局域网端口按需监听
            let sync_hub = sync::SyncHub::load(app.path().app_data_dir().ok(), sync::LAN_PORT);
            let router = server::router()
                .merge(sync::local_router(sync_hub.clone()))
                .merge(update::router(update::Updates::new(app.handle().clone())));
            tauri::async_runtime::spawn(async move { sync_hub.start_if_needed().await });
            #[cfg(desktop)]
            let router = {
                douyin_bridge.set_app(app.handle().clone());
                router
                    .merge(douyin::router(douyin_bridge.clone()))
                    .merge(window::router(window::MiniWindow::new(app.handle().clone())))
            };
            tauri::async_runtime::spawn(server::serve(web, router));
            #[allow(unused_mut)]
            // 没有内嵌原生引擎的平台（Android）：告知页面只用网页播放（native=0）
            let mut ui_url = format!("http://127.0.0.1:{web_port}/?native=0");
            // 桌面外壳：页面据此提供小窗（缩小主窗口并置顶）
            if cfg!(desktop) {
                ui_url.push_str("&app=desktop");
            }
            // 电视版（--features tv）固定使用 10-foot 遥控器布局
            if cfg!(feature = "tv") {
                ui_url.push_str("&mode=tv");
            }

            #[cfg(desktop)]
            let session = {
                // 设置页下载的超分 / 动画着色器放在应用数据目录，优先于其他目录
                let shader_dir = app.path().app_data_dir().ok().map(|dir| dir.join("shaders"));
                let session = native::create_session(shader_dir.as_slice());
                let listener = tauri::async_runtime::block_on(server::bind(NATIVE_PORT))?;
                let core_port = listener.local_addr()?.port();
                // Linux 经 WebKit 消息通道上报舞台；Windows / macOS 经 HTTP /embed（bridge=http）
                #[cfg(target_os = "linux")]
                let (embed, bridge) = (None, "");
                #[cfg(not(target_os = "linux"))]
                let (embed, bridge) = (Some(native::embed_handler(app.handle().clone())), "&bridge=http");
                let mut router = native::router(session.clone(), embed);
                if let Some(dir) = shader_dir {
                    router = router.merge(shaders::router(shaders::ShaderStore::new(dir, session.clone())));
                }
                tauri::async_runtime::spawn(async move {
                    if let Err(err) = axum::serve(listener, router).await {
                        eprintln!("[livehub] 原生播放接口异常退出：{err}");
                    }
                });
                ui_url = format!(
                    "http://127.0.0.1:{web_port}/?embed=1{bridge}&app=desktop&core=http://127.0.0.1:{core_port}{}",
                    if cfg!(feature = "tv") { "&mode=tv" } else { "" }
                );
                *session.ui_url.lock().unwrap() = ui_url.clone();
                session
            };

            let page_url = format!("{ui_url}{hash}");
            // Linux 先开空白页：内嵌播放层需在加载页面前接管 WebView；其他平台直接打开界面
            let start_url = if cfg!(all(target_os = "linux", desktop)) {
                "about:blank".to_string()
            } else {
                page_url.clone()
            };
            let builder = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External(start_url.parse().expect("start url")),
            );
            #[cfg(desktop)]
            let builder = builder
                .title("LiveHub")
                .inner_size(1280.0, 800.0)
                .min_inner_size(window::NORMAL_MIN.0, window::NORMAL_MIN.1);
            // 透明窗口需在 realize 前设置 RGBA visual，原生画面才能从 WebView 的透明舞台透出
            #[cfg(target_os = "linux")]
            let builder = builder.transparent(true);
            // Windows：窗口层不透明，只让 WebView2 背景透明，子窗口从页面挖出的舞台处露出
            #[cfg(target_os = "windows")]
            let builder = builder.background_color(native::window_color(native::DEFAULT_BG));
            // macOS：关闭 WKWebView 背景绘制（私有 API，需 macos-private-api）
            #[cfg(target_os = "macos")]
            let builder = builder.transparent(true);
            let window = builder.build()?;

            #[cfg(all(target_os = "linux", desktop))]
            {
                let url = page_url.clone();
                window.with_webview(move |platform| {
                    use webkit2gtk::WebViewExt;
                    let webview = platform.inner();
                    if let Err(err) = native::embed_into_window(&webview, session.clone(), verbose) {
                        eprintln!("[livehub] 原生播放内嵌失败，改用网页播放：{err}");
                        session.set_fatal(err);
                    }
                    webview.load_uri(&url);
                })?;
            }
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            {
                native::attach_hosted(&window, session.clone(), verbose)?;
                #[cfg(target_os = "macos")]
                let _ = window.set_background_color(Some(native::window_color(native::DEFAULT_BG)));
            }
            #[cfg(not(desktop))]
            let _ = (verbose, window);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("LiveHub 启动失败");

    app.run(|_handle, event| {
        if let tauri::RunEvent::Exit = event {
            #[cfg(target_os = "linux")]
            native::shutdown_embedded();
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            native::shutdown_hosted();
        }
    });
}
