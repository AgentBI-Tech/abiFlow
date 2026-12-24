//! 工具产物（报表 / 图片 / 数据）落盘与登记。
//!
//! - 产物文件写用户可配置的根目录（默认 <data_dir>/artifacts），DB 只存元信息，不存大二进制。
//! - 无大小阈值、不做自动清理：保存后把完整路径显示给用户，由用户自行处理。
//! - 事件只发轻提醒（artifact:ready），内容走 artifact_read 按需拉取，不进日志/DB 明文。

use std::path::{Component, Path, PathBuf};

use base64::Engine;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::domain::audit::redact_text;
use crate::infra::{app_config, events};
use crate::models::{AppError, AppResult};

pub const ROOT_KEY: &str = "artifact_root";
pub const EXPORT_DIR_KEY: &str = "artifact_export_dir";

#[allow(non_snake_case)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactRow {
    pub id: String,
    pub run_id: String,
    pub step_id: String,
    pub kind: String,
    pub mime: String,
    pub title: String,
    pub rel_path: String,
    /// 审阅循环直引的本机只读源文件（非空时不复制产物文件，读取/导出时直接指向它）。
    pub source_path: Option<String>,
    /// 产物可访问的绝对路径（直引时为源文件，否则为产物根目录下副本）；供前端 asset:// 直读。
    pub abs_path: String,
    pub size_bytes: i64,
    pub summary: Option<String>,
    pub created_at: i64,
}

#[allow(non_snake_case)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactContent {
    pub row: ArtifactRow,
    pub text: Option<String>,
    pub base64: Option<String>,
}

/// 产物根目录：用户可在配置里改；默认 <data_dir>/artifacts。
pub fn root_dir() -> AppResult<PathBuf> {
    let p = match app_config::config_value(ROOT_KEY) {
        Some(s) if !s.trim().is_empty() => PathBuf::from(s.trim()),
        _ => app_config::data_dir()?.join("artifacts"),
    };
    std::fs::create_dir_all(&p)
        .map_err(|e| AppError::Db(format!("创建产物目录失败：{}", e)))?;
    Ok(p)
}

pub fn set_root_dir(path: &str) -> AppResult<String> {
    let p = path.trim();
    if p.is_empty() { return Err(AppError::InvalidInput("产物目录不能为空".into())); }
    std::fs::create_dir_all(p)
        .map_err(|e| AppError::Db(format!("创建产物目录失败：{}", e)))?;
    app_config::config_set(ROOT_KEY, p)?;
    Ok(p.to_string())
}

pub fn export_dir() -> Option<String> {
    app_config::config_value(EXPORT_DIR_KEY).filter(|s| !s.trim().is_empty())
}

pub fn set_export_dir(path: &str) -> AppResult<String> {
    let p = path.trim();
    if p.is_empty() { return Err(AppError::InvalidInput("保存目录不能为空".into())); }
    std::fs::create_dir_all(p)
        .map_err(|e| AppError::Db(format!("创建保存目录失败：{}", e)))?;
    app_config::config_set(EXPORT_DIR_KEY, p)?;
    Ok(p.to_string())
}

/// 相对路径白名单：只允许根目录内的普通路径段，拒绝绝对路径与 `..`。
fn safe_join(root: &Path, rel: &str) -> AppResult<PathBuf> {
    let p = Path::new(rel);
    if p.is_absolute() || rel.contains('\\') {
        return Err(AppError::InvalidInput("产物路径越界（绝对路径或反斜杠）".into()));
    }
    if p.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(AppError::InvalidInput("产物路径越界".into()));
    }
    let full = root.join(p);
    if !full.starts_with(root) {
        return Err(AppError::InvalidInput("产物路径越界".into()));
    }
    Ok(full)
}

fn mime_ext(mime: &str) -> &'static str {
    let m = mime.to_ascii_lowercase();
    if m.contains("png") { "png" }
    else if m.contains("jpeg") || m.contains("jpg") { "jpg" }
    else if m.contains("gif") { "gif" }
    else if m.contains("webp") { "webp" }
    else if m.contains("svg") { "svg" }
    else if m.contains("markdown") { "md" }
    else if m.contains("html") { "html" }
    else if m.contains("csv") { "csv" }
    else if m.contains("json") { "json" }
    else { "txt" }
}

fn default_mime(kind: &str) -> &'static str {
    match kind {
        "report" => "text/markdown",
        "image" => "image/png",
        "dataset" => "text/csv",
        _ => "application/json",
    }
}

