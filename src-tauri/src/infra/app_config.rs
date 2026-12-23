//! 应用配置与 MCP server 配置：文件存储，不写库、不存密钥值（设计 §3.1）。
//!
//! - config.json：非敏感应用配置（如 llm.provider / llm.host / llm.model）。
//! - mcp_servers.json：MCP server 配置（**为 MCP client 协议栈预备，当前不真连**）。
//! 两个文件都在 <app_data_dir>/abiflow/ 下，与 abi.db 同目录；原子写（temp + rename）避免半截文件。

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::models::{AppError, AppResult};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AppConfig {
    #[serde(default)]
    pub values: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServer {
    pub id: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub note: String,
    /// 传输方式：stdio（默认，按 command+args 启子进程）或 http（按 url POST）。旧配置无此字段→默认 stdio。
    #[serde(default = "default_transport")]
    pub transport: String,
    /// http 传输的目标 url（stdio 时忽略）。
    #[serde(default)]
    pub url: String,
    /// stdio 子进程要透传的**环境变量名列表**（只存名字，不存值）。
    /// 值由进程环境提供（来自 secrets.env 或 shell export），不写进本文件、不进日志。
    #[serde(default)]
    pub env: Vec<String>,
}

fn default_transport() -> String { "stdio".into() }

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct McpServers {
    #[serde(default)]
    pub servers: Vec<McpServer>,
}

/// 应用数据目录（供内置 MCP server 的 sandbox 根使用）。
pub fn data_dir() -> AppResult<PathBuf> { dir() }

fn dir() -> AppResult<PathBuf> {
    // 单测无 AppHandle：用系统临时目录下固定子目录，避免污染全局路径。
    #[cfg(test)]
    {
        let p = std::env::temp_dir().join("abiflow-app-config-test");
        std::fs::create_dir_all(&p).map_err(|e| AppError::Db(e.to_string()))?;
        return Ok(p);
    }
    #[cfg(not(test))]
    {
        // 由 setup 注入（见 set_data_dir）；未注入时返回错误。
        DATA_DIR.get().cloned().ok_or_else(|| AppError::Db("配置目录未初始化".into()))
    }
}

use std::sync::OnceLock;
static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

/// setup 时注入数据目录（<app_data_dir>/abiflow）。
pub fn set_data_dir(p: PathBuf) {
    let _ = DATA_DIR.set(p);
}

fn config_path() -> AppResult<PathBuf> { Ok(dir()?.join("config.json")) }
fn mcp_path() -> AppResult<PathBuf> { Ok(dir()?.join("mcp_servers.json")) }
fn llm_env_path() -> AppResult<PathBuf> { Ok(dir()?.join("llm.env")) }
fn secrets_env_path() -> AppResult<PathBuf> { Ok(dir()?.join("secrets.env")) }

/// 只读解析 env 文件：跳过空行与 `#`，按首个 `=` 切分并 trim 值。
/// 不注入进程环境、不回显值；文件不存在返回空表（首次启动时正常）。
fn read_env_file(path: &Path) -> BTreeMap<String, String> {
    let mut vars = BTreeMap::new();
    if let Ok(text) = std::fs::read_to_string(path) {
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') { continue; }
            if let Some((k, v)) = line.split_once('=') {
                vars.insert(k.trim().to_string(), v.trim().to_string());
            }
        }
    }
    vars
}

/// 按变量名从 llm.env 读值（文件优先，不进进程环境、不回显值）。
pub fn llm_env_value(key: &str) -> Option<String> {
    llm_env_path().ok().and_then(|p| read_env_file(&p).get(key).cloned())
}

/// 按变量名从 secrets.env 读值。每次调用都读文件，因此写入后即刻生效，
/// 不需要 set_var；值不进进程环境、不回显、不进日志。
pub fn secret_value(key: &str) -> Option<String> {
    secrets_env_path().ok().and_then(|p| read_env_file(&p).get(key).cloned())
}

/// 以下两个注入函数仅兼容临时脚本（如 examples/shopify_live.rs）；
/// 应用主流程不再调用，生产路径走上面的按名读取。
fn load_env_file(path: &std::path::Path) {
    if path.exists() { let _ = dotenvy::from_path(path); }
}

/// 仅兼容脚本：把 <data_dir>/llm.env 注入进程环境。
pub fn load_llm_env() {
    if let Ok(path) = llm_env_path() { load_env_file(&path); }
}

/// 仅兼容脚本：把 <data_dir>/secrets.env 注入进程环境。
pub fn load_secrets_env() {
    if let Ok(path) = secrets_env_path() { load_env_file(&path); }
}

