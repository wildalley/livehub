use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::ffi::{c_char, c_void, CStr};
use std::path::PathBuf;
use std::ptr;
use std::rc::Rc;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use gdk::prelude::*;
use glib::translate::ToGlibPtr;
use gtk::prelude::*;
use webkit2gtk::{SettingsExt, UserContentManagerExt, WebViewExt};

use crate::cli::CliOptions;
use crate::control;
use crate::mpv_ffi::{
    MpvCore, MpvGetProcAddress, MpvRenderContext, MPV_RENDER_UPDATE_FRAME,
};
use crate::player::{
    build_core, initial_play_request, spawn_player, CoreOutput, PlayerCommand, PlayerHandle,
    PlayerOptions, RenderTelemetry,
};

const GL_COLOR_BUFFER_BIT: u32 = 0x0000_4000;
const GL_FRAMEBUFFER_BINDING: u32 = 0x0000_8CA6;

type GlGetProc = unsafe extern "C" fn(*const c_char) -> *mut c_void;
type AnyGlProc = unsafe extern "C" fn();
type GlClearColor = unsafe extern "C" fn(f32, f32, f32, f32);
type GlClear = unsafe extern "C" fn(u32);
type GlGetIntegerv = unsafe extern "C" fn(u32, *mut i32);

#[link(name = "gdk-3")]
extern "C" {
    fn gdk_x11_display_get_xdisplay(display: *mut gdk::ffi::GdkDisplay) -> *mut c_void;
    fn gdk_wayland_display_get_wl_display(display: *mut gdk::ffi::GdkDisplay) -> *mut c_void;
}

struct GlProcLoader {
    libs: Vec<libloading::Library>,
    primary: Option<GlGetProc>,
    secondary: Option<GlGetProc>,
    clear_color: Option<GlClearColor>,
    clear: Option<GlClear>,
    get_integer: Option<GlGetIntegerv>,
}

impl GlProcLoader {
    fn load(prefer_egl: bool, prefer_gles: bool) -> Result<Self, String> {
        let gl = unsafe { libloading::Library::new("libGL.so.1") }.ok();
        let open_gl = unsafe { libloading::Library::new("libOpenGL.so.0") }.ok();
        let egl = unsafe { libloading::Library::new("libEGL.so.1") }.ok();
        let gles = unsafe { libloading::Library::new("libGLESv2.so.2") }.ok();
        let glx = gl.as_ref().and_then(|lib| unsafe {
            lib.get::<GlGetProc>(b"glXGetProcAddressARB\0")
                .or_else(|_| lib.get::<GlGetProc>(b"glXGetProcAddress\0"))
                .ok()
                .map(|symbol| *symbol)
        });
        let egl_get = egl.as_ref().and_then(|lib| unsafe {
            lib.get::<GlGetProc>(b"eglGetProcAddress\0")
                .ok()
                .map(|symbol| *symbol)
        });
        let (primary, secondary) = if prefer_egl {
            (egl_get, glx)
        } else {
            (glx, egl_get)
        };

        let mut libs = Vec::new();
        if prefer_gles {
            if let Some(lib) = gles {
                libs.push(lib);
            }
            if let Some(lib) = egl {
                libs.push(lib);
            }
            if let Some(lib) = open_gl {
                libs.push(lib);
            }
            if let Some(lib) = gl {
                libs.push(lib);
            }
        } else {
            if let Some(lib) = gl {
                libs.push(lib);
            }
            if let Some(lib) = open_gl {
                libs.push(lib);
            }
            if let Some(lib) = egl {
                libs.push(lib);
            }
            if let Some(lib) = gles {
                libs.push(lib);
            }
        }
        if libs.is_empty() {
            return Err("无法加载 OpenGL/EGL 运行库（请检查显卡驱动）".to_string());
        }

        let mut loader = Self {
            libs,
            primary,
            secondary,
            clear_color: None,
            clear: None,
            get_integer: None,
        };
        loader.clear_color = loader
            .resolve(c"glClearColor")
            .map(|ptr| unsafe { std::mem::transmute::<*mut c_void, GlClearColor>(ptr) });
        loader.clear = loader
            .resolve(c"glClear")
            .map(|ptr| unsafe { std::mem::transmute::<*mut c_void, GlClear>(ptr) });
        loader.get_integer = loader
            .resolve(c"glGetIntegerv")
            .map(|ptr| unsafe { std::mem::transmute::<*mut c_void, GlGetIntegerv>(ptr) });
        if loader.get_integer.is_none() {
            return Err("无法解析 OpenGL 函数 glGetIntegerv（请检查显卡驱动）".to_string());
        }
        Ok(loader)
    }

