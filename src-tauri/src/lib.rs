mod commands;
mod media;
mod model;
mod platform;
mod reverb;
mod storage;
mod updates;
mod webdav;

use commands::AppState;
use std::sync::Arc;
use storage::Storage;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default().plugin(tauri_plugin_dialog::init());
    #[cfg(windows)]
    let app = app.plugin(tauri_plugin_updater::Builder::new().build());
    #[cfg(target_os = "android")]
    let app = app.plugin(platform::android::init());

    app.manage(updates::UpdateTask::default())
        .setup(|app| {
            let storage =
                Storage::new(app.path().app_data_dir()?, app.path().app_cache_dir()?).map_err(std::io::Error::other)?;
            app.manage(Arc::new(AppState::new(storage)));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_projects,
            commands::create_project,
            commands::rename_project,
            commands::read_settings,
            commands::write_settings,
            updates::check_update,
            updates::install_update,
            commands::sync_webdav,
            commands::open_session,
            commands::begin_ingest,
            commands::append_ingest,
            commands::finish_ingest,
            commands::discard_ingest,
            commands::persist_draft,
            commands::render_media,
            commands::cancel_render,
            commands::release_preview,
            commands::finish_mobile_export,
        ])
        .run(tauri::generate_context!())
        .expect("RawAudio startup failed");
}
