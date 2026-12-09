use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, State, ipc::Channel};

#[derive(Default)]
pub struct UpdateTask(AtomicBool);

struct UpdateGuard<'a>(&'a AtomicBool);

impl Drop for UpdateGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    current_version: String,
    available: Option<UpdateOffer>,
}

#[derive(Serialize)]
pub struct UpdateOffer {
    version: String,
    notes: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct Transfer {
    received: u64,
    total: Option<u64>,
}

#[derive(Serialize)]
#[cfg_attr(target_os = "android", derive(serde::Deserialize))]
#[serde(rename_all = "camelCase")]
pub enum InstallResult {
    #[cfg(any(windows, target_os = "android"))]
    Started,
    #[cfg(target_os = "android")]
    PermissionRequired,
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<UpdateStatus, String> {
    let current_version = app.package_info().version.to_string();
    let available = latest(&app).await?;
    Ok(UpdateStatus { current_version, available })
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    task: State<'_, UpdateTask>,
    version: String,
    progress: Channel<Transfer>,
) -> Result<InstallResult, String> {
    task.0.compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed).map_err(|_| "更新正在下载")?;
    let _guard = UpdateGuard(&task.0);
    install(&app, version, progress).await
}

#[cfg(windows)]
async fn windows_update(app: &AppHandle) -> Result<Option<tauri_plugin_updater::Update>, String> {
    use tauri_plugin_updater::UpdaterExt;

    app.updater_builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|error| format!("更新配置无效：{error}"))?
        .check()
        .await
        .map_err(|error| format!("无法检查更新：{error}"))
}

#[cfg(windows)]
async fn latest(app: &AppHandle) -> Result<Option<UpdateOffer>, String> {
    Ok(windows_update(app).await?.map(|update| UpdateOffer { version: update.version, notes: update.body }))
}

#[cfg(windows)]
async fn install(app: &AppHandle, version: String, progress: Channel<Transfer>) -> Result<InstallResult, String> {
    let mut update = windows_update(app)
        .await?
        .filter(|update| update.version == version)
        .ok_or("可用版本已变化，请重新检查更新")?;
    update.timeout = Some(std::time::Duration::from_secs(900));
    let mut received = 0;
    update
        .download_and_install(
            |bytes, total| {
                received += bytes as u64;
                let _ = progress.send(Transfer { received, total });
            },
            || {},
        )
        .await
        .map_err(|error| format!("更新未能安装：{error}"))?;
    Ok(InstallResult::Started)
}

#[cfg(target_os = "android")]
mod android {
    use super::*;
    use reqwest::blocking::{Client, Response};
    use semver::Version;
    use serde::Deserialize;
    use sha2::{Digest, Sha256};
    use std::fs::{self, File};
    use std::io::{self, Read, Write};
    use std::path::{Path, PathBuf};
    use std::time::Duration;
    use tauri::Manager;

    const RELEASES: &str = "https://github.com/GhostlyTadpole/RawAudio/releases";
    const METADATA_LIMIT: u64 = 64 * 1024;
    const APK_LIMIT: u64 = 256 * 1024 * 1024;

    #[derive(Deserialize)]
    struct Manifest {
        version: Version,
        notes: Option<String>,
        platforms: Platforms,
    }

    #[derive(Deserialize)]
    struct Platforms {
        #[serde(rename = "android-aarch64")]
        android: Apk,
    }

    #[derive(Deserialize)]
    struct Apk {
        url: String,
        sha256: String,
    }

    fn fetch(client: &Client, url: &str, timeout: Duration) -> Result<Response, String> {
        client
            .get(url)
            .timeout(timeout)
            .send()
            .and_then(Response::error_for_status)
            .map_err(|error| format!("无法读取 GitHub Release：{}", error.without_url()))
    }

