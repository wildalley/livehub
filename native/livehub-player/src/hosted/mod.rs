//! Windows / macOS 宿主内嵌层：在宿主窗口（Tauri）里、透明 WebView 之下放一个
//! 原生子视图（Win32 子窗口 / NSView），libmpv 通过 OpenGL render API 在独立渲染线程
//! 绘制到这个子视图上，位置与大小跟随页面上报的舞台矩形。
//!
//! 线程约定：`attach`、`set_stage`、`shutdown` 只在宿主 UI 主线程调用；GL 上下文在主线程
//! 创建后移交渲染线程，此后只在渲染线程上 current。

#[cfg(target_os = "macos")]
mod mac;
#[cfg(target_os = "windows")]
mod win;

#[cfg(target_os = "macos")]
use mac as platform;
#[cfg(target_os = "windows")]
use win as platform;

use std::collections::BTreeMap;
use std::ffi::{c_char, c_void, CStr};
use std::num::NonZeroU32;
use std::path::PathBuf;
use std::ptr;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use glutin::config::{Config, ConfigTemplateBuilder};
use glutin::context::{
    ContextApi, ContextAttributesBuilder, NotCurrentContext, NotCurrentGlContext,
};
use glutin::display::{Display, DisplayApiPreference, GetGlDisplay, GlDisplay};
use glutin::prelude::GlSurface;
use glutin::surface::{Surface, SurfaceAttributesBuilder, SwapInterval, WindowSurface};

use crate::cli::CliOptions;
use crate::mpv_ffi::{MpvCore, MpvGetProcAddress, MpvRenderContext, MPV_RENDER_UPDATE_FRAME};
use crate::player::{
    build_core, initial_play_request, spawn_player, CoreOutput, PlayerCommand, PlayerEvent,
    PlayerOptions, PlayerRequest, RenderTelemetry,
};
use crate::stage::StageRect;

/// 宿主窗口里承载网页的视图。
pub enum HostParent {
    /// Windows：WebView2 所在的顶层窗口 HWND。
    #[cfg(target_os = "windows")]
    Hwnd(isize),
    /// macOS：WKWebView（NSView 指针）；视频视图作为它的兄弟视图垫在其下。
    #[cfg(target_os = "macos")]
    WebView(*mut c_void),
}

/// 宿主接入时提供的回调；渲染线程上调用，因此都要求 Send。
#[derive(Default)]
pub struct HostedHooks {
    pub events: Option<mpsc::Sender<PlayerEvent>>,
    pub on_player: Option<Box<dyn FnOnce(mpsc::Sender<PlayerRequest>) + Send>>,
    pub on_fatal: Option<Box<dyn Fn(String) + Send>>,
}

enum RenderMsg {
    Frame,
    Resize(u32, u32),
    Visible(bool),
    DisplayHz(f64),
    Shutdown,
}

/// 已接入宿主窗口的原生播放层。
pub struct HostedPlayer {
    view: platform::VideoView,
    tx: Sender<RenderMsg>,
    done: Option<Receiver<()>>,
    last_rect: Option<StageRect>,
    last_px: (u32, u32),
    last_hz: Option<f64>,
    verbose: bool,
}

struct GlParts {
    display: Display,
    context: NotCurrentContext,
    surface: Surface<WindowSurface>,
}

// glutin 的 Display / NotCurrentContext / Surface 都可以移交到其他线程，
// 但这里把它们打包传递，显式声明一次。
unsafe impl Send for GlParts {}

fn create_gl(view: &platform::VideoView) -> Result<GlParts, String> {
    let (raw_display, raw_window) = view.raw_handles();
    #[cfg(target_os = "windows")]
    let preference = DisplayApiPreference::Wgl(Some(raw_window));
    #[cfg(target_os = "macos")]
    let preference = DisplayApiPreference::Cgl;

    let display = unsafe { Display::new(raw_display, preference) }
        .map_err(|err| format!("创建 OpenGL 显示失败：{err}"))?;
    let template = ConfigTemplateBuilder::new()
        .with_depth_size(0)
        .with_stencil_size(0)
        .compatible_with_native_window(raw_window)
        .build();
    let config: Config = unsafe { display.find_configs(template) }
        .map_err(|err| format!("查询 OpenGL 帧缓冲配置失败：{err}"))?
        .next()
        .ok_or_else(|| "没有可用的 OpenGL 帧缓冲配置（请检查显卡驱动）".to_string())?;

    let attributes = ContextAttributesBuilder::new()
        .with_context_api(ContextApi::OpenGl(None))
        .build(Some(raw_window));
    let context = unsafe { display.create_context(&config, &attributes) }.or_else(|first| {
        let fallback = ContextAttributesBuilder::new()
            .with_context_api(ContextApi::Gles(None))
            .build(Some(raw_window));
        unsafe { config.display().create_context(&config, &fallback) }.map_err(|second| {
            format!("创建 OpenGL 上下文失败：{first}；GLES 回退也失败：{second}")
        })
    })?;

    let one = NonZeroU32::new(16).expect("nonzero");
    let surface_attributes =
        SurfaceAttributesBuilder::<WindowSurface>::new().build(raw_window, one, one);
    let surface = unsafe { display.create_window_surface(&config, &surface_attributes) }
        .map_err(|err| format!("创建 OpenGL surface 失败：{err}"))?;
    Ok(GlParts {
        display,
        context,
        surface,
    })
}

