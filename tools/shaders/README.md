# LiveHub Shader 目录

把 mpv 的 GLSL 用户 shader 放在这里，`tools/mpv-core.js` 与 `tools/native-core.js` 会自动扫描。

## 快速获取

```bash
node tools/fetch-shaders.js
```

脚本会下载：

- `FSRCNNX_x2_8-0-4-1.glsl`：实时超分，适合大多数独显 / 高性能核显；
- `FSRCNNX_x2_16-0-4-1.glsl`：更高质量，GPU 压力更大，对应 `ultra` 档；
- `Anime4K_*.glsl`：动画/番剧优化链，对应 `anime` 档。

也可以手动把 shader 放到 `~/.config/mpv/shaders/`，媒体核心同样会扫描。

## 档位对应

| 档位 | 主要能力 | shader |
| --- | --- | --- |
| `low` | 低延迟、弱 GPU | 无 |
| `balanced` | 硬解 + deband + 轻度锐化 | 无 |
| `quality` | 超分 + deband + 锐化 | FSRCNNX x2 8-0-4-1 |
| `smooth` | 帧混合/时间插值 | 无 |
| `anime` | 动画线条/纹理增强 | Anime4K 链 |
| `ultra` | 超分 + 补帧 | FSRCNNX x2 16-0-4-1 |

## 注意

- `smooth` 是 mpv 自带的帧混合/时间插值，不是 RIFE 级运动补偿；快速运动可能有拖影。
- 真正的运动补偿补帧需要 SVP/VapourSynth 或 RIFE，延迟和算力成本更高，后续作为可选 sidecar。
- 非整数倍缩放（如 1080p→1440p）下 FSRCNNX 可能先 2x 再缩回，收益不如整数倍场景。
- 直播源码率低时，超分会放大噪点和块效应；建议配合 deband/轻降噪，而不是一味加锐化。
- 第三方 shader 的许可证以各自仓库为准（FSRCNNX、Anime4K）。
