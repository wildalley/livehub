//! libmpv 链接搜索路径：
//! - `MPV_LIB_DIR`：显式指定（Windows 上放 mpv.lib 的目录，CI 由 mpv-dev 包生成）；
//! - macOS：Homebrew 的默认前缀。
use std::path::Path;

fn main() {
    println!("cargo:rerun-if-env-changed=MPV_LIB_DIR");
    if let Ok(dir) = std::env::var("MPV_LIB_DIR") {
        if !dir.trim().is_empty() {
            println!("cargo:rustc-link-search=native={}", dir.trim());
        }
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        for dir in ["/opt/homebrew/lib", "/usr/local/lib"] {
            if Path::new(dir).exists() {
                println!("cargo:rustc-link-search=native={dir}");
            }
        }
    }
}
