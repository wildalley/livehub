fn main() {
    // 声明应用命令，生成 allow-douyin-reply 权限：只授予隐藏的抖音窗口（见 capabilities/douyin.json）
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["douyin_reply"])),
    )
    .expect("tauri build script failed");
}
