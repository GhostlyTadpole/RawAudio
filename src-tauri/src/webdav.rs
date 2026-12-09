use crate::storage::{Storage, SyncIndex, io_error};
use reqwest::blocking::{Body, Client, RequestBuilder, Response};
use reqwest::header::{CONTENT_TYPE, ETAG, IF_MATCH, IF_NONE_MATCH, IF_UNMODIFIED_SINCE, LAST_MODIFIED};
use reqwest::{Method, StatusCode, Url};
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{Read, copy};
use std::time::Duration;
use uuid::Uuid;

const INDEX: &str = "rawaudio-index-v1.json";
const INDEX_LIMIT: u64 = 16 * 1024 * 1024;
const MEDIA_LIMIT: u64 = 2 * 1024 * 1024 * 1024;

#[derive(Deserialize)]
pub struct Credentials {
    pub endpoint: String,
    pub username: String,
    pub password: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Operation {
    Sync,
    Upload,
    Download,
}

#[derive(Default, Serialize)]
pub struct SyncResult {
    pub transferred: usize,
    pub skipped: usize,
    pub missing: usize,
}

pub struct WebDav {
    client: Client,
    directory: Url,
    credentials: Credentials,
}

impl WebDav {
    pub fn new(credentials: Credentials) -> Result<Self, String> {
        let endpoint = credentials.endpoint.trim();
        let mut directory = Url::parse(endpoint).map_err(|_| "请输入有效的 WebDAV 地址")?;
        if !matches!(directory.scheme(), "http" | "https")
            || directory.host_str().is_none()
            || !directory.username().is_empty()
            || directory.password().is_some()
            || directory.query().is_some()
            || directory.fragment().is_some()
        {
            return Err("请输入 WebDAV 目录地址，账号填写在单独的字段中".into());
        }
        if !directory.path().ends_with('/') {
            directory.path_segments_mut().map_err(|_| "WebDAV 目录地址无效")?.push("");
        }
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(20 * 60))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(network_error)?;
        Ok(Self { client, directory, credentials })
    }

    pub fn run(&self, storage: &Storage, operation: Operation, project_id: Option<Uuid>) -> Result<SyncResult, String> {
        if matches!(operation, Operation::Sync) {
            return self.sync_index(storage);
        }
        let project_id = project_id.ok_or("请选择要同步素材的项目")?;
        storage.require_project(project_id)?;
        let mut result = SyncResult::default();
        for material in storage.materials(project_id)? {
            let path = storage.source_path(&material.source);
            let name = format!("rawaudio-media-{}.{}", material.source.id, material.source.extension.as_str());
            match operation {
                Operation::Upload if material.available => {
                    let file = File::open(path).map_err(io_error)?;
                    let size = file.metadata().map_err(io_error)?.len();
                    let response = self
                        .request(Method::PUT, &name)?
                        .header(IF_NONE_MATCH, "*")
                        .header(CONTENT_TYPE, "application/octet-stream")
                        .body(Body::sized(file, size))
                        .send()
                        .map_err(network_error)?;
                    if response.status() == StatusCode::PRECONDITION_FAILED {
                        result.skipped += 1;
                    } else {
                        check_status(&response)?;
                        result.transferred += 1;
                    }
                }
                Operation::Download if !material.available => {
                    let response = self.request(Method::GET, &name)?.send().map_err(network_error)?;
                    if response.status() == StatusCode::NOT_FOUND {
                        result.missing += 1;
                        continue;
                    }
                    check_status(&response)?;
                    let size = response.content_length();
                    if size.is_some_and(|bytes| bytes == 0 || bytes > MEDIA_LIMIT) {
                        return Err("WebDAV 素材为空或超过 2 GB".into());
                    }
                    let mut download = tempfile::Builder::new()
                        .prefix(".webdav-")
                        .tempfile_in(storage.media_dir())
                        .map_err(io_error)?;
                    let bytes = copy(&mut response.take(MEDIA_LIMIT + 1), download.as_file_mut()).map_err(io_error)?;
                    if bytes == 0 || bytes > MEDIA_LIMIT || size.is_some_and(|expected| bytes != expected) {
                        return Err("WebDAV 素材不完整或超过 2 GB".into());
                    }
                    match download.persist_noclobber(path) {
                        Ok(_) => result.transferred += 1,
                        Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => result.skipped += 1,
                        Err(error) => return Err(io_error(error.error)),
                    }
                }
                Operation::Upload => result.missing += 1,
                Operation::Download => result.skipped += 1,
                Operation::Sync => unreachable!(),
            }
        }
        Ok(result)
    }

    fn request(&self, method: Method, file: &str) -> Result<RequestBuilder, String> {
        let url = self.directory.join(file).map_err(|_| "WebDAV 文件地址无效")?;
        let request = self.client.request(method, url);
        if self.credentials.username.is_empty() {
            Ok(request)
        } else {
            Ok(request.basic_auth(&self.credentials.username, Some(&self.credentials.password)))
        }
    }

    fn sync_index(&self, storage: &Storage) -> Result<SyncResult, String> {
        for _ in 0..3 {
            let response = self.request(Method::GET, INDEX)?.send().map_err(network_error)?;
            let request = self.request(Method::PUT, INDEX)?.header(CONTENT_TYPE, "application/json");
            let request = if response.status() == StatusCode::NOT_FOUND {
                request.header(IF_NONE_MATCH, "*")
            } else {
                check_status(&response)?;
                let condition = if let Some(tag) = response.headers().get(ETAG) {
                    request.header(IF_MATCH, tag)
                } else if let Some(modified) = response.headers().get(LAST_MODIFIED) {
                    request.header(IF_UNMODIFIED_SINCE, modified)
                } else {
                    return Err("WebDAV 目录未提供索引的版本或修改时间".into());
                };
                let mut raw = Vec::new();
                response.take(INDEX_LIMIT + 1).read_to_end(&mut raw).map_err(io_error)?;
                if raw.len() as u64 > INDEX_LIMIT {
                    return Err("WebDAV 项目索引超过 16 MB".into());
                }
                let remote: SyncIndex = serde_json::from_slice(&raw).map_err(|_| "WebDAV 项目索引格式无效")?;
                storage.merge_sync_index(&remote)?;
                condition
            };
            let index = storage.sync_index()?;
            let count = index.projects.len();
            let raw = serde_json::to_vec(&index).map_err(|_| "无法生成 WebDAV 项目索引")?;
            if raw.len() as u64 > INDEX_LIMIT {
                return Err("WebDAV 项目索引超过 16 MB".into());
            }
            let response = request.body(raw).send().map_err(network_error)?;
            if response.status() == StatusCode::PRECONDITION_FAILED {
                continue;
            }
            check_status(&response)?;
            return Ok(SyncResult { transferred: count, ..SyncResult::default() });
        }
        Err("WebDAV 项目索引正在被其他设备修改，请稍后重试".into())
    }
}

fn check_status(response: &Response) -> Result<(), String> {
    if response.status().is_success() {
        return Ok(());
    }
    match response.status() {
        StatusCode::UNAUTHORIZED => Err("WebDAV 账号或密码未通过验证".into()),
        StatusCode::FORBIDDEN => Err("WebDAV 账号缺少所需的读写权限".into()),
        StatusCode::NOT_FOUND | StatusCode::CONFLICT => Err("请确认 WebDAV 目录已存在".into()),
        status => Err(format!("WebDAV 请求失败，服务器返回 {}", status.as_u16())),
    }
}

fn network_error(error: reqwest::Error) -> String {
    format!("无法完成 WebDAV 请求：{}", error.without_url())
}
