//! Windows：在 WebView2 所在的顶层窗口里创建一个子窗口，垫在 WebView2 之下。
//! WebView2 背景透明、页面只在舞台处挖空，libmpv 的画面从洞里露出来。

use std::num::NonZeroIsize;
use std::ptr;
use std::sync::Once;

use raw_window_handle::{
    RawDisplayHandle, RawWindowHandle, Win32WindowHandle, WindowsDisplayHandle,
};
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    EnumDisplaySettingsW, GetMonitorInfoW, MonitorFromWindow, ValidateRect, DEVMODEW,
    ENUM_CURRENT_SETTINGS, MONITORINFO, MONITORINFOEXW, MONITOR_DEFAULTTONEAREST,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, IsWindow, RegisterClassExW, SetWindowPos,
    CS_OWNDC, HTTRANSPARENT, HWND_BOTTOM, SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE,
    SWP_NOSIZE, SWP_SHOWWINDOW, WM_ERASEBKGND, WM_NCHITTEST, WM_PAINT, WNDCLASSEXW, WS_CHILD,
    WS_CLIPCHILDREN, WS_EX_NOPARENTNOTIFY,
};

use super::HostParent;
use crate::stage::StageRect;

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe extern "system" fn video_wndproc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        // 画面由渲染线程负责，不让 GDI 擦成白底
        WM_ERASEBKGND => 1,
        WM_PAINT => {
            ValidateRect(hwnd, ptr::null());
            0
        }
        // 鼠标交给上层 WebView
        WM_NCHITTEST => HTTRANSPARENT as LRESULT,
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

const CLASS_NAME: &str = "LiveHubVideoView";

fn register_class() -> Result<(), String> {
    static REGISTER: Once = Once::new();
    static mut OK: bool = false;
    REGISTER.call_once(|| unsafe {
        let class = wide(CLASS_NAME);
        let info = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            // WGL 要求窗口有自己的 DC
            style: CS_OWNDC,
            lpfnWndProc: Some(video_wndproc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: GetModuleHandleW(ptr::null()),
            hIcon: ptr::null_mut(),
            hCursor: ptr::null_mut(),
            hbrBackground: ptr::null_mut(),
            lpszMenuName: ptr::null(),
            lpszClassName: class.as_ptr(),
            hIconSm: ptr::null_mut(),
        };
        OK = RegisterClassExW(&info) != 0;
    });
    if unsafe { OK } {
        Ok(())
    } else {
        Err("注册视频子窗口类失败".to_string())
    }
}

pub struct VideoView {
    hwnd: HWND,
    parent: HWND,
}

impl VideoView {
    pub fn create(parent: &HostParent) -> Result<Self, String> {
        let HostParent::Hwnd(parent) = *parent;
        let parent = parent as HWND;
        if parent.is_null() || unsafe { IsWindow(parent) } == 0 {
            return Err("宿主窗口句柄无效".to_string());
        }
        register_class()?;
        let class = wide(CLASS_NAME);
        let title = wide("");
        // 不加 WS_CLIPSIBLINGS：WebView2 在它上面，若裁掉兄弟窗口区域就什么也画不出来
        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_NOPARENTNOTIFY,
                class.as_ptr(),
                title.as_ptr(),
                WS_CHILD | WS_CLIPCHILDREN,
                0,
                0,
                16,
                16,
                parent,
                ptr::null_mut(),
                GetModuleHandleW(ptr::null()),
                ptr::null(),
            )
        };
        if hwnd.is_null() {
            return Err("创建视频子窗口失败".to_string());
        }
        unsafe {
            SetWindowPos(
                hwnd,
                HWND_BOTTOM,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
        Ok(Self { hwnd, parent })
    }

    pub fn raw_handles(&self) -> (RawDisplayHandle, RawWindowHandle) {
        let mut handle =
            Win32WindowHandle::new(NonZeroIsize::new(self.hwnd as isize).expect("non-null hwnd"));
        handle.hinstance = NonZeroIsize::new(unsafe { GetModuleHandleW(ptr::null()) } as isize);
        (
            RawDisplayHandle::Windows(WindowsDisplayHandle::new()),
            RawWindowHandle::Win32(handle),
        )
    }

    fn scale(&self) -> f64 {
        let dpi = unsafe { GetDpiForWindow(self.parent) };
        if dpi == 0 {
            1.0
        } else {
            dpi as f64 / 96.0
        }
    }

    /// 按舞台矩形（CSS 像素）摆放子窗口，返回物理像素尺寸。
    pub fn place(&self, rect: StageRect) -> (u32, u32) {
        let scale = self.scale();
        let x = (rect.x as f64 * scale).round() as i32;
        let y = (rect.y as f64 * scale).round() as i32;
        let w = ((rect.width as f64 * scale).round() as i32).max(1);
        let h = ((rect.height as f64 * scale).round() as i32).max(1);
        let show = if rect.visible {
            SWP_SHOWWINDOW
        } else {
            SWP_HIDEWINDOW
        };
        unsafe {
            SetWindowPos(self.hwnd, HWND_BOTTOM, x, y, w, h, SWP_NOACTIVATE | show);
        }
        (w as u32, h as u32)
    }

    pub fn display_hz(&self) -> Option<f64> {
        unsafe {
            let monitor = MonitorFromWindow(self.parent, MONITOR_DEFAULTTONEAREST);
            if monitor.is_null() {
                return None;
            }
            let mut info: MONITORINFOEXW = std::mem::zeroed();
            info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
            if GetMonitorInfoW(monitor, &mut info as *mut MONITORINFOEXW as *mut MONITORINFO) == 0 {
                return None;
            }
            let mut mode: DEVMODEW = std::mem::zeroed();
            mode.dmSize = std::mem::size_of::<DEVMODEW>() as u16;
            if EnumDisplaySettingsW(info.szDevice.as_ptr(), ENUM_CURRENT_SETTINGS, &mut mode) == 0 {
                return None;
            }
            let hz = mode.dmDisplayFrequency as f64;
            (hz >= 20.0).then_some(hz)
        }
    }

    pub fn destroy(&mut self) {
        if !self.hwnd.is_null() {
            unsafe {
                DestroyWindow(self.hwnd);
            }
            self.hwnd = ptr::null_mut();
        }
    }
}
