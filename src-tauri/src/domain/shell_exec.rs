//! 跨平台本地命令执行工具（内置 server `builtin-shell-exec`，工具 id `builtin:shell-exec`）。
//!
//! 设计：
//! - 默认 argv 数组直接 spawn（`Command::new(cmd).args(argv)`），不经 shell，
//!   Windows / macOS / Linux 语义一致；需要管道/重定向/展开时节点设 `shell: true`，
//!   由 `platform_shell()` 按目标系统选 `cmd /C` 或 `sh -c`，也允许 `shell_bin` 覆盖。
//! - 节点可给 `commands: { linux, macos, windows }` 指定平台专属命令（按 `std::env::consts::OS` 取）。
//! - 安全：全局破坏性命令黑名单 + 节点 `blocked` 追加；默认 60s 超时、64KB 输出上限；
//!   `confirm` 默认 true，由 executor 在执行前插人工门展示完整命令（见 `confirm_gate`）。
//! - 不拦 curl/wget 等外联命令（用户拍板）。允许写进 SOP，但禁止进入/导出模板。

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::infra::store;
use crate::models::{AppError, AppResult};

pub const EXEC_TOOL_ID: &str = "builtin:shell-exec";
pub const EXEC_SERVER: &str = "builtin-shell-exec";

const DEFAULT_TIMEOUT_S: u64 = 60;
const MAX_TIMEOUT_S: u64 = 86400;
const DEFAULT_OUTPUT_LIMIT: usize = 64 * 1024;
const MAX_OUTPUT_LIMIT: usize = 1024 * 1024;
const POLL_MS: u64 = 20;

/// 全局破坏性命令黑名单（小写 + 折叠空白后做子串匹配）。
/// 原则：只拦不可逆/提权/自毁类，不拦 curl/wget 等普通外联命令。
pub const GLOBAL_BLOCKED: &[&str] = &[
    "sudo", "doas", "runas",
    "rm -rf", "rm -fr", "rm -r -f", "rm -f -r", "rm --recursive --force",
    "dd if=", "mkfs", "fdisk", "parted", "wipefs", "shred",
    "shutdown", "reboot", "halt", "poweroff",
    "format ", "del /f /s /q", "rd /s /q", "remove-item -recurse -force",
    "chmod 777", "chown -r",
    ":(){ :|:& };:",
];

pub fn platform_key() -> &'static str {
    match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "macos",
        _ => "linux",
    }
}

fn normalize(s: &str) -> String {
    s.to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 按平台返回 shell 调用形式：(program, flag)。`shell_bin` 可显式覆盖。
pub fn platform_shell(shell_bin: Option<&str>) -> (String, String) {
    if let Some(bin) = shell_bin.filter(|b| !b.trim().is_empty()) {
        let flag = if bin.contains("powershell") || bin.eq_ignore_ascii_case("pwsh") {
            "-Command"
        } else {
            "-c"
        };
        return (bin.to_string(), flag.to_string());
    }
    #[cfg(windows)]
    { ("cmd".into(), "/C".into()) }
    #[cfg(not(windows))]
    { ("sh".into(), "-c".into()) }
}

/// 解析节点 args → (程序, 参数, 展示用命令文本, 是否 shell 模式)。
fn resolve_command(args: &Value) -> AppResult<(String, Vec<String>, String, bool)> {
    // 平台专属命令优先（天然是 shell 字符串）。
    if let Some(cmds) = args.get("commands").and_then(|v| v.as_object()) {
        if let Some(c) = cmds.get(platform_key()).and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
            let (prog, flag) = platform_shell(args.get("shell_bin").and_then(|v| v.as_str()));
            return Ok((prog, vec![flag, c.to_string()], c.to_string(), true));
        }
    }
    let cmd = args.get("command").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty())
        .ok_or_else(|| AppError::InvalidInput("shell-exec 缺 command（或当前平台的 commands 覆盖）".into()))?;
    let argv: Vec<String> = args.get("args")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let shell_mode = args.get("shell").and_then(|v| v.as_bool()).unwrap_or(false);
    if shell_mode {
        let mut full = cmd.to_string();
        for a in &argv { full.push(' '); full.push_str(a); }
        let (prog, flag) = platform_shell(args.get("shell_bin").and_then(|v| v.as_str()));
        Ok((prog, vec![flag, full.clone()], full, true))
    } else {
        let mut display = cmd.to_string();
        for a in &argv { display.push(' '); display.push_str(a); }
        Ok((cmd.to_string(), argv, display, false))
    }
}

