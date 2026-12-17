use crate::mpv_ffi::MpvCore;
use crate::probe::{ProbeOptions, ProbeReport};

pub fn run_gl_probe(core: &MpvCore, options: &ProbeOptions) -> Result<ProbeReport, String> {
    #[cfg(target_os = "linux")]
    {
        linux::run(core, options)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (core, options);
        Err("--probe-gl 当前仅支持 Linux EGL 无窗口探针".to_string())
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::ffi::{c_char, c_int, c_void, CStr};
    use std::num::NonZeroU32;
    use std::ptr;
    use std::thread;
    use std::time::{Duration, Instant};

    use glutin::api::egl::config::Config as EglConfig;
    use glutin::api::egl::context::PossiblyCurrentContext;
    use glutin::api::egl::device::Device as EglDevice;
    use glutin::api::egl::display::Display as EglDisplay;
    use glutin::api::egl::surface::Surface;
    use glutin::config::{Api, ConfigSurfaceTypes, ConfigTemplateBuilder};
    use glutin::context::{ContextApi, ContextAttributesBuilder, NotCurrentGlContext};
    use glutin::display::GlDisplay;
    use glutin::surface::{PbufferSurface, SurfaceAttributesBuilder};

    use crate::mpv_ffi::{MpvCore, MpvError, MpvRenderContext};
    use crate::player::{apply_headers, configure_profile};
    use crate::probe::{
        analyze_frame, flip_rgba_rows, write_ppm, ProbeEventPump, ProbeOptions, ProbeReport,
    };
    use crate::profile::resolve_profile;

    const GL_VENDOR: u32 = 0x1f00;
    const GL_RENDERER: u32 = 0x1f01;
    const GL_VERSION: u32 = 0x1f02;
    const GL_PACK_ALIGNMENT: u32 = 0x0d05;
    const GL_RGBA: u32 = 0x1908;
    const GL_UNSIGNED_BYTE: u32 = 0x1401;

    type GlReadPixels = unsafe extern "system" fn(
        x: c_int,
        y: c_int,
        width: c_int,
        height: c_int,
        format: u32,
        kind: u32,
        pixels: *mut c_void,
    );
    type GlGetString = unsafe extern "system" fn(name: u32) -> *const c_char;
    type GlGetError = unsafe extern "system" fn() -> u32;
    type GlFinish = unsafe extern "system" fn();
    type GlPixelStoreI = unsafe extern "system" fn(name: u32, value: c_int);

    struct GlFns {
        read_pixels: GlReadPixels,
        get_string: GlGetString,
        get_error: GlGetError,
        finish: GlFinish,
        pixel_store_i: GlPixelStoreI,
    }

    impl GlFns {
        fn load(display: &EglDisplay) -> Result<Self, String> {
            Ok(Self {
                read_pixels: load_gl_proc(display, b"glReadPixels\0")?,
                get_string: load_gl_proc(display, b"glGetString\0")?,
                get_error: load_gl_proc(display, b"glGetError\0")?,
                finish: load_gl_proc(display, b"glFinish\0")?,
                pixel_store_i: load_gl_proc(display, b"glPixelStorei\0")?,
            })
        }

        fn text(&self, name: u32) -> String {
            let ptr = unsafe { (self.get_string)(name) };
            if ptr.is_null() {
                return "unknown".to_string();
            }
            unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() }
        }

        fn read_rgba(&self, width: u32, height: u32) -> Result<Vec<u8>, String> {
            let mut pixels = vec![0u8; width as usize * height as usize * 4];
            unsafe {
                for _ in 0..16 {
                    if (self.get_error)() == 0 {
                        break;
                    }
                }
                (self.pixel_store_i)(GL_PACK_ALIGNMENT, 4);
                (self.finish)();
                (self.read_pixels)(
                    0,
                    0,
                    width as c_int,
                    height as c_int,
                    GL_RGBA,
                    GL_UNSIGNED_BYTE,
                    pixels.as_mut_ptr() as *mut c_void,
                );
                let code = (self.get_error)();
                if code != 0 {
                    return Err(format!("glReadPixels 失败（GL 错误 0x{code:04x}）"));
                }
            }
            Ok(pixels)
        }
    }

    fn load_gl_proc<T: Copy>(display: &EglDisplay, name: &[u8]) -> Result<T, String> {
        let name = CStr::from_bytes_with_nul(name)
            .map_err(|_| "GL 函数名包含 NUL 字符".to_string())?;
        let ptr = display.get_proc_address(name);
        if ptr.is_null() {
            return Err(format!("无法解析 OpenGL 函数：{}", name.to_string_lossy()));
        }
        Ok(unsafe { std::mem::transmute_copy::<*const c_void, T>(&ptr) })
    }

    unsafe extern "C" fn gl_get_proc_address(
        ctx: *mut c_void,
        name: *const c_char,
    ) -> *mut c_void {
        if ctx.is_null() || name.is_null() {
            return ptr::null_mut();
        }
        let display = &*(ctx as *const EglDisplay);
        display.get_proc_address(CStr::from_ptr(name)) as *mut c_void
    }

    fn open_display() -> Result<(EglDisplay, String), String> {
        let devices = EglDevice::query_devices()
            .map_err(|err| format!("枚举 EGL 设备失败：{err}"))?;
        let mut seen = 0usize;
        let mut failures = Vec::new();

        for device in devices {
            seen += 1;
            let label = format!(
                "{} / {}",
                device.vendor().unwrap_or("unknown vendor"),
                device.name().unwrap_or("unknown device")
            );
            match unsafe { EglDisplay::with_device(&device, None) } {
                Ok(display) => return Ok((display, label)),
                Err(err) => failures.push(format!("{label}: {err}")),
            }
        }

        if seen == 0 {
            Err("没有可用的 EGL 设备（需要支持 EGL_EXT_device_enumeration 或 EGL_EXT_device_base）".to_string())
        } else {
            Err(format!("无法创建 EGL 显示：{}", failures.join("；")))
        }
    }

    fn create_gl_context(
        display: &EglDisplay,
        width: u32,
        height: u32,
    ) -> Result<(PossiblyCurrentContext, Surface<PbufferSurface>), String> {
        let size = (
            NonZeroU32::new(width).ok_or_else(|| "探针宽度不能为 0".to_string())?,
            NonZeroU32::new(height).ok_or_else(|| "探针高度不能为 0".to_string())?,
        );
        let attempts = [
            (Api::OPENGL, ContextApi::OpenGl(None)),
            (Api::GLES2, ContextApi::Gles(None)),
        ];
        let mut failures = Vec::new();

        for (api, context_api) in attempts {
            let template = ConfigTemplateBuilder::new()
                .with_alpha_size(8)
                .with_depth_size(0)
                .with_stencil_size(0)
                .with_surface_type(ConfigSurfaceTypes::PBUFFER)
                .with_api(api)
                .build();
            let mut configs = match unsafe { display.find_configs(template) } {
                Ok(configs) => configs,
                Err(err) => {
                    failures.push(format!("{api:?} 查找配置失败：{err}"));
                    continue;
                }
            };
            let Some(config) = configs.next() else {
                failures.push(format!("{api:?} 没有可用 pbuffer 配置"));
                continue;
            };
            match activate_context(display, &config, &context_api, size) {
                Ok(value) => return Ok(value),
                Err(err) => failures.push(format!("{api:?} 创建上下文失败：{err}")),
            }
        }

        Err(format!("无法创建无窗口 OpenGL 上下文：{}", failures.join("；")))
    }

    fn activate_context(
        display: &EglDisplay,
        config: &EglConfig,
        context_api: &ContextApi,
        size: (NonZeroU32, NonZeroU32),
    ) -> Result<(PossiblyCurrentContext, Surface<PbufferSurface>), String> {
        let surface_attributes = SurfaceAttributesBuilder::<PbufferSurface>::new().build(size.0, size.1);
        let surface = unsafe { display.create_pbuffer_surface(config, &surface_attributes) }
            .map_err(|err| err.to_string())?;
        let context_attributes = ContextAttributesBuilder::new()
            .with_context_api(*context_api)
            .build(None);
        let not_current = unsafe { display.create_context(config, &context_attributes) }
            .map_err(|err| err.to_string())?;
        let context = not_current
            .make_current(&surface)
            .map_err(|err| err.to_string())?;
        Ok((context, surface))
    }

    pub fn run(core: &MpvCore, options: &ProbeOptions) -> Result<ProbeReport, String> {
        let resolved = resolve_profile(&options.profile, &options.shader_map);
        let warnings = configure_profile(core, &resolved)?;
        if options.verbose {
            for warning in warnings {
                eprintln!("[probe-gl] 档位属性警告：{warning}");
            }
        }
        if let Err(err) = apply_headers(core, &options.headers) {
            eprintln!("[probe-gl] 设置请求头失败：{err}");
        }

        let (display, device_label) = open_display()?;
        let (_gl_context, _gl_surface) = create_gl_context(&display, options.width, options.height)?;
        let gl = GlFns::load(&display)?;
        let renderer = format!(
            "{} | {} | {} | EGL device: {}",
            gl.text(GL_RENDERER),
            gl.text(GL_VENDOR),
            gl.text(GL_VERSION),
            device_label
        );

        let display_ptr = &display as *const EglDisplay as *mut c_void;
        let render = MpvRenderContext::create_opengl(
            core,
            display_ptr,
            gl_get_proc_address,
            None,
            None,
        )
        .map_err(|err| format!("创建 libmpv OpenGL 渲染上下文失败：{err}"))?;

        core.command(&["loadfile", &options.url, "replace"])
            .map_err(|err| format!("loadfile 失败：{err}"))?;

        let started = Instant::now();
        let timeout = Duration::from_secs(30);
        let mut pump = ProbeEventPump::new();
        let mut last_render_error: Option<MpvError> = None;
        let mut last_gl_error: Option<String> = None;

        loop {
            pump.poll(core, options.verbose)?;
            let flags = render.update();
            if pump.should_render(flags) {
                match render.render_opengl(options.width, options.height) {
                    Ok(()) => {
                        render.report_swap();
                        match gl.read_rgba(options.width, options.height) {
                            Ok(mut pixels) => {
                                flip_rgba_rows(&mut pixels, options.width, options.height);
                                let stride = options.width as usize * 4;
                                let report = analyze_frame(
                                    pixels.as_mut_ptr(),
                                    options.width,
                                    options.height,
                                    stride,
                                    &resolved,
                                    "opengl",
                                    renderer.clone(),
                                );
                                if let Some(path) = &options.dump_ppm {
                                    write_ppm(
                                        path,
                                        pixels.as_mut_ptr(),
                                        options.width,
                                        options.height,
                                        stride,
                                    )?;
                                }
                                let _ = core.command(&["stop"]);
                                return Ok(report);
                            }
                            Err(err) => {
                                last_gl_error = Some(err);
                                if pump.ended() {
                                    let _ = core.command(&["stop"]);
                                    return Err(format!(
                                        "播放结束但 OpenGL 帧缓冲读取失败：{}",
                                        last_gl_error.unwrap_or_else(|| "未知错误".to_string())
                                    ));
                                }
                            }
                        }
                    }
                    Err(err) => {
                        last_render_error = Some(err);
                        if pump.ended() {
                            let _ = core.command(&["stop"]);
                            return Err(format!(
                                "播放结束但未渲染出 OpenGL 帧：{}",
                                last_render_error
                                    .map(|value| value.to_string())
                                    .unwrap_or_else(|| "未知错误".to_string())
                            ));
                        }
                    }
                }
            }

            if started.elapsed() > timeout {
                let _ = core.command(&["stop"]);
                let detail = match (last_render_error, last_gl_error) {
                    (Some(err), _) => format!("，最后渲染错误：{err}"),
                    (None, Some(err)) => format!("，最后读取错误：{err}"),
                    (None, None) => String::new(),
                };
                return Err(format!("等待 OpenGL 首帧超时（{} 秒）{detail}", timeout.as_secs()));
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}
