use std::collections::BTreeMap;
use std::ffi::{c_char, c_void, CStr};
use std::num::NonZeroU32;
use std::path::PathBuf;
use std::ptr;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use glutin::config::ConfigTemplateBuilder;
use glutin::context::{
    ContextApi, ContextAttributesBuilder, NotCurrentGlContext, PossiblyCurrentContext,
};
use glutin::display::{Display, GetGlDisplay, GlDisplay};
use glutin::surface::{GlSurface, Surface, SwapInterval, WindowSurface};
use glutin_winit::{ApiPreference, DisplayBuilder, GlWindow};
use winit::application::ApplicationHandler;
use winit::dpi::LogicalSize;
use winit::event::{ElementState, KeyEvent, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy};
use winit::keyboard::{Key, NamedKey};
use winit::raw_window_handle::{HasDisplayHandle, HasWindowHandle, RawDisplayHandle};
use winit::window::{Fullscreen, Window, WindowId};

use crate::cli::CliOptions;
use crate::control;
use crate::mpv_ffi::{
    MpvCore, MpvGetProcAddress, MpvRenderContext, MPV_RENDER_UPDATE_FRAME,
};
use crate::player::{
    build_core, initial_play_request, spawn_player, CoreOutput, PlayerCommand, PlayerHandle,
    PlayerOptions, RenderTelemetry,
};
use crate::profile::PROFILE_ORDER;

#[derive(Debug, Clone, Copy)]
enum UserEvent {
    MpvUpdate,
    Exit,
}

unsafe extern "C" fn mpv_update_callback(ctx: *mut c_void) {
    if ctx.is_null() {
        return;
    }
    let proxy = &*(ctx as *const Mutex<EventLoopProxy<UserEvent>>);
    if let Ok(proxy) = proxy.lock() {
        let _ = proxy.send_event(UserEvent::MpvUpdate);
    }
}

unsafe extern "C" fn gl_get_proc_address(
    ctx: *mut c_void,
    name: *const c_char,
) -> *mut c_void {
    if ctx.is_null() || name.is_null() {
        return ptr::null_mut();
    }
    let display = &*(ctx as *const Display);
    let name = CStr::from_ptr(name);
    display.get_proc_address(name) as *mut c_void
}

struct WindowState {
    render_ctx: MpvRenderContext,
    gl_context: PossiblyCurrentContext,
    gl_surface: Surface<WindowSurface>,
    _display: Box<Display>,
    window: Window,
    width: u32,
    height: u32,
    telemetry: Arc<RenderTelemetry>,
    needs_redraw: bool,
    first_render: bool,
    fullscreen: bool,
}

struct App {
    core: Option<MpvCore>,
    options: CliOptions,
    shader_map: BTreeMap<String, PathBuf>,
    proxy: Option<Box<Mutex<EventLoopProxy<UserEvent>>>>,
    state: Option<WindowState>,
    player: Option<PlayerHandle>,
    deadline: Option<Instant>,
    fatal_error: Option<String>,
}

impl App {
    fn shutdown(&mut self) {
        if let Some(state) = self.state.take() {
            let flags = state.render_ctx.update();
            if flags & MPV_RENDER_UPDATE_FRAME != 0 {
                let _ = state.render_ctx.render_opengl(state.width, state.height);
            }
            drop(state);
        }
        if let Some(mut player) = self.player.take() {
            player.shutdown();
        }
        let _ = self.core.take();
        let _ = self.proxy.take();
    }