    fn resolve(&self, name: &CStr) -> Option<*mut c_void> {
        if let Some(getter) = self.primary {
            let ptr = unsafe { getter(name.as_ptr()) };
            if !ptr.is_null() {
                return Some(ptr);
            }
        }
        let bytes = name.to_bytes_with_nul();
        for lib in &self.libs {
            let Ok(symbol) = (unsafe { lib.get::<AnyGlProc>(bytes) }) else {
                continue;
            };
            let ptr = (*symbol) as *const () as *mut c_void;
            if !ptr.is_null() {
                return Some(ptr);
            }
        }
        if let Some(getter) = self.secondary {
            let ptr = unsafe { getter(name.as_ptr()) };
            if !ptr.is_null() {
                return Some(ptr);
            }
        }
        None
    }

    fn clear_frame(&self) {
        if let (Some(clear_color), Some(clear)) = (self.clear_color, self.clear) {
            unsafe {
                clear_color(0.0, 0.0, 0.0, 1.0);
                clear(GL_COLOR_BUFFER_BIT);
            }
        }
    }

    fn framebuffer_binding(&self) -> Option<i32> {
        let get_integer = self.get_integer?;
        let mut fbo = 0;
        unsafe {
            get_integer(GL_FRAMEBUFFER_BINDING, &mut fbo);
        }
        (fbo >= 0).then_some(fbo)
    }
}

unsafe extern "C" fn gl_get_proc_address(ctx: *mut c_void, name: *const c_char) -> *mut c_void {
    if ctx.is_null() || name.is_null() {
        return ptr::null_mut();
    }
    let loader = &*(ctx as *const GlProcLoader);
    loader.resolve(CStr::from_ptr(name)).unwrap_or(ptr::null_mut())
}

unsafe extern "C" fn mpv_update_callback(ctx: *mut c_void) {
    if ctx.is_null() {
        return;
    }
    let sender = &*(ctx as *const Mutex<SyncSender<()>>);
    if let Ok(sender) = sender.lock() {
        let _ = sender.try_send(());
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct StageRect {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    visible: bool,
}

impl Default for StageRect {
    fn default() -> Self {
        Self {
            x: 0,
            y: 0,
            width: 1,
            height: 1,
            visible: false,
        }
    }
}

fn parse_stage_rect(text: &str) -> Option<StageRect> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    if value.get("type").and_then(|v| v.as_str()) != Some("stage-rect") {
        return None;
    }
    let x = value.get("x")?.as_f64()?;
    let y = value.get("y")?.as_f64()?;
    let width = value.get("width")?.as_f64()?;
    let height = value.get("height")?.as_f64()?;
    if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
        return None;
    }
    let visible = value
        .get("visible")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    Some(StageRect {
        x: x.round().clamp(-32768.0, 32768.0) as i32,
        y: y.round().clamp(-32768.0, 32768.0) as i32,
        width: width.round().clamp(1.0, 16384.0) as i32,
        height: height.round().clamp(1.0, 16384.0) as i32,
        visible,
    })
}

fn apply_stage_rect(
    overlay: &gtk::Overlay,
    gl_area: &gtk::GLArea,
    stage_rect: &Rc<Cell<StageRect>>,
    rect: StageRect,
) {
    stage_rect.set(rect);
    gl_area.set_visible(rect.visible);
    overlay.queue_resize();
    gl_area.queue_resize();
    gl_area.queue_render();
}

