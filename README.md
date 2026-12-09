# RawAudio

RawAudio 是面向 Android 和 Windows 的音视频编辑器。启动后在项目管理器创建或打开项目，每个项目可保存多个导入或录制的素材，以及各个素材的剪辑草稿。旧版草稿可在「已恢复的项目」中打开。

选中素材后，可以分别剪辑画面轨和音轨，使用 20 个音效预设，并添加字幕、画幅背景和滤镜。MP4 以画面轨长度为准，支持原画和最高 1080p、720p、480p 三档压缩。WAV 和 M4A 保留完整音轨。全局设置可保存主题，以及新素材、播放和导出的默认值。

在主页的「WebDAV 同步」输入已创建的 WebDAV 目录地址和账号。使用「同步项目和设置」在设备间合并项目记录和全局设置，然后选择项目上传或下载音视频。两端修改同一份草稿时，按修改时间保留较新的版本。地址和账号保存在本机，密码在每次打开同步窗口后输入。

## 项目结构

| 路径 | 职责 |
| --- | --- |
| `src/` | 项目管理器、全局设置、录制和播放交互、时间线编辑状态 |
| `src-tauri/src/commands.rs` | Tauri IPC、分块导入、渲染任务与取消 |
| `src-tauri/src/model.rs` | 草稿、片段与时间线约束 |
| `src-tauri/src/media.rs`、`reverb.rs` | FFmpeg 编解码、封装和 Rust 音效处理 |
| `src-tauri/src/storage.rs` | SQLite 项目、素材、草稿与全局设置 |
| `src-tauri/src/webdav.rs` | WebDAV 项目索引合并和音视频文件传输 |
| `src-tauri/android/`、`scripts/` | Android 原生保存面板、媒体组件和 APK 构建准备 |

## Windows 开发与构建

需要 Node.js 22+、Rust stable、Visual Studio C++ 构建工具、Windows SDK 和 WebView2。使用包含 `ffmpeg.exe`、`ffprobe.exe` 及 H.264 编码器的 FFmpeg。应用会查找 `RAWAUDIO_FFMPEG_DIR`、可执行文件旁的 `ffmpeg/` 目录和 PATH。

```powershell
npm ci
$env:RAWAUDIO_FFMPEG_DIR = 'C:\tools\ffmpeg\bin'
npm run tauri -- dev
```

`npm run tauri -- build --no-bundle` 生成 Windows 可执行文件。安装包可以用 `npm run tauri -- build` 构建，媒体组件需随包按其许可证分发或由使用者单独安装。

## Android 构建

需要 Android SDK 36、Build Tools 36、JDK 17、NDK 27.2.12479018 和 ARM64 Rust 目标。在 Linux、WSL 或 macOS 环境中设置 `ANDROID_HOME`、`NDK_HOME` 和 `JAVA_HOME`，并运行：

```bash
rustup target add aarch64-linux-android
npm ci
bash scripts/build-android-ffmpeg.sh
npm run android:build
```

本机已有对应的 ARM64 媒体组件时，可设置 `RAWAUDIO_ANDROID_FFMPEG_DIR`。构建命令生成调试签名 APK，输出在 `src-tauri/gen/android/app/build/outputs/apk/`。真机需要 Android 10 或更高版本、较新的 Android System WebView，及录制权限。Android 媒体组件使用设备提供的 H.264 编码器处理剪过的视频。

## 验证

- `npm run build` 验证类型和前端打包。
- `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check` 检查 Rust 格式。
- `cargo test --manifest-path src-tauri/Cargo.toml --locked --lib -- --include-ignored` 验证合成视频的流复制、剪辑压缩、WAV 播放、M4A 导出、取消、音效预设和旧草稿迁移。媒体测试需要 FFmpeg。

运行时，录音和录像通过系统 WebView 的设备接口采集。Rust 调用 FFmpeg 的原生命令行组件，混响和草稿留在 RawAudio 自有模块。项目源代码采用 Apache-2.0。FFmpeg 等组件适用各自许可证。
