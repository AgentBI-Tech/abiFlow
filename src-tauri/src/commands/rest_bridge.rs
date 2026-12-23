//! REST 桥 M2（2026-11-30）：端点清单 → 批量 kind:http 工具。
//!
//! 两种输入：
//! 1) 预设内嵌端点清单模板 + 用户贴的 key → 系统拼 manifest → 生成工具（默认体验）
//! 2) 用户直接粘贴完整 manifest（自定义平台高级入口）
//!
//! 安全：base_url/url 必须公网 https，禁私网/回环/云元数据（见 is_public_http_url）。
//! 注：设计文档原写「复用 is_safe_url」，但代码库无此函数，本模块按意图新建等效检查。
//! 凭据用 {{cred:ref}} 从 keystore 取，值不进日志/DB/配置；生成工具默认不授权。

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::Manager;

use crate::infra::{db, store};
use crate::models::{AppError, AppResult};

#[derive(Debug, Clone, Deserialize)]
pub struct AuthSpec {
    #[serde(default)]
    pub kind: String,          // "bearer" | "header" | "none"
    #[serde(default)]
    pub cred_ref: String,      // keystore 引用名
    #[serde(default)]
    pub header: String,        // kind=header 时的头名
}

#[derive(Debug, Clone, Deserialize)]
pub struct EndpointSpec {
    pub id: String,
    #[serde(default = "default_method")]
    pub method: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub query: Value,
    #[serde(default)]
    pub body: Value,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default = "default_plane")]
    pub plane: String,
}
fn default_method() -> String { "GET".into() }
fn default_plane() -> String { "public".into() }


#[derive(Debug, Clone, Deserialize)]
pub struct Manifest {
    pub id: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub auth: Option<AuthSpec>,
    #[serde(default)]
    pub endpoints: Vec<EndpointSpec>,
    #[serde(default)]
    pub title: String,
}
/// 公网 HTTPS URL 检查：只接受 https://，禁私网/回环/链路本地（云元数据）/保留段。
/// 无 DNS 解析（离线、零依赖），按 host 字面与 IP 段判断。
pub fn is_public_http_url(url: &str) -> bool {
    let rest = url.strip_prefix("https://");
    let rest = match rest { Some(r) => r, None => return false };
    let host = rest.split('/').next().unwrap_or("").split(':').next().unwrap_or("");
    let host = host.to_ascii_lowercase();
    if host.is_empty() { return false; }
    if host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local") || host.ends_with(".internal") {
        return false;
    }
    if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
        let o = ip.octets();
        if o[0] == 0 || o[0] == 10 || o[0] == 127 { return false; }
        if o[0] == 169 && o[1] == 254 { return false; }         // link-local / 云元数据
        if o[0] == 172 && (16..=31).contains(&o[1]) { return false; }
        if o[0] == 192 && o[1] == 168 { return false; }
        if o[0] == 100 && (64..=127).contains(&o[1]) { return false; } // CGNAT
        return true;
    }
    if host.parse::<std::net::Ipv6Addr>().is_ok() { return false; } // 简化：IPv6 一律拒
    true
}

/// 把 manifest + 用户填的凭据拼成完整 scope（cred_ref 自动指向 keystore）。
/// credentials: [(env 变量名, 值)]——值只在内存里拼 headers，不写 scope（scope 只留 {{cred:ref}}）。
pub fn build_tools(manifest: &Manifest) -> AppResult<Vec<Value>> {
    if manifest.id.is_empty() { return Err(AppError::InvalidInput("manifest.id 不得为空".into())); }
    let base = manifest.base_url.trim_end_matches('/');
    if !is_public_http_url(base) { return Err(AppError::InvalidInput("base_url 必须是公网 https 地址（禁私网/回环/云元数据）".into())); }
    if manifest.endpoints.is_empty() { return Err(AppError::InvalidInput("端点清单为空".into())); }
    let mut out = Vec::new();
    for ep in &manifest.endpoints {
        if ep.id.is_empty() { continue; }
        // 绝对 http:// 必须直接拒绝：否则会被当成相对路径拼到 https base 后面而绕过校验。
        let path = if ep.path.starts_with("http://") {
            return Err(AppError::InvalidInput("端点 url 必须是公网 https 地址".into()));
        } else if ep.path.starts_with("https://") {
            if !is_public_http_url(&ep.path) { return Err(AppError::InvalidInput("端点 url 非公网 https 地址".into())); }
            ep.path.clone()
        } else {
            format!("{}/{}", base, ep.path.trim_start_matches('/'))
        };
        if !is_public_http_url(&path) { return Err(AppError::InvalidInput("拼接后的 url 非公网 https 地址".into())); }
        let mut scope = json!({
            "kind": "http",
            "method": ep.method.to_uppercase(),
            "url": path,
            "plane": ep.plane,
            "read_only": ep.read_only,
            "timeout_s": 15,
        });
        if ep.query.is_object() { scope["query"] = ep.query.clone(); }
        if !ep.body.is_null() { scope["body"] = ep.body.clone(); }
        // 认证头：用 {{cred:ref}} 占位，值从 keystore 取，不写进 scope。
        if let Some(auth) = &manifest.auth {
            match auth.kind.as_str() {
                "bearer" if !auth.cred_ref.is_empty() => {
                    scope["headers"] = json!({ "Authorization": format!("Bearer {{{{{}}}}}", format!("cred:{}", auth.cred_ref)) });
                }
                "header" if !auth.cred_ref.is_empty() && !auth.header.is_empty() => {
                    scope["headers"] = json!({ auth.header.clone(): format!("{{{{{}}}}}", format!("cred:{}", auth.cred_ref)) });
                }
                _ => {}
            }
        }
        out.push(json!({
            "id": format!("{}::{}", manifest.id, ep.id),
            "server": format!("rest:{}", manifest.id),
            "command": "http",
            "title": if manifest.title.is_empty() { ep.id.clone() } else { format!("{} · {}", manifest.title, ep.id) },
            "risk": if ep.read_only { "low" } else { "high" },
            "scope": scope,
            "enabled": true,
        }));
    }
    Ok(out)
}

