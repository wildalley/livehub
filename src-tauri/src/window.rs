//! 桌面小窗：把主窗口缩成置顶小窗口（网页播放与内嵌 libmpv 都适用），退出时恢复原尺寸和位置。

use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde::Deserialize;
use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize};

/// 小窗的长边（逻辑像素）与距屏幕边缘的距离。
const MINI_LONG_EDGE: f64 = 480.0;
const MINI_MARGIN: f64 = 24.0;
/// 普通窗口的最小尺寸，与 lib.rs 中的窗口设置一致。
pub const NORMAL_MIN: (f64, f64) = (720.0, 480.0);

#[derive(Clone, Copy)]
struct Saved {
    size: PhysicalSize<u32>,
    pos: PhysicalPosition<i32>,
    maximized: bool,
}

#[derive(Clone)]
pub struct MiniWindow {
    app: AppHandle,
    saved: Arc<Mutex<Option<Saved>>>,
}

#[derive(Deserialize)]
struct MiniReq {
    on: bool,
    #[serde(default)]
    ratio: f64,
}

/// 按视频比例求小窗尺寸：横屏长边为宽，竖屏长边为高。
fn mini_size(ratio: f64) -> (f64, f64) {
    let r = if ratio.is_finite() && ratio > 0.0 { ratio.clamp(0.45, 3.6) } else { 16.0 / 9.0 };
    if r >= 1.0 {
        (MINI_LONG_EDGE, (MINI_LONG_EDGE / r).round())
    } else {
        ((MINI_LONG_EDGE * r).round(), MINI_LONG_EDGE)
    }
}

impl MiniWindow {
    pub fn new(app: AppHandle) -> Self {
        Self { app, saved: Arc::new(Mutex::new(None)) }
    }

    fn apply(&self, on: bool, ratio: f64) -> tauri::Result<bool> {
        let Some(win) = self.app.get_webview_window("main") else { return Ok(false) };
        let mut saved = self.saved.lock().unwrap();
        if on {
            if saved.is_none() {
                let maximized = win.is_maximized()?;
                if maximized {
                    win.unmaximize()?;
                }
                *saved = Some(Saved { size: win.inner_size()?, pos: win.outer_position()?, maximized });
            }
            if win.is_fullscreen()? {
                win.set_fullscreen(false)?;
            }
            let (w, h) = mini_size(ratio);
            win.set_min_size(Some(LogicalSize::new(200.0, 120.0)))?;
            win.set_size(LogicalSize::new(w, h))?;
            win.set_always_on_top(true)?;
            // 放到当前显示器工作区的右下角
            if let Some(monitor) = win.current_monitor()? {
                let area = monitor.work_area();
                let scale = monitor.scale_factor();
                let outer = win.outer_size()?;
                let margin = (MINI_MARGIN * scale) as i32;
                let x = area.position.x + area.size.width as i32 - outer.width as i32 - margin;
                let y = area.position.y + area.size.height as i32 - outer.height as i32 - margin;
                win.set_position(PhysicalPosition::new(x.max(area.position.x), y.max(area.position.y)))?;
            }
        } else {
            win.set_always_on_top(false)?;
            win.set_min_size(Some(LogicalSize::new(NORMAL_MIN.0, NORMAL_MIN.1)))?;
            if let Some(prev) = saved.take() {
                win.set_size(prev.size)?;
                win.set_position(prev.pos)?;
                if prev.maximized {
                    win.maximize()?;
                }
            }
            let _ = win.set_focus();
        }
        Ok(true)
    }
}

async fn mini(State(mw): State<MiniWindow>, Json(req): Json<MiniReq>) -> Response {
    // 窗口操作会等待主线程，放到阻塞线程里执行
    let result = tauri::async_runtime::spawn_blocking(move || mw.apply(req.on, req.ratio)).await;
    match result {
        Ok(Ok(true)) => StatusCode::NO_CONTENT.into_response(),
        Ok(Ok(false)) => (StatusCode::NOT_FOUND, "没有主窗口").into_response(),
        Ok(Err(err)) => (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response(),
        Err(err) => (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response(),
    }
}

pub fn router(mw: MiniWindow) -> Router {
    Router::new()
        .route("/app/mini", post(mini))
        .layer(axum::middleware::from_fn(crate::sync::local_guard))
        .with_state(mw)
}

#[cfg(test)]
mod tests {
    use super::mini_size;

    #[test]
    fn mini_size_follows_video_ratio() {
        assert_eq!(mini_size(16.0 / 9.0), (480.0, 270.0));
        assert_eq!(mini_size(4.0 / 3.0), (480.0, 360.0));
        assert_eq!(mini_size(9.0 / 16.0), (270.0, 480.0));
        assert_eq!(mini_size(0.0), (480.0, 270.0));
        assert_eq!(mini_size(10.0), (480.0, 133.0));
    }
}