/// env 文件路径（给 UI/日志展示用，仅路径不含值）。
pub fn llm_env_path_display() -> String {
    llm_env_path().map(|p| p.display().to_string()).unwrap_or_default()
}

/// secrets.env 路径（给 UI 展示用，仅路径不含值）。
pub fn secrets_env_path_display() -> String {
    secrets_env_path().map(|p| p.display().to_string()).unwrap_or_default()
}

/// env 文件通用写入：读旧表 → 校验键名 → 删除指定键 → 插入新值 → 原子写（600）。
/// 值不校验、不回显、不进日志。返回实际写入的键名列表（不含值）。
fn write_env_file(
    path: &Path,
    entries: &[(String, String)],
    removals: &[String],
) -> AppResult<Vec<String>> {
    let mut vars: BTreeMap<String, String> = BTreeMap::new();
    if let Ok(text) = std::fs::read_to_string(path) {
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') { continue; }
            if let Some((k, v)) = line.split_once('=') {
                vars.insert(k.trim().to_string(), v.trim().to_string());
            }
        }
    }
    let valid_name = |k: &str| !k.is_empty()
        && k.chars().all(|c| c.is_ascii_uppercase() || c == '_' || c.is_ascii_digit());
    for k in removals {
        if !valid_name(k) {
            return Err(AppError::InvalidInput(format!("非法的环境变量名：{}", k)));
        }
        vars.remove(k);
    }
    let mut written = Vec::new();
    for (k, v) in entries {
        if !valid_name(k) {
            return Err(AppError::InvalidInput(format!("非法的环境变量名：{}", k)));
        }
        vars.insert(k.clone(), v.clone());
        written.push(k.clone());
    }
    let mut out = String::new();
    for (k, v) in &vars { out.push_str(&format!("{}={}\n", k, v)); }
    if let Some(parent) = path.parent() { std::fs::create_dir_all(parent).map_err(|e| AppError::Db(e.to_string()))?; }
    let tmp = path.with_extension("tmp");
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true)
            .mode(0o600).open(&tmp).map_err(|e| AppError::Db(e.to_string()))?;
        f.write_all(out.as_bytes()).map_err(|e| AppError::Db(e.to_string()))?;
        f.sync_all().map_err(|e| AppError::Db(e.to_string()))?;
    }
    std::fs::rename(&tmp, path).map_err(|e| AppError::Db(e.to_string()))?;
    Ok(written)
}

/// 追加/更新 secrets.env 里的键（原子写，600 权限），返回键名列表（不含值）。
pub fn upsert_secrets_env(entries: &[(String, String)]) -> AppResult<Vec<String>> {
    write_env_file(&secrets_env_path()?, entries, &[])
}

/// 写入 LLM 配置到 llm.env：provider/host/model 总是写；api_key=None 保留原值，
/// Some("") 删除该行，Some(v) 写入新值。返回键名列表（不含值）。
pub fn upsert_llm_env(
    provider: &str,
    host: &str,
    model: &str,
    api_key: Option<&str>,
) -> AppResult<Vec<String>> {
    let mut entries = vec![
        ("ABI_LLM_PROVIDER".to_string(), provider.to_string()),
        ("ABI_LLM_HOST".to_string(), host.to_string()),
        ("ABI_LLM_MODEL".to_string(), model.to_string()),
    ];
    let mut removals = Vec::new();
    match api_key {
        None => {}
        Some("") => removals.push("ABI_LLM_API_KEY".to_string()),
        Some(v) => entries.push(("ABI_LLM_API_KEY".to_string(), v.to_string())),
    }
    write_env_file(&llm_env_path()?, &entries, &removals)
}

/// 只改 ABI_LLM_PROVIDER 一行，不动 host/model/api_key/codebuddy host——
/// 供 LlmPanel 切换 provider 用（不同 provider 的参数各自保留，切回不丢）。
pub fn set_llm_provider(provider: &str) -> AppResult<Vec<String>> {
    write_env_file(
        &llm_env_path()?,
        &[("ABI_LLM_PROVIDER".to_string(), provider.to_string())],
        &[],
    )
}

/// 读 codebuddy-sse 专用 host（llm.env 优先，缺省本机 8899）。
pub fn llm_codebuddy_host() -> String {
    llm_env_value("ABI_LLM_CODEBUDDY_HOST")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "http://127.0.0.1:8899".into())
}