/// 生成并记录工具（供 IPC 调用；传 conn 便于单测）。
pub fn m2_import_conn(conn: &rusqlite::Connection, manifest: &Manifest) -> AppResult<Vec<String>> {
    let tools = build_tools(manifest)?;
    let mut ids = Vec::new();
    for t in tools {
        let id = t["id"].as_str().unwrap_or("").to_string();
        store::upsert_tool(
            conn, &id,
            t["server"].as_str().unwrap_or(""), t["command"].as_str().unwrap_or(""),
            t["title"].as_str().unwrap_or(""), t["risk"].as_str().unwrap_or(""),
            &t["scope"].to_string(), t["enabled"].as_bool().unwrap_or(true),
        )?;
        // 默认不建 grant（不授权），沿用 MCP 导入口径
        ids.push(id);
    }
    Ok(ids)
}

/// Tauri 命令：粘贴完整 manifest（自定义平台入口）。
#[tauri::command]
pub fn m2_import(app: tauri::AppHandle, manifest: Manifest) -> AppResult<Vec<String>> {
    let conn = db::open(&crate::commands::execution::db_path(&app)?)?;
    m2_import_conn(&conn, &manifest)
}

/// Tauri 命令：预设内嵌端点清单 + 用户贴的 key → 拼 manifest → 生成工具。
/// credentials 里 env 名对应 manifest.auth.cred_ref（大小写不敏感），值写到 keystore。
/// 空值沿用 keystore / secrets.env 中已存的凭据；既没填也没存过则报错。
#[tauri::command]
pub fn m2_import_preset(
    app: tauri::AppHandle,
    manifest: Manifest,
    credentials: Vec<crate::commands::execution::CredentialKV>,
) -> AppResult<Vec<String>> {
    let ks = app.state::<crate::AppKeyStore>();
    // 校验必填：空值须有已存凭据可沿用
    for c in &credentials {
        if c.value.trim().is_empty()
            && ks.0.get(&c.name)?.is_none()
            && crate::infra::app_config::secret_value(&c.name).is_none()
        {
            return Err(AppError::InvalidInput(format!("凭据 {} 未填", c.name)));
        }
    }
    let conn = db::open(&crate::commands::execution::db_path(&app)?)?;
    // 把新填的凭据写进 keystore（值不进日志/DB），ref 与 manifest.auth.cred_ref 对齐
    for c in &credentials {
        if !c.value.trim().is_empty() {
            ks.0.set(&c.name, &c.value)?;
        }
    }
    m2_import_conn(&conn, &manifest)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_manifest() -> Manifest {
        serde_json::from_value(json!({
            "id": "ga4",
            "base_url": "https://analyticsdata.googleapis.com/v1beta",
            "title": "GA4 Data API",
            "auth": { "kind": "bearer", "cred_ref": "GA4_ACCESS_TOKEN" },
            "endpoints": [
                { "id": "listProperties", "method": "GET", "path": "properties", "read_only": true },
                { "id": "runReport", "method": "POST", "path": "properties/{property}/runReport:runReport", "body": {}, "read_only": true }
            ]
        })).unwrap()
    }

    #[test]
    fn url_safety() {
        assert!(is_public_http_url("https://analyticsdata.googleapis.com/v1beta"));
        assert!(!is_public_http_url("http://example.com"), "公网 http 一律拒绝");
        assert!(!is_public_http_url("http://127.0.0.1:8000"));
        assert!(!is_public_http_url("http://localhost/x"));
        assert!(!is_public_http_url("http://192.168.1.1"));
        assert!(!is_public_http_url("http://169.254.169.254/latest/meta-data"));
        assert!(!is_public_http_url("ftp://example.com"));
    }

    #[test]
    fn build_tools_fields() {
        let tools = build_tools(&sample_manifest()).unwrap();
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0]["id"], "ga4::listProperties");
        assert_eq!(tools[0]["scope"]["kind"], "http");
        assert_eq!(tools[0]["scope"]["method"], "GET");
        assert_eq!(tools[0]["scope"]["read_only"], true);
        assert!(tools[0]["scope"]["headers"]["Authorization"].as_str().unwrap().contains("{{cred:"));
        assert_eq!(tools[0]["risk"], "low");
        assert!(!tools[0]["scope"].to_string().contains("Bearer ey")); // 无真实值
    }

    #[test]
    fn rejects_private_base() {
        let mut m = sample_manifest();
        m.base_url = "http://127.0.0.1:8000".into();
        assert!(build_tools(&m).is_err());
    }

    #[test]
    fn rejects_public_http_base_and_absolute_endpoint() {
        let mut m = sample_manifest();
        m.base_url = "http://example.com/v1".into();
        assert!(build_tools(&m).is_err(), "公网 http base 被拒");
        let mut m = sample_manifest();
        m.endpoints[0].path = "http://evil.example/collect".into();
        assert!(build_tools(&m).is_err(), "绝对 http 端点不能拼到 https base 后绕过校验");
    }
}
