# RawAudio

<img src="src/rawaudio.svg" width="80" height="80" alt="RawAudio 图标">

RawAudio 是面向 Android 和 Windows 的音视频编辑器。启动后在项目管理器创建或打开项目，每个项目可保存多个导入或录制的素材，以及各个素材的剪辑草稿。旧版草稿可在「已恢复的项目」中打开。

## 使用截图

用示例素材在 RawAudio 中实拍。截图展示项目管理、多轨时间线和移动端的二级工具栏。

| 项目管理 | Windows 多轨剪辑 |
| --- | --- |
| <img src="docs/screenshots/project-library.png" alt="RawAudio 项目管理器中的示例项目" width="580"> | <img src="docs/screenshots/windows-editor.png" alt="Windows 编辑器的预览、素材列表和多轨时间线" width="580"> |

| 移动端画面调整 | 移动端音频淡入淡出 |
| --- | --- |
| <img src="docs/screenshots/mobile-video.png" alt="移动布局下的画面裁剪、旋转和镜像工具" width="300"> | <img src="docs/screenshots/mobile-audio.png" alt="移动布局下的音频淡入淡出滑块" width="300"> |

画面使用 [MDN CC0 示例视频](https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4)。

## 下载与更新

在 [GitHub Releases](https://github.com/GhostlyTadpole/RawAudio/releases/latest) 获取最新版。

| 平台 | 安装方式 |
| --- | --- |
| Windows x64 | 下载 `*-windows-x64-setup.exe` 并运行。安装包已包含 FFmpeg 和 FFprobe。 |
| Android 10+ · ARM64 | 下载 `*-android-arm64.apk` 并安装。已有版本可在签名相同时覆盖安装。 |

从 0.3.1 起，RawAudio 默认在启动时检查 GitHub Release。也可在主页点击「检查更新」，或在全局设置切换启动时检查。确认下载后，Windows 校验更新签名并运行安装器。Android 校验安装包后交给系统确认，首次可能需要在系统设置授权 RawAudio 安装应用。

## 编辑和同步

选中素材后，可以分别剪辑画面轨和音轨，使用包括「空灵」在内的 21 个音效预设，并添加字幕、画幅背景和滤镜。MP4 以画面轨长度为准，支持原画和最高 1080p、720p、480p 三档压缩。WAV 和 M4A 保留完整音轨。全局设置可保存主题、新素材和导出的默认值。

播放可持续到时间线末尾，预览右下角显示当前进度。画面轨和音轨按真实时长对齐，拖动时间标尺或轨道空白处可横向浏览长素材。点击轨道或拖动播放头可定位，也可使用快进、快退和逐帧按钮。Windows 在轨道上用滚轮缩放，Android 用双指缩放，时间刻度会随缩放切换。

按住片段本身拖动即可提起，同轨松开后会落到目标位置。提起片段时会隐藏横向滚动条，移到时间线边缘仍可横向滚动。选中片段后，拖动两端手柄可缩短或延长至原素材边界，后续片段随之顺移。

可为当前草稿添加最多 8 条音频或视频轨。未选择片段时，打开「添加轨道」并选已有素材或导入文件，新增轨道从播放头位置开始。音轨可叠加混音，重叠的画面以上方轨道为准，未覆盖时显示下方画面。

选择视频片段后，在「画面调整」中旋转、镜像或按比例居中裁剪，也可单独应用片段滤镜。选择音频片段后可调整音量、淡入和淡出。两类片段都支持分割、截取、复制、删除和撤销。底部工具较多时可横向滑动。

选中片段后点「变速」，可在 0.5× 至 2× 之间选择常用倍速。时间线按变速后的时长对齐，音频保留原音高。选中附加视频轨的片段后点「画中画」，可选择四角位置和 25%、35%、50% 三档尺寸。预览和导出使用相同的片段速度与画面叠放顺序。

在「摆放」中开启自由拖动后，拖动片段可在同轨留出空档。吸附会对齐播放头和音视频片段边界。也可直接输入起点秒数。同轨存在占用时，片段会落在最近的可用位置。

选中画面片段后可加黑场或白场转场、矩形或椭圆蒙版。在「关键帧」中，把播放头移到片段内两个不同的位置并分别选取缩放比例，即可生成平滑缩放。音轨的「降噪」提供轻度和强力两档，「原声」试听可以对比降噪前后。

选中音频片段后点底栏的「混音」，可配置所在音轨的音量、左右平衡、静音和独听。设置应用到整条音轨，并用于试听和导出。

在主页的「WebDAV 同步」输入已创建的 WebDAV 目录地址和账号。使用「同步项目和设置」在设备间合并项目记录和全局设置，然后选择项目上传或下载音视频。两端修改同一份草稿时，按修改时间保留较新的版本。地址和账号保存在本机，密码在每次打开同步窗口后输入。

## 项目结构

| 路径 | 职责 |
| --- | --- |
| `src/` | 项目管理器、全局设置、录制和播放交互、时间线编辑状态 |
| `src-tauri/src/commands.rs` | Tauri IPC、分块导入、渲染任务与取消 |
| `src-tauri/src/model.rs` | 草稿、片段与时间线约束 |
| `src-tauri/src/media.rs`、`reverb.rs` | FFmpeg 编解码、封装和 Rust 音效处理 |
| `src-tauri/src/storage.rs` | SQLite 项目、素材、草稿与全局设置 |
| `src-tauri/src/webdav.rs`、`updates.rs` | WebDAV 同步与 GitHub Release 更新 |
| `src-tauri/android/`、`scripts/` | Android 原生保存面板、媒体组件和 APK 构建准备 |

## Windows 开发与构建

需要 Node.js 22+、Rust stable、Visual Studio C++ 构建工具、Windows SDK 和 WebView2。使用包含 `ffmpeg.exe`、`ffprobe.exe` 及 H.264 编码器的 FFmpeg。应用会查找 `RAWAUDIO_FFMPEG_DIR`、可执行文件旁的 `ffmpeg/` 目录和 PATH。

```powershell
npm ci
$env:RAWAUDIO_FFMPEG_DIR = 'C:\tools\ffmpeg\bin'
npm run tauri -- dev
```

`npm run tauri -- build --no-bundle` 生成 Windows 可执行文件。安装包可以用 `npm run tauri -- build` 构建，媒体组件需随包按其许可证分发或由使用者单独安装。

用于发布的 Windows 安装包通过 `npm run windows:release` 生成。构建时设置 `TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，并将 `RAWAUDIO_FFMPEG_DIR` 指向包含 `ffmpeg.exe`、`ffprobe.exe`、`LICENSE.txt` 和 `SOURCE.txt` 的目录。安装包和更新签名输出到 `artifacts/release-v<版本>/`。

## Android 构建

需要 Android SDK 36、Build Tools 36、JDK 17、NDK 27.2.12479018 和 ARM64 Rust 目标。在 Linux、WSL 或 macOS 环境中设置 `ANDROID_HOME`、`NDK_HOME` 和 `JAVA_HOME`，并运行：

```bash
rustup target add aarch64-linux-android
npm ci
bash scripts/build-android-ffmpeg.sh
npm run android:build
```

本机已有对应的 ARM64 媒体组件时，可设置 `RAWAUDIO_ANDROID_FFMPEG_DIR`。构建命令生成调试签名 APK，输出在 `src-tauri/gen/android/app/build/outputs/apk/`。真机需要 Android 10 或更高版本、较新的 Android System WebView，及录制权限。Android 媒体组件使用设备提供的 H.264 编码器处理剪过的视频。

正式构建使用 `npm run android:build -- --release`。对未签名的 APK 使用 Android SDK 的 `zipalign` 和 `apksigner`，并沿用上一版本的 Android 签名密钥。验证签名后，将 APK 放入发布目录，命名为 `RawAudio-<版本>-android-arm64.apk`。

## 发布流程

1. 在 `dev` 更新版本号、测试、更新本页说明并推送。确保前端、Cargo 和 Tauri 的版本号一致。
2. 每次发布先将 `dev` 合并到最新的 `main`。从合并后的 `main` 构建两端安装包，并在同一提交创建 `v<版本>` 标签。
3. 用 Windows 更新密钥为已完成 Android 签名的 APK 生成 `.sig`，命令为 `npm run tauri -- signer sign --app-version <版本> artifacts/release-v<版本>/RawAudio-<版本>-android-arm64.apk`。在该目录写入 `notes.txt`，运行 `npm run release:manifest` 生成 `latest.json` 和 `SHA256SUMS.txt`。
4. 推送 `main` 和标签。在 GitHub Release 草稿中上传 Windows 安装包及其 `.sig`、Android APK、`latest.json` 和 `SHA256SUMS.txt`。确认文件齐全后发布并设为最新版。
5. 用低于新版本的测试安装检查更新，从「下载并安装」验证升级。Windows 更新私钥和 Android 签名密钥存放在仓库外，并做好备份。

## 验证

- `npm run build` 验证类型和前端打包。
- `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check` 检查 Rust 格式。
- `cargo test --manifest-path src-tauri/Cargo.toml --locked --lib -- --include-ignored` 验证合成视频的流复制、剪辑压缩、WAV 播放、M4A 导出、取消、音效预设和旧草稿迁移。媒体测试需要 FFmpeg。

运行时，录音和录像通过系统 WebView 的设备接口采集。Rust 调用 FFmpeg 的原生命令行组件，混响和草稿留在 RawAudio 自有模块。项目源代码采用 Apache-2.0。FFmpeg 等组件适用各自许可证。