fn slug(title: &str) -> String {
    let s: String = title.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let s = s.trim_matches('-').to_string();
    let s: String = s.chars().take(32).collect();
    if s.is_empty() { "artifact".into() } else { s }
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn unique_id() -> String {
    format!("art-{}-{:x}", now_secs(), std::process::id())
        + &format!("{:x}", std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos()).unwrap_or(0))
}

/// 从工具原始返回里提取 artifacts 落盘；成功返回精简后的 `{artifact_ids, summary}` 供写入 output_json。
/// 文本类产物做脱敏；base64 图片原样解码落盘（不经过 redact_text，避免误伤图像数据）。
/// allow_external_source 仅由 review_loop 打开：spec 的 source_path 直接登记本机只读文件，不复制。
pub fn extract_and_save(
    conn: &Connection,
    run_id: &str,
    step_id: &str,
    raw: &Value,
    allow_external_source: bool,
) -> AppResult<Option<Value>> {
    let list = raw.get("artifacts")
        .or_else(|| raw.get("body").and_then(|b| b.get("artifacts")))
        .and_then(|a| a.as_array());
    let Some(list) = list else { return Ok(None); };
    if list.is_empty() { return Ok(None); }

    let root = root_dir()?;
    let mut ids = Vec::new();
    let mut titles = Vec::new();

    for (i, spec) in list.iter().enumerate() {
        let kind = spec.get("kind").and_then(|v| v.as_str()).unwrap_or("raw").to_string();
        let mime = spec.get("mime").and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| default_mime(&kind).into());
        let title = spec.get("title").and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("产物 {}", i + 1));

        let id = unique_id();
        let src_path = if allow_external_source {
            spec.get("source_path").and_then(|v| v.as_str())
                .map(|s| PathBuf::from(s))
                .filter(|p| p.is_absolute())
        } else { None };

        let (rel, source_path, size_bytes): (String, Option<String>, i64) = if let Some(src) = src_path {
            // 只读直引本机文件：不复制、不 base64 往返，读取/导出时按需从原路径取。
            let len = std::fs::metadata(&src)
                .map_err(|e| AppError::Db(format!("读取审阅源文件失败：{}", e)))?
                .len() as i64;
            ("".into(), Some(src.to_string_lossy().into_owned()), len)
        } else {
            let dir = root.join(run_id);
            std::fs::create_dir_all(&dir)
                .map_err(|e| AppError::Db(format!("创建 run 产物目录失败：{}", e)))?;
            let bytes: Vec<u8> = if let Some(b64) = spec.get("data").and_then(|v| v.as_str()) {
                let payload = b64.split_once(',').map(|(_, rest)| rest).unwrap_or(b64);
                base64::engine::general_purpose::STANDARD.decode(payload)
                    .map_err(|e| AppError::InvalidInput(format!("产物 base64 解码失败：{}", e)))?
            } else if let Some(text) = spec.get("text").and_then(|v| v.as_str()) {
                redact_text(text).into_bytes()
            } else if let Some(rel) = spec.get("path").and_then(|v| v.as_str()) {
                let src = safe_join(&root, rel)?;
                std::fs::read(&src)
                    .map_err(|e| AppError::Db(format!("读取产物文件失败：{}", e)))?
            } else {
                continue;
            };
            let rel = format!("{}/{}_{}_{}_{}.{}", run_id, step_id, i, id, slug(&title), mime_ext(&mime));
            let full = safe_join(&root, &rel)?;
            std::fs::write(&full, &bytes)
                .map_err(|e| AppError::Db(format!("写产物文件失败：{}", e)))?;
            (rel, None, bytes.len() as i64)
        };

        let created_at = now_secs();
        conn.execute(
            "INSERT INTO artifacts(id,run_id,step_id,kind,mime,title,rel_path,source_path,size_bytes,summary,created_at) \
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            params![id, run_id, step_id, kind, mime, title, rel, source_path, size_bytes, None::<String>, created_at],
        )
        .map_err(|e| AppError::Db(e.to_string()))?;

        events::emit(events::ARTIFACT_READY, events::ArtifactReady {
            runId: run_id.into(), stepId: step_id.into(),
            artifactId: id.clone(), kind: kind.clone(), title: title.clone(),
        });
        ids.push(id);
        titles.push(title);
    }

    if ids.is_empty() { return Ok(None); }
    let summary = raw.get("summary").and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("产物：{}", titles.join("、")));
    Ok(Some(serde_json::json!({ "artifact_ids": ids, "summary": summary })))
}

