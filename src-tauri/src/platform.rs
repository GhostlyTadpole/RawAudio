use crate::media::MediaTools;
use tauri::AppHandle;

pub fn media_tools(_app: &AppHandle) -> Result<MediaTools, String> {
    #[cfg(target_os = "android")]
    {
        Ok(MediaTools::new(android::native_directory(_app)?))
    }
    #[cfg(not(target_os = "android"))]
    {
        let directory = std::env::var_os("RAWAUDIO_FFMPEG_DIR").map(std::path::PathBuf::from).or_else(|| {
            let exe = std::env::current_exe().ok()?;
            let path = exe.parent()?.join("ffmpeg");
            path.join(format!("ffmpeg{}", std::env::consts::EXE_SUFFIX)).is_file().then_some(path)
        });
        Ok(MediaTools::desktop(directory))
    }
}

#[cfg(target_os = "android")]
pub mod android {
    use serde::Deserialize;
    use std::path::{Path, PathBuf};
    use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
    use tauri::{AppHandle, Manager, Wry};

    struct AndroidMedia(PluginHandle<Wry>);

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RuntimePaths {
        native_library_dir: PathBuf,
    }

    #[derive(Deserialize)]
    struct SaveResult {
        saved: bool,
    }

    #[derive(Deserialize)]
    struct InstallResponse {
        status: crate::updates::InstallResult,
    }

    pub fn init() -> TauriPlugin<Wry> {
        Builder::new("rawaudio-media")
            .setup(|app, api| {
                app.manage(AndroidMedia(api.register_android_plugin("app.rawaudio.editor", "RawMediaPlugin")?));
                Ok(())
            })
            .build()
    }

    pub fn native_directory(app: &AppHandle) -> Result<PathBuf, String> {
        let paths: RuntimePaths = app
            .state::<AndroidMedia>()
            .0
            .run_mobile_plugin("runtimePaths", ())
            .map_err(|error| format!("无法读取 Android 媒体组件路径：{error}"))?;
        Ok(paths.native_library_dir)
    }

    pub async fn save(app: &AppHandle, path: &Path, filename: String, mime: &str) -> Result<bool, String> {
        let result: SaveResult = app
            .state::<AndroidMedia>()
            .0
            .run_mobile_plugin_async(
                "saveFile",
                serde_json::json!({
                    "source": path, "filename": filename, "mime": mime,
                }),
            )
            .await
            .map_err(|error| format!("保存失败：{error}"))?;
        Ok(result.saved)
    }

    pub async fn install_update(app: &AppHandle, path: &Path) -> Result<crate::updates::InstallResult, String> {
        let response: InstallResponse = app
            .state::<AndroidMedia>()
            .0
            .run_mobile_plugin_async("installUpdate", serde_json::json!({ "source": path }))
            .await
            .map_err(|error| format!("无法打开系统安装器：{error}"))?;
        Ok(response.status)
    }
}