unsafe extern "C" fn gl_get_proc_address(ctx: *mut c_void, name: *const c_char) -> *mut c_void {
    if ctx.is_null() || name.is_null() {
        return ptr::null_mut();
    }
    let display = &*(ctx as *const Display);
    display.get_proc_address(CStr::from_ptr(name)) as *mut c_void
}

unsafe extern "C" fn mpv_update_callback(ctx: *mut c_void) {
    if ctx.is_null() {
        return;
    }
    let sender = &*(ctx as *const Mutex<Sender<RenderMsg>>);
    if let Ok(sender) = sender.lock() {
        let _ = sender.send(RenderMsg::Frame);
    }
}

struct RenderSetup {
    gl: GlParts,
    core: MpvCore,
    options: CliOptions,
    shader_map: BTreeMap<String, PathBuf>,
    hooks: HostedHooks,
    tx: Sender<RenderMsg>,
    rx: Receiver<RenderMsg>,
    done: Sender<()>,
    initial_hz: Option<f64>,
}

fn render_thread(setup: RenderSetup) {
    let RenderSetup {
        gl,
        core,
        options,
        shader_map,
        hooks,
        tx,
        rx,
        done,
        initial_hz,
    } = setup;
    let verbose = options.verbose;
    let fatal = |hooks: &HostedHooks, err: String| {
        eprintln!("[livehub-native] 内嵌渲染初始化失败：{err}");
        if let Some(on_fatal) = hooks.on_fatal.as_ref() {
            on_fatal(err);
        }
    };

    let GlParts {
        display,
        context,
        surface,
    } = gl;
    let context = match context.make_current(&surface) {
        Ok(context) => context,
        Err(err) => {
            fatal(&hooks, format!("激活 OpenGL 上下文失败：{err}"));
            let _ = done.send(());
            return;
        }
    };
    let vsync = SwapInterval::Wait(NonZeroU32::new(1).expect("nonzero"));
    if let Err(err) = surface.set_swap_interval(&context, vsync) {
        if verbose {
            eprintln!("[livehub-native] 设置垂直同步失败：{err}");
        }
    }

    let display = Box::new(display);
    let display_ptr = display.as_ref() as *const Display as *mut c_void;
    let get_proc: MpvGetProcAddress = gl_get_proc_address;
    let render_ctx = match MpvRenderContext::create_opengl(&core, display_ptr, get_proc, None, None)
    {
        Ok(render_ctx) => render_ctx,
        Err(err) => {
            fatal(&hooks, format!("创建 libmpv OpenGL 渲染上下文失败：{err}"));
            let _ = done.send(());
            return;
        }
    };
    let updater = Box::new(Mutex::new(tx));
    let updater_ptr = updater.as_ref() as *const Mutex<Sender<RenderMsg>> as *mut c_void;
    render_ctx.set_update_callback(Some(mpv_update_callback), updater_ptr);

    let telemetry = Arc::new(RenderTelemetry::new());
    if let Some(hz) = initial_hz {
        telemetry.set_display_hz(hz);
    }
    let HostedHooks {
        events,
        on_player,
        on_fatal: _,
    } = hooks;
    let mut player = spawn_player(
        core,
        PlayerOptions {
            profile: options.profile.clone(),
            shader_map,
            auto_downgrade: options.auto_downgrade,
            verbose,
            user_agent: options.user_agent.clone(),
            events,
            telemetry: Some(telemetry.clone()),
        },
    );
    if let Some(hz) = initial_hz {
        player.send(PlayerCommand::SetDisplayFps(hz));
    }
    if let Some(on_player) = on_player {
        on_player(player.sender());
    }
    if !options.urls.is_empty() {
        player.send(PlayerCommand::Play(initial_play_request(&options)));
    }

    let mut size = (16u32, 16u32);
    let mut visible = false;
    let mut dirty = true;
    let mut error_logged = false;
    'outer: while let Ok(first) = rx.recv() {
        let mut resized = None;
        for msg in std::iter::once(first).chain(rx.try_iter()) {
            match msg {
                RenderMsg::Frame => {}
                RenderMsg::Resize(w, h) => resized = Some((w.max(1), h.max(1))),
                RenderMsg::Visible(next) => {
                    visible = next;
                    dirty = true;
                }
                RenderMsg::DisplayHz(hz) => {
                    telemetry.set_display_hz(hz);
                    player.send(PlayerCommand::SetDisplayFps(hz));
                }
                RenderMsg::Shutdown => break 'outer,
            }
        }
        if let Some((w, h)) = resized {
            if (w, h) != size {
                if let (Some(nw), Some(nh)) = (NonZeroU32::new(w), NonZeroU32::new(h)) {
                    surface.resize(&context, nw, nh);
                }
                size = (w, h);
                dirty = true;
            }
        }
        // advanced control 下每次回调都要 update 确认，隐藏时也一样
        let flags = render_ctx.update();
        if !visible {
            continue;
        }
        if flags & MPV_RENDER_UPDATE_FRAME == 0 && !dirty {
            continue;
        }
        match render_ctx.render_opengl(size.0, size.1) {
            Ok(()) => {
                if let Err(err) = surface.swap_buffers(&context) {
                    if verbose {
                        eprintln!("[livehub-native] 交换帧缓冲失败：{err}");
                    }
                }
                render_ctx.report_swap();
                telemetry.record_frame(size.0, size.1);
                dirty = false;
                error_logged = false;
            }
            Err(err) => {
                if verbose && !error_logged {
                    eprintln!("[livehub-native] 尚无可渲染帧：{err}");
                    error_logged = true;
                }
            }
        }
    }

    // 释放顺序：先断开回调并销毁渲染上下文（需要 GL current），再停播放器线程（释放 mpv core）
    render_ctx.set_update_callback(None, ptr::null_mut());
    drop(render_ctx);
    player.shutdown();
    drop(updater);
    drop(surface);
    drop(context);
    drop(display);
    let _ = done.send(());
}