fn row_from(r: &rusqlite::Row<'_>) -> rusqlite::Result<ArtifactRow> {
    let source_path: Option<String> = r.get(7)?;
    let abs_path = match &source_path {
        Some(sp) => PathBuf::from(sp),
        None => root_dir().map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?
            .join(r.get::<_, String>(6)?),
    };
    Ok(ArtifactRow {
        id: r.get(0)?, run_id: r.get(1)?, step_id: r.get(2)?, kind: r.get(3)?,
        mime: r.get(4)?, title: r.get(5)?, rel_path: r.get(6)?, source_path,
        abs_path: abs_path.to_string_lossy().into_owned(),
        size_bytes: r.get(8)?, summary: r.get(9)?, created_at: r.get(10)?,
    })
}

const COLS: &str = "id,run_id,step_id,kind,mime,title,rel_path,source_path,size_bytes,summary,created_at";

fn resolve_path(row: &ArtifactRow) -> AppResult<PathBuf> {
    if let Some(sp) = &row.source_path {
        Ok(PathBuf::from(sp))
    } else {
        safe_join(&root_dir()?, &row.rel_path)
    }
}

pub fn list(conn: &Connection, run_id: Option<&str>, step_id: Option<&str>) -> AppResult<Vec<ArtifactRow>> {
    let mut sql = format!("SELECT {} FROM artifacts WHERE 1=1", COLS);
    let mut args: Vec<String> = Vec::new();
    if let Some(r) = run_id { sql.push_str(" AND run_id=?"); args.push(r.into()); }
    if let Some(s) = step_id { sql.push_str(" AND step_id=?"); args.push(s.into()); }
    sql.push_str(" ORDER BY created_at ASC, rowid ASC");
    let mut stmt = conn.prepare(&sql).map_err(|e| AppError::Db(e.to_string()))?;
    let rows = stmt.query_map(
        rusqlite::params_from_iter(args.iter()),
        row_from,
    ).map_err(|e| AppError::Db(e.to_string()))?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| AppError::Db(e.to_string()))
}

pub fn read(conn: &Connection, id: &str, want_base64: bool) -> AppResult<ArtifactContent> {
    let sql = format!("SELECT {} FROM artifacts WHERE id=?1", COLS);
    let row = conn.query_row(&sql, params![id], row_from)
        .map_err(|e| AppError::Db(e.to_string()))?;
    let m = row.mime.to_ascii_lowercase();
    let is_text = m.starts_with("text/") || m.contains("json") || m.contains("xml");
    // 图片走 asset:// 直读 abs_path 时不必读文件/编码 base64，省掉 400KB 级 IPC 负载。
    if !is_text && !want_base64 {
        return Ok(ArtifactContent { row, text: None, base64: None });
    }
    let bytes = std::fs::read(resolve_path(&row)?)
        .map_err(|e| AppError::Db(format!("读取产物文件失败：{}", e)))?;
    Ok(ArtifactContent {
        row,
        text: if is_text { Some(String::from_utf8_lossy(&bytes).into_owned()) } else { None },
        base64: if is_text || !want_base64 { None } else { Some(base64::engine::general_purpose::STANDARD.encode(bytes)) },
    })
}