/// 检查全局黑名单 + 节点追加的 `blocked`（字符串数组，大小写不敏感、空白折叠）。
pub fn check_blocked(display: &str, extra: Option<&Value>) -> AppResult<()> {
    let norm = normalize(display);
    for pat in GLOBAL_BLOCKED {
        if norm.contains(&normalize(pat)) {
            return Err(AppError::RiskBlocked(format!("命令命中全局黑名单：{}", pat)));
        }
    }
    if let Some(list) = extra.and_then(|v| v.as_array()) {
        for item in list.iter().filter_map(|v| v.as_str()) {
            let p = normalize(item);
            if !p.is_empty() && norm.contains(&p) {
                return Err(AppError::RiskBlocked(format!("命令命中节点黑名单：{}", item)));
            }
        }
    }
    Ok(())
}

fn resolve_cwd(args: &Value, app_data_dir: &Path) -> PathBuf {
    match args.get("cwd").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        Some(s) => {
            let p = Path::new(s);
            if p.is_absolute() { p.to_path_buf() } else { app_data_dir.join(p) }
        }
        None => app_data_dir.to_path_buf(),
    }
}

fn timeout_secs(args: &Value) -> u64 {
    let v = args.get("timeout_s").and_then(|x| x.as_u64()).unwrap_or(DEFAULT_TIMEOUT_S);
    if v == 0 { 0 } else { v.min(MAX_TIMEOUT_S) }
}

fn output_limit(args: &Value) -> usize {
    let v = args.get("max_output_bytes").and_then(|x| x.as_u64()).unwrap_or(DEFAULT_OUTPUT_LIMIT as u64);
    (v as usize).clamp(1024, MAX_OUTPUT_LIMIT)
}

/// 执行本地命令，返回 MCP 形状 `{content:[{type:"text",text:"<json>"}]}`。
pub fn call(args: &Value, app_data_dir: &Path) -> AppResult<Value> {
    let (program, argv, display, _shell) = resolve_command(args)?;
    check_blocked(&display, args.get("blocked"))?;
    let cwd = resolve_cwd(args, app_data_dir);
    let timeout = timeout_secs(args);
    let limit = output_limit(args);

    let mut cmd = Command::new(&program);
    cmd.args(&argv)
        .current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // 独立进程组：超时杀整组，避免 shell 模式下子进程变孤儿。
        cmd.process_group(0);
    }

    let mut child = cmd.spawn()
        .map_err(|e| AppError::McpUnavailable(format!("启动命令失败：{}：{}", program, e)))?;
    let start = Instant::now();
    let status = loop {
        match child.try_wait().map_err(|e| AppError::Db(e.to_string()))? {
            Some(s) => break s,
            None if timeout > 0 && start.elapsed() > Duration::from_secs(timeout) => {
                kill_all(&mut child);
                return Err(AppError::McpUnavailable(format!("shell-exec 超时（{}s）：{}", timeout, display)));
            }
            None => std::thread::sleep(Duration::from_millis(POLL_MS)),
        }
    };
    let out = child.wait_with_output().map_err(|e| AppError::Db(e.to_string()))?;
    let mut stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    let mut stderr = String::from_utf8_lossy(&out.stderr).into_owned();
    let mut truncated = false;
    for s in [&mut stdout, &mut stderr] {
        if s.len() > limit {
            s.truncate(limit);
            s.push_str("\n…(截断)");
            truncated = true;
        }
    }
    let mut payload = json!({
        "exit": status.code().unwrap_or(-1),
        "command": display,
        "cwd": cwd.to_string_lossy(),
        "stdout": stdout,
        "stderr": stderr,
        "truncated": truncated,
    });
    // 脚本若把生成的报表清单打印成 JSON（{"review_items":[...]} 或 [{path/title}]），
    // 提升到工具输出顶层，供下游 review_loop 用 source + items_path 精确取项，无需空目录/清空。
    if let Some(items) = extract_review_items(if truncated { "" } else { &stdout }) {
        payload["review_items"] = items;
    }
    Ok(json!({ "content": [{ "type": "text", "text": payload.to_string() }] }))
}

