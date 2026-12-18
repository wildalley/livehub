//! macOS：在 WKWebView 的父视图里插入一个 NSView，排在 WKWebView 之下。
//! WKWebView 不绘制背景、页面只在舞台处挖空，libmpv 的 OpenGL 画面从洞里露出来。

use std::ffi::c_void;
use std::ptr::NonNull;

use objc2::rc::Retained;
use objc2::MainThreadMarker;
use objc2_app_kit::{NSAutoresizingMaskOptions, NSView, NSWindowOrderingMode};
use objc2_foundation::{NSPoint, NSRect, NSSize};
use raw_window_handle::{AppKitDisplayHandle, AppKitWindowHandle, RawDisplayHandle, RawWindowHandle};

use super::HostParent;
use crate::stage::StageRect;

pub struct VideoView {
    view: Option<Retained<NSView>>,
    webview: Retained<NSView>,
}

impl VideoView {
    pub fn create(parent: &HostParent) -> Result<Self, String> {
        let HostParent::WebView(ptr) = *parent;
        let mtm = MainThreadMarker::new().ok_or_else(|| "必须在主线程创建视频视图".to_string())?;
        let webview = unsafe { Retained::retain(ptr.cast::<NSView>()) }
            .ok_or_else(|| "WKWebView 指针为空".to_string())?;
        let superview = unsafe { webview.superview() }
            .ok_or_else(|| "WKWebView 还没有父视图".to_string())?;
        let frame = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(16.0, 16.0));
        let view = NSView::initWithFrame(mtm.alloc::<NSView>(), frame);
        view.setHidden(true);
        superview.addSubview_positioned_relativeTo(&view, NSWindowOrderingMode::Below, Some(&webview));
        Ok(Self {
            view: Some(view),
            webview,
        })
    }

    fn view(&self) -> &NSView {
        self.view.as_deref().expect("视频视图已移除")
    }

    pub fn raw_handles(&self) -> (RawDisplayHandle, RawWindowHandle) {
        let ptr = self.view() as *const NSView as *mut c_void;
        let handle = AppKitWindowHandle::new(NonNull::new(ptr).expect("non-null view"));
        (
            RawDisplayHandle::AppKit(AppKitDisplayHandle::new()),
            RawWindowHandle::AppKit(handle),
        )
    }

    /// 按舞台矩形（CSS 像素 = 点）摆放视图，返回后备缓冲的像素尺寸。
    pub fn place(&self, rect: StageRect) -> (u32, u32) {
        let Some(view) = self.view.as_deref() else {
            return (1, 1);
        };
        let web_frame = self.webview.frame();
        let flipped = unsafe { self.webview.superview() }
            .map(|superview| superview.isFlipped())
            .unwrap_or(false);
        let width = rect.width as f64;
        let height = rect.height as f64;
        let x = web_frame.origin.x + rect.x as f64;
        // AppKit 默认左下角为原点，页面坐标以视口左上角为原点
        let y = if flipped {
            web_frame.origin.y + rect.y as f64
        } else {
            web_frame.origin.y + web_frame.size.height - rect.y as f64 - height
        };
        view.setFrame(NSRect::new(NSPoint::new(x, y), NSSize::new(width, height)));
        // 窗口变高时保持与顶部的距离，等页面重新上报前不跑位
        view.setAutoresizingMask(if flipped {
            NSAutoresizingMaskOptions::ViewMaxYMargin
        } else {
            NSAutoresizingMaskOptions::ViewMinYMargin
        });
        view.setHidden(!rect.visible);
        let scale = view
            .window()
            .map(|window| window.backingScaleFactor())
            .unwrap_or(1.0);
        (
            ((width * scale).round() as u32).max(1),
            ((height * scale).round() as u32).max(1),
        )
    }

    pub fn display_hz(&self) -> Option<f64> {
        let screen = self.view().window()?.screen()?;
        let hz = screen.maximumFramesPerSecond() as f64;
        (hz >= 20.0).then_some(hz)
    }

    pub fn destroy(&mut self) {
        if let Some(view) = self.view.take() {
            view.removeFromSuperview();
        }
    }
}
