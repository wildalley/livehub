use std::alloc::{alloc_zeroed, dealloc, Layout};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::ptr;
use std::thread;
use std::time::{Duration, Instant};

use crate::mpv_ffi::{
    MpvCore, MpvError, MpvRenderContext, MPV_END_FILE_REASON_ERROR, MPV_EVENT_END_FILE,
    MPV_EVENT_FILE_LOADED, MPV_EVENT_LOG_MESSAGE, MPV_EVENT_NONE, MPV_RENDER_UPDATE_FRAME,
};
use crate::player::apply_headers;
use crate::profile::{resolve_profile, ResolvedProfile};

pub struct ProbeOptions {
    pub url: String,
    pub width: u32,
    pub height: u32,
    pub dump_ppm: Option<PathBuf>,
    pub profile: String,
    pub headers: Vec<String>,
    pub shader_map: BTreeMap<String, PathBuf>,
    pub verbose: bool,
}

#[derive(Debug, Clone)]
pub struct ProbeReport {
    pub mode: String,
    pub renderer: String,
    pub width: u32,
    pub height: u32,
    pub stride: usize,
    pub bytes: usize,
    pub non_black_ratio: f64,
    pub mean_rgb: [f64; 3],
    pub profile: String,
    pub shader_names: Vec<String>,
    pub missing_shaders: Vec<String>,
}

impl ProbeReport {
    pub fn to_json(&self) -> String {
        let shaders: Vec<String> = self
            .shader_names
            .iter()
            .map(|name| format!("\"{}\"", json_escape(name)))
            .collect();
        let missing: Vec<String> = self
            .missing_shaders
            .iter()
            .map(|name| format!("\"{}\"", json_escape(name)))
            .collect();
        format!(
            "{{\"ok\":true,\"mode\":\"{}\",\"renderer\":\"{}\",\"width\":{},\"height\":{},\"stride\":{},\"bytes\":{},\"non_black_ratio\":{:.4},\"mean_rgb\":[{:.2},{:.2},{:.2}],\"profile\":\"{}\",\"shaders\":[{}],\"missing_shaders\":[{}]}}",
            json_escape(&self.mode),
            json_escape(&self.renderer),
            self.width,
            self.height,
            self.stride,
            self.bytes,
            self.non_black_ratio,
            self.mean_rgb[0],
            self.mean_rgb[1],
            self.mean_rgb[2],
            json_escape(&self.profile),
            shaders.join(","),
            missing.join(",")
        )
    }
}

pub(crate) struct ProbeEventPump {
    file_loaded_at: Option<Instant>,
    ended: bool,
}

impl ProbeEventPump {
    pub(crate) fn new() -> Self {
        Self {
            file_loaded_at: None,
            ended: false,
        }
    }

    pub(crate) fn ended(&self) -> bool {
        self.ended
    }

    pub(crate) fn poll(&mut self, core: &MpvCore, verbose: bool) -> Result<(), String> {
        for _ in 0..64 {
            let event = core.wait_event(0.0);
            if event.is_null() {
                break;
            }
            let event_id = unsafe { (*event).event_id };
            if event_id == MPV_EVENT_NONE {
                break;
            }
            if event_id == MPV_EVENT_LOG_MESSAGE {
                if let Some(message) = MpvCore::log_message(event) {
                    let should_print = message.log_level <= 30
                        || (verbose && message.log_level <= 40);
                    if should_print {
                        let text = message.text.trim_end();
                        if !text.is_empty() {
                            eprintln!("[mpv:{}] {}", message.prefix, text);
                        }
                    }
                }
                continue;
            }
            if event_id == MPV_EVENT_FILE_LOADED {
                self.file_loaded_at = Some(Instant::now());
                continue;
            }
            if event_id == MPV_EVENT_END_FILE {
                if let Some(info) = MpvCore::end_file_info(event) {
                    if info.reason == MPV_END_FILE_REASON_ERROR {
                        let err = MpvError::new(info.error);
                        let _ = core.command(&["stop"]);
                        return Err(format!("libmpv 播放失败：{err}"));
                    }
                    self.ended = true;
                }
            }
        }
        Ok(())
    }

    pub(crate) fn should_render(&self, update_flags: u64) -> bool {
        let loaded_ready = self
            .file_loaded_at
            .map(|loaded| loaded.elapsed() >= Duration::from_millis(60))
            .unwrap_or(false);
        (update_flags & MPV_RENDER_UPDATE_FRAME) != 0 || loaded_ready || self.ended
    }
}

struct AlignedBuffer {
    ptr: *mut u8,
    layout: Layout,
}

impl AlignedBuffer {
    fn new(len: usize, align: usize) -> Result<Self, String> {
        let layout = Layout::from_size_align(len.max(1), align)
            .map_err(|err| format!("分配渲染缓冲区失败：{err}"))?;
        let ptr = unsafe { alloc_zeroed(layout) };
        if ptr.is_null() {
            return Err("分配渲染缓冲区失败：内存不足".to_string());
        }
        Ok(Self { ptr, layout })
    }

    fn as_mut_ptr(&mut self) -> *mut u8 {
        self.ptr
    }
}

impl Drop for AlignedBuffer {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe { dealloc(self.ptr, self.layout) };
            self.ptr = ptr::null_mut();
        }
    }
}

fn aligned_stride(width: u32) -> usize {
    let raw = width as usize * 4;
    (raw + 63) & !63
}

