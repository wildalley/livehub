use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::fmt;
use std::ptr;

pub const MPV_FORMAT_STRING: c_int = 1;
pub const MPV_FORMAT_FLAG: c_int = 3;
pub const MPV_FORMAT_INT64: c_int = 4;
pub const MPV_FORMAT_DOUBLE: c_int = 5;
pub const MPV_FORMAT_NODE_MAP: c_int = 8;

pub const MPV_EVENT_NONE: c_int = 0;
pub const MPV_EVENT_SHUTDOWN: c_int = 1;
pub const MPV_EVENT_LOG_MESSAGE: c_int = 2;
pub const MPV_EVENT_END_FILE: c_int = 7;
pub const MPV_EVENT_FILE_LOADED: c_int = 8;
pub const MPV_EVENT_VIDEO_RECONFIG: c_int = 17;

pub const MPV_END_FILE_REASON_EOF: c_int = 0;
pub const MPV_END_FILE_REASON_STOP: c_int = 2;
pub const MPV_END_FILE_REASON_QUIT: c_int = 3;
pub const MPV_END_FILE_REASON_ERROR: c_int = 4;

pub const MPV_RENDER_PARAM_INVALID: c_int = 0;
pub const MPV_RENDER_PARAM_API_TYPE: c_int = 1;
pub const MPV_RENDER_PARAM_OPENGL_INIT_PARAMS: c_int = 2;
pub const MPV_RENDER_PARAM_OPENGL_FBO: c_int = 3;
pub const MPV_RENDER_PARAM_FLIP_Y: c_int = 4;
pub const MPV_RENDER_PARAM_DEPTH: c_int = 5;
pub const MPV_RENDER_PARAM_X11_DISPLAY: c_int = 8;
pub const MPV_RENDER_PARAM_WL_DISPLAY: c_int = 9;
pub const MPV_RENDER_PARAM_ADVANCED_CONTROL: c_int = 10;
pub const MPV_RENDER_PARAM_SW_SIZE: c_int = 17;
pub const MPV_RENDER_PARAM_SW_FORMAT: c_int = 18;
pub const MPV_RENDER_PARAM_SW_STRIDE: c_int = 19;
pub const MPV_RENDER_PARAM_SW_POINTER: c_int = 20;

pub const MPV_RENDER_UPDATE_FRAME: u64 = 1;

pub type MpvGetProcAddress =
    unsafe extern "C" fn(ctx: *mut c_void, name: *const c_char) -> *mut c_void;

#[repr(C)]
pub struct MpvHandle {
    _private: [u8; 0],
}

