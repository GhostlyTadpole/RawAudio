use crate::model::{AppSettings, Draft, Source};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use uuid::Uuid;

#[derive(Clone)]
pub struct Storage {
    data: PathBuf,
    cache: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub id: Uuid,
    pub name: String,
    pub material_count: u64,
    pub updated_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Material {
    pub source: Source,
    pub available: bool,
    pub source_path: Option<PathBuf>,
    pub poster_path: Option<PathBuf>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncIndex {
    pub projects: Vec<SyncProject>,
    pub settings: Option<SyncSettings>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProject {
    pub id: Uuid,
    pub name: String,
    pub updated_at: u64,
    pub active_source: Option<Uuid>,
    pub materials: Vec<SyncMaterial>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncMaterial {
    pub source: Source,
    pub draft: Option<Draft>,
    pub updated_at: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSettings {
    pub value: AppSettings,
    pub updated_at: u64,
}

impl Storage {
    pub fn new(data: PathBuf, cache: PathBuf) -> Result<Self, String> {
        let storage = Self { data, cache };
        fs::create_dir_all(storage.media_dir()).map_err(io_error)?;
        fs::create_dir_all(storage.preview_dir()).map_err(io_error)?;
        fs::create_dir_all(storage.output_dir()).map_err(io_error)?;
        let mut db = storage.connect()?;
        db.pragma_update(None, "journal_mode", "WAL").map_err(sql_error)?;
        let version: u32 = db.pragma_query_value(None, "user_version", |row| row.get(0)).map_err(sql_error)?;
        if version > 2 {
            return Err("草稿数据库来自更新版本的 RawAudio".into());
        }
        if version == 0 {
            let tx = db.transaction().map_err(sql_error)?;
            tx.execute_batch(
                "CREATE TABLE source (id TEXT PRIMARY KEY, metadata TEXT NOT NULL);
                 CREATE TABLE draft (slot INTEGER PRIMARY KEY CHECK (slot = 1), data TEXT NOT NULL);
                 PRAGMA user_version = 1;",
            )
            .map_err(sql_error)?;
            tx.commit().map_err(sql_error)?;
        }
        if version < 2 {
            let tx = db.transaction().map_err(sql_error)?;
            tx.execute_batch(
                "CREATE TABLE project (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    active_source TEXT REFERENCES source(id),
                    updated_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
                 );
                 CREATE TABLE project_asset (
                    project_id TEXT NOT NULL REFERENCES project(id),
                    source_id TEXT NOT NULL REFERENCES source(id),
                    draft TEXT,
                    updated_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
                    PRIMARY KEY (project_id, source_id)
                 );
                 CREATE TABLE app_settings (
                    slot INTEGER PRIMARY KEY CHECK(slot = 1),
                    data TEXT NOT NULL,
                    updated_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
                 );",
            )
            .map_err(sql_error)?;
            let old_draft: Option<String> = tx
                .query_row("SELECT data FROM draft WHERE slot = 1", [], |row| row.get(0))
                .optional()
                .map_err(sql_error)?;
            let count: u64 = tx.query_row("SELECT count(*) FROM source", [], |row| row.get(0)).map_err(sql_error)?;
            if count > 0 || old_draft.is_some() {
                let id = Uuid::new_v4().to_string();
                tx.execute("INSERT INTO project (id, name) VALUES (?1, '已恢复的项目')", [&id]).map_err(sql_error)?;
                tx.execute("INSERT INTO project_asset (project_id, source_id) SELECT ?1, id FROM source", [&id])
                    .map_err(sql_error)?;
                if let Some(raw) = old_draft
                    && let Ok(draft) = serde_json::from_str::<Draft>(&raw)
                {
                    let source = draft.source_id.to_string();
                    let changed = tx
                        .execute(
                            "UPDATE project_asset SET draft = ?1 WHERE project_id = ?2 AND source_id = ?3",
                            params![raw, id, source],
                        )
                        .map_err(sql_error)?;
                    if changed > 0 {
                        tx.execute("UPDATE project SET active_source = ?1 WHERE id = ?2", params![source, id])
                            .map_err(sql_error)?;
                    }
                }
            }
            tx.pragma_update(None, "user_version", 2).map_err(sql_error)?;
            tx.commit().map_err(sql_error)?;
        }
        Ok(storage)
    }

    fn connect(&self) -> Result<Connection, String> {
        let db = Connection::open(self.data.join("rawaudio.sqlite")).map_err(sql_error)?;
        db.busy_timeout(Duration::from_secs(3)).map_err(sql_error)?;
        db.pragma_update(None, "foreign_keys", true).map_err(sql_error)?;
        Ok(db)
    }

    pub fn media_dir(&self) -> PathBuf {
        self.data.join("media")
    }

    pub fn preview_dir(&self) -> PathBuf {
        self.cache.join("previews")
    }

    pub fn output_dir(&self) -> PathBuf {
        self.cache.join("exports")
    }

    pub fn source_path(&self, source: &Source) -> PathBuf {
        self.media_dir().join(format!("{}.{}", source.id, source.extension.as_str()))
    }

    pub fn poster_path(&self, source: &Source) -> PathBuf {
        self.media_dir().join(format!("{}-poster.jpg", source.id))
    }

    pub fn projects(&self) -> Result<Vec<ProjectSummary>, String> {
        let db = self.connect()?;
        let mut statement = db
            .prepare(
                "SELECT p.id, p.name, count(a.source_id), max(p.updated_at, coalesce(max(a.updated_at), 0)) AS recent
             FROM project p LEFT JOIN project_asset a ON a.project_id = p.id
             GROUP BY p.id ORDER BY recent DESC, p.id",
            )
            .map_err(sql_error)?;
        let rows = statement
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))
            .map_err(sql_error)?;
        rows.map(|row| {
            let (id, name, material_count, updated_at) = row.map_err(sql_error)?;
            Ok(ProjectSummary { id: stored_id(&id)?, name, material_count, updated_at })
        })
        .collect()
    }

    pub fn create_project(&self, name: String) -> Result<Uuid, String> {
        let id = Uuid::new_v4();
        let name = project_name(&name)?;
        self.connect()?
            .execute("INSERT INTO project (id, name) VALUES (?1, ?2)", params![id.to_string(), name])
            .map_err(sql_error)?;
        Ok(id)
    }

    pub fn rename_project(&self, project_id: Uuid, name: String) -> Result<(), String> {
        let name = project_name(&name)?;
        let changed = self.connect()?.execute(
            "UPDATE project SET name = ?1, updated_at = max(updated_at + 1, CAST(unixepoch('subsec') * 1000 AS INTEGER))
             WHERE id = ?2", params![name, project_id.to_string()],
        ).map_err(sql_error)?;
        if changed == 0 {
            return Err("项目不存在".into());
        }
        Ok(())
    }

    pub fn require_project(&self, project_id: Uuid) -> Result<(), String> {
        self.connect()?
            .query_row("SELECT id FROM project WHERE id = ?1", [project_id.to_string()], |_| Ok(()))
            .optional()
            .map_err(sql_error)?
            .ok_or_else(|| "项目不存在".into())
    }

    pub fn materials(&self, project_id: Uuid) -> Result<Vec<Material>, String> {
        let db = self.connect()?;
        let mut statement = db
            .prepare(
                "SELECT s.metadata FROM source s JOIN project_asset a ON s.id = a.source_id
             WHERE a.project_id = ?1 ORDER BY a.updated_at DESC, s.id",
            )
            .map_err(sql_error)?;
        let rows = statement.query_map([project_id.to_string()], |row| row.get::<_, String>(0)).map_err(sql_error)?;
        rows.map(|row| {
            let source: Source = serde_json::from_str(&row.map_err(sql_error)?).map_err(json_error)?;
            let path = self.source_path(&source);
            let poster = self.poster_path(&source);
            let available = path.is_file();
            Ok(Material {
                source,
                available,
                source_path: available.then_some(path),
                poster_path: (available && poster.is_file()).then_some(poster),
            })
        })
        .collect()
    }

    pub fn add_source(&self, project_id: Uuid, source: &Source) -> Result<Draft, String> {
        let metadata = serde_json::to_string(source).map_err(json_error)?;
        let draft = Draft::for_source(source, self.settings()?.default_effect);
        let data = serde_json::to_string(&draft).map_err(json_error)?;
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(sql_error)?;
        let project_id = project_id.to_string();
        let source_id = source.id.to_string();
        tx.execute("INSERT INTO source (id, metadata) VALUES (?1, ?2)", params![source.id.to_string(), metadata])
            .map_err(sql_error)?;
        tx.execute(
            "INSERT INTO project_asset (project_id, source_id, draft) VALUES (?1, ?2, ?3)",
            params![project_id, source_id, data],
        )
        .map_err(sql_error)?;
        tx.execute("UPDATE project SET active_source = ?1 WHERE id = ?2", params![source_id, project_id])
            .map_err(sql_error)?;
        tx.commit().map_err(sql_error)?;
        Ok(draft)
    }

    pub fn project_source(&self, project_id: Uuid, id: Uuid) -> Result<Source, String> {
        let source = self.project_asset_source(project_id, id)?;
        if !self.source_path(&source).is_file() {
            return Err("草稿的素材已不可用，请重新导入".into());
        }
        Ok(source)
    }

    fn project_asset_source(&self, project_id: Uuid, id: Uuid) -> Result<Source, String> {
        let raw: String = self
            .connect()?
            .query_row(
                "SELECT s.metadata FROM source s JOIN project_asset a ON s.id = a.source_id
                 WHERE s.id = ?1 AND a.project_id = ?2",
                params![id.to_string(), project_id.to_string()],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_error)?
            .ok_or("素材不存在，请重新导入")?;
        let source: Source = serde_json::from_str(&raw).map_err(json_error)?;
        if source.id != id {
            return Err("草稿的素材无效".into());
        }
        Ok(source)
    }

    pub fn activate_source(&self, project_id: Uuid, source_id: Uuid) -> Result<(), String> {
        self.project_source(project_id, source_id)?;
        self.connect()?
            .execute(
                "UPDATE project SET active_source = ?1 WHERE id = ?2",
                params![source_id.to_string(), project_id.to_string()],
            )
            .map_err(sql_error)?;
        Ok(())
    }

    pub fn draft(&self, project_id: Uuid) -> Result<Option<(Source, Draft)>, String> {
        let (source_id, raw): (Option<String>, Option<String>) = self
            .connect()?
            .query_row(
                "SELECT p.active_source, a.draft FROM project p LEFT JOIN project_asset a
                 ON a.project_id = p.id AND a.source_id = p.active_source WHERE p.id = ?1",
                [project_id.to_string()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(sql_error)?
            .ok_or("项目不存在")?;
        let Some(source_id) = source_id else { return Ok(None) };
        let source = self.project_source(project_id, stored_id(&source_id)?)?;
        let draft = match raw {
            Some(raw) => serde_json::from_str(&raw).map_err(json_error)?,
            None => Draft::for_source(&source, self.settings()?.default_effect),
        };
        draft.validate(&source)?;
        Ok(Some((source, draft)))
    }

    pub fn save_draft(&self, project_id: Uuid, draft: &Draft) -> Result<(), String> {
        let source = self.project_source(project_id, draft.source_id)?;
        draft.validate(&source)?;
        for layer in &draft.layers {
            layer.validate_source(&self.project_asset_source(project_id, layer.source_id)?)?;
        }
        let data = serde_json::to_string(draft).map_err(json_error)?;
        self.connect()?
            .execute(
                "UPDATE project_asset
                 SET draft = ?1, updated_at = max(updated_at + 1, CAST(unixepoch('subsec') * 1000 AS INTEGER))
                 WHERE project_id = ?2 AND source_id = ?3 AND draft IS NOT ?1",
                params![data, project_id.to_string(), draft.source_id.to_string()],
            )
            .map_err(sql_error)?;
        Ok(())
    }

    pub fn settings(&self) -> Result<AppSettings, String> {
        let raw: Option<String> = self
            .connect()?
            .query_row("SELECT data FROM app_settings WHERE slot = 1", [], |row| row.get(0))
            .optional()
            .map_err(sql_error)?;
        let settings =
            raw.map_or_else(|| Ok(AppSettings::default()), |data| serde_json::from_str(&data).map_err(json_error))?;
        settings.validate()?;
        Ok(settings)
    }

    pub fn save_settings(&self, settings: AppSettings) -> Result<(), String> {
        settings.validate()?;
        let data = serde_json::to_string(&settings).map_err(json_error)?;
        self.connect()?.execute(
            "INSERT INTO app_settings (slot, data) VALUES (1, ?1)
             ON CONFLICT(slot) DO UPDATE SET data = excluded.data, updated_at = max(app_settings.updated_at + 1, excluded.updated_at)
             WHERE app_settings.data IS NOT excluded.data", [data],
        ).map_err(sql_error)?;
        Ok(())
    }

    pub fn sync_index(&self) -> Result<SyncIndex, String> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(sql_error)?;
        let mut project_rows =
            tx.prepare("SELECT id, name, updated_at, active_source FROM project ORDER BY id").map_err(sql_error)?;
        let rows = project_rows
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get(1)?, row.get(2)?, row.get::<_, Option<String>>(3)?))
            })
            .map_err(sql_error)?;
        let mut material_rows = tx
            .prepare(
                "SELECT s.metadata, a.draft, a.updated_at FROM project_asset a
             JOIN source s ON s.id = a.source_id WHERE a.project_id = ?1 ORDER BY a.source_id",
            )
            .map_err(sql_error)?;
        let mut projects = Vec::new();
        for row in rows {
            let (id, name, updated_at, active_source) = row.map_err(sql_error)?;
            let materials = material_rows
                .query_map([&id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?, row.get(2)?)))
                .map_err(sql_error)?
                .map(|row| {
                    let (metadata, draft, updated_at) = row.map_err(sql_error)?;
                    Ok(SyncMaterial {
                        source: serde_json::from_str(&metadata).map_err(json_error)?,
                        draft: draft.as_deref().map(serde_json::from_str).transpose().map_err(json_error)?,
                        updated_at,
                    })
                })
                .collect::<Result<Vec<_>, String>>()?;
            projects.push(SyncProject {
                id: stored_id(&id)?,
                name,
                updated_at,
                active_source: active_source.as_deref().map(stored_id).transpose()?,
                materials,
            });
        }
        let settings = tx
            .query_row("SELECT data, updated_at FROM app_settings WHERE slot = 1", [], |row| {
                Ok((row.get::<_, String>(0)?, row.get(1)?))
            })
            .optional()
            .map_err(sql_error)?
            .map(|(data, updated_at)| {
                Ok::<_, String>(SyncSettings { value: serde_json::from_str(&data).map_err(json_error)?, updated_at })
            })
            .transpose()?;
        Ok(SyncIndex { projects, settings })
    }

    pub fn merge_sync_index(&self, index: &SyncIndex) -> Result<(), String> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(sql_error)?;
        for project in &index.projects {
            let id = project.id.to_string();
            let name = project_name(&project.name)?;
            tx.execute(
                "INSERT INTO project (id, name, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at
                 WHERE excluded.updated_at > project.updated_at",
                params![id, name, project.updated_at],
            )
            .map_err(sql_error)?;
            for material in &project.materials {
                let source = &material.source;
                if source.duration_ms == 0 || source.duration_ms > 4 * 60 * 60 * 1000 || source.peaks.len() > 192 {
                    return Err("WebDAV 素材元数据无效".into());
                }
                if let Some(draft) = &material.draft {
                    draft.validate(source)?;
                    for layer in &draft.layers {
                        let layer_source = project
                            .materials
                            .iter()
                            .find(|item| item.source.id == layer.source_id)
                            .map(|item| &item.source)
                            .ok_or("WebDAV 草稿引用了项目外的素材")?;
                        layer.validate_source(layer_source)?;
                    }
                }
                let source_id = source.id.to_string();
                let metadata = serde_json::to_string(source).map_err(json_error)?;
                let draft = material.draft.as_ref().map(serde_json::to_string).transpose().map_err(json_error)?;
                tx.execute("INSERT OR IGNORE INTO source (id, metadata) VALUES (?1, ?2)", params![source_id, metadata])
                    .map_err(sql_error)?;
                tx.execute(
                    "INSERT INTO project_asset (project_id, source_id, draft, updated_at) VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(project_id, source_id) DO UPDATE SET draft = excluded.draft, updated_at = excluded.updated_at
                     WHERE excluded.updated_at > project_asset.updated_at",
                    params![id, source_id, draft, material.updated_at],
                ).map_err(sql_error)?;
            }
            let active = project
                .active_source
                .filter(|source_id| project.materials.iter().any(|material| material.source.id == *source_id));
            if let Some(active) = active {
                tx.execute(
                    "UPDATE project SET active_source = ?1 WHERE id = ?2 AND active_source IS NULL",
                    params![active.to_string(), id],
                )
                .map_err(sql_error)?;
            }
        }
        if let Some(settings) = &index.settings {
            settings.value.validate()?;
            let data = serde_json::to_string(&settings.value).map_err(json_error)?;
            tx.execute(
                "INSERT INTO app_settings (slot, data, updated_at) VALUES (1, ?1, ?2)
                 ON CONFLICT(slot) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
                 WHERE excluded.updated_at > app_settings.updated_at",
                params![data, settings.updated_at],
            )
            .map_err(sql_error)?;
        }
        tx.commit().map_err(sql_error)?;
        Ok(())
    }

    pub fn ensure_export_path(&self, path: &Path) -> Result<(), String> {
        let parent = path.parent().ok_or("未选择保存目录")?;
        let canonical = parent.canonicalize().map_err(io_error)?;
        if canonical.starts_with(self.data.canonicalize().map_err(io_error)?) {
            return Err("请选择应用数据目录以外的保存位置".into());
        }
        Ok(())
    }
}