/// 写 codebuddy-sse 专用 host，只改这一行，不动其他 llm 配置。
pub fn set_llm_codebuddy_host(host: &str) -> AppResult<Vec<String>> {
    write_env_file(
        &llm_env_path()?,
        &[("ABI_LLM_CODEBUDDY_HOST".to_string(), host.to_string())],
        &[],
    )
}

fn read_json<T: for<'de> Deserialize<'de> + Default>(path: &Path) -> AppResult<T> {
    match std::fs::read_to_string(path) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| AppError::Db(format!("配置解析失败：{}", e))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(e) => Err(AppError::Db(e.to_string())),
    }
}

fn write_json<T: Serialize>(path: &Path, val: &T) -> AppResult<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| AppError::Db(e.to_string()))?;
    }
    let tmp = path.with_extension("tmp");
    let mut f = std::fs::File::create(&tmp).map_err(|e| AppError::Db(e.to_string()))?;
    f.write_all(serde_json::to_string_pretty(val).map_err(|e| AppError::Db(e.to_string()))?.as_bytes())
        .map_err(|e| AppError::Db(e.to_string()))?;
    f.sync_all().map_err(|e| AppError::Db(e.to_string()))?;
    std::fs::rename(&tmp, path).map_err(|e| AppError::Db(e.to_string()))?;
    Ok(())
}

// ---- config ----
pub fn config_get_all() -> AppResult<BTreeMap<String, String>> {
    Ok(read_json::<AppConfig>(&config_path()?)?.values)
}

/// 写入一个非敏感配置项。拒绝密钥类键名（值不落明文是硬红线）。
pub fn config_set(key: &str, value: &str) -> AppResult<()> {
    let lower = key.to_ascii_lowercase();
    if lower.contains("secret") || lower.contains("password") || lower.contains("token")
        || lower.contains("key") || lower.contains("credential") {
        return Err(AppError::InvalidInput("拒绝写入密钥类配置项（密钥只进密钥链）".into()));
    }
    let mut cfg = read_json::<AppConfig>(&config_path()?)?;
    cfg.values.insert(key.to_string(), value.to_string());
    write_json(&config_path()?, &cfg)
}

/// 读取单个配置项（供 build_llm 用）。
pub fn config_value(key: &str) -> Option<String> {
    config_get_all().ok()?.get(key).cloned()
}

// ---- mcp servers（协议栈预备，当前不真连）----
pub fn mcp_list() -> AppResult<Vec<McpServer>> {
    Ok(read_json::<McpServers>(&mcp_path()?)?.servers)
}

pub fn mcp_add(server: McpServer) -> AppResult<Vec<McpServer>> {
    let mut doc = read_json::<McpServers>(&mcp_path()?)?;
    if doc.servers.iter().any(|s| s.id == server.id) {
        return Err(AppError::InvalidInput(format!("MCP server id 重复：{}", server.id)));
    }
    doc.servers.push(server);
    write_json(&mcp_path()?, &doc)?;
    Ok(doc.servers)
}

pub fn mcp_remove(id: &str) -> AppResult<Vec<McpServer>> {
    let mut doc = read_json::<McpServers>(&mcp_path()?)?;
    doc.servers.retain(|s| s.id != id);
    write_json(&mcp_path()?, &doc)?;
    Ok(doc.servers)
}