#[repr(C)]
pub struct MpvRenderContextOpaque {
    _private: [u8; 0],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct MpvRenderParam {
    pub type_: c_int,
    pub data: *mut c_void,
}

impl MpvRenderParam {
    fn new(type_: c_int, data: *mut c_void) -> Self {
        Self { type_, data }
    }
}

#[repr(C)]
pub struct MpvOpenglInitParams {
    pub get_proc_address: Option<MpvGetProcAddress>,
    pub get_proc_address_ctx: *mut c_void,
}

#[repr(C)]
pub struct MpvOpenglFbo {
    pub fbo: c_int,
    pub w: c_int,
    pub h: c_int,
    pub internal_format: c_int,
}

#[repr(C)]
pub struct MpvEventLogMessage {
    pub prefix: *const c_char,
    pub level: *const c_char,
    pub text: *const c_char,
    pub log_level: c_int,
}

#[repr(C)]
pub struct MpvEventEndFile {
    pub reason: c_int,
    pub error: c_int,
    pub playlist_entry_id: i64,
    pub playlist_insert_id: i64,
    pub playlist_insert_num_entries: c_int,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub union MpvNodeUnion {
    pub string: *mut c_char,
    pub flag: c_int,
    pub int64: i64,
    pub double_: f64,
    pub list: *mut MpvNodeList,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct MpvNode {
    pub u: MpvNodeUnion,
    pub format: c_int,
}

#[repr(C)]
pub struct MpvNodeList {
    pub num: c_int,
    pub values: *mut MpvNode,
    pub keys: *mut *mut c_char,
}

#[repr(C)]
pub struct MpvEvent {
    pub event_id: c_int,
    pub error: c_int,
    pub reply_userdata: u64,
    pub data: *mut c_void,
}

#[link(name = "mpv")]
extern "C" {
    fn mpv_create() -> *mut MpvHandle;
    fn mpv_initialize(ctx: *mut MpvHandle) -> c_int;
    fn mpv_terminate_destroy(ctx: *mut MpvHandle);
    fn mpv_set_option_string(
        ctx: *mut MpvHandle,
        name: *const c_char,
        data: *const c_char,
    ) -> c_int;
    fn mpv_set_property_string(
        ctx: *mut MpvHandle,
        name: *const c_char,
        data: *const c_char,
    ) -> c_int;
    fn mpv_set_property(
        ctx: *mut MpvHandle,
        name: *const c_char,
        format: c_int,
        data: *mut c_void,
    ) -> c_int;
    fn mpv_get_property(
        ctx: *mut MpvHandle,
        name: *const c_char,
        format: c_int,
        data: *mut c_void,
    ) -> c_int;
    fn mpv_get_property_string(ctx: *mut MpvHandle, name: *const c_char) -> *mut c_char;
    fn mpv_command(ctx: *mut MpvHandle, args: *const *const c_char) -> c_int;
    fn mpv_command_node(
        ctx: *mut MpvHandle,
        args: *mut MpvNode,
        result: *mut MpvNode,
    ) -> c_int;
    fn mpv_wait_event(ctx: *mut MpvHandle, timeout: f64) -> *mut MpvEvent;
    fn mpv_request_log_messages(ctx: *mut MpvHandle, min_level: *const c_char) -> c_int;
    fn mpv_error_string(error: c_int) -> *const c_char;
    fn mpv_free(data: *mut c_void);

    fn mpv_render_context_create(
        res: *mut *mut MpvRenderContextOpaque,
        mpv: *mut MpvHandle,
        params: *mut MpvRenderParam,
    ) -> c_int;
    fn mpv_render_context_set_update_callback(
        ctx: *mut MpvRenderContextOpaque,
        callback: Option<unsafe extern "C" fn(*mut c_void)>,
        callback_ctx: *mut c_void,
    );
    fn mpv_render_context_update(ctx: *mut MpvRenderContextOpaque) -> u64;
    fn mpv_render_context_render(
        ctx: *mut MpvRenderContextOpaque,
        params: *mut MpvRenderParam,
    ) -> c_int;
    fn mpv_render_context_report_swap(ctx: *mut MpvRenderContextOpaque);
    fn mpv_render_context_free(ctx: *mut MpvRenderContextOpaque);
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MpvError {
    pub code: c_int,
}

impl MpvError {
    pub fn new(code: c_int) -> Self {
        Self { code }
    }
}

impl fmt::Display for MpvError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let text = unsafe {
            let ptr = mpv_error_string(self.code);
            if ptr.is_null() {
                format!("mpv error {}", self.code)
            } else {
                CStr::from_ptr(ptr).to_string_lossy().into_owned()
            }
        };
        write!(f, "{} ({})", text, self.code)
    }
}

impl std::error::Error for MpvError {}

fn cstring(value: &str, label: &str) -> Result<CString, String> {
    CString::new(value).map_err(|_| format!("{label} 包含 NUL 字符"))
}

#[derive(Debug, Clone)]
pub struct LogMessage {
    pub prefix: String,
    pub text: String,
    pub log_level: c_int,
}

#[derive(Debug, Clone, Copy)]
pub struct EndFileInfo {
    pub reason: c_int,
    pub error: c_int,
}

pub struct MpvCore {
    raw: *mut MpvHandle,
}

unsafe impl Send for MpvCore {}

impl MpvCore {
    pub fn new() -> Result<Self, String> {
        let raw = unsafe { mpv_create() };
        if raw.is_null() {
            return Err("mpv_create() 返回空指针，无法初始化 libmpv".to_string());
        }
        Ok(Self { raw })
    }