impl HostedPlayer {
    /// 页面上报新的舞台矩形（CSS 像素）。只在宿主主线程调用。
    pub fn set_stage(&mut self, rect: StageRect) {
        let px = self.view.place(rect);
        if self.verbose && self.last_rect != Some(rect) {
            eprintln!(
                "[livehub-native] 舞台区域：x={} y={} {}x{} visible={} → {}x{} 像素",
                rect.x, rect.y, rect.width, rect.height, rect.visible, px.0, px.1
            );
        }
        if px != self.last_px {
            self.last_px = px;
            let _ = self.tx.send(RenderMsg::Resize(px.0, px.1));
        }
        if self.last_rect.map(|prev| prev.visible) != Some(rect.visible) {
            let _ = self.tx.send(RenderMsg::Visible(rect.visible));
        }
        self.last_rect = Some(rect);
        // 窗口可能被拖到另一块屏幕上
        if let Some(hz) = self.view.display_hz() {
            if self.last_hz.map(|prev| (prev - hz).abs() >= 0.5).unwrap_or(true) {
                self.last_hz = Some(hz);
                let _ = self.tx.send(RenderMsg::DisplayHz(hz));
            }
        }
    }

    /// 停止渲染线程与播放器并移除子视图。只在宿主主线程调用，可重复调用。
    pub fn shutdown(&mut self) {
        let Some(done) = self.done.take() else {
            return;
        };
        let _ = self.tx.send(RenderMsg::Shutdown);
        // macOS 上渲染线程可能正同步等待主线程（NSOpenGLContext update），不能无限等
        if done.recv_timeout(Duration::from_millis(1500)).is_err() {
            eprintln!("[livehub-native] 渲染线程未及时退出，跳过等待");
        }
        self.view.destroy();
    }
}

impl Drop for HostedPlayer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// 在宿主主线程调用：创建视频子视图、GL 上下文与 libmpv 核心，并启动渲染线程。
pub fn attach(
    parent: HostParent,
    options: &CliOptions,
    shader_map: &BTreeMap<String, PathBuf>,
    hooks: HostedHooks,
) -> Result<HostedPlayer, String> {
    // libmpv 要求 C 数字格式；macOS 上宿主或系统库可能改过 locale
    #[cfg(target_os = "macos")]
    unsafe {
        extern "C" {
            fn setlocale(category: std::ffi::c_int, locale: *const c_char) -> *mut c_char;
        }
        const LC_NUMERIC: std::ffi::c_int = 4;
        setlocale(LC_NUMERIC, c"C".as_ptr());
    }
    let mut view = platform::VideoView::create(&parent)?;
    let gl = match create_gl(&view) {
        Ok(gl) => gl,
        Err(err) => {
            view.destroy();
            return Err(err);
        }
    };
    let core = match build_core(options, CoreOutput::Window) {
        Ok(core) => core,
        Err(err) => {
            view.destroy();
            return Err(err);
        }
    };
    let initial_hz = view.display_hz();
    let (tx, rx) = mpsc::channel();
    let (done_tx, done_rx) = mpsc::channel();
    let setup = RenderSetup {
        gl,
        core,
        options: options.clone(),
        shader_map: shader_map.clone(),
        hooks,
        tx: tx.clone(),
        rx,
        done: done_tx,
        initial_hz,
    };
    let spawned = std::thread::Builder::new()
        .name("livehub-render".into())
        .spawn(move || render_thread(setup));
    if let Err(err) = spawned {
        view.destroy();
        return Err(format!("无法启动渲染线程：{err}"));
    }
    Ok(HostedPlayer {
        view,
        tx,
        done: Some(done_rx),
        last_rect: None,
        last_px: (16, 16),
        last_hz: initial_hz,
        verbose: options.verbose,
    })
}