fn stored_id(id: &str) -> Result<Uuid, String> {
    Uuid::parse_str(id).map_err(|_| "数据库中的标识无效".into())
}

fn project_name(name: &str) -> Result<&str, String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
        return Err("请输入 1 至 80 个字符的项目名称".into());
    }
    Ok(name)
}

pub fn io_error(error: std::io::Error) -> String {
    format!("无法访问文件：{error}")
}

fn sql_error(error: rusqlite::Error) -> String {
    format!("草稿数据库错误：{error}")
}

fn json_error(error: serde_json::Error) -> String {
    format!("草稿格式无效：{error}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{MediaExtension, Preset};

    #[test]
    fn recovers_the_previous_draft_and_isolates_projects() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data");
        let cache = root.path().join("cache");
        fs::create_dir_all(data.join("media")).unwrap();
        let source = Source {
            id: Uuid::new_v4(),
            name: "original.wav".into(),
            extension: MediaExtension::Wav,
            duration_ms: 5000,
            video: false,
            frame_rate: None,
            has_audio: true,
            copy_video: false,
            audio_lead_ms: 0,
            audio_skip_ms: 0,
            peaks: vec![0.2],
        };
        fs::write(data.join("media").join(format!("{}.wav", source.id)), [1]).unwrap();
        let db = Connection::open(data.join("rawaudio.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TABLE source (id TEXT PRIMARY KEY, metadata TEXT NOT NULL);
             CREATE TABLE draft (slot INTEGER PRIMARY KEY, data TEXT NOT NULL); PRAGMA user_version = 1;",
        )
        .unwrap();
        let mut draft = Draft::for_source(&source, AppSettings::default().default_effect);
        draft.position_ms = 800;
        draft.video_clips = None;
        draft.reverb.preset = Preset::Hall;
        db.execute(
            "INSERT INTO source VALUES (?1, ?2)",
            params![source.id.to_string(), serde_json::to_string(&source).unwrap()],
        )
        .unwrap();
        db.execute("INSERT INTO draft VALUES (1, ?1)", [serde_json::to_string(&draft).unwrap()]).unwrap();
        drop(db);

        let storage = Storage::new(data, cache).unwrap();
        let projects = storage.projects().unwrap();
        assert_eq!(projects.len(), 1);
        let recovered = projects[0].id;
        let (_, draft) = storage.draft(recovered).unwrap().unwrap();
        assert_eq!(draft.position_ms, 800);
        assert!(matches!(draft.reverb.preset, Preset::Hall));
        let next = storage.create_project("New project".into()).unwrap();
        assert!(storage.project_source(next, source.id).is_err());
        assert!(storage.save_draft(next, &draft).is_err());
        assert!(storage.draft(next).unwrap().is_none());

        let mut settings = storage.settings().unwrap();
        settings.default_effect.strength = 48;
        settings.default_effect.preset = Preset::Echo;
        storage.save_settings(settings).unwrap();
        let mut second = source.clone();
        second.id = Uuid::new_v4();
        fs::write(storage.source_path(&second), [1]).unwrap();
        let installed = storage.add_source(next, &second).unwrap();
        assert!(matches!(installed.reverb.preset, Preset::Echo));
        assert_eq!(storage.settings().unwrap().default_effect.strength, 48);
        assert_eq!(storage.materials(recovered).unwrap()[0].source.id, source.id);
        assert_eq!(storage.materials(next).unwrap()[0].source.id, second.id);
    }
}