    pub fn set_option_string(&self, name: &str, value: &str) -> Result<(), MpvError> {
        let name = cstring(name, "option name").map_err(|_| MpvError::new(-22))?;
        let value = cstring(value, "option value").map_err(|_| MpvError::new(-22))?;
        let code = unsafe { mpv_set_option_string(self.raw, name.as_ptr(), value.as_ptr()) };
        if code < 0 {
            Err(MpvError::new(code))
        } else {
            Ok(())
        }
    }

    pub fn initialize(&self) -> Result<(), MpvError> {
        let code = unsafe { mpv_initialize(self.raw) };
        if code < 0 {
            Err(MpvError::new(code))
        } else {
            Ok(())
        }
    }

    pub fn set_property_string(&self, name: &str, value: &str) -> Result<(), MpvError> {
        let name = cstring(name, "property name").map_err(|_| MpvError::new(-22))?;
        let value = cstring(value, "property value").map_err(|_| MpvError::new(-22))?;
        let code = unsafe { mpv_set_property_string(self.raw, name.as_ptr(), value.as_ptr()) };
        if code < 0 {
            Err(MpvError::new(code))
        } else {
            Ok(())
        }
    }

    pub fn set_property_flag(&self, name: &str, value: bool) -> Result<(), MpvError> {
        let name = cstring(name, "property name").map_err(|_| MpvError::new(-22))?;
        let mut flag: c_int = if value { 1 } else { 0 };
        let code = unsafe {
            mpv_set_property(
                self.raw,
                name.as_ptr(),
                MPV_FORMAT_FLAG,
                &mut flag as *mut c_int as *mut c_void,
            )
        };
        if code < 0 {
            Err(MpvError::new(code))
        } else {
            Ok(())
        }
    }

    pub fn set_property_double(&self, name: &str, value: f64) -> Result<(), MpvError> {
        let name = cstring(name, "property name").map_err(|_| MpvError::new(-22))?;
        let mut number = value;
        let code = unsafe {
            mpv_set_property(
                self.raw,
                name.as_ptr(),
                MPV_FORMAT_DOUBLE,
                &mut number as *mut f64 as *mut c_void,
            )
        };
        if code < 0 {
            Err(MpvError::new(code))
        } else {
            Ok(())
        }
    }

    pub fn get_property_string(&self, name: &str) -> Option<String> {
        let name = cstring(name, "property name").ok()?;
        let ptr = unsafe { mpv_get_property_string(self.raw, name.as_ptr()) };
        if ptr.is_null() {
            return None;
        }
        let value = unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() };
        unsafe { mpv_free(ptr as *mut c_void) };
        Some(value)
    }

    pub fn get_property_double(&self, name: &str) -> Option<f64> {
        let name = cstring(name, "property name").ok()?;
        let mut value: f64 = 0.0;
        let code = unsafe {
            mpv_get_property(
                self.raw,
                name.as_ptr(),
                MPV_FORMAT_DOUBLE,
                &mut value as *mut f64 as *mut c_void,
            )
        };
        if code < 0 {
            None
        } else {
            Some(value)
        }
    }

    pub fn get_property_i64(&self, name: &str) -> Option<i64> {
        let name = cstring(name, "property name").ok()?;
        let mut value: i64 = 0;
        let code = unsafe {
            mpv_get_property(
                self.raw,
                name.as_ptr(),
                MPV_FORMAT_INT64,
                &mut value as *mut i64 as *mut c_void,
            )
        };
        if code < 0 {
            None
        } else {
            Some(value)
        }
    }