fn display_handles(display: Option<&gdk::Display>) -> (Option<*mut c_void>, Option<*mut c_void>) {
    let Some(display) = display else {
        return (None, None);
    };
    unsafe {
        let raw = display.to_glib_none().0;
        match display.backend() {
            gdk::Backend::X11 => (Some(gdk_x11_display_get_xdisplay(raw)), None),
            gdk::Backend::Wayland => (None, Some(gdk_wayland_display_get_wl_display(raw))),
            _ => (None, None),
        }
    }
}

struct RenderState {
    gl_loader: Option<Box<GlProcLoader>>,
    updater: Option<Box<Mutex<SyncSender<()>>>>,
    render_ctx: Option<MpvRenderContext>,
    player: Option<PlayerHandle>,
    telemetry: Arc<RenderTelemetry>,
    last_display_hz: Option<f64>,
    last_size: Option<(u32, u32)>,
    last_fbo: Option<i32>,
    render_error_logged: bool,
}

fn detect_monitor_hz(area: &gtk::GLArea) -> Option<f64> {
    let display = gdk::Display::default()?;
    let monitor = area
        .window()
        .and_then(|win| display.monitor_at_window(&win))
        .or_else(|| display.primary_monitor())
        .or_else(|| display.monitor(0))?;
    let mhz = monitor.refresh_rate();
    if mhz >= 20_000 {
        Some((mhz as f64) / 1000.0)
    } else {
        None
    }
}

impl RenderState {
    fn shutdown(&mut self, gl_area: &gtk::GLArea) {
        if let Some(render_ctx) = self.render_ctx.as_ref() {
            render_ctx.set_update_callback(None, ptr::null_mut());
        }
        gl_area.make_current();
        self.render_ctx.take();
        if let Some(mut player) = self.player.take() {
            player.shutdown();
        }
        self.updater.take();
        self.gl_loader.take();
    }
}

struct ShellState {
    core: Option<MpvCore>,
    render: Option<RenderState>,
    tick_id: Option<gtk::TickCallbackId>,
    fatal_error: Option<String>,
}

impl ShellState {
    fn shutdown(&mut self, gl_area: &gtk::GLArea) {
        if let Some(tick) = self.tick_id.take() {
            tick.remove();
        }
        if let Some(mut render) = self.render.take() {
            render.shutdown(gl_area);
        }
        self.core.take();
    }
}

