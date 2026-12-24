//! 产物查看与保存命令：只回元信息/按需内容，路径由用户配置，导出结果回传完整路径。

use serde::Deserialize;
use tauri::AppHandle;

use crate::infra::{artifacts, db};
use crate::models::AppResult;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactListParams {
    pub run_id: Option<String>,
    pub step_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactReadParams {
    pub id: String,
    /// false 时图片不回传 base64（前端走 asset:// 直读 absPath），文本仍正常返回。
    pub want_base64: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactExportParams {
    pub ids: Vec<String>,
    pub dir: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathParams {
    pub path: String,
}

#[tauri::command]
pub fn artifact_list(app: AppHandle, params: ArtifactListParams) -> AppResult<Vec<artifacts::ArtifactRow>> {
    let conn = db::open(&crate::commands::execution::db_path(&app)?)?;
    artifacts::list(&conn, params.run_id.as_deref(), params.step_id.as_deref())
}

#[tauri::command]
pub fn artifact_read(app: AppHandle, params: ArtifactReadParams) -> AppResult<artifacts::ArtifactContent> {
    let conn = db::open(&crate::commands::execution::db_path(&app)?)?;
    artifacts::read(&conn, &params.id, params.want_base64.unwrap_or(true))
}

#[tauri::command]
pub fn artifact_export_dir_cmd(app: AppHandle, params: ArtifactExportParams) -> AppResult<Vec<String>> {
    let conn = db::open(&crate::commands::execution::db_path(&app)?)?;
    artifacts::export_to_dir(&conn, &params.ids, &params.dir)
}

#[tauri::command]
pub fn artifact_root_get() -> AppResult<String> {
    Ok(artifacts::root_dir()?.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn artifact_root_set(params: PathParams) -> AppResult<String> {
    artifacts::set_root_dir(&params.path)
}

#[tauri::command]
pub fn artifact_export_dir_get() -> Option<String> {
    artifacts::export_dir()
}

#[tauri::command]
pub fn artifact_export_dir_set(params: PathParams) -> AppResult<String> {
    artifacts::set_export_dir(&params.path)
}