    fn client() -> Result<Client, String> {
        Client::builder()
            .https_only(true)
            .connect_timeout(Duration::from_secs(10))
            .user_agent(concat!("RawAudio/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|error| format!("无法连接 GitHub：{}", error.without_url()))
    }

    fn latest_manifest(client: &Client, current: &Version) -> Result<Option<Manifest>, String> {
        let response = fetch(client, &format!("{RELEASES}/latest/download/latest.json"), Duration::from_secs(20))?;
        let mut data = Vec::new();
        response.take(METADATA_LIMIT + 1).read_to_end(&mut data).map_err(update_io_error)?;
        if data.len() as u64 > METADATA_LIMIT {
            return Err("更新清单超过大小限制".into());
        }
        let manifest: Manifest = serde_json::from_slice(&data).map_err(|_| "更新清单格式无效")?;
        if manifest.version <= *current || !manifest.version.pre.is_empty() {
            return Ok(None);
        }
        let expected = format!("{RELEASES}/download/v{0}/RawAudio-{0}-android-arm64.apk", manifest.version);
        let apk = &manifest.platforms.android;
        if apk.url != expected || apk.sha256.len() != 64 || !apk.sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("更新清单中的 Android 安装包无效".into());
        }
        Ok(Some(manifest))
    }

    pub async fn latest(app: &AppHandle) -> Result<Option<UpdateOffer>, String> {
        let current = app.package_info().version.clone();
        tauri::async_runtime::spawn_blocking(move || {
            Ok(latest_manifest(&client()?, &current)?
                .map(|manifest| UpdateOffer { version: manifest.version.to_string(), notes: manifest.notes }))
        })
        .await
        .map_err(|error| error.to_string())?
    }

    fn verify_cached(path: &Path, expected: &str) -> bool {
        let Ok(file) = File::open(path) else { return false };
        let mut digest = Sha256::new();
        match io::copy(&mut file.take(APK_LIMIT + 1), &mut digest) {
            Ok(bytes) if (1..=APK_LIMIT).contains(&bytes) => {
                format!("{:x}", digest.finalize()).eq_ignore_ascii_case(expected)
            }
            _ => false,
        }
    }

    fn download(
        directory: PathBuf,
        current: Version,
        version: String,
        progress: Channel<Transfer>,
    ) -> Result<PathBuf, String> {
        let client = client()?;
        let manifest = latest_manifest(&client, &current)?
            .filter(|manifest| manifest.version.to_string() == version)
            .ok_or("可用版本已变化，请重新检查更新")?;
        let apk = manifest.platforms.android;
        fs::create_dir_all(&directory).map_err(update_io_error)?;
        let path = directory.join(format!("RawAudio-{version}.apk"));
        if verify_cached(&path, &apk.sha256) {
            return Ok(path);
        }
        let response = fetch(&client, &apk.url, Duration::from_secs(900))?;
        let total = response.content_length();
        if total.is_some_and(|total| total == 0 || total > APK_LIMIT) {
            return Err("Android 安装包大小无效".into());
        }
        let mut reader = response.take(APK_LIMIT + 1);
        let mut temporary = tempfile::NamedTempFile::new_in(directory).map_err(update_io_error)?;
        let mut digest = Sha256::new();
        let mut received = 0;
        let mut buffer = vec![0; 64 * 1024];
        loop {
            let bytes = reader.read(&mut buffer).map_err(update_io_error)?;
            if bytes == 0 {
                break;
            }
            digest.update(&buffer[..bytes]);
            temporary.write_all(&buffer[..bytes]).map_err(update_io_error)?;
            received += bytes as u64;
            let _ = progress.send(Transfer { received, total });
        }
        if received == 0
            || received > APK_LIMIT
            || total.is_some_and(|expected| expected != received)
            || !format!("{:x}", digest.finalize()).eq_ignore_ascii_case(&apk.sha256)
        {
            return Err("Android 安装包校验失败".into());
        }
        temporary.persist(&path).map_err(|error| update_io_error(error.error))?;
        Ok(path)
    }

    pub async fn install(
        app: &AppHandle,
        version: String,
        progress: Channel<Transfer>,
    ) -> Result<InstallResult, String> {
        let directory = app.path().app_cache_dir().map_err(|error| error.to_string())?.join("updates");
        let current = app.package_info().version.clone();
        let path = tauri::async_runtime::spawn_blocking(move || download(directory, current, version, progress))
            .await
            .map_err(|error| error.to_string())??;
        crate::platform::android::install_update(app, &path).await
    }

    fn update_io_error(error: io::Error) -> String {
        format!("无法保存更新：{error}")
    }
}

#[cfg(target_os = "android")]
use android::{install, latest};

#[cfg(not(any(windows, target_os = "android")))]
async fn latest(_: &AppHandle) -> Result<Option<UpdateOffer>, String> {
    Err("此平台暂未提供应用内更新".into())
}

#[cfg(not(any(windows, target_os = "android")))]
async fn install(_: &AppHandle, _: String, _: Channel<Transfer>) -> Result<InstallResult, String> {
    Err("此平台暂未提供应用内更新".into())
}
