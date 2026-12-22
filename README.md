# LiveHub

支持 **B 站、斗鱼、虎牙和抖音** 的跨平台直播播放器，提供选台、搜索、多线路回退与实时弹幕。Android 默认使用 Media3 与 OpenGL ES 3，Linux、Windows、macOS 桌面版把 libmpv 画面内嵌在主窗口里，浏览器使用网页播放。

[查看 v0.10.0 更新记录](CHANGELOG.md) · [Android 播放与画质](#android-播放与画质) · [弹幕与付费留言](#弹幕与付费留言)

> GitHub 仓库：https://github.com/wildalley/livehub

## 核心特性

- **Tauri 2 桌面应用（v0.4 新增）**
  - `src-tauri/` 单进程运行：用 Rust 移植了 `tools/proxy.js`（`/proxy`、`/stream` HLS 改写、`/ws` 弹幕转发、`/bili-qr/*`）与 `tools/native-core.js`（`/play`、`/status` 等同名 API），前端无需任何改动。
  - Linux 下把 Tauri 窗口里的 WebView 移入 `GtkOverlay`，`libmpv` 的 `GtkGLArea` 垫在透明舞台之下，单窗口原生播放 + GPU 弹幕；页面除舞台外完全不透明，在开启窗口模糊的合成器（如 niri）下亮/暗主题也不会透出壁纸。
  - Windows / macOS 安装版：WebView2 / WKWebView 背景透明，原生子视图（Win32 子窗口 / NSView）垫在其下，`libmpv` 在独立渲染线程用 OpenGL 绘制；页面经本地接口 `/embed` 上报舞台位置。安装包自带 libmpv，无需另装 mpv。
  - 直播间深链：`#/watch?platform=huya&room=333003`，可作为启动参数（`livehub '#/watch?platform=huya&room=333003'`），后续用于手机 / 电视端启动。
- **多平台播放内核**
  - **内置 libmpv 原生宿主（默认）**：`native/livehub-player/` 在进程内直连 `libmpv render API + OpenGL`，无需安装外部 `mpv` 命令；切档不重启进程，支持 6 档画质预设、掉帧自动降档与多线路故障切换。
  - **Linux 单窗口内嵌桌面壳**：`npm run desktop` 通过 GTK 3 + WebKit2GTK 4.1 + `GtkGLArea` 将 `libmpv` 画面直接嵌入主窗口播放舞台，并在 `libmpv` OpenGL 管线内使用 `osd-overlay`（`libass`）GPU 渲染滚动弹幕，开启超分与补帧时弹幕依然满帧流畅。
  - **网页播放与轻量滤镜**：桌面/移动端/平板浏览器或无原生引擎环境下自动回退至 `flv.js` / `hls.js`，支持 WebGL2 单 pass 锐化/暖色/鲜艳滤镜与 CSS 合成器自动回退，6 档画质预设在非全屏和移动设备上同样可用。
  - **外部 mpv 回退（可选）**：显式运行 `npm run start:mpv` 或 `--core mpv` 可使用系统 `mpv`。
- **现代直播工作台界面（亮/暗双主题 · 多平台适配）**
  - **频道色主题**：界面框架保持中性灰，强调色跟随当前平台（B站粉 / 斗鱼橙 / 虎牙黄 / 抖音青），切换平台时顶栏调台线随之扫过；红色只用于“直播中”和错误提示。
  - **分组设置抽屉**：外观 / 播放 / 弹幕 / 账号 / 诊断 五个标签页，引擎状态按钮直达播放设置。
  - **多端响应式布局**：自动识别或手动切换 **桌面（左侧导航栏） / 移动触控（底部导航栏） / Android TV（10-Foot 遥控器方向键空间导航）**；浅色/深色主题单帧瞬切，并与 Linux 内嵌壳同步。
  - **四视图 hash 路由**：`#/home`（发现与高密度卡片网格）、`#/favorites`（带主播头像的收藏管理）、`#/history`（独立最近观看记录）、`#/watch`（直播舞台 + 实时弹幕侧栏）以及切页保留播放的底部迷你播放器。
  - 收藏页在前台时自动更新**开播状态**。头像和卡片逐个显示查询结果，直播中的房间优先排列。点「只看直播」筛选正在开播的主播。平台未返回明确结果时显示「状态未知」，可点「刷新状态」重试。
  - **B 站风格播放器交互**：
    - 视频内自动隐藏悬浮控制条：极简无框清晰度 / 精简「线路 1 / 线路 2」 / 画质档位选择，右侧统一为 **三态弹幕图标（半屏 / 全屏 / 关闭）+ 弹幕高级设置 + 竖向悬浮音量 + 视频流信息 HUD + 全屏图标**。
    - 舞台手势调节：左半屏上下滑动调画面亮度（`20%–100%`），右半屏上下滑动调音量（`0%–100%`），屏幕中央实时显示手势 HUD。
    - 右键菜单与实时视频流信息面板：查看引擎、源分辨率 → 渲染分辨率、源帧率 → 实时输出帧率与显示器刷新率、着色器/补帧管线状态、实时码率、硬解方式、丢帧数与缓冲秒数。
- **B 站扫码登录（解锁原画 / 蓝光）**
  - 内置零依赖 ISO 18004 二维码编码器（`js/qr.js`），在设置抽屉直接使用 B 站 App 扫码登录并自动保存 `SESSDATA`（仅保存在本机浏览器），也支持手动粘贴 Cookie。
- **诊断与崩溃日志**
  - 设置抽屉内置运行环境、前端异常、原生宿主状态收集与自动脱敏，一键复制 Markdown 诊断报告或直接跳转 GitHub Issues 上报。

## 下载 Release 预编译包

前往 [GitHub Releases](https://github.com/wildalley/livehub/releases) 下载对应平台的发布压缩包（除 Tauri 桌面应用外，其余包需要本机已安装 Node.js 18+）：

| 平台 | 发布包 | 说明 |
| --- | --- | --- |
| **Windows x64 安装包** | `livehub-v*-windows-x64-setup.exe` / `.msi` | 双击安装，无需 Node.js；内置 libmpv，原生画面、超分补帧与 GPU 弹幕都在主窗口里 |
| **macOS Apple Silicon 安装包** | `livehub-v*-macos-arm64.dmg` | 拖入“应用程序”，内置 libmpv，无需 Homebrew；未经公证，首次打开请右键 → 打开 |
| **Android 手机** | `livehub-v*-android.apk` | 直接安装（arm64 / armv7），手机触控布局 |
| **Android 电视** | `livehub-v*-android-tv.apk` | 出现在电视桌面（Leanback），启动即为遥控器 10-foot 布局，支持方向键导航 |
| **Linux x86_64 · Tauri 桌面应用** | `livehub-app-v*-linux-x64.tar.gz` | 单个 `livehub` 可执行文件，无需 Node.js；需系统提供 `libmpv`、WebKitGTK 4.1（Arch：`mpv webkit2gtk-4.1`；Debian/Ubuntu：`libmpv2 libwebkit2gtk-4.1-0`） |
| **Linux x86_64** | `livehub-v*-linux-x64.tar.gz` | 含预编译 `bin/livehub-player`（支持 `--embed` 单窗口桌面壳），运行 `./livehub-desktop.sh` 或 `./livehub-web.sh` |
| **Windows x86_64** | `livehub-v*-windows-x64.zip` | 含预编译 `bin/livehub-player.exe` 与 `libmpv-2.dll`，双击 `LiveHub.bat` 启动 |
| **macOS Apple Silicon** | `livehub-v*-macos-arm64.tar.gz` | 含预编译 `bin/livehub-player`（需 `brew install mpv` 提供 `libmpv`），运行 `./LiveHub.command` |
| **通用 Web / Android (Termux)** | `livehub-v*-web-portable.zip` / `.tar.gz` | 纯 Node.js + Web 前端便携包，无需编译，适合 Android / Termux / 平板 / TV 浏览器 |

> 提示：桌面应用在 设置 → 播放 → 画质增强文件 里一键下载 FSRCNNX 超分与 Anime4K 动画着色器（补帧无需文件）；Node 版解压后在目录内执行一次 `npm run shaders` 下载到 `tools/shaders/`。
>
> 在「设置 → 关于」中点击「检查更新」。Android 手机和电视会分别下载对应的 APK，校验后由系统提示确认安装。首次更新时，请按系统提示允许 LiveHub 安装应用，返回后继续安装。取消后可点击「安装更新」重试。Windows 安装版与 macOS 应用支持应用内下载安装，Linux 版提供下载页。

## 从源码快速开始

环境要求：
- **Node.js 18+**（项目零 npm 运行依赖，无需 `npm install`）；
- **原生播放器构建依赖**（仅源码构建需要）：Rust stable + Cargo、`libmpv` 开发库；
- **Linux 单窗口内嵌壳依赖**：GTK 3、WebKit2GTK 4.1 开发库（`pkg-config webkit2gtk-4.1`）以及 X11/Wayland 合成器。

### Tauri 桌面应用（推荐，Linux）

```bash
npm run app            # 构建并启动（cargo run --release）
npm run app:build      # 仅构建：src-tauri/target/release/livehub
npm run app:test       # Rust 单元测试

# 开发：直接读取仓库里的前端文件，改完刷新即可，无需重新编译
LIVEHUB_WEB_ROOT=$PWD ./src-tauri/target/release/livehub
# 调试日志 + WebView 开发者工具
LIVEHUB_VERBOSE=1 ./src-tauri/target/release/livehub
```

### Windows / macOS 安装包与 Android APK

```bash
npm run app:windows      # Windows 上执行：生成 NSIS 安装包与 MSI（先准备 libmpv，见下）
npm run app:android      # 手机 APK（需 Android SDK / NDK、JDK 17+、rustup Android 目标）
npm run app:android:preview  # ARM64 测试版，独立包名 app.livehub.preview，可与正式版共存
npm run app:android:tv   # 电视 APK（cargo feature `tv`：启动即遥控器布局）
```

预览包使用本机调试证书。生成文件为 `dist/livehub-v<版本>-preview-arm64.apk`，可用 `LIVEHUB_PREVIEW_VERSION` 指定版本。构建脚本可从不入库的 `.run/android/env` 加载当前项目的工具链设置。

Android 构建环境变量：`ANDROID_HOME`、`NDK_HOME`、`JAVA_HOME`。发布签名从 `src-tauri/gen/android/keystore.properties`（不入库，字段 `storeFile` / `password` / `keyAlias`）或环境变量 `LIVEHUB_KEYSTORE_PATH` / `LIVEHUB_KEYSTORE_PASSWORD` / `LIVEHUB_KEY_ALIAS` 读取；CI 使用仓库密钥 `LIVEHUB_KEYSTORE_B64` 与 `LIVEHUB_KEYSTORE_PASSWORD`。

Windows 安装包需要 libmpv：在 MSVC 开发者命令行执行 `./tools/fetch-libmpv-windows.ps1`（下载 mpv-dev 并生成 `mpv.lib`），设置环境变量 `MPV_LIB_DIR` 为其输出目录，再把 `libmpv-2.dll` 复制到 `src-tauri/libmpv/`，`tauri.windows.conf.json` 会把它装到 exe 旁边。

macOS 安装包：`brew install mpv dylibbundler`，在 `src-tauri/` 执行 `npx @tauri-apps/cli build --bundles app`，再运行 `tools/bundle-macos-app.sh src-tauri/target/release/bundle/macos/LiveHub.app dist/LiveHub.dmg`，把 libmpv 及其依赖打进 `.app` 并生成 DMG。

Android 与桌面版在应用内运行同一套 Rust 本地服务（代理 / 弹幕转发），Android 默认使用 Media3，桌面版内嵌 libmpv；原生引擎不可用时自动改用网页播放（flv.js / hls.js）。
播放器随应用分发 npm 官方包 flv.js@1.6.2 和 hls.js@1.5.13 的 dist 目录中的压缩脚本，许可证位于 js/ 下对应的 LICENSE.txt 文件。启动无需从 CDN 下载播放库，直播流仍需联网。

### Android 播放与画质

Android 默认使用自动清晰度，可在播放器控制条中手动锁定。默认使用 Media3 原生播放，自动记住上次选择的增强模式和超分、补帧档位。选择「低延迟」可关闭画面增强。弹幕由浏览器合成滚动，轨道拥堵时最多排队 4 秒。画质详情显示本次收到与上屏的弹幕条数。轻点画面后，点击控制栏最右侧的全屏图标切换横屏。竖屏时在视频下方选择超分和补帧档位，横屏时点信息图标打开「视频流信息」即可调整。

Android 版在本机记录最近 12 个 B 站房间成功播放的线路域名和编号，30 分钟后失效。播放地址仍在进入时获取。自动原生起播时，最多并发请求三条同路径的 B 站 FLV 线路，复用最先返回有效视频头的连接。手动选线不参与测速。

Android 竖屏和横屏共用同一个原生播放会话。Media3 通过本机媒体代理播放 FLV 或 HLS，沿用网页弹幕和控制栏。原生播放失败、启动超时或持续卡住时自动回退到网页播放。也可在「视频流信息」中手动切换，网页切回原生时等首帧和音频就绪再交接。部分虎牙 FLV 的头部漏标音频，原生请求会补上音频标记。

原生模式沿用同一组超分和补帧档位。两项关闭时，Media3 直接输出到 TextureView。开启时，MediaCodec 通过 SurfaceTexture 向 GLES 3 渲染线程提供图像，时域重建和运动补偿共享两帧纹理。自动倍率按观看区域匹配，手动倍率最高渲染到 3840 × 2160 再适配屏幕。省电、标准、精细分别使用 12、8、6 像素的运动网格。连续低帧率输入最多插入一个中间帧，高帧率输入跳过补帧。渲染压力持续偏高或超分像素数达到显示区域的四倍时，中间帧直接按显示尺寸合成，原帧保留所选超分档位。增强不可用会回退到原生直出。

原生信息面板的「丢帧」是本次 Media3 会话累计的解码输出丢帧。绘制统计按档位和尺寸重置，「迟到」表示下一帧到达时原帧仍待绘制，「跳过」是因时序不连续等原因未插帧的次数。绘制帧率记录 EGL 提交速度，无法直接反映屏幕合成器实际呈现的帧数。

#### 网页回退与自适应

Android 网页播放的「超分」用 WebGL2 做边缘重建和相邻帧运动补偿，最高放大 2 倍，自动档按视频实际显示区域的物理像素等比渲染，最高 3200 × 1800，显示区域小于源视频时跳过放大，手动档可选 1.25×、1.5× 和 2×，上限为 3840 × 2160。画面按屏幕尺寸等比显示。「补帧」根据 WebView 刷新回调估算可用帧率，为连续的低帧率视频生成运动补偿中间帧。30 fps 源在约 90 Hz 时，标准和精细档先尝试双倍输出，连续稳定 90 帧后可尝试三倍。刷新不足、渲染迟到或 60 fps 源会跳过插帧。省电、标准、精细三档的运动估计网格间距分别为 12、8、6 像素。「极致」同时请求两项增强。对比度和暖色为独立的显示滤镜。视频流信息面板显示源尺寸、渲染尺寸、源帧率、每秒绘制帧数和累计生成的中间帧数。绘制帧率不等同于屏幕实际刷新率。

网页播放详情同时显示本次流的累计丢帧数和近期丢帧率。起播预热后，每约 3 秒统计一次，连续两次丢帧率达到 5%、一次达到 18%，或连续两个窗口的绘制跳过率超过 8% 时，先降低增强开销，保留所选目标档位。如果增强全部暂停仍丢帧，自动模式可逐档降低源清晰度。播放稳定约 90 秒后尝试恢复一级增强，源清晰度每次播放只尝试回升一次。切换源清晰度会重新缓冲。

### 弹幕与付费留言

斗鱼弹幕优先直连，失败时切换端口和本地转发。Android 抖音网页短号使用单独的 WebView 加载公开聊天室，屏蔽图片和常用视频流请求，监听聊天列表变更，每批最多转发 50 条消息。关闭弹幕、离开播放会话或应用进入后台时释放这个页面。该模式会增加内存和网络开销，受公开直播页布局和访客访问限制影响。

B 站醒目留言、斗鱼超级弹幕、虎牙实时超级弹幕和礼物留言单独在视频上显示，不进入普通弹幕列表。抖音安卓端仅在公开聊天室提供可识别的标记时区分礼物和付费留言。普通礼物不弹出卡片。B 站按消息截止时间或持续时长自动移除，虎牙带完整内容的超级弹幕推送按剩余秒数或总时长移除，缺少时间信息时默认显示 8 秒。安卓一次展示一条，有多条时每 4 秒轮换，遵循弹幕开关和关键词屏蔽。只有平台提供明确金额时才显示价格。

切换房间或关闭弹幕时清空卡片。应用不保存付费留言历史，也不根据普通礼物价值推算展示时间。仅有通知、没有正文的虎牙消息不会触发卡片。

### 本地服务

本地服务优先使用 `127.0.0.1:8095`（页面 + 代理）与 `127.0.0.1:8788`（原生播放 API），端口被占用时自动改用空闲端口。

### 一键启动（Node 版）

```bash
# 浏览器 UI + 原生 libmpv 窗口（缺二进制时自动 cargo build）
npm start

# Linux 单窗口内嵌桌面壳（GTK + WebKit2GTK + GLArea）
npm run desktop

# 获取 FSRCNNX / Anime4K 超分着色器
npm run shaders
```

`npm start` 默认启动：
- Web UI / 本地代理：`http://127.0.0.1:8095`
- 内置 libmpv 原生核心：`http://127.0.0.1:8788`

常用参数变体：

```bash
npm start -- --profile quality --open
npm start -- --proxy-port 8095 --core-port 8788
npm run desktop -- --profile quality
npm run start:mpv   # 显式使用系统外部 mpv 回退
```

### 分开启动与局域网访问

```bash
node tools/native-core.js
node tools/proxy.js 8095 .
```

默认仅监听 `127.0.0.1`。如确需局域网/手机/TV 访问，请显式设置 `LIVEHUB_PROXY_HOST=0.0.0.0` 并自行评估网络安全风险。

## libmpv 画质增强档位

| 档位 | 原生 libmpv 管线 | 适用场景 |
| --- | --- | --- |
| `low` | 小缓存、bilinear、低延迟追帧 | 弱 GPU / 极低延迟 |
| `balanced` | 硬解 + deband + 轻度锐化 | 日常默认推荐 |
| `quality` | FSRCNNX x2 8-0-4-1 超分（含 1:1 窗口强制超采） | 独显 / 高性能核显 |
| `smooth` | `display-resample` + `tscale=linear` 补帧 | 24/30fps 直播流 |
| `anime` | Anime4K CNN 画质链 | 动画 / 二次元内容 |
| `ultra` | FSRCNNX x2 HQ + 时间插值补帧 | 高负载，建议独显 |

掉帧自动降档路径：`ultra -> quality -> balanced -> low`，`smooth / anime -> balanced -> low`。

## 平台取流与弹幕协议

- **B 站**：解析 `playurl_info` 全量 CDN 线路，桌面端默认原画并严格按 `accept_qn` 展示可用清晰度；支持 WBI 签名、`-352` 自动续签重试、扫码登录 `SESSDATA` 透传；弹幕为 16 字节大端二进制帧 + zlib 解压（`protover=2`）。
- **虎牙**：`anonymousLogin` 匿名观众身份隔离 + 原生 WUP（TUP3）`getCdnTokenInfoEx` 签名，支持 `fm` 模板回退与 HLS 独立签名，自动补齐 HYSDK UA 与房间 Referer；弹幕为 JCE/Tars 二进制协议。
- **斗鱼**：`getEncryption` + `getH5PlayV1` 签名取流，兼容 `multirates` 多画质与多 CDN；弹幕为 WebSocket STT 文本协议与私有二进制帧。
- **抖音**：解析 `live_core_sdk_data` `main`/`backup` 与旧版流结构；弹幕为 protobuf `PushFrame` + gzip 解压与 ACK/心跳。

## 本地打包与测试

```bash
# 运行全部 Node 单元测试
npm test

# 构建发布版原生二进制并运行 Rust 单元测试
npm run native:build:release
npm run native:test

# Tauri 应用的 Rust 单元测试（代理 / HLS 改写 / 弹幕转发 / 原生会话）
npm run app:test

# 本地打包当前平台 Release 压缩包到 dist/
npm run package -- --platform linux-x64 --binary native/livehub-player/target/release/livehub-player
npm run package -- --platform web-portable
```

## 架构概览

Tauri 桌面应用（单进程）：

```text
livehub (Rust · Tauri 2)
  ├─ 127.0.0.1:8095  axum：Web UI（编译进二进制）+ /proxy /stream /ws /bili-qr/*
  ├─ 127.0.0.1:8788  axum：原生播放 API（与 native-core.js 同名同字段）
  ├─ Linux：GTK 窗口
  │    └─ GtkOverlay ─┬─ GtkGLArea  ← livehub-player（库形式：libmpv render API + GPU 弹幕）
  │                   └─ WebKitGTK（透明舞台，页面其余部分不透明）
  └─ Windows / macOS：Tauri 窗口
       ├─ WebView2 / WKWebView（透明背景，舞台位置经 /embed 上报）
       └─ Win32 子窗口 / NSView（垫在 WebView 之下）← livehub-player hosted：渲染线程 OpenGL
```

Node 版：

```text
Web UI (index.html + css/app.css + js/app.js + js/qr.js)
  ├─ js/platforms.js   四平台选台 / 搜索 / 取流 / 弹幕协议
  ├─ js/mobile-renderer.js  Android 时域超分与运动补偿插帧
  ├─ js/player.js      flv.js / hls.js 播放、线路回退、WebGL2 / CSS 滤镜
  ├─ js/danmu.js       Canvas 2D 离屏精灵弹幕引擎
  └─ HTTP 127.0.0.1:8788
       ├─ tools/native-core.js ──(JSON Lines stdio)──▶ livehub-player (Rust + libmpv + GPU OSD 弹幕)
       └─ tools/mpv-core.js    ──(可选外部回退)──────▶ mpv
```

`tools/proxy.js` 提供静态资源托管、跨域流代理、B 站扫码登录代理（`/bili-qr/*`）及本地 WebSocket 弹幕代理；`tools/native-core.js` 提供 `/health`、`/status`、`/diagnostics`、`/play`、`/profile`、`/volume`、`/danmu`、`/danmu-config`、`/stop` 等统一 HTTP API。

## 路线图

- **抖音账号功能（进行中）**：登录、关注的主播开播、推荐 / 关注短视频流、我的收藏夹 / 喜欢 / 作品（只读）。方案为隐藏窗口运行官方网页，由其自身完成请求签名与扫码登录；`src-tauri/src/douyin.rs` 中的桥接仍是实验代码，界面尚未接入。

## 许可证

本项目采用 [MIT License](LICENSE) 开源。第三方着色器（FSRCNNX、Anime4K）与系统动态库（libmpv、FFmpeg）的许可证遵循各自上游项目协议。