fn initialize_render(
    core: MpvCore,
    options: &CliOptions,
    shader_map: &BTreeMap<String, PathBuf>,
    gl_area: &gtk::GLArea,
) -> Result<(RenderState, Receiver<()>), String> {
    gl_area.make_current();
    if let Some(err) = gl_area.error() {
        return Err(format!("GLArea 初始化失败：{err}"));
    }

    let display = gdk::Display::default();
    let prefer_gles = gl_area.uses_es();
    let prefer_egl = prefer_gles
        || display
            .as_ref()
            .map(|item| item.backend().is_wayland())
            .unwrap_or(false);
    let gl_loader = Box::new(GlProcLoader::load(prefer_egl, prefer_gles)?);
    let loader_ptr = gl_loader.as_ref() as *const GlProcLoader as *mut c_void;
    let (x11_display, wl_display) = display_handles(display.as_ref());
    let get_proc: MpvGetProcAddress = gl_get_proc_address;

    let render_ctx = MpvRenderContext::create_opengl(
        &core,
        loader_ptr,
        get_proc,
        x11_display,
        wl_display,
    )
    .map_err(|err| format!("创建 libmpv OpenGL 渲染上下文失败：{err}"))?;

    let (update_tx, update_rx) = mpsc::sync_channel(1);
    let updater = Box::new(Mutex::new(update_tx));
    let updater_ptr = updater.as_ref() as *const Mutex<SyncSender<()>> as *mut c_void;
    render_ctx.set_update_callback(Some(mpv_update_callback), updater_ptr);

    let telemetry = Arc::new(RenderTelemetry::new());
    let initial_hz = detect_monitor_hz(gl_area);
    if let Some(hz) = initial_hz {
        telemetry.set_display_hz(hz);
    }

    let (events_tx, events_rx) = if options.control_stdio {
        let (tx, rx) = mpsc::channel();
        (Some(tx), Some(rx))
    } else {
        (None, None)
    };
    let player = spawn_player(
        core,
        PlayerOptions {
            profile: options.profile.clone(),
            shader_map: shader_map.clone(),
            auto_downgrade: options.auto_downgrade,
            verbose: options.verbose,
            user_agent: options.user_agent.clone(),
            events: events_tx,
            telemetry: Some(telemetry.clone()),
        },
    );
    if let Some(hz) = initial_hz {
        player.send(PlayerCommand::SetDisplayFps(hz));
    }

    if let Some(events_rx) = events_rx {
        let deadline = options
            .duration
            .map(|seconds| Instant::now() + Duration::from_secs_f64(seconds));
        let on_exit = Some(Box::new(|| {
            glib::MainContext::default().invoke(|| {
                gtk::main_quit();
            });
        }) as Box<dyn Fn() + Send + 'static>);
        let _ = control::spawn_stdio_bridge(player.sender(), events_rx, deadline, on_exit);
    }

    if !options.urls.is_empty() {
        player.send(PlayerCommand::Play(initial_play_request(options)));
    }

    gl_area.queue_render();
    Ok((
        RenderState {
            gl_loader: Some(gl_loader),
            updater: Some(updater),
            render_ctx: Some(render_ctx),
            player: Some(player),
            telemetry,
            last_display_hz: initial_hz,
            last_size: None,
            last_fbo: None,
            render_error_logged: false,
        },
        update_rx,
    ))
}

pub fn run_embed(
    options: CliOptions,
    shader_map: BTreeMap<String, PathBuf>,
) -> Result<(), String> {
    gtk::init().map_err(|err| format!("GTK 初始化失败：{err}"))?;

    // GTK loads the user's locale at startup. libmpv requires C numeric formatting.
    if unsafe { libc::setlocale(libc::LC_NUMERIC, c"C".as_ptr()) }.is_null() {
        return Err("无法将 libmpv 所需的 LC_NUMERIC 设置为 C".to_string());
    }

    if let Some(screen) = gdk::Screen::default() {
        let provider = gtk::CssProvider::new();
        if let Err(err) = provider.load_from_data(b"window { background-color: #090b0f; }") {
            eprintln!("[livehub-native] GTK 主题样式加载失败：{err}");
        }
        gtk::StyleContext::add_provider_for_screen(
            &screen,
            &provider,
            gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
        );
    }

    let core = build_core(&options, CoreOutput::Window)?;
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    window.set_title(&options.title);
    window.set_default_size(1280, 800);
    if let Some(screen) = gdk::Screen::default() {
        if let Some(visual) = screen.rgba_visual() {
            window.set_visual(Some(&visual));
        }
    }
    window.set_app_paintable(true);
    let bg_rgb = Rc::new(Cell::new((11.0 / 255.0, 13.0 / 255.0, 18.0 / 255.0)));
    let bg_for_draw = bg_rgb.clone();
    window.connect_draw(move |_, cr| {
        let (r, g, b) = bg_for_draw.get();
        cr.set_source_rgb(r, g, b);
        let _ = cr.paint();
        glib::Propagation::Proceed
    });
    window.connect_delete_event(|_, _| {
        gtk::main_quit();
        glib::Propagation::Stop
    });

    let overlay = gtk::Overlay::new();
    let stage_rect = Rc::new(Cell::new(StageRect::default()));

    let gl_area = gtk::GLArea::new();
    gl_area.set_hexpand(false);
    gl_area.set_vexpand(false);
    gl_area.set_halign(gtk::Align::Fill);
    gl_area.set_valign(gtk::Align::Fill);
    gl_area.set_has_alpha(false);
    gl_area.set_has_depth_buffer(false);
    gl_area.set_has_stencil_buffer(false);
    gl_area.set_auto_render(false);
    gl_area.set_size_request(16, 16);
    gl_area.connect_map(|area| area.queue_render());
    gl_area.connect_size_allocate(|area, _| area.queue_render());

    overlay.add(&gtk::Box::new(gtk::Orientation::Vertical, 0));
    overlay.add_overlay(&gl_area);
    overlay.set_overlay_pass_through(&gl_area, true);

    let gl_area_for_pos = gl_area.clone();
    let stage_rect_for_pos = stage_rect.clone();
    overlay.connect_get_child_position(move |_overlay, widget| {
        if widget == &gl_area_for_pos {
            let rect = stage_rect_for_pos.get();
            return Some(gdk::Rectangle::new(
                rect.x,
                rect.y,
                rect.width.max(16),
                rect.height.max(16),
            ));
        }
        None
    });

    let shared = Rc::new(RefCell::new(ShellState {
        core: Some(core),
        render: None,
        tick_id: None,
        fatal_error: None,
    }));

    let realize_shared = shared.clone();
    let realize_options = options.clone();
    let realize_shaders = shader_map.clone();
    gl_area.connect_realize(move |area| {
        let core = {
            let mut state = realize_shared.borrow_mut();
            if state.render.is_some() {
                return;
            }
            state.core.take()
        };
        let Some(core) = core else {
            return;
        };
        match initialize_render(core, &realize_options, &realize_shaders, area) {
            Ok((render, update_rx)) => {
                // 对齐 GTK/Wayland VSync 帧时钟，避免 8ms 轮询与 WebView 合成错相导致抖动
                let tick = area.add_tick_callback(move |area, _clock| {
                    let mut updated = false;
                    while update_rx.try_recv().is_ok() {
                        updated = true;
                    }
                    if updated && area.is_visible() {
                        area.queue_render();
                    }
                    glib::ControlFlow::Continue
                });
                let mut state = realize_shared.borrow_mut();
                state.tick_id = Some(tick);
                state.render = Some(render);
            }
            Err(err) => {
                eprintln!("[livehub-native] 内嵌渲染初始化失败：{err}");
                let mut state = realize_shared.borrow_mut();
                state.fatal_error = Some(err);
                drop(state);
                gtk::main_quit();
            }
        }
    });

    let render_shared = shared.clone();
    let render_verbose = options.verbose;
    gl_area.connect_render(move |area, _context| {
        let mut shared = render_shared.borrow_mut();
        let Some(render) = shared.render.as_mut() else {
            return glib::Propagation::Stop;
        };
        let Some(render_ctx) = render.render_ctx.as_ref() else {
            return glib::Propagation::Stop;
        };
        area.make_current();
        area.attach_buffers();
        let Some(fbo) = render
            .gl_loader
            .as_ref()
            .and_then(|loader| loader.framebuffer_binding())
        else {
            if render_verbose && !render.render_error_logged {
                eprintln!("[livehub-native] 无法读取当前 GL 帧缓冲绑定，跳过渲染");
                render.render_error_logged = true;
            }
            return glib::Propagation::Stop;
        };
        // GLArea composites its texture in the orientation of a window target.
        let flip_y = true;
        let scale = area.scale_factor().max(1) as u32;
        let width = (area.allocated_width().max(1) as u32).saturating_mul(scale);
        let height = (area.allocated_height().max(1) as u32).saturating_mul(scale);
        let flags = render_ctx.update();
        let should_render = flags & MPV_RENDER_UPDATE_FRAME != 0
            || render.last_size != Some((width, height))
            || render.last_fbo != Some(fbo);
        if should_render {
            if let Some(loader) = render.gl_loader.as_ref() {
                loader.clear_frame();
            }
            match render_ctx.render_opengl_fbo(fbo, width, height, flip_y) {
                Ok(()) => {
                    if render_verbose
                        && (render.last_fbo != Some(fbo) || render.last_size != Some((width, height)))
                    {
                        eprintln!(
                            "[livehub-native] GLArea FBO={fbo}，目标 {width}x{height}（scale {scale}），flip_y={}",
                            if flip_y { 1 } else { 0 }
                        );
                    }
                    render_ctx.report_swap();
                    render.telemetry.record_frame(width, height);
                    if let Some(hz) = detect_monitor_hz(area) {
                        let changed = render
                            .last_display_hz
                            .map(|prev| (prev - hz).abs() >= 0.5)
                            .unwrap_or(true);
                        if changed {
                            render.last_display_hz = Some(hz);
                            render.telemetry.set_display_hz(hz);
                            if let Some(player) = render.player.as_ref() {
                                player.send(PlayerCommand::SetDisplayFps(hz));
                            }
                        }
                    }
                    render.last_size = Some((width, height));
                    render.last_fbo = Some(fbo);
                    render.render_error_logged = false;
                }
                Err(err) => {
                    if render_verbose && !render.render_error_logged {
                        eprintln!("[livehub-native] 尚无可渲染帧：{err}");
                        render.render_error_logged = true;
                    }
                }
            }
        }
        glib::Propagation::Stop
    });

    let manager = webkit2gtk::UserContentManager::new();
    if !manager.register_script_message_handler("livehub") {
        return Err("注册 WebKit 消息通道失败".to_string());
    }
    let overlay_for_msg = overlay.clone();
    let gl_area_for_msg = gl_area.clone();
    let stage_rect_for_msg = stage_rect.clone();
    let window_for_msg = window.downgrade();
    let bg_for_msg = bg_rgb.clone();
    let msg_verbose = options.verbose;
    manager.connect_script_message_received(Some("livehub"), move |_, result| {
        let Some(js_value) = result.js_value() else {
            return;
        };
        let text = js_value.to_string();
        if let Some(rect) = parse_stage_rect(&text) {
            if msg_verbose {
                eprintln!(
                    "[livehub-native] 舞台区域：x={} y={} {}x{} visible={}",
                    rect.x, rect.y, rect.width, rect.height, rect.visible
                );
            }
            apply_stage_rect(&overlay_for_msg, &gl_area_for_msg, &stage_rect_for_msg, rect);
        } else if let Ok(message) = serde_json::from_str::<serde_json::Value>(&text) {
            match message.get("type").and_then(|value| value.as_str()) {
                Some("fullscreen") => {
                    if let (Some(window), Some(active)) = (
                        window_for_msg.upgrade(),
                        message.get("active").and_then(|value| value.as_bool()),
                    ) {
                        if active {
                            window.fullscreen();
                        } else {
                            window.unfullscreen();
                        }
                    }
                }
                Some("theme") => {
                    if let Some(dark) = message.get("dark").and_then(|value| value.as_bool()) {
                        let next = if dark {
                            (11.0 / 255.0, 13.0 / 255.0, 18.0 / 255.0)
                        } else {
                            (246.0 / 255.0, 244.0 / 255.0, 240.0 / 255.0)
                        };
                        bg_for_msg.set(next);
                        if let Some(window) = window_for_msg.upgrade() {
                            window.queue_draw();
                        }
                    }
                }
                _ => {}
            }
        }
    });

    let webview = webkit2gtk::WebView::with_user_content_manager(&manager);
    webview.set_hexpand(true);
    webview.set_vexpand(true);
    webview.set_halign(gtk::Align::Fill);
    webview.set_valign(gtk::Align::Fill);
    webview.set_app_paintable(true);
    if let Some(screen) = gdk::Screen::default() {
        if let Some(visual) = screen.rgba_visual() {
            webview.set_visual(Some(&visual));
        }
    }
    webview.set_background_color(&gdk::RGBA::new(0.0, 0.0, 0.0, 0.0));
    if let Some(settings) = WebViewExt::settings(&webview) {
        settings.set_media_playback_requires_user_gesture(false);
        settings.set_enable_developer_extras(options.verbose);
        settings.set_enable_write_console_messages_to_stdout(options.verbose);
    }
    overlay.add_overlay(&webview);
    let ui_url_for_crash = options.ui_url.clone();
    let gl_for_crash = gl_area.downgrade();
    webview.connect_web_process_terminated(move |view, reason| {
        eprintln!("[livehub-native] WebView 渲染进程异常终止（{reason:?}），自动恢复界面");
        if let Some(area) = gl_for_crash.upgrade() {
            area.set_visible(false);
        }
        let view_weak = view.downgrade();
        let url = ui_url_for_crash.clone();
        glib::timeout_add_local_once(Duration::from_millis(260), move || {
            if let Some(view) = view_weak.upgrade() {
                view.load_uri(&url);
            }
        });
    });
    webview.load_uri(&options.ui_url);

    // 窗口最大化 / 还原 / 全屏或尺寸变化时通知 WebView 重新上报舞台坐标并重排弹幕层
    let webview_for_state = webview.downgrade();
    let overlay_for_state = overlay.downgrade();
    let gl_for_state = gl_area.downgrade();
    window.connect_window_state_event(move |_, _| {
        let wv = webview_for_state.clone();
        let ov = overlay_for_state.clone();
        let gl = gl_for_state.clone();
        for delay_ms in [60u64, 220u64] {
            let wv = wv.clone();
            let ov = ov.clone();
            let gl = gl.clone();
            glib::timeout_add_local_once(Duration::from_millis(delay_ms), move || {
                if let Some(webview) = wv.upgrade() {
                    webview.run_javascript(
                        "window.dispatchEvent(new Event('resize'));",
                        None::<&gtk::gio::Cancellable>,
                        |_| {},
                    );
                }
                if let Some(overlay) = ov.upgrade() {
                    overlay.queue_resize();
                }
                if let Some(area) = gl.upgrade() {
                    area.queue_render();
                }
            });
        }
        glib::Propagation::Proceed
    });

    window.add(&overlay);
    window.show_all();
    gl_area.set_visible(false);
    if options.verbose {
        let backend = gdk::Display::default()
            .map(|display| format!("{:?}", display.backend()))
            .unwrap_or_else(|| "unknown".to_string());
        let has_rgba = gdk::Screen::default()
            .and_then(|screen| screen.rgba_visual())
            .is_some();
        eprintln!(
            "[livehub-native] 内嵌壳已初始化：backend={backend} rgba_visual={has_rgba} gl_area_realized={} webview_realized={}",
            gl_area.is_realized(),
            webview.is_realized()
        );
    }
    if options.fullscreen {
        window.fullscreen();
    }

    if !options.control_stdio {
        if let Some(seconds) = options.duration {
            if seconds.is_finite() && seconds > 0.0 {
                let _ = glib::timeout_add_local_once(Duration::from_secs_f64(seconds), || {
                    gtk::main_quit();
                });
            }
        }
    }

    gtk::main();

    let mut state = shared.borrow_mut();
    state.shutdown(&gl_area);
    let fatal_error = state.fatal_error.take();
    drop(state);
    if let Some(err) = fatal_error {
        return Err(err);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_stage_rect_messages_and_ignores_other_messages() {
        let rect = parse_stage_rect(
            r#"{"type":"stage-rect","x":12.4,"y":54.6,"width":800,"height":450,"visible":true}"#,
        )
        .expect("stage rect");
        assert_eq!(
            rect,
            StageRect {
                x: 12,
                y: 55,
                width: 800,
                height: 450,
                visible: true,
            }
        );
        assert!(parse_stage_rect(r#"{"type":"ping"}"#).is_none());
        assert!(parse_stage_rect("not-json").is_none());
    }

}