pub fn run_probe(core: &MpvCore, options: &ProbeOptions) -> Result<ProbeReport, String> {
    let resolved = resolve_profile(&options.profile, &options.shader_map);
    let render = MpvRenderContext::create_software(core)
        .map_err(|err| format!("创建 libmpv 软件渲染上下文失败：{err}"))?;

    if let Err(err) = apply_headers(core, &options.headers) {
        eprintln!("[probe] 设置请求头失败：{err}");
    }

    let stride = aligned_stride(options.width);
    let buffer_len = stride * options.height as usize;
    let mut buffer = AlignedBuffer::new(buffer_len, 64)?;

    core.command(&["loadfile", &options.url, "replace"])
        .map_err(|err| format!("loadfile 失败：{err}"))?;

    let started = Instant::now();
    let timeout = Duration::from_secs(20);
    let mut pump = ProbeEventPump::new();
    let mut last_render_error: Option<MpvError> = None;

    loop {
        pump.poll(core, options.verbose)?;

        let flags = render.update();
        if pump.should_render(flags) {
            match render.render_software(
                options.width,
                options.height,
                stride,
                buffer.as_mut_ptr(),
            ) {
                Ok(()) => {
                    let report = analyze_frame(
                        buffer.as_mut_ptr(),
                        options.width,
                        options.height,
                        stride,
                        &resolved,
                        "software",
                        "libmpv software".to_string(),
                    );
                    if let Some(path) = &options.dump_ppm {
                        write_ppm(path, buffer.as_mut_ptr(), options.width, options.height, stride)?;
                    }
                    let _ = core.command(&["stop"]);
                    return Ok(report);
                }
                Err(err) => {
                    last_render_error = Some(err);
                    if pump.ended() {
                        let _ = core.command(&["stop"]);
                        return Err(format!(
                            "播放结束但未渲染出帧：{}",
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
            let detail = last_render_error
                .map(|err| format!("，最后渲染错误：{err}"))
                .unwrap_or_default();
            return Err(format!("等待首帧超时（{} 秒）{detail}", timeout.as_secs()));
        }
        thread::sleep(Duration::from_millis(10));
    }
}

pub(crate) fn analyze_frame(
    ptr: *mut u8,
    width: u32,
    height: u32,
    stride: usize,
    resolved: &ResolvedProfile,
    mode: &str,
    renderer: String,
) -> ProbeReport {
    let width_usize = width as usize;
    let height_usize = height as usize;
    let total = (width_usize * height_usize).max(1) as u64;
    let mut non_black = 0u64;
    let mut sums = [0u64; 3];

    unsafe {
        for y in 0..height_usize {
            let row = ptr.add(y * stride);
            for x in 0..width_usize {
                let pixel = row.add(x * 4);
                let r = *pixel as u64;
                let g = *pixel.add(1) as u64;
                let b = *pixel.add(2) as u64;
                sums[0] += r;
                sums[1] += g;
                sums[2] += b;
                if r > 12 || g > 12 || b > 12 {
                    non_black += 1;
                }
            }
        }
    }

    ProbeReport {
        mode: mode.to_string(),
        renderer,
        width,
        height,
        stride,
        bytes: stride * height as usize,
        non_black_ratio: non_black as f64 / total as f64,
        mean_rgb: [
            sums[0] as f64 / total as f64,
            sums[1] as f64 / total as f64,
            sums[2] as f64 / total as f64,
        ],
        profile: resolved.name.clone(),
        shader_names: resolved.shader_names.clone(),
        missing_shaders: resolved.missing_shaders.clone(),
    }
}

pub(crate) fn write_ppm(
    path: &Path,
    ptr: *mut u8,
    width: u32,
    height: u32,
    stride: usize,
) -> Result<(), String> {
    let file = File::create(path)
        .map_err(|err| format!("创建 PPM 文件 {} 失败：{err}", path.display()))?;
    let mut writer = BufWriter::new(file);
    write!(writer, "P6\n{} {}\n255\n", width, height)
        .map_err(|err| format!("写入 PPM 头失败：{err}"))?;
    for y in 0..height as usize {
        let row = unsafe { std::slice::from_raw_parts(ptr.add(y * stride), width as usize * 4) };
        let mut rgb = Vec::with_capacity(width as usize * 3);
        for pixel in row.chunks_exact(4) {
            rgb.extend_from_slice(&pixel[..3]);
        }
        writer
            .write_all(&rgb)
            .map_err(|err| format!("写入 PPM 像素失败：{err}"))?;
    }
    writer
        .flush()
        .map_err(|err| format!("刷新 PPM 文件失败：{err}"))
}

pub(crate) fn flip_rgba_rows(pixels: &mut [u8], width: u32, height: u32) {
    let row_bytes = width as usize * 4;
    if row_bytes == 0 || pixels.len() < row_bytes * height as usize {
        return;
    }
    let mut top = 0usize;
    let mut bottom = height as usize - 1;
    while top < bottom {
        let (before, rest) = pixels.split_at_mut(bottom * row_bytes);
        let top_row = &mut before[top * row_bytes..(top + 1) * row_bytes];
        let bottom_row = &mut rest[..row_bytes];
        top_row.swap_with_slice(bottom_row);
        top += 1;
        bottom -= 1;
    }
}

fn json_escape(value: &str) -> String {
    let mut out = String::new();
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            other => out.push(other),
        }
    }
    out
}