/// 同 id 存在则整体替换、不存在则新增。供预设连接用：重新连接时覆盖旧配置
/// （如旧的空 args / 已失效的包装器路径），而不是报 id 重复。mcp_add 仍保持严格新增。
pub fn mcp_upsert(server: McpServer) -> AppResult<Vec<McpServer>> {
    let mut doc = read_json::<McpServers>(&mcp_path()?)?;
    if let Some(existing) = doc.servers.iter_mut().find(|s| s.id == server.id) {
        *existing = server;
    } else {
        doc.servers.push(server);
    }
    write_json(&mcp_path()?, &doc)?;
    Ok(doc.servers)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_roundtrip_and_rejects_secret_keys() {
        let k = format!("test.{}", std::process::id());
        config_set(&k, "v1").unwrap();
        assert_eq!(config_value(&k).as_deref(), Some("v1"));
        assert!(config_set("llm.secret", "x").is_err());
        assert!(config_set("db.password", "x").is_err());
        // 清理
        let mut cfg = read_json::<AppConfig>(&config_path().unwrap()).unwrap();
        cfg.values.remove(&k);
        write_json(&config_path().unwrap(), &cfg).unwrap();
    }

    #[test]
    fn secrets_env_upsert_and_hot_reload() {
        let k = format!("TEST_KEY_{}", std::process::id());
        let written = upsert_secrets_env(&[(k.clone(), "v1".into())]).unwrap();
        assert_eq!(written, vec![k.clone()]);
        // 热生效：按名读文件，写入后立即返回新值，不经进程环境
        assert_eq!(secret_value(&k).as_deref(), Some("v1"));
        assert!(std::env::var(&k).is_err(), "凭据不应进进程环境");
        // 更新同名键，不重复行
        upsert_secrets_env(&[(k.clone(), "v2".into())]).unwrap();
        assert_eq!(secret_value(&k).as_deref(), Some("v2"));
        let text = std::fs::read_to_string(secrets_env_path().unwrap()).unwrap();
        assert_eq!(text.lines().filter(|l| l.starts_with(&format!("{}=", k))).count(), 1);
        assert!(text.contains(&format!("{}=v2", k)));
        // 非法变量名拒绝
        assert!(upsert_secrets_env(&[("bad-name".into(), "x".into())]).is_err());
        // 缺键报错不含值（这里只验证返回 None，错误文案由调用方拼）
        assert!(secret_value(&format!("MISSING_{}", k)).is_none());
    }

    #[test]
    fn llm_env_write_keeps_key_and_never_leaks_value() {
        use std::os::unix::fs::PermissionsExt;
        // 先写一个无关键，验证 upsert_llm_env 合并时不覆盖其它行。
        let extra = format!("EXTRA_{}", std::process::id());
        write_env_file(&llm_env_path().unwrap(), &[(extra.clone(), "keep".into())], &[]).unwrap();

        upsert_llm_env("p1", "h1", "m1", Some("sk-test-value")).unwrap();
        let written = upsert_llm_env("p2", "h2", "m2", None).unwrap();
        assert_eq!(llm_env_value("ABI_LLM_PROVIDER").as_deref(), Some("p2"));
        assert_eq!(llm_env_value("ABI_LLM_HOST").as_deref(), Some("h2"));
        assert_eq!(llm_env_value("ABI_LLM_MODEL").as_deref(), Some("m2"));
        assert_eq!(llm_env_value("ABI_LLM_API_KEY").as_deref(), Some("sk-test-value"), "None 应保留原 key");
        assert_eq!(llm_env_value(&extra).as_deref(), Some("keep"), "无关键应保留");
        assert_eq!(written, vec!["ABI_LLM_PROVIDER", "ABI_LLM_HOST", "ABI_LLM_MODEL"]);

        // Some("") 清除 key，其它键保留。
        upsert_llm_env("p3", "h3", "m3", Some("")).unwrap();
        assert!(llm_env_value("ABI_LLM_API_KEY").is_none());
        let text = std::fs::read_to_string(llm_env_path().unwrap()).unwrap();
        assert!(!text.contains("ABI_LLM_API_KEY="));
        assert!(text.contains(&format!("{}=", extra)));

        // Some(v) 写入；返回值只有键名，不含值。
        let w = upsert_llm_env("p4", "h4", "m4", Some("sk-secret-xyz")).unwrap();
        assert_eq!(llm_env_value("ABI_LLM_API_KEY").as_deref(), Some("sk-secret-xyz"));
        assert!(!w.iter().any(|k| k.contains("sk-secret-xyz")), "返回值不得含 key 值");
        let text = std::fs::read_to_string(llm_env_path().unwrap()).unwrap();
        for k in ["ABI_LLM_PROVIDER", "ABI_LLM_HOST", "ABI_LLM_MODEL", "ABI_LLM_API_KEY"] {
            assert_eq!(text.lines().filter(|l| l.starts_with(&format!("{}=", k))).count(), 1, "{} 应只有一行", k);
        }
        let mode = std::fs::metadata(llm_env_path().unwrap()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "llm.env 必须是 600");
        assert!(write_env_file(&llm_env_path().unwrap(), &[], &["bad-name".into()]).is_err());
    }

    #[test]
    fn mcp_crud() {
        let id = format!("srv-{}", std::process::id());
        let s = McpServer { id: id.clone(), command: "npx".into(), args: vec!["x".into()], note: "预备".into(), transport: "stdio".into(), url: String::new(), env: vec!["SHOPIFY_ACCESS_TOKEN".into()] };
        let list = mcp_add(s).unwrap();
        let found = list.iter().find(|x| x.id == id).unwrap();
        assert_eq!(found.env, vec!["SHOPIFY_ACCESS_TOKEN".to_string()], "env 只存变量名");
        let list = mcp_remove(&id).unwrap();
        assert!(!list.iter().any(|x| x.id == id));
    }
}