    pub fn get_property_flag(&self, name: &str) -> Option<bool> {
        let name = cstring(name, "property name").ok()?;
        let mut value: c_int = 0;
        let code = unsafe {
            mpv_get_property(
                self.raw,
                name.as_ptr(),
                MPV_FORMAT_FLAG,
                &mut value as *mut c_int as *mut c_void,
            )
        };
        if code < 0 {
            None
        } else {
            Some(value != 0)
        }
    }

    pub fn command(&self, args: &[&str]) -> Result<(), MpvError> {
        let mut owned = Vec::with_capacity(args.len());
        for arg in args {
            owned.push(cstring(arg, "command arg").map_err(|_| MpvError::new(-22))?);
        }
        let mut ptrs: Vec<*const c_char> = owned.iter().map(|item| item.as_ptr()).collect();
        ptrs.push(ptr::null());
        let code = unsafe { mpv_command(self.raw, ptrs.as_ptr()) };
        if code < 0 {
            Err(MpvError::new(code))
        } else {
            Ok(())
        }
    }

    pub fn set_osd_overlay(
        &self,
        id: i64,
        format: &str,
        data: &str,
        res_x: i64,
        res_y: i64,
    ) -> Result<(), MpvError> {
        let k_name = CString::new("_name").unwrap();
        let k_id = CString::new("id").unwrap();
        let k_format = CString::new("format").unwrap();
        let k_data = CString::new("data").unwrap();
        let k_res_x = CString::new("res_x").unwrap();
        let k_res_y = CString::new("res_y").unwrap();
        let k_z = CString::new("z").unwrap();

        let v_name = CString::new("osd-overlay").unwrap();
        let v_format = cstring(format, "osd format").map_err(|_| MpvError::new(-22))?;
        let v_data = cstring(data, "osd data").map_err(|_| MpvError::new(-22))?;

        let mut keys: [*mut c_char; 7] = [
            k_name.as_ptr() as *mut c_char,
            k_id.as_ptr() as *mut c_char,
            k_format.as_ptr() as *mut c_char,
            k_data.as_ptr() as *mut c_char,
            k_res_x.as_ptr() as *mut c_char,
            k_res_y.as_ptr() as *mut c_char,
            k_z.as_ptr() as *mut c_char,
        ];
        let mut values: [MpvNode; 7] = [
            MpvNode {
                u: MpvNodeUnion {
                    string: v_name.as_ptr() as *mut c_char,
                },
                format: MPV_FORMAT_STRING,
            },
            MpvNode {
                u: MpvNodeUnion { int64: id },
                format: MPV_FORMAT_INT64,
            },
            MpvNode {
                u: MpvNodeUnion {
                    string: v_format.as_ptr() as *mut c_char,
                },
                format: MPV_FORMAT_STRING,
            },
            MpvNode {
                u: MpvNodeUnion {
                    string: v_data.as_ptr() as *mut c_char,
                },
                format: MPV_FORMAT_STRING,
            },
            MpvNode {
                u: MpvNodeUnion { int64: res_x },
                format: MPV_FORMAT_INT64,
            },
            MpvNode {
                u: MpvNodeUnion { int64: res_y },
                format: MPV_FORMAT_INT64,
            },
            MpvNode {
                u: MpvNodeUnion { int64: 0 },
                format: MPV_FORMAT_INT64,
            },
        ];
        let mut list = MpvNodeList {
            num: values.len() as c_int,
            values: values.as_mut_ptr(),
            keys: keys.as_mut_ptr(),
        };
        let mut root = MpvNode {
            u: MpvNodeUnion {
                list: &mut list as *mut MpvNodeList,
            },
            format: MPV_FORMAT_NODE_MAP,
        };
        let code = unsafe { mpv_command_node(self.raw, &mut root, ptr::null_mut()) };
        if code < 0 {
            Err(MpvError::new(code))
        } else {
            Ok(())
        }
    }