/// 把选中的产物复制到用户指定目录，返回完整落盘路径列表供界面明确告知用户。
pub fn export_to_dir(conn: &Connection, ids: &[String], dir: &str) -> AppResult<Vec<String>> {
    let target = PathBuf::from(dir.trim());
    if dir.trim().is_empty() { return Err(AppError::InvalidInput("保存目录不能为空".into())); }
    std::fs::create_dir_all(&target)
        .map_err(|e| AppError::Db(format!("创建保存目录失败：{}", e)))?;
    let mut saved = Vec::new();
    for id in ids {
        let row = conn.query_row(
            &format!("SELECT {} FROM artifacts WHERE id=?1", COLS),
            params![id], row_from,
        ).map_err(|e| AppError::Db(e.to_string()))?;
        let bytes = std::fs::read(resolve_path(&row)?)
            .map_err(|e| AppError::Db(format!("读取产物文件失败：{}", e)))?;
        let ext = mime_ext(&row.mime);
        let base = format!("{}_{}.{}", slug(&row.title), &row.id[..row.id.len().min(12)], ext);
        let mut dest = target.join(&base);
        let mut n = 2;
        while dest.exists() {
            dest = target.join(format!("{}_{}.{}", base.trim_end_matches(&format!(".{}", ext)), n, ext));
            n += 1;
        }
        std::fs::write(&dest, &bytes)
            .map_err(|e| AppError::Db(format!("写导出文件失败：{}", e)))?;
        saved.push(dest.to_string_lossy().into_owned());
    }
    set_export_dir(dir)?;
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infra::db::open_in_memory;
    use serde_json::json;

    #[test]
    fn save_list_read_export_and_reject_traversal() {
        let conn = open_in_memory().unwrap();
        conn.execute("INSERT INTO sops(id,name,version,trigger_json,definition,risk,owner_policy,created_at,updated_at) VALUES ('s1','test',1,'{}','{\"nodes\":[],\"edges\":[]}','low','hybrid',1,1)", []).unwrap();
        conn.execute("INSERT INTO runs(id,sop_id,sop_version,status,mode,trigger_by) VALUES ('r1','s1',1,'done','build','test')", []).unwrap();
        conn.execute("INSERT INTO steps(id,run_id,seq,node_type,owner,status) VALUES ('st1','r1',1,'mcp_tool','agent','done')", []).unwrap();
        let raw = json!({
            "status": 200,
            "summary": "生成图片和报表",
            "artifacts": [
                { "kind": "image", "mime": "image/png", "title": "高清图", "data": "iVBORw0KGgo=" },
                { "kind": "report", "mime": "text/markdown", "title": "巡检报表", "text": "# 标题\n联系 a@b.com" }
            ]
        });
        let compact = extract_and_save(&conn, "r1", "st1", &raw, false).unwrap().unwrap();
        assert_eq!(compact["artifact_ids"].as_array().unwrap().len(), 2);
        assert_eq!(compact["summary"], "生成图片和报表");

        let rows = list(&conn, Some("r1"), None).unwrap();
        assert_eq!(rows.len(), 2);
        let img = rows.iter().find(|r| r.kind == "image").unwrap();
        let rep = rows.iter().find(|r| r.kind == "report").unwrap();
        assert_eq!(read(&conn, &img.id, true).unwrap().base64.unwrap(), "iVBORw0KGgo=");
        assert_eq!(read(&conn, &img.id, false).unwrap().base64, None);
        assert!(read(&conn, &rep.id, true).unwrap().text.unwrap().contains("[redacted]"));

        let dir = tempfile::tempdir().unwrap();
        let saved = export_to_dir(&conn, &[img.id.clone(), rep.id.clone()], dir.path().to_str().unwrap()).unwrap();
        assert_eq!(saved.len(), 2);
        assert!(Path::new(&saved[0]).exists());
        assert_eq!(export_dir().as_deref(), dir.path().to_str());

        // 审阅直引：不复制产物文件、不 base64 往返，读取与导出仍走原路径。
        let src = dir.path().join("source.png");
        std::fs::write(&src, b"FAKEPNG").unwrap();
        let raw = json!({ "summary": "待审阅", "artifacts": [
            { "kind": "image", "mime": "image/png", "title": "source.png", "source_path": src.to_str().unwrap() }
        ] });
        assert!(extract_and_save(&conn, "r1", "st1", &raw, false).unwrap().is_none());
        let compact = extract_and_save(&conn, "r1", "st1", &raw, true).unwrap().unwrap();
        let id = compact["artifact_ids"][0].as_str().unwrap();
        let row = list(&conn, Some("r1"), None).unwrap().into_iter().find(|r| r.id == id).unwrap();
        assert_eq!(row.rel_path, "");
        assert_eq!(row.source_path.as_deref(), src.to_str());
        assert_eq!(row.size_bytes, 7);
        assert_eq!(read(&conn, id, true).unwrap().base64.unwrap(), "RkFLRVBORw==");
        let meta = read(&conn, id, false).unwrap();
        assert_eq!(meta.base64, None);
        assert_eq!(meta.row.abs_path, src.to_str().unwrap());
        let out = tempfile::tempdir().unwrap();
        let exported = export_to_dir(&conn, &[id.to_string()], out.path().to_str().unwrap()).unwrap();
        assert_eq!(std::fs::read(&exported[0]).unwrap(), b"FAKEPNG");

        assert!(safe_join(&root_dir().unwrap(), "../evil.txt").is_err());
        assert!(safe_join(&root_dir().unwrap(), "/tmp/evil.txt").is_err());
    }
}