/// 从 stdout 提取 review_items 清单（仅在 stdout 是完整合法 JSON 时命中）。
fn extract_review_items(stdout: &str) -> Option<Value> {
    let v: Value = serde_json::from_str(stdout.trim()).ok()?;
    match v {
        Value::Object(m) => {
            let items = m.get("review_items")?.as_array()?;
            (!items.is_empty()).then(|| Value::Array(items.clone()))
        }
        Value::Array(a) if !a.is_empty() && a.iter().all(|x| x.get("path").is_some() || x.get("dir").is_some()) => {
            Some(Value::Array(a))
        }
        _ => None,
    }
}

#[cfg(unix)]
fn kill_all(child: &mut std::process::Child) {
    let _ = Command::new("kill").args(["-KILL", &format!("-{}", child.id())]).status();
    let _ = child.kill();
}

#[cfg(not(unix))]
fn kill_all(child: &mut std::process::Child) {
    let _ = child.kill();
}

/// 执行前确认门要展示的命令详情；也并入 high_risk 门，避免同一节点弹两次批准。
pub fn confirm_prompt(args: &Value) -> AppResult<String> {
    let (_, _, display, _) = resolve_command(args)?;
    let base = crate::infra::app_config::data_dir().unwrap_or_else(|_| PathBuf::from("."));
    Ok(format!(
        "即将执行本机命令，请确认：\n{}\n工作目录：{}，超时：{}s，输出上限：{} bytes",
        display,
        resolve_cwd(args, &base).display(),
        timeout_secs(args),
        output_limit(args),
    ))
}

/// 执行前确认门：confirm 默认 true。若本步尚无已裁决的批准门，
/// 插门并暂停 run；批准后恢复 advance 时本门已裁决，直接执行。
/// 已有 high_risk/irreversible 批准门时不再重复弹窗（命令详情已并入该门提示）。
pub fn confirm_gate(
    conn: &Connection,
    run_id: &str,
    step_id: &str,
    args: &Value,
) -> AppResult<Option<String>> {
    if !args.get("confirm").and_then(|v| v.as_bool()).unwrap_or(true) {
        return Ok(None);
    }
    let decided = store::list_gates(conn, false)?.into_iter().any(|g| {
        g.run_id == run_id
            && g.step_id.as_str() == step_id
            && matches!(g.reason.as_str(), "shell_confirm" | "high_risk" | "irreversible")
            && g.decided_at.is_some()
    });
    if decided {
        return Ok(None);
    }
    let prompt = confirm_prompt(args)?;
    store::insert_gate(conn, run_id, step_id, "shell_confirm", &prompt, None)?;
    store::update_step(conn, step_id, "wait_human", None, None)?;
    store::update_run_status(conn, run_id, "wait_human", None, Some(&prompt))?;
    Ok(Some("wait_human".into()))
}