    pub fn request_log_messages(&self, level: &str) -> Result<(), MpvError> {
        let level = cstring(level, "log level").map_err(|_| MpvError::new(-22))?;
        let code = unsafe { mpv_request_log_messages(self.raw, level.as_ptr()) };
        if code < 0 {
            Err(MpvError::new(code))
        } else {
            Ok(())
        }
    }

    pub fn wait_event(&self, timeout: f64) -> *mut MpvEvent {
        unsafe { mpv_wait_event(self.raw, timeout) }
    }

    pub fn log_message(event: *const MpvEvent) -> Option<LogMessage> {
        if event.is_null() {
            return None;
        }
        unsafe {
            if (*event).event_id != MPV_EVENT_LOG_MESSAGE || (*event).data.is_null() {
                return None;
            }
            let msg = &*((*event).data as *const MpvEventLogMessage);
            Some(LogMessage {
                prefix: read_cstr(msg.prefix),
                text: read_cstr(msg.text),
                log_level: msg.log_level,
            })
        }
    }

    pub fn end_file_info(event: *const MpvEvent) -> Option<EndFileInfo> {
        if event.is_null() {
            return None;
        }
        unsafe {
            if (*event).event_id != MPV_EVENT_END_FILE || (*event).data.is_null() {
                return None;
            }
            let info = &*((*event).data as *const MpvEventEndFile);
            Some(EndFileInfo {
                reason: info.reason,
                error: info.error,
            })
        }
    }
}

impl Drop for MpvCore {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe { mpv_terminate_destroy(self.raw) };
            self.raw = ptr::null_mut();
        }
    }
}

pub struct MpvRenderContext {
    raw: *mut MpvRenderContextOpaque,
}

impl MpvRenderContext {
    pub fn create_opengl(
        core: &MpvCore,
        display_ctx: *mut c_void,
        get_proc_address: MpvGetProcAddress,
        x11_display: Option<*mut c_void>,
        wl_display: Option<*mut c_void>,
    ) -> Result<Self, MpvError> {
        let api = CString::new("opengl").expect("static api type");
        let mut init = MpvOpenglInitParams {
            get_proc_address: Some(get_proc_address),
            get_proc_address_ctx: display_ctx,
        };
        let mut advanced_control: c_int = 1;
        let mut params = Vec::new();
        params.push(MpvRenderParam::new(
            MPV_RENDER_PARAM_API_TYPE,
            api.as_ptr() as *mut c_void,
        ));
        params.push(MpvRenderParam::new(
            MPV_RENDER_PARAM_OPENGL_INIT_PARAMS,
            &mut init as *mut MpvOpenglInitParams as *mut c_void,
        ));
        params.push(MpvRenderParam::new(
            MPV_RENDER_PARAM_ADVANCED_CONTROL,
            &mut advanced_control as *mut c_int as *mut c_void,
        ));
        if let Some(display) = x11_display {
            params.push(MpvRenderParam::new(MPV_RENDER_PARAM_X11_DISPLAY, display));
        }
        if let Some(display) = wl_display {
            params.push(MpvRenderParam::new(MPV_RENDER_PARAM_WL_DISPLAY, display));
        }
        params.push(MpvRenderParam::new(
            MPV_RENDER_PARAM_INVALID,
            ptr::null_mut(),
        ));

        let mut raw = ptr::null_mut();
        let code = unsafe {
            mpv_render_context_create(&mut raw, core.raw, params.as_mut_ptr())
        };
        if code < 0 {
            return Err(MpvError::new(code));
        }
        Ok(Self { raw })
    }

    pub fn create_software(core: &MpvCore) -> Result<Self, MpvError> {
        let api = CString::new("sw").expect("static api type");
        let mut params = vec![
            MpvRenderParam::new(
                MPV_RENDER_PARAM_API_TYPE,
                api.as_ptr() as *mut c_void,
            ),
            MpvRenderParam::new(MPV_RENDER_PARAM_INVALID, ptr::null_mut()),
        ];
        let mut raw = ptr::null_mut();
        let code = unsafe {
            mpv_render_context_create(&mut raw, core.raw, params.as_mut_ptr())
        };
        if code < 0 {
            return Err(MpvError::new(code));
        }
        Ok(Self { raw })
    }