    fn bootstrap(
        &mut self,
        event_loop: &ActiveEventLoop,
        core: MpvCore,
    ) -> Result<(WindowState, PlayerHandle), String> {
        let attributes = Window::default_attributes()
            .with_title(&self.options.title)
            .with_inner_size(LogicalSize::new(1280.0, 720.0))
            .with_visible(false);
        let template = ConfigTemplateBuilder::new()
            .with_alpha_size(8)
            .with_depth_size(0)
            .with_stencil_size(0);
        let preference = if cfg!(target_os = "linux") {
            ApiPreference::PreferEgl
        } else {
            ApiPreference::FallbackEgl
        };

        let (maybe_window, gl_config) = DisplayBuilder::new()
            .with_preference(preference)
            .with_window_attributes(Some(attributes))
            .build(event_loop, template, |mut configs| {
                configs
                    .next()
                    .expect("没有可用的 OpenGL 帧缓冲配置（请检查显卡驱动 / EGL / GLX）")
            })
            .map_err(|err| format!("创建 OpenGL 窗口失败：{err}"))?;
        let window = maybe_window.ok_or_else(|| "OpenGL 窗口未创建".to_string())?;
        let initial_size = window.inner_size();
        if initial_size.width == 0 || initial_size.height == 0 {
            return Err("窗口初始尺寸为 0，无法创建 OpenGL surface".to_string());
        }

        let raw_display = window
            .display_handle()
            .map_err(|err| format!("获取显示句柄失败：{err}"))?
            .as_raw();
        let (is_wayland, x11_display, wl_display) = match raw_display {
            RawDisplayHandle::Xlib(handle) => (
                false,
                handle.display.map(|ptr| ptr.as_ptr() as *mut c_void),
                None,
            ),
            RawDisplayHandle::Wayland(handle) => (
                true,
                None,
                Some(handle.display.as_ptr() as *mut c_void),
            ),
            _ => (false, None, None),
        };

        let display = Box::new(gl_config.display());
        let raw_window = window
            .window_handle()
            .map_err(|err| format!("获取窗口句柄失败：{err}"))?
            .as_raw();
        let context_attributes = ContextAttributesBuilder::new()
            .with_context_api(ContextApi::OpenGl(None))
            .build(Some(raw_window));
        let not_current = unsafe { display.create_context(&gl_config, &context_attributes) }
            .or_else(|first_err| {
                let fallback = ContextAttributesBuilder::new()
                    .with_context_api(ContextApi::Gles(None))
                    .build(Some(raw_window));
                unsafe { display.create_context(&gl_config, &fallback) }
                    .map_err(|second_err| {
                        format!(
                            "创建 OpenGL 上下文失败：{first_err}；GLES 回退也失败：{second_err}"
                        )
                    })
            })?;

        let surface_attributes = window
            .build_surface_attributes(Default::default())
            .map_err(|err| format!("构建 GL surface 属性失败：{err}"))?;
        let gl_surface = unsafe { display.create_window_surface(&gl_config, &surface_attributes) }
            .map_err(|err| format!("创建 GL surface 失败：{err}"))?;
        let gl_context = not_current
            .make_current(&gl_surface)
            .map_err(|err| format!("激活 OpenGL 上下文失败：{err}"))?;

        let swap_interval = if is_wayland {
            SwapInterval::DontWait
        } else {
            SwapInterval::Wait(NonZeroU32::new(1).expect("nonzero swap interval"))
        };
        if let Err(err) = gl_surface.set_swap_interval(&gl_context, swap_interval) {
            if self.options.verbose {
                eprintln!("[livehub-native] 设置垂直同步失败：{err}");
            }
        }

        let display_ptr = display.as_ref() as *const Display as *mut c_void;
        let get_proc: MpvGetProcAddress = gl_get_proc_address;
        let render_ctx = MpvRenderContext::create_opengl(
            &core,
            display_ptr,
            get_proc,
            x11_display,
            wl_display,
        )
        .map_err(|err| format!("创建 libmpv OpenGL 渲染上下文失败：{err}"))?;

        let proxy = self
            .proxy
            .as_ref()
            .ok_or_else(|| "事件循环代理已释放".to_string())?;
        let callback_ctx = proxy.as_ref() as *const Mutex<EventLoopProxy<UserEvent>> as *mut c_void;
        render_ctx.set_update_callback(Some(mpv_update_callback), callback_ctx);

        let telemetry = Arc::new(RenderTelemetry::new());
        let initial_hz = window
            .current_monitor()
            .and_then(|m| m.refresh_rate_millihertz())
            .map(|mhz| (mhz as f64) / 1000.0)
            .filter(|&hz| hz >= 20.0);
        if let Some(hz) = initial_hz {
            telemetry.set_display_hz(hz);
        }

        let (events_tx, events_rx) = if self.options.control_stdio {
            let (tx, rx) = mpsc::channel();
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };
        let player = spawn_player(
            core,
            PlayerOptions {
                profile: self.options.profile.clone(),
                shader_map: self.shader_map.clone(),
                auto_downgrade: self.options.auto_downgrade,
                verbose: self.options.verbose,
                user_agent: self.options.user_agent.clone(),
                events: events_tx,
                telemetry: Some(telemetry.clone()),
            },
        );
        if let Some(hz) = initial_hz {
            player.send(PlayerCommand::SetDisplayFps(hz));
        }
        if let Some(events_rx) = events_rx {
            let exit_proxy = self
                .proxy
                .as_ref()
                .and_then(|proxy| proxy.lock().ok().map(|proxy| proxy.clone()));
            let on_exit: Option<Box<dyn Fn() + Send + 'static>> = exit_proxy.map(|proxy| {
                Box::new(move || {
                    let _ = proxy.send_event(UserEvent::Exit);
                }) as Box<dyn Fn() + Send + 'static>
            });
            let _control = control::spawn_stdio_bridge(
                player.sender(),
                events_rx,
                self.deadline,
                on_exit,
            );
        }

        window.set_visible(true);
        let fullscreen = self.options.fullscreen;
        if fullscreen {
            window.set_fullscreen(Some(Fullscreen::Borderless(None)));
        }

        let state = WindowState {
            render_ctx,
            gl_context,
            gl_surface,
            _display: display,
            window,
            width: initial_size.width,
            height: initial_size.height,
            telemetry,
            needs_redraw: true,
            first_render: true,
            fullscreen,
        };
        Ok((state, player))
    }

    fn render(&mut self) {
        let Some(state) = self.state.as_mut() else {
            return;
        };
        if state.width == 0 || state.height == 0 {
            return;
        }
        let flags = state.render_ctx.update();
        if flags & MPV_RENDER_UPDATE_FRAME != 0 {
            state.needs_redraw = true;
        }
        if !state.needs_redraw && !state.first_render {
            return;
        }

        match state.render_ctx.render_opengl(state.width, state.height) {
            Ok(()) => {
                if let Err(err) = state.gl_surface.swap_buffers(&state.gl_context) {
                    eprintln!("[livehub-native] 交换帧缓冲失败：{err}");
                }
                state.render_ctx.report_swap();
                state.telemetry.record_frame(state.width, state.height);
                state.needs_redraw = false;
                state.first_render = false;
            }
            Err(err) => {
                if self.options.verbose {
                    eprintln!("[livehub-native] 尚无可渲染帧：{err}");
                }
            }
        }
    }

    fn handle_key(&mut self, event_loop: &ActiveEventLoop, event: &KeyEvent) {
        if event.state != ElementState::Pressed || event.repeat {
            return;
        }
        let Some(player) = &self.player else {
            return;
        };
        match &event.logical_key {
            Key::Named(NamedKey::Escape) => event_loop.exit(),
            Key::Named(NamedKey::Space) => {
                player.send(PlayerCommand::TogglePause);
            }
            Key::Named(NamedKey::ArrowUp) => {
                player.send(PlayerCommand::AdjustVolume(5.0));
            }
            Key::Named(NamedKey::ArrowDown) => {
                player.send(PlayerCommand::AdjustVolume(-5.0));
            }
            Key::Character(text) => {
                for ch in text.chars() {
                    match ch.to_ascii_lowercase() {
                        'q' => event_loop.exit(),
                        'm' => {
                            player.send(PlayerCommand::ToggleMute);
                        }
                        'c' => {
                            player.send(PlayerCommand::CycleProfile);
                        }
                        'f' => {
                            if let Some(state) = self.state.as_mut() {
                                state.fullscreen = !state.fullscreen;
                                if state.fullscreen {
                                    state.window.set_fullscreen(Some(Fullscreen::Borderless(None)));
                                } else {
                                    state.window.set_fullscreen(None);
                                }
                            }
                        }
                        'h' => print_shortcuts(),
                        '1'..='6' => {
                            let index = (ch as u8 - b'1') as usize;
                            if let Some(profile) = PROFILE_ORDER.get(index) {
                                player.send(PlayerCommand::SetProfile((*profile).to_string()));
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
}

impl Drop for App {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl ApplicationHandler<UserEvent> for App {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.state.is_some() {
            return;
        }
        let Some(core) = self.core.take() else {
            return;
        };
        match self.bootstrap(event_loop, core) {
            Ok((state, player)) => {
                if !self.options.urls.is_empty()
                    && !player.send(PlayerCommand::Play(initial_play_request(&self.options)))
                {
                    self.fatal_error = Some("无法向 mpv 控制线程发送播放命令".to_string());
                    event_loop.exit();
                    return;
                }
                state.window.request_redraw();
                self.state = Some(state);
                self.player = Some(player);
            }
            Err(err) => {
                self.fatal_error = Some(err);
                event_loop.exit();
            }
        }
    }

    fn user_event(&mut self, event_loop: &ActiveEventLoop, event: UserEvent) {
        match event {
            UserEvent::MpvUpdate => {
                if let Some(state) = self.state.as_mut() {
                    let flags = state.render_ctx.update();
                    if flags & MPV_RENDER_UPDATE_FRAME != 0 {
                        state.needs_redraw = true;
                    }
                    state.window.request_redraw();
                }
            }
            UserEvent::Exit => event_loop.exit(),
        }
    }

    fn window_event(
        &mut self,
        event_loop: &ActiveEventLoop,
        window_id: WindowId,
        event: WindowEvent,
    ) {
        let Some(state) = self.state.as_ref() else {
            return;
        };
        if state.window.id() != window_id {
            return;
        }

        match event {
            WindowEvent::CloseRequested => event_loop.exit(),
            WindowEvent::Resized(size) => {
                let Some(state) = self.state.as_mut() else {
                    return;
                };
                state.width = size.width;
                state.height = size.height;
                if let (Some(width), Some(height)) = (
                    NonZeroU32::new(size.width),
                    NonZeroU32::new(size.height),
                ) {
                    state.gl_surface.resize(&state.gl_context, width, height);
                }
                state.needs_redraw = true;
                state.window.request_redraw();
            }
            WindowEvent::RedrawRequested => self.render(),
            WindowEvent::KeyboardInput {
                event,
                is_synthetic: false,
                ..
            } => self.handle_key(event_loop, &event),
            _ => {}
        }
    }

    fn about_to_wait(&mut self, event_loop: &ActiveEventLoop) {
        if let Some(deadline) = self.deadline {
            if Instant::now() >= deadline {
                event_loop.exit();
            } else {
                event_loop.set_control_flow(ControlFlow::WaitUntil(deadline));
            }
        }
    }
}

fn print_shortcuts() {
    println!(
        "[livehub-native] 快捷键：Esc/Q 退出，Space 暂停，M 静音，C 切档，1-6 选档，F 全屏，↑/↓ 音量，H 帮助"
    );
}

pub fn run_window(
    options: CliOptions,
    shader_map: BTreeMap<String, PathBuf>,
) -> Result<(), String> {
    let core = build_core(&options, CoreOutput::Window)?;
    let event_loop = EventLoop::<UserEvent>::with_user_event()
        .build()
        .map_err(|err| format!("创建窗口事件循环失败：{err}"))?;
    let proxy = event_loop.create_proxy();
    let deadline = options
        .duration
        .map(|seconds| Instant::now() + Duration::from_secs_f64(seconds));
    let mut app = App {
        core: Some(core),
        options,
        shader_map,
        proxy: Some(Box::new(Mutex::new(proxy))),
        state: None,
        player: None,
        deadline,
        fatal_error: None,
    };

    event_loop.set_control_flow(ControlFlow::Wait);
    event_loop
        .run_app(&mut app)
        .map_err(|err| format!("窗口事件循环失败：{err}"))?;
    app.shutdown();
    if let Some(err) = app.fatal_error.take() {
        return Err(err);
    }
    Ok(())
}