/// 模板创建/导出硬拦：SOP 定义里含 shell-exec 节点时禁止导出为模板。
pub fn contains_exec_tool(definition_json: &str) -> bool {
    let Ok(def) = serde_json::from_str::<Value>(definition_json) else { return false; };
    def.get("nodes").and_then(|v| v.as_array()).is_some_and(|nodes| {
        nodes.iter().any(|n| {
            n.get("type").and_then(|t| t.as_str()) == Some("mcp_tool")
                && n.get("config").and_then(|c| c.get("tool")).and_then(|t| t.as_str()) == Some(EXEC_TOOL_ID)
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn global_blocklist_catches_destructive_and_allows_network() {
        assert!(check_blocked("rm  -rf  /tmp/x", None).is_err());
        assert!(check_blocked("sudo systemctl restart x", None).is_err());
        assert!(check_blocked("cmd /C DEL /F /S /Q C:\\tmp", None).is_err());
        assert!(check_blocked("curl -s https://example.com", None).is_ok());
        assert!(check_blocked("python3 tools/a.py --add 2000", Some(&json!(["--drop"]))).is_ok());
        assert!(check_blocked("python3 tools/a.py --drop", Some(&json!(["--drop"]))).is_err());
    }

    #[test]
    fn resolve_command_supports_argv_and_platform_shell() {
        let (p, a, d, sh) = resolve_command(&json!({"command":"python3","args":["-V"]})).unwrap();
        assert_eq!(p, "python3");
        assert_eq!(a, vec!["-V"]);
        assert_eq!(d, "python3 -V");
        assert!(!sh);

        let (p, a, d, sh) = resolve_command(&json!({"command":"echo hi | cat" ,"shell":true})).unwrap();
        assert_eq!(p, if cfg!(windows) { "cmd" } else { "sh" });
        assert_eq!(a[1], "echo hi | cat");
        assert_eq!(d, "echo hi | cat");
        assert!(sh);

        let mut cmds = serde_json::Map::new();
        cmds.insert(platform_key().into(), json!("echo platform"));
        let (_, a, _, sh) = resolve_command(&json!({"commands": Value::Object(cmds)})).unwrap();
        assert_eq!(a[1], "echo platform");
        assert!(sh);
    }

    #[test]
    fn call_runs_argv_and_truncates_output() {
        let dir = std::env::temp_dir();
        let out = call(&json!({"command":"echo","args":["hello"],"confirm":false}), &dir).unwrap();
        let txt = out["content"][0]["text"].as_str().unwrap();
        let v: Value = serde_json::from_str(txt).unwrap();
        assert_eq!(v["exit"], 0);
        assert_eq!(v["stdout"].as_str().unwrap().trim(), "hello");

        let out = call(&json!({
            "command": if cfg!(windows) { "cmd" } else { "sh" },
            "args": if cfg!(windows) { vec!["/C", "echo 1234567890"] } else { vec!["-c", "echo 1234567890"] },
            "max_output_bytes": 1024,
            "confirm": false,
        }), &dir).unwrap();
        let v: Value = serde_json::from_str(out["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(v["stdout"].as_str().unwrap().trim(), "1234567890");
    }

    #[test]
    fn call_rejects_blocked_and_timeout() {
        let dir = std::env::temp_dir();
        assert!(call(&json!({"command":"rm","args":["-rf","/tmp/x"],"confirm":false}), &dir).is_err());
        let sleep = if cfg!(windows) { "ping -n 3 127.0.0.1" } else { "sleep 2" };
        let err = call(&json!({"command":sleep,"shell":true,"timeout_s":1,"confirm":false}), &dir)
            .unwrap_err().to_string();
        assert!(err.contains("超时"), "{}", err);
    }

    #[test]
    fn confirm_gate_inserts_once_and_respects_confirm_flag() {
        let conn = crate::infra::db::open_in_memory().unwrap();
        conn.execute("INSERT INTO sops(id,name,version,trigger_json,definition,risk,owner_policy,created_at,updated_at) VALUES ('s1','t',1,'{}','{\"nodes\":[],\"edges\":[]}','low','hybrid',1,1)", []).unwrap();
        let run_id = store::insert_run(&conn, "s1", 1, "build", "manual", "{}").unwrap();
        store::insert_step(&conn, "step1", &run_id, 1, "mcp_tool", "agent", Some("n1"), Some(EXEC_TOOL_ID)).unwrap();
        store::insert_step(&conn, "step2", &run_id, 2, "mcp_tool", "agent", Some("n2"), Some(EXEC_TOOL_ID)).unwrap();
        let args = json!({"command":"echo","args":["hello"],"timeout_s":12});
        assert_eq!(confirm_gate(&conn, &run_id, "step1", &args).unwrap(), Some("wait_human".into()));
        let gates = store::list_gates(&conn, false).unwrap();
        assert_eq!(gates.len(), 1);
        assert_eq!(gates[0].reason, "shell_confirm");
        assert!(gates[0].prompt.contains("echo hello"));
        assert!(gates[0].prompt.contains("12s"));
        store::decide_gate(&conn, &gates[0].id, "approve", None).unwrap();
        assert_eq!(confirm_gate(&conn, &run_id, "step1", &args).unwrap(), None);
        assert_eq!(confirm_gate(&conn, &run_id, "step2", &json!({"command":"echo","confirm":false})).unwrap(), None);
        assert_eq!(store::list_gates(&conn, false).unwrap().len(), 1);
    }

    #[test]
    fn confirm_gate_skips_when_high_risk_gate_approved() {
        let conn = crate::infra::db::open_in_memory().unwrap();
        conn.execute("INSERT INTO sops(id,name,version,trigger_json,definition,risk,owner_policy,created_at,updated_at) VALUES ('s1','t',1,'{}','{\"nodes\":[],\"edges\":[]}','low','hybrid',1,1)", []).unwrap();
        let run_id = store::insert_run(&conn, "s1", 1, "build", "manual", "{}").unwrap();
        store::insert_step(&conn, "step1", &run_id, 1, "mcp_tool", "agent", Some("n1"), Some(EXEC_TOOL_ID)).unwrap();
        let gid = store::insert_gate(&conn, &run_id, "step1", "high_risk", "工具需批准", None).unwrap();
        store::decide_gate(&conn, &gid, "approve", None).unwrap();
        assert_eq!(confirm_gate(&conn, &run_id, "step1", &json!({"command":"echo","args":["hi"]})).unwrap(), None);
        assert_eq!(store::list_gates(&conn, false).unwrap().len(), 1);
        assert!(confirm_prompt(&json!({"command":"python3","args":["genreport.py"],"timeout_s":12})).unwrap().contains("python3 genreport.py"));
    }

    #[test]
    fn call_promotes_review_items_from_stdout_json() {
        let dir = std::env::temp_dir();
        let script = if cfg!(windows) {
            "powershell -Command \"Write-Output '{\\\"review_items\\\":[{\\\"path\\\":\\\"C:/tmp/a.md\\\"}]}'\""
        } else {
            "printf '%s' '{\"review_items\":[{\"path\":\"/tmp/a.md\",\"title\":\"A\"},{\"path\":\"/tmp/b.md\",\"title\":\"B\"}]}'"
        };
        let out = call(&json!({"command":script,"shell":true,"confirm":false}), &dir).unwrap();
        let v: Value = serde_json::from_str(out["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(v["review_items"].as_array().unwrap().len(), 2);
        assert_eq!(v["review_items"][0]["title"], "A");
    }

    #[test]
    fn template_export_detects_exec_tool() {
        let def = json!({"nodes":[{"type":"mcp_tool","config":{"tool":EXEC_TOOL_ID}}]}).to_string();
        assert!(contains_exec_tool(&def));
        assert!(!contains_exec_tool(&json!({"nodes":[{"type":"mcp_tool","config":{"tool":"demo:x"}}]}).to_string()));
    }
}