    pub fn set_update_callback(
        &self,
        callback: Option<unsafe extern "C" fn(*mut c_void)>,
        callback_ctx: *mut c_void,
    ) {
        unsafe {
            mpv_render_context_set_update_callback(self.raw, callback, callback_ctx);
        }
    }

    pub fn update(&self) -> u64 {
        unsafe { mpv_render_context_update(self.raw) }
    }

    pub fn render_opengl(&self, width: u32, height: u32) -> Result<(), MpvError> {
        self.render_opengl_fbo(0, width, height, true)
    }

    pub fn render_opengl_fbo(
        &self,
        target_fbo: i32,
        width: u32,
        height: u32,
        flip_y_value: bool,
    ) -> Result<(), MpvError> {
        let mut fbo = MpvOpenglFbo {
            fbo: target_fbo.max(0),
            w: width as c_int,
            h: height as c_int,
            internal_format: 0,
        };
        let mut flip_y: c_int = if flip_y_value { 1 } else { 0 };
        let mut depth: c_int = 0;
        let mut params = [
            MpvRenderParam::new(
                MPV_RENDER_PARAM_OPENGL_FBO,
                &mut fbo as *mut MpvOpenglFbo as *mut c_void,
            ),
            MpvRenderParam::new(
                MPV_RENDER_PARAM_FLIP_Y,
                &mut flip_y as *mut c_int as *mut c_void,
            ),
            MpvRenderParam::new(
                MPV_RENDER_PARAM_DEPTH,
                &mut depth as *mut c_int as *mut c_void,
            ),
            MpvRenderParam::new(MPV_RENDER_PARAM_INVALID, ptr::null_mut()),
        ];
        let code = unsafe {
            mpv_render_context_render(self.raw, params.as_mut_ptr())
        };
        if code < 0 {
            Err(MpvError::new(code))
        } else {
            Ok(())
        }
    }

    pub fn render_software(
        &self,
        width: u32,
        height: u32,
        stride: usize,
        pixel_ptr: *mut u8,
    ) -> Result<(), MpvError> {
        let mut size: [c_int; 2] = [width as c_int, height as c_int];
        let format = CString::new("rgb0").expect("static pixel format");
        let mut stride_value = stride;
        let mut params = [
            MpvRenderParam::new(
                MPV_RENDER_PARAM_SW_SIZE,
                size.as_mut_ptr() as *mut c_void,
            ),
            MpvRenderParam::new(
                MPV_RENDER_PARAM_SW_FORMAT,
                format.as_ptr() as *mut c_void,
            ),
            MpvRenderParam::new(
                MPV_RENDER_PARAM_SW_STRIDE,
                &mut stride_value as *mut usize as *mut c_void,
            ),
            MpvRenderParam::new(
                MPV_RENDER_PARAM_SW_POINTER,
                pixel_ptr as *mut c_void,
            ),
            MpvRenderParam::new(MPV_RENDER_PARAM_INVALID, ptr::null_mut()),
        ];
        let code = unsafe {
            mpv_render_context_render(self.raw, params.as_mut_ptr())
        };
        if code < 0 {
            Err(MpvError::new(code))
        } else {
            Ok(())
        }
    }

    pub fn report_swap(&self) {
        unsafe { mpv_render_context_report_swap(self.raw) };
    }
}

impl Drop for MpvRenderContext {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe { mpv_render_context_free(self.raw) };
            self.raw = ptr::null_mut();
        }
    }
}

fn read_cstr(ptr: *const c_char) -> String {
    if ptr.is_null() {
        return String::new();
    }
    unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() }
}

