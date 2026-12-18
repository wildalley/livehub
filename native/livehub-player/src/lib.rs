//! LiveHub 原生播放核心：libmpv render API + OpenGL。
//! 同时供 `livehub-player` 独立宿主与 Tauri 桌面壳（src-tauri）以库形式复用。

pub mod cli;
pub mod control;
pub mod danmu;
#[cfg(all(target_os = "linux", feature = "desktop"))]
pub mod embed;
#[cfg(any(target_os = "windows", target_os = "macos"))]
pub mod hosted;
pub mod mpv_ffi;
pub mod player;
pub mod probe;
pub mod probe_gl;
pub mod profile;
pub mod render;
pub mod stage;
