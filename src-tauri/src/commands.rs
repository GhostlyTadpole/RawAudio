use crate::media::{RenderPlan, ResolvedLayer};
use crate::model::{AppSettings, Draft, MediaExtension, OutputFormat, Source, TrackKind, VideoQuality};
use crate::platform;
use crate::storage::{Material, ProjectSummary, Storage, io_error};
use crate::webdav::{Credentials, Operation, SyncResult, WebDav};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::{Channel, InvokeBody, Request};
use tauri::{AppHandle, State};
use tempfile::NamedTempFile;
use uuid::Uuid;

const CHUNK_LIMIT: usize = 1024 * 1024;
const IMPORT_LIMIT: u64 = 2 * 1024 * 1024 * 1024;
const PLAYBACK_SEGMENT_MS: u64 = 10_000;

struct Upload {
    project_id: Uuid,
    file: NamedTempFile,
    name: String,
    extension: MediaExtension,
    recording: bool,
    video_required: bool,
    bytes: u64,
}

pub struct AppState {
    storage: Storage,
    uploads: Mutex<HashMap<Uuid, Upload>>,
    jobs: Mutex<HashMap<Uuid, Arc<AtomicBool>>>,
    sync: Mutex<()>,
}

impl AppState {
    pub fn new(storage: Storage) -> Self {
        Self { storage, uploads: Mutex::default(), jobs: Mutex::default(), sync: Mutex::default() }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    materials: Vec<Material>,
    draft: Option<Draft>,
    source: Option<Source>,
    source_path: Option<PathBuf>,
    poster_path: Option<PathBuf>,
    engine_error: Option<String>,
    recovery_error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Imported {
    source: Source,
    source_path: PathBuf,
    poster_path: Option<PathBuf>,
    draft: Draft,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderRequest {
    id: Uuid,
    project_id: Uuid,
    draft: Draft,
    format: OutputFormat,
    preview: bool,
    original: bool,
    #[serde(default)]
    video_quality: VideoQuality,
    destination: Option<PathBuf>,
    caption_pixels: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rendered {
    id: Uuid,
    format: OutputFormat,
    path: PathBuf,
    duration_ms: u64,
}

#[tauri::command]
pub async fn list_projects(state: State<'_, Arc<AppState>>) -> Result<Vec<ProjectSummary>, String> {
    let storage = state.storage.clone();
    background(move || storage.projects()).await
}

#[tauri::command]
pub async fn create_project(state: State<'_, Arc<AppState>>, name: String) -> Result<Uuid, String> {
    let storage = state.storage.clone();
    background(move || storage.create_project(name)).await
}

#[tauri::command]
pub async fn rename_project(state: State<'_, Arc<AppState>>, project_id: Uuid, name: String) -> Result<(), String> {
    let storage = state.storage.clone();
    background(move || storage.rename_project(project_id, name)).await
}

#[tauri::command]
pub async fn read_settings(state: State<'_, Arc<AppState>>) -> Result<AppSettings, String> {
    let storage = state.storage.clone();
    background(move || storage.settings()).await
}

#[tauri::command]
pub async fn write_settings(state: State<'_, Arc<AppState>>, settings: AppSettings) -> Result<(), String> {
    let storage = state.storage.clone();
    background(move || storage.save_settings(settings)).await
}

#[tauri::command]
pub async fn sync_webdav(
    state: State<'_, Arc<AppState>>,
    credentials: Credentials,
    operation: Operation,
    project_id: Option<Uuid>,
) -> Result<SyncResult, String> {
    let state = Arc::clone(&state);
    background(move || {
        let _guard = state.sync.try_lock().map_err(|_| "WebDAV 同步正在运行")?;
        WebDav::new(credentials)?.run(&state.storage, operation, project_id)
    })
    .await
}

#[tauri::command]
pub async fn open_session(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    project_id: Uuid,
    source_id: Option<Uuid>,
) -> Result<Session, String> {
    let storage = state.storage.clone();
    background(move || {
        storage.require_project(project_id)?;
        if let Some(source_id) = source_id {
            storage.activate_source(project_id, source_id)?;
        }
        let materials = storage.materials(project_id)?;
        let tools = platform::media_tools(&app);
        let engine_error = tools.as_ref().map_err(Clone::clone).and_then(|tools| tools.check()).err();
        let (mut source, draft, recovery_error) = match storage.draft(project_id) {
            Ok(Some((source, draft))) => (Some(source), Some(draft), None),
            Ok(None) => (None, None, None),
            Err(error) => (None, None, Some(error)),
        };
        let source_path = source.as_ref().map(|source| storage.source_path(source));
        if let (Some(source), Some(path), Ok(tools)) = (source.as_mut(), source_path.as_ref(), tools.as_ref())
            && source.video
            && source.frame_rate.is_none()
        {
            source.frame_rate = tools.frame_rate(path);
        }
        let poster_path = source.as_ref().filter(|source| source.video).and_then(|source| {
            let path = storage.poster_path(source);
            let ready =
                path.is_file() || tools.as_ref().is_ok_and(|tools| tools.poster(&storage.source_path(source), &path));
            ready.then_some(path)
        });
        Ok(Session { materials, draft, source, source_path, poster_path, engine_error, recovery_error })
    })
    .await
}

#[tauri::command]
pub async fn begin_ingest(
    state: State<'_, Arc<AppState>>,
    project_id: Uuid,
    name: String,
    extension: MediaExtension,
    recording: bool,
    video_required: bool,
) -> Result<Uuid, String> {
    let state = Arc::clone(&state);
    background(move || {
        state.storage.require_project(project_id)?;
        let name: String = name.chars().filter(|c| !c.is_control() && *c != '/' && *c != '\\').take(180).collect();
        if name.trim().is_empty() {
            return Err("素材文件名无效".into());
        }
        let id = Uuid::new_v4();
        let mut uploads = state.uploads.lock().map_err(|_| "素材暂不可用")?;
        if uploads.len() >= 2 {
            return Err("已有素材正在导入".into());
        }
        let file = tempfile::Builder::new()
            .prefix(".ingest-")
            .suffix(&format!(".{}", extension.as_str()))
            .tempfile_in(state.storage.media_dir())
            .map_err(io_error)?;
        uploads.insert(id, Upload { project_id, file, name, extension, recording, video_required, bytes: 0 });
        Ok(id)
    })
    .await
}

#[tauri::command]
pub async fn append_ingest(state: State<'_, Arc<AppState>>, request: Request<'_>) -> Result<(), String> {
    let id = request
        .headers()
        .get("x-upload-id")
        .and_then(|id| id.to_str().ok())
        .and_then(|id| Uuid::parse_str(id).ok())
        .ok_or("无效的素材上传标识")?;
    let chunk = decode_ingest_chunk(request.body())?;
    let state = Arc::clone(&state);
    background(move || {
        let mut uploads = state.uploads.lock().map_err(|_| "素材暂不可用")?;
        let upload = uploads.get_mut(&id).ok_or("素材会话已关闭")?;
        let size = upload.bytes + chunk.len() as u64;
        if size > IMPORT_LIMIT {
            return Err("单个素材最大支持 2 GB".into());
        }
        upload.file.write_all(&chunk).map_err(io_error)?;
        upload.bytes = size;
        Ok(())
    })
    .await
}

fn decode_ingest_chunk(body: &InvokeBody) -> Result<Vec<u8>, String> {
    let chunk = match body {
        InvokeBody::Raw(bytes) if bytes.len() <= CHUNK_LIMIT => bytes.clone(),
        InvokeBody::Raw(_) => return Err("无效的素材数据块".into()),
        InvokeBody::Json(value) => {
            let encoded = value.get("base64").and_then(serde_json::Value::as_str).ok_or("缺少素材数据")?;
            if encoded.len() > CHUNK_LIMIT.div_ceil(3) * 4 {
                return Err("无效的素材数据块".into());
            }
            STANDARD.decode(encoded).map_err(|_| "无效的素材数据块")?
        }
    };
    if chunk.is_empty() || chunk.len() > CHUNK_LIMIT {
        return Err("无效的素材数据块".into());
    }
    Ok(chunk)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ingest_reconstructs_raw_and_android_json_bytes() {
        let bytes = (0..=u8::MAX).collect::<Vec<_>>();
        let encoded = serde_json::json!({ "base64": STANDARD.encode(&bytes) });
        assert_eq!(decode_ingest_chunk(&InvokeBody::Json(encoded)).unwrap(), bytes);
        assert_eq!(decode_ingest_chunk(&InvokeBody::Raw(bytes.clone())).unwrap(), bytes);
    }

    #[test]
    fn ingest_rejects_missing_malformed_and_oversize_chunks() {
        for value in [
            serde_json::json!({}),
            serde_json::json!({ "base64": "~~" }),
            serde_json::json!({ "base64": "" }),
            serde_json::json!({ "base64": STANDARD.encode(vec![0; CHUNK_LIMIT + 1]) }),
        ] {
            assert!(decode_ingest_chunk(&InvokeBody::Json(value)).is_err());
        }
    }
}

#[tauri::command]
pub async fn finish_ingest(app: AppHandle, state: State<'_, Arc<AppState>>, id: Uuid) -> Result<Imported, String> {
    let state = Arc::clone(&state);
    background(move || {
        let upload = state.uploads.lock().map_err(|_| "素材暂不可用")?.remove(&id).ok_or("素材会话已关闭")?;
        if upload.bytes == 0 {
            return Err("素材没有数据".into());
        }
        let tools = platform::media_tools(&app)?;
        let path = upload.file.into_temp_path();
        if upload.recording {
            tools.remux_recording(&path, upload.extension)?;
        }
        let source = tools.probe(&path, id, upload.name, upload.extension)?;
        if upload.video_required && !source.video {
            return Err("录制未生成视频画面，请重试录像。".into());
        }
        let source_path = state.storage.source_path(&source);
        path.persist_noclobber(&source_path).map_err(|error| io_error(error.error))?;
        let draft = state.storage.add_source(upload.project_id, &source).inspect_err(|_| {
            let _ = fs::remove_file(&source_path);
        })?;
        let poster = state.storage.poster_path(&source);
        let poster_path = (source.video && tools.poster(&source_path, &poster)).then_some(poster);
        Ok(Imported { source, source_path, poster_path, draft })
    })
    .await
}

#[tauri::command]
pub async fn discard_ingest(state: State<'_, Arc<AppState>>, id: Uuid) -> Result<(), String> {
    let state = Arc::clone(&state);
    background(move || {
        state.uploads.lock().map_err(|_| "素材暂不可用")?.remove(&id);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn persist_draft(state: State<'_, Arc<AppState>>, project_id: Uuid, draft: Draft) -> Result<(), String> {
    let storage = state.storage.clone();
    background(move || storage.save_draft(project_id, &draft)).await
}

#[tauri::command]
pub async fn render_media(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    request: RenderRequest,
    on_progress: Channel<u8>,
) -> Result<Rendered, String> {
    let state = Arc::clone(&state);
    let id = request.id;
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut jobs = state.jobs.lock().map_err(|_| "媒体任务暂不可用")?;
        if !jobs.is_empty() {
            return Err("请等待当前媒体任务完成".into());
        }
        jobs.insert(id, cancel.clone());
    }
    let work_state = state.clone();
    let result = background(move || {
        let storage = &work_state.storage;
        let source = storage.project_source(request.project_id, request.draft.source_id)?;
        let input = storage.source_path(&source);
        let preview_ms = request.preview.then_some(PLAYBACK_SEGMENT_MS);
        let mut plan = RenderPlan::new(
            &input,
            &source,
            &request.draft,
            request.format,
            preview_ms,
            request.original,
            request.video_quality,
        )?;
        for layer in &request.draft.layers {
            if !matches!(request.format, OutputFormat::Mp4) && layer.kind == TrackKind::Video {
                continue;
            }
            let source = storage
                .project_source(request.project_id, layer.source_id)
                .map_err(|error| format!("附加轨道素材不可用：{error}"))?;
            layer.validate_source(&source)?;
            plan.layers.push(ResolvedLayer { layer, input: storage.source_path(&source), source });
        }
        if plan.caption_times.is_some() {
            const LENGTH: usize = 480 * 104 * 4;
            let encoded = request.caption_pixels.as_deref().ok_or("字幕图层未生成")?;
            if encoded.len() != LENGTH.div_ceil(3) * 4 {
                return Err("字幕图层无效".into());
            }
            let decoded = STANDARD.decode(encoded).map_err(|_| "字幕图层无效")?;
            if decoded.len() != LENGTH {
                return Err("字幕图层无效".into());
            }
            plan.caption_pixels = Some(decoded);
        }
        let basename = format!("{id}.{}", request.format.as_str());
        let path = if request.preview {
            storage.preview_dir().join(&basename)
        } else if let Some(destination) = request.destination {
            if destination
                .extension()
                .and_then(|value| value.to_str())
                .is_none_or(|ext| !ext.eq_ignore_ascii_case(request.format.as_str()))
            {
                return Err("保存文件名的后缀与所选格式不一致".into());
            }
            storage.ensure_export_path(&destination)?;
            destination
        } else {
            storage.output_dir().join(&basename)
        };
        let parent = path.parent().ok_or("无效的保存目录")?;
        let temporary = tempfile::Builder::new()
            .suffix(&format!(".{}", request.format.as_str()))
            .tempfile_in(parent)
            .map_err(io_error)?;
        let tools = platform::media_tools(&app)?;
        tools.render(&plan, temporary.path(), &cancel, &|value| {
            let _ = on_progress.send(value);
        })?;
        if cancel.load(Ordering::Relaxed) {
            return Err("操作已取消".into());
        }
        temporary.persist(&path).map_err(|error| io_error(error.error))?;
        Ok(Rendered { id, format: request.format, path, duration_ms: plan.duration_ms })
    })
    .await;
    state.jobs.lock().map_err(|_| "媒体任务暂不可用")?.remove(&id);
    result
}

#[tauri::command]
pub fn cancel_render(state: State<'_, Arc<AppState>>, id: Uuid) -> Result<(), String> {
    if let Some(cancel) = state.jobs.lock().map_err(|_| "媒体任务暂不可用")?.get(&id) {
        cancel.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
pub async fn release_preview(state: State<'_, Arc<AppState>>, id: Uuid, format: OutputFormat) -> Result<(), String> {
    let path = state.storage.preview_dir().join(format!("{id}.{}", format.as_str()));
    background(move || match fs::remove_file(&path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(io_error(error)),
        _ => Ok(()),
    })
    .await
}

#[tauri::command]
pub async fn finish_mobile_export(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    id: Uuid,
    format: OutputFormat,
    filename: String,
) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        let path = state.storage.output_dir().join(format!("{id}.{}", format.as_str()));
        if !path.is_file() {
            return Err("待保存的成品已不可用".into());
        }
        let mime = match format {
            OutputFormat::Wav => "audio/wav",
            OutputFormat::M4a => "audio/mp4",
            OutputFormat::Mp4 => "video/mp4",
        };
        let result = platform::android::save(&app, &path, filename, mime).await;
        let _ = fs::remove_file(&path);
        result
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, state, id, format, filename);
        Err("该保存方式仅适用于 Android".into())
    }
}

async fn background<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|error| format!("后台任务异常退出：{error}"))?
}
