use std::collections::{HashMap, HashSet};
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::domain::audit::redact_value;
use crate::domain::circuit_breaker::{self, DEFAULT_CONFIDENCE_THRESHOLD};
use crate::domain::gateway::{self, Actor, Decision, Mode};
use crate::domain::llm::LlmProvider;
use crate::domain::reviewer;
use crate::domain::sop::{effective_owner, eval_condition, NodeType, SopDefinition};
use crate::infra::artifacts;
use crate::infra::store::{self, GateState};
use crate::models::{new_id, now_secs, AppError, AppResult, SopDraftResult};

/// 工具执行器：配置驱动。`scope` 是 tools.scope_json 的解析结果，
/// 决定工具行为（builtin demo 或通用 HTTP），执行器不绑定任何具体站点。
pub trait ToolRunner {
    fn run(&self, tool: &str, args: &Value, scope: &Value) -> AppResult<Value>;
}

/// 内置演示工具（kind=builtin）：只读、合成数据、不连真实店铺/支付。供测试与未配置 scope 的兜底。
pub struct DemoTools;

impl ToolRunner for DemoTools {
    fn run(&self, tool: &str, args: &Value, _scope: &Value) -> AppResult<Value> {
        match tool {
            "demo:check_anomalies" => {
                let n = args.get("anomalies").and_then(|v| v.as_i64()).unwrap_or(0);
                Ok(json!({
                    "synthetic": true,
                    "anomalies": n,
                    "note": "演示数据（非真实店铺）",
                    "checked_at": now_secs()
                }))
            }
            _ => Err(AppError::McpUnavailable(format!("无此内置工具：{}", tool))),
        }
    }
}

fn node_type_str(t: NodeType) -> &'static str {
    match t {
        NodeType::Start => "start",
        NodeType::AgentStep => "agent_step",
        NodeType::McpTool => "mcp_tool",
        NodeType::HumanGate => "human_gate",
        NodeType::Condition => "condition",
        NodeType::Acceptance => "acceptance",
        NodeType::ReviewLoop => "review_loop",
        NodeType::End => "end",
    }
}

/// 工具结果是否要求人工介入（内置 browser 遇登录/验证码时返回 requires_human）。
/// MCP 工具Shape 是 {content:[{type:"text",text:"...json..."}]}；文本里可能直接是 JSON。
fn raw_requires_human(raw: &Value) -> bool {
    if raw.get("requires_human").and_then(|v| v.as_bool()).unwrap_or(false) {
        return true;
    }
    let text = raw.get("content")
        .and_then(|c| c.get(0))
        .and_then(|x| x.get("text"))
        .and_then(|t| t.as_str())
        .unwrap_or("");
    if text.contains("\"requires_human\":true") || text.contains("\"requires_human\": true") {
        return true;
    }
    if let Ok(v) = serde_json::from_str::<Value>(text) {
        return v.get("requires_human").and_then(|b| b.as_bool()).unwrap_or(false);
    }
    false
}

/// 按扩展名识别可审阅文件：返回 (kind, mime, 是否 eml)。未知扩展名跳过。
fn review_file_type(path: &Path) -> Option<(&'static str, &'static str, bool)> {
    let ext = path.extension().and_then(|e| e.to_str())?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some(("image", "image/png", false)),
        "jpg" | "jpeg" => Some(("image", "image/jpeg", false)),
        "gif" => Some(("image", "image/gif", false)),
        "webp" => Some(("image", "image/webp", false)),
        "svg" => Some(("image", "image/svg+xml", false)),
        "md" => Some(("report", "text/markdown", false)),
        "html" | "htm" => Some(("report", "text/html", false)),
        "txt" => Some(("report", "text/plain", false)),
        "eml" => Some(("report", "text/markdown", true)),
        "csv" => Some(("dataset", "text/csv", false)),
        "json" => Some(("dataset", "application/json", false)),
        _ => None,
    }
}

/// 扩展名过滤：patterns 为空表示接受所有已知类型；否则须命中（不区分大小写、可带点）。
fn patterns_match(path: &Path, patterns: &[String]) -> bool {
    if patterns.is_empty() { return true; }
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    patterns.iter().any(|p| p == &ext)
}

/// run.note 中标记「审阅文件未生成」的前缀；前端据此渲染带图标的缺失清单卡片。
pub const REVIEW_MISSING_MARK: &str = "审阅文件未生成：";

/// 节点级对接 review_loop：按 mcp_tool.config["review_handoff"] 生成顶层 review_items。
/// mode=auto（默认）保留 shell_exec::call 从 stdout 自动提升的行为；
/// mode=paths 用节点配置的精确路径清单，相对路径按 args.cwd 解析。
/// 清单中的所有路径都按原顺序成为审阅项；不存在的文件标 missing=true，
/// 由 review_item_raw 渲染「无此文件」提示，不报错、不阻断后续项。
fn node_review_items(node: &crate::domain::sop::SopNode, args: &Value, out: &mut Value) -> AppResult<()> {
    let handoff = match node.config.get("review_handoff") {
        Some(v) => v,
        None => return Ok(()),
    };
    if handoff.get("mode").and_then(|v| v.as_str()).unwrap_or("auto") != "paths" {
        return Ok(());
    }
    let raw_paths: Vec<String> = handoff.get("paths").and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str())
            .map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect())
        .unwrap_or_default();
    if raw_paths.is_empty() {
        return Err(AppError::InvalidInput(format!("{}节点未配置任何审阅路径", REVIEW_MISSING_MARK)));
    }
    let max_items = handoff.get("max_items").and_then(|v| v.as_i64()).unwrap_or(500).max(1) as usize;
    if raw_paths.len() > max_items {
        return Err(AppError::InvalidInput(format!("review_handoff 路径数超过上限 {} 项", max_items)));
    }
    let cwd = args.get("cwd").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty());
    let mut items: Vec<Value> = Vec::new();
    for raw in &raw_paths {
        let p = Path::new(raw);
        let full = if p.is_absolute() || cwd.is_none() { p.to_path_buf() } else { Path::new(cwd.unwrap()).join(p) };
        let title = full.file_name().and_then(|s| s.to_str()).unwrap_or(raw).to_string();
        let reason = if !full.is_file() {
            Some("无此文件")
        } else if review_file_type(&full).is_none() {
            Some("不支持的审阅文件类型")
        } else {
            None
        };
        let mut item = json!({ "path": full.to_string_lossy(), "title": title });
        if let Some(reason) = reason {
            item["missing"] = json!(true);
            item["reason"] = json!(reason);
        }
        items.push(item);
    }
    if let Some(obj) = out.as_object_mut() {
        obj.insert("review_items".into(), json!(items));
    }
    Ok(())
}

/// 展开 review_items：path → 单文件一项；dir → 目录内已知扩展名文件按文件名排序展开（不递归）。
/// 只允许只读本机路径，不写回原文件；超过 max_items 报错。
fn expand_review_items(input: &Value, max_items: usize, patterns: &[String], min_mtime: Option<i64>) -> AppResult<Vec<Value>> {
    let arr = input.as_array()
        .ok_or_else(|| AppError::InvalidInput("review_items 须为数组".into()))?;
    let mut out: Vec<Value> = Vec::new();
    for entry in arr {
        if let Some(p) = entry.get("path").and_then(|v| v.as_str()) {
            let path = Path::new(p);
            let title = entry.get("title").and_then(|v| v.as_str())
                .map(String::from)
                .unwrap_or_else(|| path.file_name().and_then(|s| s.to_str()).unwrap_or(p).to_string());
            // 缺失项保留为审阅项，按「无此文件」展示；不报错也不中断后续项。
            if entry.get("missing").and_then(|v| v.as_bool()).unwrap_or(false) || !path.is_file() {
                let reason = entry.get("reason").and_then(|v| v.as_str()).unwrap_or("无此文件");
                out.push(json!({ "path": p, "title": title, "missing": true, "reason": reason }));
                if out.len() > max_items {
                    return Err(AppError::InvalidInput(format!("review_items 超过上限 {} 项", max_items)));
                }
                continue;
            }
            if review_file_type(path).is_none() || !patterns_match(path, patterns) {
                return Err(AppError::InvalidInput(format!("不支持的审阅文件类型：{}", p)));
            }
            out.push(json!({ "path": path.to_string_lossy(), "title": title }));
            if out.len() > max_items {
                return Err(AppError::InvalidInput(format!("review_items 超过上限 {} 项", max_items)));
            }
        } else if let Some(d) = entry.get("dir").and_then(|v| v.as_str()) {
            let dir = Path::new(d);
            if !dir.is_dir() {
                return Err(AppError::InvalidInput(format!("审阅目录不存在：{}", d)));
            }
            let mut files: Vec<(String, String)> = Vec::new();
            for e in std::fs::read_dir(dir).map_err(|e| AppError::Db(e.to_string()))? {
                let e = e.map_err(|e| AppError::Db(e.to_string()))?;
                let p = e.path();
                if !p.is_file() { continue; }
                if review_file_type(&p).is_none() || !patterns_match(&p, patterns) { continue; }
                // newer_than_run：只取本次 run 开始后写入的文件，避免误看上次遗留产物。
                if let Some(since) = min_mtime {
                    let ok = std::fs::metadata(&p).ok()
                        .and_then(|m| m.modified().ok())
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .is_some_and(|d| d.as_secs() as i64 >= since);
                    if !ok { continue; }
                }
                let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("").to_string();
                files.push((name, p.to_string_lossy().into_owned()));
            }
            files.sort_by(|a, b| a.0.cmp(&b.0));
            if out.len() + files.len() > max_items {
                return Err(AppError::InvalidInput(format!("review_items 超过上限 {} 项", max_items)));
            }
            for (name, full) in files {
                out.push(json!({ "path": full, "title": name }));
            }
        } else {
            return Err(AppError::InvalidInput("review_items 条目须含 path 或 dir".into()));
        }
    }
    Ok(out)
}

/// 把单个审阅文件映射成产物契约：直接引用原路径（source_path），不复制、不 base64 往返；
/// 仅 .eml 需解析成 Markdown 报告才读文件内容。缺失项生成「无此文件」文本产物。
fn review_item_raw(path: &str, title: &str, missing: bool) -> AppResult<Value> {
    let p = Path::new(path);
    if missing || !p.is_file() {
        let md = format!("# 无此文件\n\n{}\n\n路径：`{}`\n", title, path);
        return Ok(json!({ "summary": format!("无此文件：{}", title), "artifacts": [
            { "kind": "report", "mime": "text/markdown", "title": title, "text": md }
        ] }));
    }
    let (kind, mime, is_eml) = review_file_type(p)
        .ok_or_else(|| AppError::InvalidInput(format!("不支持的审阅文件类型：{}", path)))?;
    if is_eml {
        let bytes = std::fs::read(p).map_err(|e| AppError::Db(format!("读取审阅文件失败：{}", e)))?;
        let raw = String::from_utf8_lossy(&bytes);
        let (head, body) = raw.split_once("\r\n\r\n").or_else(|| raw.split_once("\n\n"))
            .unwrap_or((&raw, ""));
        let get_header = |key: &str| -> String {
            head.lines()
                .find(|l| l.to_ascii_lowercase().starts_with(&format!("{}:", key.to_ascii_lowercase())))
                .and_then(|l| l.split_once(':').map(|(_, v)| v.trim().to_string()))
                .unwrap_or_default()
        };
        let subject = get_header("subject");
        let from = get_header("from");
        let date = get_header("date");
        let md = format!("# {}\n\nFrom: {}\nDate: {}\n\n{}",
            if subject.is_empty() { title } else { &subject }, from, date, body.trim());
        return Ok(json!({ "summary": format!("待审阅：{}", title), "artifacts": [
            { "kind": kind, "mime": mime, "title": title, "text": md }
        ] }));
    }
    std::fs::metadata(p).map_err(|e| AppError::Db(format!("读取审阅文件失败：{}", e)))?;
    Ok(json!({ "summary": format!("待审阅：{}", title), "artifacts": [
        { "kind": kind, "mime": mime, "title": title, "source_path": path }
    ] }))
}

/// 选边：优先 when 求值为真的分支，其次默认（无 when）分支。
fn choose_next(
    def: &SopDefinition,
    from: &str,
    outputs: &HashMap<String, Value>,
) -> AppResult<Option<String>> {
    let edges = def.outgoing(from);
    for e in &edges {
        // review_loop 的 terminated 分支只由人工终止触发，不当普通条件求值。
        if let Some(w) = &e.when {
            if w == "terminated" {
                continue;
            }
            if eval_condition(w, outputs)? {
                return Ok(Some(e.to.clone()));
            }
        }
    }
    for e in &edges {
        if e.when.is_none() {
            return Ok(Some(e.to.clone()));
        }
    }
    Ok(None)
}

/// v0.5：human-owned 的 agent_step/mcp_tool 在执行前先过一次 owner 确认门。
/// 返回 Some(status) 表示本步应暂停（wait_human）或终止（failed），None 表示可继续。
/// 资金/不可逆工具由调用方排除（它们走既有 high_risk/irreversible 门，永不放权）。
fn owner_review_gate(
    conn: &Connection,
    run_id: &str,
    step_id: &str,
    current: &str,
    outputs: &HashMap<String, Value>,
    skipped: &HashSet<String>,
) -> AppResult<Option<String>> {
    let owner: String = conn
        .query_row("SELECT owner FROM steps WHERE id=?1", params![step_id], |r| r.get(0))
        .unwrap_or_else(|_| "agent".into());
    if owner != "human" {
        return Ok(None);
    }
    match store::gate_state_for_step(conn, run_id, step_id, 0)? {
        GateState::None => {
            store::insert_gate(
                conn,
                run_id,
                step_id,
                "owner_review",
                "该步骤当前由人工负责，请确认是否采纳 Agent 的产出",
                None,
            )?;
            store::update_step(conn, step_id, "wait_human", None, None)?;
            store::update_run_status(conn, run_id, "wait_human", None, None)?;
            store::update_run_cursor(
                conn,
                run_id,
                Some(current),
                &serde_json::to_string(outputs).unwrap_or_else(|_| "{}".into()),
                &serde_json::to_string(skipped).unwrap_or_else(|_| "[]".into()),
            )?;
            Ok(Some("wait_human".into()))
        }
        GateState::Pending => Ok(Some("wait_human".into())),
        GateState::Rejected => {
            store::update_step(conn, step_id, "failed", None, None)?;
            store::update_run_status(conn, run_id, "failed", Some("fail"), Some("人工驳回该步骤产出"))?;
            Ok(Some("failed".into()))
        }
        GateState::Approved => Ok(None),
    }
}

/// 启动一条 run：固定定义快照 + 建 step 行 + 进入 running 并推进。
/// 只创建 run（落库 + 建 step 行 + status=running），**不推进**。
/// 命令层用它先返回 runId，再由 runner::spawn_run 在后台线程里 advance。
pub fn create_run(
    conn: &Connection,
    sop_id: &str,
    mode: &str,
    trigger_by: &str,
    input: &Value,
) -> AppResult<String> {
    let sop = store::get_sop(conn, sop_id)?;
    if !sop.enabled {
        return Err(AppError::InvalidInput(format!("SOP {} 已停用", sop_id)));
    }
    let def: SopDefinition = serde_json::from_str(&sop.definition)
        .map_err(|e| AppError::InvalidInput(format!("SOP 定义非法：{}", e)))?;
    let known = store::known_tools(conn)?;
    def.validate(&known)?;

    let run_id = store::insert_run(conn, sop_id, sop.version, mode, trigger_by, &sop.definition)?;

    // 为每个节点建一条 step 行（含 start/end，便于看板展示完整路径）。
    // seq 按执行顺序（edges BFS 拓扑序）而非 nodes 数组序——甘特图按 seq 排，
    // 才与画布连线顺序一致（拖动节点只改 position 不改数组序，旧版会对不上）。
    // owner 由节点类型 + config.owner 决定（v0.5）：human_gate/acceptance 恒 human，
    // agent_step/mcp_tool 可被标为 human（待人确认产出），是经验放权的升级对象。
    let order = def.execution_order();
    for (i, node_id) in order.iter().enumerate() {
        let n = match def.node(node_id) {
            Some(n) => n,
            None => continue,
        };
        let owner = effective_owner(n);
        let tool_ref = if n.node_type == NodeType::McpTool {
            n.config.get("tool").and_then(|v| v.as_str()).map(|s| s.to_string())
        } else {
            None
        };
        store::insert_step(
            conn,
            &new_id("step"),
            &run_id,
            i as i32,
            node_type_str(n.node_type),
            owner,
            Some(&n.id),
            tool_ref.as_deref(),
        )?;
    }

    // 初始 outputs 放入 input（键 "input"），供条件表达式引用。
    let mut outputs = HashMap::new();
    outputs.insert("input".to_string(), input.clone());
    let outputs_json = serde_json::to_string(&outputs).unwrap_or_else(|_| "{}".into());
    store::update_run_cursor(conn, &run_id, None, &outputs_json, "[]")?;
    store::update_run_status(conn, &run_id, "running", None, None)?;

    Ok(run_id)
}

/// 同步创建并推进（保留给单测与需要阻塞结果的调用方）。
/// 命令层的用户触发入口改用 create_run + runner::spawn_run 实现异步可观察推进。
pub fn start_run(
    conn: &Connection,
    sop_id: &str,
    mode: &str,
    trigger_by: &str,
    input: &Value,
    tools: &dyn ToolRunner,
    llm: &dyn LlmProvider,
) -> AppResult<String> {
    let run_id = create_run(conn, sop_id, mode, trigger_by, input)?;
    advance(conn, &run_id, tools, llm)?;
    Ok(run_id)
}

/// 推进一条 run 直到：完成 / 失败 / 等人工。返回最终状态字符串。
pub fn advance(conn: &Connection, run_id: &str, tools: &dyn ToolRunner, llm: &dyn LlmProvider) -> AppResult<String> {
    let run = store::get_run(conn, run_id)?;

    // 不变量 1：wait_human 的 run 不得推进，除非对应 gate 已裁决。
    if run.status == "wait_human" {
        let has_pending = store::list_gates(conn, true)?
            .iter()
            .any(|g| g.run_id == run_id);
        if has_pending {
            return Ok("wait_human".into());
        }
        store::update_run_status(
            conn,
            run_id,
            "failed",
            Some("fail"),
            Some("状态机违例：wait_human 无待裁决人工门"),
        )?;
        return Ok("failed".into());
    }
    if matches!(run.status.as_str(), "done" | "failed" | "cancelled") {
        return Ok(run.status.clone());
    }
    if run.status != "running" {
        return Err(AppError::InvalidInput(format!("run 状态非法：{}", run.status)));
    }

    let def: SopDefinition = serde_json::from_str(
        run.definition_snapshot
            .as_deref()
            .ok_or_else(|| AppError::InvalidInput("run 缺定义快照".into()))?,
    )
    .map_err(|e| AppError::InvalidInput(format!("定义快照非法：{}", e)))?;

    let mut outputs: HashMap<String, Value> =
        serde_json::from_str(&run.outputs_json).unwrap_or_default();
    let mut skipped: HashSet<String> =
        serde_json::from_str(&run.branch_skipped).unwrap_or_default();

    let start_id = def
        .nodes
        .iter()
        .find(|n| n.node_type == NodeType::Start)
        .map(|n| n.id.clone())
        .ok_or_else(|| AppError::InvalidInput("AST 缺 start 节点".into()))?;
    let mut current = match run.current_node.as_deref() {
        Some(n) => n.to_string(),
        None => start_id.clone(),
    };

    const MAX_STEPS: usize = 200;
    for _ in 0..MAX_STEPS {
        let node = def
            .node(&current)
            .ok_or_else(|| AppError::InvalidInput(format!("节点不存在：{}", current)))?;

        match node.node_type {
            NodeType::Start => {
                let step_id = store::step_id_for_node(conn, run_id, &current)?;
                if let Some(id) = step_id {
                    store::update_step(conn, &id, "done", None, None)?;
                }
                current = choose_next(&def, &current, &outputs)?
                    .ok_or_else(|| AppError::InvalidInput("start 无后继".into()))?;
            }
            NodeType::End => {
                let step_id = store::step_id_for_node(conn, run_id, &current)?;
                if let Some(id) = step_id {
                    store::update_step(conn, &id, "done", None, None)?;
                }
                let acc = store::list_acceptance(conn, run_id)?;
                let all_pass = !acc.is_empty() && acc.iter().all(|a| a.passed);
                store::update_run_cursor(conn, run_id, None, &serde_json::to_string(&outputs).unwrap_or_default(), "[]")?;
                if all_pass {
                    store::update_run_status(conn, run_id, "done", Some("pass"), None)?;
                    return Ok("done".into());
                }
                store::update_run_status(conn, run_id, "done", Some("partial"), None)?;
                return Ok("done".into());
            }
            NodeType::McpTool => {
                let tool = node
                    .config
                    .get("tool")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| AppError::InvalidInput("mcp_tool 缺 tool".into()))?;
                let step_id = store::step_id_for_node(conn, run_id, &current)?
                    .ok_or_else(|| AppError::InvalidInput("缺 tool step 行".into()))?;

                let args = node.config.get("args").cloned().unwrap_or_else(|| json!({}));
                // v0.3：统一走 gateway 授权（Allow/Deny/NeedGate）；不变量 2/3 在此集中判定。
                let spec = store::tool_spec(conn, tool)?;
                // v0.5：human-owned 且非资金/不可逆工具 → 执行前先过 owner 确认门。
                if !(spec.irreversible || spec.risk == "high" || spec.requires_approval) {
                    if let Some(status) =
                        owner_review_gate(conn, run_id, &step_id, &current, &outputs, &skipped)?
                    {
                        return Ok(status);
                    }
                }
                let mode = Mode::parse(&run.mode)?;
                // 用户权限接入（2026-11-24）：run 按当前登录用户角色判定可见数据面/人工门；
                // 未登录回退 agent，保持既有行为不变。
                let actor = match crate::domain::user::current_user() {
                    Some(u) => Actor::human(&u.id, &u.role),
                    None => Actor::agent(),
                };
                let ctx = store::call_ctx(conn, run_id, actor, mode, tool)?;
                let decision = gateway::authorize(&spec, &ctx);
                match decision {
                    Decision::Deny => {
                        // 该阶段没开的工具跳过而非整轮失败：写清原因到步骤输出，继续下一节点。
                        let reason = format!(
                            "阶段 {} 跳过工具 {}：{}",
                            mode.as_str(),
                            tool,
                            gateway::deny_reason(&spec, &ctx)
                        );
                        let note = serde_json::json!({ "skipped": true, "reason": reason }).to_string();
                        store::update_step(conn, &step_id, "skipped", None, Some(&note))?;
                        skipped.insert(current.clone());
                        outputs.insert(
                            current.clone(),
                            serde_json::json!({ "skipped": true, "reason": reason }),
                        );
                        store::update_run_cursor(
                            conn,
                            run_id,
                            Some(&current),
                            &serde_json::to_string(&outputs).unwrap_or_default(),
                            &serde_json::to_string(&skipped).unwrap_or_else(|_| "[]".into()),
                        )?;
                        current = choose_next(&def, &current, &outputs)?
                            .ok_or_else(|| AppError::InvalidInput("mcp_tool 跳过后无后继".into()))?;
                        continue;
                    }
                    Decision::NeedGate | Decision::Allow => {}
                }
                // irreversible/high/requiresApproval → NeedGate，且必须先有人工批准（不变量 2/3）。
                if decision == Decision::NeedGate
                    && store::gate_state_for_step(conn, run_id, &step_id, 0)? != GateState::Approved
                {
                    if store::gate_state_for_step(conn, run_id, &step_id, 0)? == GateState::None {
                        let reason = if spec.irreversible { "irreversible" } else { "high_risk" };
                        let mut prompt = format!("工具 {} 需人工批准后才能调用", tool);
                        // shell-exec 只弹这一道批准门，把命令/工作目录/超时/上限并入提示。
                        if tool == crate::domain::shell_exec::EXEC_TOOL_ID {
                            if let Ok(detail) = crate::domain::shell_exec::confirm_prompt(&args) {
                                prompt = format!("{}\n\n{}", prompt, detail);
                            }
                        }
                        store::insert_gate(
                            conn,
                            run_id,
                            &step_id,
                            reason,
                            &prompt,
                            None,
                        )?;
                        store::update_step(conn, &step_id, "wait_human", None, None)?;
                        store::update_run_status(conn, run_id, "wait_human", None, None)?;
                        store::update_run_cursor(
                            conn,
                            run_id,
                            Some(&current),
                            &serde_json::to_string(&outputs).unwrap_or_default(),
                            &serde_json::to_string(&skipped).unwrap_or_else(|_| "[]".into()),
                        )?;
                        return Ok("wait_human".into());
                    }
                    return Ok("wait_human".into());
                }

                // shell-exec 若已有 high_risk 门并在其提示中展示了命令，此处不再重复插门。
                if tool == crate::domain::shell_exec::EXEC_TOOL_ID {
                    if let Some(status) = crate::domain::shell_exec::confirm_gate(conn, run_id, &step_id, &args)? {
                        return Ok(status);
                    }
                }
                store::update_step(conn, &step_id, "running", None, None)?;
                let scope = store::tool_config(conn, tool)?;
                let raw = tools.run(tool, &args, &scope)?;
                // 内置 browser 等工具遇到登录/验证码时返回 requires_human → 插人工门转人工，不绕过。
                if raw_requires_human(&raw) {
                    let note = raw["content"][0]["text"].as_str().unwrap_or("工具要求人工介入");
                    store::insert_gate(
                        conn, run_id, &step_id, "requires_human", note, None,
                    )?;
                    store::update_step(conn, &step_id, "wait_human", None, None)?;
                    store::update_run_status(conn, run_id, "wait_human", None, Some(note))?;
                    store::update_run_cursor(
                        conn, run_id, Some(&current),
                        &serde_json::to_string(&outputs).unwrap_or_default(),
                        &serde_json::to_string(&skipped).unwrap_or_else(|_| "[]".into()),
                    )?;
                    return Ok("wait_human".into());
                }
                let mut safe = redact_value(&raw);
                // 工具产物落盘：原始大负载（base64 图片/报表）不进 output_json，也不经过 redact_value 误伤。
                if let Ok(Some(compact)) = artifacts::extract_and_save(conn, run_id, &step_id, &raw, false) {
                    if let Some(obj) = safe.as_object_mut() {
                        obj.remove("artifacts");
                        if let Some(body) = obj.get_mut("body").and_then(|b| b.as_object_mut()) {
                            body.remove("artifacts");
                        }
                        if let Some(c) = compact.as_object() {
                            for (k, v) in c { obj.insert(k.clone(), v.clone()); }
                        }
                    }
                }
                node_review_items(&node, &args, &mut safe)?;
                let out_str = serde_json::to_string(&safe).unwrap_or_else(|_| "{}".into());
                let in_str = serde_json::to_string(&redact_value(&args)).unwrap_or_else(|_| "{}".into());
                store::insert_log(
                    conn,
                    &step_id,
                    "agent",
                    Some(tool),
                    Some(&in_str),
                    Some(&out_str),
                    Some("ok"),
                )?;
                store::update_step(conn, &step_id, "done", Some(&in_str), Some(&out_str))?;
                outputs.insert(current.clone(), safe);
                current = choose_next(&def, &current, &outputs)?
                    .ok_or_else(|| AppError::InvalidInput("mcp_tool 无后继".into()))?;
            }
            NodeType::AgentStep => {
                let step_id = store::step_id_for_node(conn, run_id, &current)?;
                // v0.5：human-owned 的 agent_step 先过 owner 确认门（LLM 步不涉及资金/不可逆）。
                if let Some(ref id) = step_id {
                    if let Some(status) =
                        owner_review_gate(conn, run_id, id, &current, &outputs, &skipped)?
                    {
                        return Ok(status);
                    }
                }
                let goal = node
                    .config
                    .get("goal")
                    .and_then(|v| v.as_str())
                    .unwrap_or("汇总上游结果并给出处置建议");
                // 把上游工具输出作为上下文喂给 LLM（只传本地事实，不跨店比绝对值）。
                let prompt = format!(
                    "你是电商运营助手。任务：{}\n已知的上游步骤输出（JSON）：{}\n\
                     约束：不编造金额、不下合规判定、不替人做资金/不可逆决定；\
                     有异常建议转人工。用简短 JSON 给出结论。",
                    goal,
                    serde_json::to_string(&outputs).unwrap_or_else(|_| "{}".into())
                );
                let generated = llm.generate(&prompt)?;
                let mut safe = redact_value(&serde_json::from_str::<Value>(&generated)
                    .unwrap_or_else(|_| json!({"text": generated})));
                // 标注实际 provider/mock 到产物本身——持久化的 step 输出与日志也要能追溯来源。
                if let Some(obj) = safe.as_object_mut() {
                    obj.insert("provider".into(), json!(llm.name()));
                    obj.insert("mock".into(), json!(llm.is_mock()));
                }

                // 熔断（§5.2 转人工判定③）：置信度低 / 原地打转 → 停人工门，不把无进展产物写入 outputs。
                let threshold = node
                    .config
                    .get("confidence_threshold")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(DEFAULT_CONFIDENCE_THRESHOLD);
                if let Some(reason) = circuit_breaker::check_agent_output(&safe, &outputs, threshold) {
                    let (gate_reason, prompt, payload, log_detail) = match &reason {
                        circuit_breaker::BreakReason::LowConfidence { score, threshold } => (
                            "low_confidence",
                            format!("Agent 置信度 {:.2} 低于阈值 {:.2}，请人工核实后放行或驳回", score, threshold),
                            json!({"score": score, "threshold": threshold}).to_string(),
                            "熔断：低置信度",
                        ),
                        circuit_breaker::BreakReason::Loop { same_as } => (
                            "loop",
                            format!("Agent 产出与步骤 {} 完全相同，疑似原地打转，请人工介入", same_as),
                            json!({"same_as": same_as}).to_string(),
                            "熔断：原地打转",
                        ),
                    };
                    if let Some(ref id) = step_id {
                        store::update_step(conn, id, "wait_human", None, None)?;
                        store::insert_gate(conn, run_id, id, gate_reason, &prompt, Some(&payload))?;
                        // verdict 受 CHECK 限制（ok/fail/needs_human）；原因写 output_redact。
                        store::insert_log(conn, id, "agent", Some(llm.name()), None, Some(log_detail), Some("needs_human"))?;
                    }
                    store::update_run_status(conn, run_id, "wait_human", None, Some(log_detail))?;
                    store::update_run_cursor(
                        conn,
                        run_id,
                        Some(&current),
                        &serde_json::to_string(&outputs).unwrap_or_else(|_| "{}".into()),
                        &serde_json::to_string(&skipped).unwrap_or_else(|_| "[]".into()),
                    )?;
                    return Ok("wait_human".into());
                }

                let out_str = serde_json::to_string(&safe).unwrap_or_else(|_| "{}".into());
                if let Some(ref id) = step_id {
                    store::update_step(conn, id, "done", None, Some(&out_str))?;
                    store::insert_log(
                        conn, id, "agent", Some(llm.name()), None, Some(&out_str), Some("ok"),
                    )?;
                }
                outputs.insert(current.clone(), safe);
                current = choose_next(&def, &current, &outputs)?
                    .ok_or_else(|| AppError::InvalidInput("agent_step 无后继".into()))?;
            }
            NodeType::Condition => {
                let to = choose_next(&def, &current, &outputs)?
                    .ok_or_else(|| AppError::InvalidInput("condition 无匹配分支".into()))?;
                // 被跳过分支的 step 标记为 skipped。
                for e in def.outgoing(&current) {
                    if e.to != to {
                        if let Some(id) = store::step_id_for_node(conn, run_id, &e.to)? {
                            store::update_step(conn, &id, "skipped", None, None)?;
                        }
                        skipped.insert(e.to.clone());
                    }
                }
                let step_id = store::step_id_for_node(conn, run_id, &current)?;
                if let Some(id) = step_id {
                    store::update_step(conn, &id, "done", None, None)?;
                }
                current = to;
            }
            NodeType::HumanGate => {
                let step_id = store::step_id_for_node(conn, run_id, &current)?
                    .ok_or_else(|| AppError::InvalidInput("缺 gate step 行".into()))?;
                match store::gate_state_for_step(conn, run_id, &step_id, 0)? {
                    GateState::None => {
                        let reason = node.config.get("reason").and_then(|v| v.as_str()).unwrap_or("human_gate");
                        let prompt = node.config.get("prompt").and_then(|v| v.as_str()).unwrap_or("请确认是否继续");
                        store::insert_gate(conn, run_id, &step_id, reason, prompt, None)?;
                        store::update_step(conn, &step_id, "wait_human", None, None)?;
                        store::update_run_status(conn, run_id, "wait_human", None, None)?;
                        store::update_run_cursor(
                            conn,
                            run_id,
                            Some(&current),
                            &serde_json::to_string(&outputs).unwrap_or_default(),
                            &serde_json::to_string(&skipped).unwrap_or_else(|_| "[]".into()),
                        )?;
                        return Ok("wait_human".into());
                    }
                    GateState::Pending => {
                        return Ok("wait_human".into());
                    }
                    GateState::Approved => {
                        store::update_step(conn, &step_id, "done", None, None)?;
                        current = choose_next(&def, &current, &outputs)?
                            .ok_or_else(|| AppError::InvalidInput("gate 无后继".into()))?;
                    }
                    GateState::Rejected => {
                        store::update_step(conn, &step_id, "failed", None, None)?;
                        store::update_run_status(conn, run_id, "failed", Some("fail"), Some("人工驳回"))?;
                        return Ok("failed".into());
                    }
                }
            }
            NodeType::ReviewLoop => {
                let step_id = store::step_id_for_node(conn, run_id, &current)?
                    .ok_or_else(|| AppError::InvalidInput("缺 review_loop step 行".into()))?;
                // 未显式配置 source 时取入边上游节点；缺省才退回 "input"（避免误读空输入报假错）。
                let source = node.config.get("source").and_then(|v| v.as_str())
                    .map(str::trim).filter(|s| !s.is_empty()).map(String::from)
                    .unwrap_or_else(|| def.edges.iter().find(|e| e.to == current)
                        .map(|e| e.from.clone()).unwrap_or_else(|| "input".into()));
                let items_path = node.config.get("items_path").and_then(|v| v.as_str()).unwrap_or("review_items");
                let default_prompt = node.config.get("prompt").and_then(|v| v.as_str()).unwrap_or("请审阅当前项");
                let reason = node.config.get("reason").and_then(|v| v.as_str()).unwrap_or("review_item");
                let max_items = node.config.get("max_items").and_then(|v| v.as_i64()).unwrap_or(500).max(1) as usize;

                // 首次进入：从上游输出展开 review_items 并持久化审阅状态。
                let mut state = match store::get_review_state(conn, run_id, &current)? {
                    Some(s) => s,
                    None => {
                        // 节点直接配了本机目录/文件（最简用法），否则从上游 outputs[source] 取 review_items。
                        let list = if let Some(dir) = node.config.get("dir").and_then(|v| v.as_str())
                            .map(str::trim).filter(|s| !s.is_empty())
                        {
                            json!([{"dir": dir}])
                        } else if let Some(path) = node.config.get("path").and_then(|v| v.as_str())
                            .map(str::trim).filter(|s| !s.is_empty())
                        {
                            json!([{"path": path}])
                        } else {
                            let src = outputs.get(&source).ok_or_else(|| {
                                AppError::InvalidInput(format!("review_loop 缺本机目录 dir 或上游输出 {}", source))
                            })?;
                            let pointer = format!("/{}", items_path.replace('.', "/"));
                            src.pointer(&pointer).or_else(|| src.get(items_path))
                                .ok_or_else(|| AppError::InvalidInput(format!("上游 {} 缺 {}", source, items_path)))?
                                .clone()
                        };
                        let patterns: Vec<String> = match node.config.get("patterns") {
                            Some(Value::Array(a)) => a.iter().filter_map(|x| x.as_str())
                                .map(|s| s.trim().trim_start_matches('.').to_ascii_lowercase())
                                .filter(|s| !s.is_empty()).collect(),
                            Some(Value::String(s)) => s.split(|c: char| c == ',' || c == ' ' || c == ';')
                                .map(|x| x.trim().trim_start_matches('.').to_ascii_lowercase())
                                .filter(|x| !x.is_empty()).collect(),
                            _ => Vec::new(),
                        };
                        let min_mtime = node.config.get("newer_than_run").and_then(|v| v.as_bool())
                            .unwrap_or(false).then_some(run.started_at).flatten();
                        let items = expand_review_items(&list, max_items, &patterns, min_mtime)?;
                        if items.is_empty() {
                            return Err(AppError::InvalidInput("review_items 展开为空".into()));
                        }
                        let st = store::ReviewState {
                            total: items.len(), items, idx: 0, status: "reviewing".into(),
                        };
                        store::upsert_review_state(conn, run_id, &current, &st)?;
                        st
                    }
                };

                let iter = state.idx as i64;
                match store::gate_state_for_step(conn, run_id, &step_id, iter)? {
                    GateState::None | GateState::Pending => {
                        if store::gate_state_for_step(conn, run_id, &step_id, iter)? == GateState::None {
                            let item = &state.items[state.idx];
                            let path = item.get("path").and_then(|v| v.as_str()).unwrap_or("");
                            let title = item.get("title").and_then(|v| v.as_str()).unwrap_or(path);
                            let missing = item.get("missing").and_then(|v| v.as_bool()).unwrap_or(false);
                            let raw = review_item_raw(path, title, missing)?;
                            // 产物落盘并发 artifact:ready；DB 只留精简引用，不进 output_json。
                            let _ = artifacts::extract_and_save(conn, run_id, &step_id, &raw, true);
                            let prompt = format!("{} · 第 {}/{} 项 · {}", default_prompt, state.idx + 1, state.total, title);
                            store::insert_gate_iter(conn, run_id, &step_id, reason, &prompt, None, iter)?;
                            store::update_step(conn, &step_id, "wait_human", None, None)?;
                            store::update_run_status(conn, run_id, "wait_human", None, None)?;
                        }
                        store::update_run_cursor(
                            conn, run_id, Some(&current),
                            &serde_json::to_string(&outputs).unwrap_or_default(),
                            &serde_json::to_string(&skipped).unwrap_or_else(|_| "[]".into()),
                        )?;
                        return Ok("wait_human".into());
                    }
                    GateState::Rejected => {
                        state.status = "terminated".into();
                        store::upsert_review_state(conn, run_id, &current, &state)?;
                        let summary = json!({
                            "index": state.idx + 1, "total": state.total,
                            "status": "terminated", "terminated": true
                        }).to_string();
                        store::update_step(conn, &step_id, "done", None, Some(&summary))?;
                        outputs.insert(current.clone(), serde_json::from_str(&summary).unwrap_or(json!({})));
                        // 优雅收尾：优先走 when="terminated" 分支。
                        let term_to = def.outgoing(&current).iter()
                            .find(|e| e.when.as_deref() == Some("terminated"))
                            .map(|e| e.to.clone());
                        if let Some(to) = term_to {
                            for e in def.outgoing(&current) {
                                if e.to != to {
                                    if let Some(id) = store::step_id_for_node(conn, run_id, &e.to)? {
                                        store::update_step(conn, &id, "skipped", None, None)?;
                                    }
                                    skipped.insert(e.to.clone());
                                }
                            }
                            store::update_run_cursor(
                                conn, run_id, Some(&current),
                                &serde_json::to_string(&outputs).unwrap_or_default(),
                                &serde_json::to_string(&skipped).unwrap_or_else(|_| "[]".into()),
                            )?;
                            current = to;
                            continue;
                        }
                        store::update_run_cursor(
                            conn, run_id, None,
                            &serde_json::to_string(&outputs).unwrap_or_default(), "[]",
                        )?;
                        store::update_run_status(
                            conn, run_id, "done", Some("partial"),
                            Some(&format!("人工终止于第 {}/{} 项", state.idx + 1, state.total)),
                        )?;
                        return Ok("done".into());
                    }
                    GateState::Approved => {
                        state.idx += 1;
                        if state.idx < state.total {
                            state.status = "reviewing".into();
                            store::upsert_review_state(conn, run_id, &current, &state)?;
                            let summary = json!({
                                "index": state.idx, "total": state.total, "status": "reviewing"
                            }).to_string();
                            store::update_step(conn, &step_id, "running", None, Some(&summary))?;
                            continue; // 下一轮进入本节点，落盘下一项并插新门
                        }
                        state.status = "done".into();
                        store::upsert_review_state(conn, run_id, &current, &state)?;
                        let summary = json!({
                            "index": state.total, "total": state.total,
                            "status": "done", "terminated": false
                        }).to_string();
                        store::update_step(conn, &step_id, "done", None, Some(&summary))?;
                        outputs.insert(current.clone(), serde_json::from_str(&summary).unwrap_or(json!({})));
                        current = choose_next(&def, &current, &outputs)?
                            .ok_or_else(|| AppError::InvalidInput("review_loop 完成后无出边".into()))?;
                    }
                }
            }
            NodeType::Acceptance => {
                let criteria = node
                    .config
                    .get("criteria")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                // 先收齐本轮评审结论，再判是否打回（避免部分写入后又回滚）。
                let mut verdicts: Vec<(String, reviewer::ReviewVerdict)> = Vec::new();
                for c in &criteria {
                    // 评审者核对：规则能求值走 rule，模糊标准（或 mode=llm）走 LLM。
                    let verdict = reviewer::review(c, &outputs, llm)?;
                    let expr = c.as_str().map(|s| s.to_string())
                        .or_else(|| c.get("criterion").and_then(|v| v.as_str()).map(|s| s.to_string()))
                        .unwrap_or_else(|| c.to_string());
                    verdicts.push((expr, verdict));
                }
                let any_fail = verdicts.iter().any(|(_, v)| !v.passed);
                if any_fail {
                    // 评审不过 = 打回。资金/不可逆动作在任何情况下都不因打回自动放行，
                    // 仍由各自的人工门管辖（本分支只改 run 状态与验收留痕，不碰工具授权）。
                    let n = store::bump_reject_count(conn, run_id)?;
                    for (expr, v) in &verdicts {
                        let note = format!("第{}轮打回：{}", n, v.note);
                        store::insert_acceptance(
                            conn, run_id, expr, v.passed, v.checked_by, Some(&note),
                        )?;
                    }
                    if let Some(id) = store::step_id_for_node(conn, run_id, &current)? {
                        store::update_step(conn, &id, "failed", None, None)?;
                    }
                    // status 沿用既有 CHECK 允许的 rejected；轮次靠 reject_count 区分，
                    // 仲裁理由写 note（note 无 CHECK），不引入新的 status/verdict 取值。
                    if n >= 2 {
                        store::update_run_status(
                            conn, run_id, "rejected", None,
                            Some("验收连续打回两轮，待人工仲裁"),
                        )?;
                        return Ok("rejected".into());
                    }
                    store::update_run_status(
                        conn, run_id, "rejected", None,
                        Some("验收第 1 轮打回，可重试"),
                    )?;
                    return Ok("rejected".into());
                }
                // 全部通过：写入验收留痕并前进（不变量 4 仍需 End 复核）。
                for (expr, v) in &verdicts {
                    store::insert_acceptance(
                        conn, run_id, &expr, v.passed, v.checked_by, Some(&v.note),
                    )?;
                }
                let step_id = store::step_id_for_node(conn, run_id, &current)?;
                if let Some(id) = step_id {
                    store::update_step(conn, &id, "done", None, None)?;
                }
                current = choose_next(&def, &current, &outputs)?
                    .ok_or_else(|| AppError::InvalidInput("acceptance 无后继".into()))?;
            }
        }

        // 持久化游标，便于崩溃后从当前节点恢复。
        store::update_run_cursor(
            conn,
            run_id,
            Some(&current),
            &serde_json::to_string(&outputs).unwrap_or_default(),
            &serde_json::to_string(&skipped).unwrap_or_else(|_| "[]".into()),
        )?;
    }

    store::update_run_status(conn, run_id, "failed", Some("fail"), Some("超出最大步数"))?;
    Ok("failed".into())
}

/// 人工裁决后恢复 run：把状态从 wait_human 改回 running，再推进。
pub fn resume_after_gate(
    conn: &Connection,
    run_id: &str,
    tools: &dyn ToolRunner,
    llm: &dyn LlmProvider,
) -> AppResult<String> {
    let run = store::get_run(conn, run_id)?;
    if run.status != "wait_human" {
        return Ok(run.status);
    }
    store::update_run_status(conn, run_id, "running", None, None)?;
    match advance(conn, run_id, tools, llm) {
        Ok(s) => Ok(s),
        Err(e) => {
            // 推进失败不能只打印到后台日志：写进 run.note，并留一个可裁决的 error 门，
            // 让用户在界面上看到原因、能再批准或直接跳过，避免 run 卡在 running 死循环。
            // 审阅相关失败（缺审阅文件 / review_loop 展开失败）用 review_error 门，
            // 前端据此把报错直接显示在固定审阅窗口内，而不是普通的人工批准弹窗。
            let msg = format!("推进失败：{}", e);
            store::append_run_note(conn, run_id, &msg)?;
            let is_review_error = msg.contains(REVIEW_MISSING_MARK)
                || run.current_node.as_deref().is_some_and(|nid| {
                    run.definition_snapshot.as_deref()
                        .and_then(|s| serde_json::from_str::<crate::domain::sop::SopDefinition>(s).ok())
                        .and_then(|def| def.node(nid).map(|n| n.node_type == NodeType::ReviewLoop))
                        .unwrap_or(false)
                });
            let reason = if is_review_error { "review_error" } else { "error" };
            let has_pending = store::list_gates(conn, true)?
                .iter().any(|g| g.run_id == run_id);
            if !has_pending {
                let sid = run.current_node.as_deref()
                    .and_then(|n| store::step_id_for_node(conn, run_id, n).ok().flatten());
                if let Some(sid) = sid {
                    store::update_step(conn, &sid, "wait_human", None, None)?;
                    let payload = serde_json::json!({ "error": e.to_string() }).to_string();
                    store::insert_gate(conn, run_id, &sid, reason, &msg, Some(&payload))?;
                }
            }
            store::update_run_status(conn, run_id, "wait_human", None, Some(&msg))?;
            Ok("wait_human".into())
        }
    }
}

/// 打回第 1 轮后的重试：清空本轮验收留痕、游标回退到起点重跑一遍（不重置 reject_count，
/// 再不过即第 2 轮打回→转 review）。资金/不可逆动作仍走各自人工门，不因重试自动放行。
pub fn retry_rejected(
    conn: &Connection,
    run_id: &str,
    tools: &dyn ToolRunner,
    llm: &dyn LlmProvider,
) -> AppResult<String> {
    let run = store::get_run(conn, run_id)?;
    if run.status != "rejected" || run.reject_count >= 2 {
        return Ok(run.status);
    }
    store::clear_acceptance(conn, run_id)?;
    store::update_run_cursor(conn, run_id, None, &run.outputs_json, "[]")?;
    store::update_run_status(conn, run_id, "running", None, Some("第 1 轮打回后重试"))?;
    advance(conn, run_id, tools, llm)
}

/// 人工仲裁（打回两轮后）：resume = 清零打回计数与验收留痕后重跑（给一次带修正的机会）；
/// fail = 直接判失败。仅 rejected 且 reject_count>=2（即打回两轮待仲裁）可调用。
pub fn arbitrate(
    conn: &Connection,
    run_id: &str,
    decision: &str,
    note: Option<&str>,
    tools: &dyn ToolRunner,
    llm: &dyn LlmProvider,
) -> AppResult<String> {
    let run = store::get_run(conn, run_id)?;
    if run.status != "rejected" || run.reject_count < 2 {
        return Err(AppError::InvalidInput("仅打回两轮待仲裁的 run 可人工仲裁".into()));
    }
    match decision {
        "resume" => {
            store::clear_acceptance(conn, run_id)?;
            store::reset_reject_count(conn, run_id)?;
            store::update_run_cursor(conn, run_id, None, &run.outputs_json, "[]")?;
            let decision_note = note.unwrap_or("人工仲裁：放行重跑");
            store::update_run_status(conn, run_id, "running", None, Some(decision_note))?;
            let final_status = advance(conn, run_id, tools, llm)?;
            // advance 内打回/完成会重写 note，再把仲裁决定追加保留，确保可审计。
            store::append_run_note(conn, run_id, decision_note)?;
            Ok(final_status)
        }
        "fail" => {
            store::update_run_status(
                conn, run_id, "failed", Some("fail"),
                Some(note.unwrap_or("人工仲裁：判失败")),
            )?;
            Ok("failed".into())
        }
        _ => Err(AppError::InvalidInput(format!("非法仲裁决定：{}", decision))),
    }
}

/// 人工干预：暂停 / 恢复 / 取消 / 接管 / 改路径（§3 v1 第 2 条、§5.2）。
///
/// 上下文保留：四种干预都不重置游标与 outputs（不从头重读）。
/// 安全底线：resume 只放行「仅含 pause 门」的 run，绝不绕过真实人工门
/// （高风险/审批/owner_review/熔断/打回等）；资金与不可逆动作仍由各自门管辖。
///
/// - pause：running/pending → 插 reason=pause 门，run→wait_human（status CHECK 无 paused，复用 wait_human）。
/// - resume：仅当所有 pending 门都是 pause → 批准它们 + 续跑；否则拒绝（防绕过真实门）。
/// - takeover：把当前节点 step 的 owner 改 human + log(actor=human) + 插 takeover 门等人操作/裁决。
/// - change_path：value=目标节点 id，须在定义快照中存在；改游标后从新节点续跑。
pub fn control(
    conn: &Connection,
    run_id: &str,
    action: &str,
    value: Option<&str>,
    note: Option<&str>,
    tools: &dyn ToolRunner,
    llm: &dyn LlmProvider,
) -> AppResult<String> {
    let run = store::get_run(conn, run_id)?;
    match action {
        "cancel" => {
            if matches!(run.status.as_str(), "done" | "failed" | "cancelled") {
                return Err(AppError::InvalidInput("终态 run 不可取消".into()));
            }
            store::update_run_status(conn, run_id, "cancelled", None, Some(note.unwrap_or("用户取消")))?;
            Ok("cancelled".into())
        }
        "pause" => {
            if !matches!(run.status.as_str(), "running" | "pending") {
                return Err(AppError::InvalidInput(format!("仅运行中 run 可暂停，当前 {}", run.status)));
            }
            let pending = store::list_gates(conn, true)?
                .into_iter().filter(|g| g.run_id == run_id).collect::<Vec<_>>();
            if !pending.is_empty() {
                // 已有真实人工门待裁决：暂停无意义，直接停在 wait_human，不新增门掩盖它。
                return Ok("wait_human".into());
            }
            if let Some(node) = run.current_node.as_deref() {
                if let Some(sid) = store::step_id_for_node(conn, run_id, node)? {
                    store::insert_gate(conn, run_id, &sid, "pause", "流程已暂停，批准后从当前步骤继续", None)?;
                    store::update_step(conn, &sid, "wait_human", None, None)?;
                    if let Some(n) = note { store::append_run_note(conn, run_id, n)?; }
                }
            }
            store::update_run_status(conn, run_id, "wait_human", None, Some("已暂停（上下文保留）"))?;
            Ok("wait_human".into())
        }
        "resume" => {
            if run.status != "wait_human" {
                return Ok(run.status); // 非等待态无需恢复
            }
            let pending = store::list_gates(conn, true)?
                .into_iter().filter(|g| g.run_id == run_id).collect::<Vec<_>>();
            if pending.is_empty() {
                return Err(AppError::InvalidInput("无待裁决门，无需恢复".into()));
            }
            // 安全底线：只要有一个非 pause 门，就不许一键恢复。
            if pending.iter().any(|g| g.reason != "pause") {
                return Err(AppError::InvalidInput("存在真实人工门待裁决，请在人工待办中处理，不可用恢复绕过".into()));
            }
            for g in &pending {
                store::decide_gate(conn, &g.id, "approve", note)?;
            }
            if let Some(n) = note { store::append_run_note(conn, run_id, n)?; }
            resume_after_gate(conn, run_id, tools, llm)
        }
        "takeover" => {
            if matches!(run.status.as_str(), "done" | "failed" | "cancelled") {
                return Err(AppError::InvalidInput("终态 run 不可接管".into()));
            }
            if let Some(node) = run.current_node.as_deref() {
                if let Some(sid) = store::step_id_for_node(conn, run_id, node)? {
                    store::set_step_owner(conn, &sid, "human")?;
                    // verdict 受 CHECK 限制（ok/fail/needs_human）；细节写 output_redact。
                    store::insert_log(conn, &sid, "human", Some("takeover"), None, Some("人工接管当前步骤"), Some("needs_human"))?;
                    store::insert_gate(conn, run_id, &sid, "takeover", "已由人工接管，请处理后再批准继续", None)?;
                }
            }
            if let Some(n) = note { store::append_run_note(conn, run_id, n)?; }
            if run.status != "wait_human" {
                store::update_run_status(conn, run_id, "wait_human", None, Some("人工接管（上下文保留）"))?;
            }
            Ok("wait_human".into())
        }
        "change_path" => {
            let target = value.ok_or_else(|| AppError::InvalidInput("改路径需提供目标节点 id".into()))?;
            let def: SopDefinition = serde_json::from_str(
                run.definition_snapshot.as_deref()
                    .ok_or_else(|| AppError::InvalidInput("run 缺定义快照".into()))?,
            )
            .map_err(|e| AppError::InvalidInput(format!("定义快照非法：{}", e)))?;
            if def.node(target).is_none() {
                return Err(AppError::InvalidInput(format!("目标节点不存在于当前 SOP：{}", target)));
            }
            // 改的是本次 run 的剩余路径（游标），不改 SOP 定义；outputs/skipped 保留。
            store::update_run_cursor(conn, run_id, Some(target), &run.outputs_json, &run.branch_skipped)?;
            let detail = note.unwrap_or("人工改路径");
            store::append_run_note(conn, run_id, &format!("{}：→ {}", detail, target))?;
            if let Some(node) = run.current_node.as_deref() {
                if let Some(sid) = store::step_id_for_node(conn, run_id, node)? {
                    let detail_str = format!("{} → {}", detail, target);
                    store::insert_log(conn, &sid, "human", Some("change_path"), None, Some(&detail_str), Some("ok"))?;
                }
            }
            if run.status != "running" {
                // 从等待态改路径后直接续跑（资金/不可逆门仍由 advance 内原逻辑管辖）。
                store::update_run_status(conn, run_id, "running", None, None)?;
            }
            advance(conn, run_id, tools, llm)
        }
        "skip_step" => {
            if matches!(run.status.as_str(), "done" | "failed" | "cancelled") {
                return Err(AppError::InvalidInput("终态 run 不可跳过".into()));
            }
            let def: SopDefinition = serde_json::from_str(
                run.definition_snapshot.as_deref()
                    .ok_or_else(|| AppError::InvalidInput("run 缺定义快照".into()))?,
            )
            .map_err(|e| AppError::InvalidInput(format!("定义快照非法：{}", e)))?;
            let current = run.current_node.as_deref()
                .ok_or_else(|| AppError::InvalidInput("run 无当前节点，无法跳过".into()))?;
            let node = def.node(current)
                .ok_or_else(|| AppError::InvalidInput(format!("节点不存在：{}", current)))?;

            // 先裁决掉该 run 的所有 pending gate，避免 advance 的 wait_human 不变量挡住。
            for g in store::list_gates(conn, true)? {
                if g.run_id == run_id {
                    store::decide_gate(conn, &g.id, "approve", Some("人工跳过"))?;
                }
            }
            if let Some(sid) = store::step_id_for_node(conn, run_id, current)? {
                store::update_step(conn, &sid, "done", None, None)?;
            }
            // 验收节点：清掉此前失败的评审留痕，写 human 通过的留痕，
            // 保证 End 以 pass 完成而不是 partial（否则旧失败记录仍会让 all_pass=false）。
            if node.node_type == NodeType::Acceptance {
                store::clear_acceptance(conn, run_id)?;
                let criteria = node.config.get("criteria")
                    .and_then(|v| v.as_array()).cloned().unwrap_or_default();
                let exprs: Vec<String> = if criteria.is_empty() {
                    vec!["验收".into()]
                } else {
                    criteria.iter().map(|c| {
                        c.as_str().map(|s| s.to_string())
                            .or_else(|| c.get("criterion").and_then(|v| v.as_str()).map(|s| s.to_string()))
                            .unwrap_or_else(|| c.to_string())
                    }).collect()
                };
                for expr in exprs {
                    store::insert_acceptance(conn, run_id, &expr, true, "human", Some("人工跳过验收"))?;
                }
            }
            let outputs: HashMap<String, Value> =
                serde_json::from_str(&run.outputs_json).unwrap_or_default();
            let next = choose_next(&def, current, &outputs)?
                .ok_or_else(|| AppError::InvalidInput("跳过当前步后无后继".into()))?;
            store::update_run_cursor(conn, run_id, Some(&next), &run.outputs_json, &run.branch_skipped)?;
            store::update_run_status(conn, run_id, "running", None, Some(note.unwrap_or("人工跳过当前步骤")))?;
            advance(conn, run_id, tools, llm)
        }
        _ => Err(AppError::InvalidInput(format!("未知控制动作：{}", action))),
    }
}

/// 安装演示 SOP + 内置工具 + 调度，供看板与端到端验收。
pub fn demo_install(conn: &Connection) -> AppResult<String> {
    // 工具表：注册只读 demo 工具。
    conn.execute(
        "INSERT OR IGNORE INTO tools(id,server,command,title,risk,scope_json,enabled) \
         VALUES('demo:check_anomalies','builtin','demo','异常巡检（演示）','low','{\"read_only\":true,\"plane\":\"public\"}',1)",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;

    // v0.3：为 demo 工具在三种模式都种授权（public/content 面），否则 gateway 判 Deny。
    for mode in [Mode::Plan, Mode::Build, Mode::Review] {
        store::upsert_tool_grant(
            conn,
            "demo:check_anomalies",
            mode,
            true,
            &["public".into(), "content".into()],
        )?;
    }

    let definition = json!({
        "version": 1,
        "nodes": [
            {"id":"n0","type":"start","config":{}},
            {"id":"n1","type":"mcp_tool","config":{"tool":"demo:check_anomalies","args":{"anomalies":3},"timeout_s":60}},
            {"id":"n2","type":"human_gate","config":{"reason":"anomaly_review","prompt":"发现 3 条演示异常，是否转人工处理？"}},
            {"id":"n3","type":"acceptance","config":{"criteria":["steps.n1.anomalies == 3"]}},
            {"id":"n4","type":"end","config":{}}
        ],
        "edges": [
            {"from":"n0","to":"n1"},
            {"from":"n1","to":"n2"},
            {"from":"n2","to":"n3"},
            {"from":"n3","to":"n4"}
        ]
    });
    let sop_id = "sop-demo-daily-anomaly";
    let existing = conn
        .query_row("SELECT version FROM sops WHERE id=?1", [&sop_id], |r| r.get::<_, i32>(0))
        .optional()
        .map_err(|e| AppError::Db(e.to_string()))?;
    if existing.is_none() {
        let now = now_secs();
        conn.execute(
            "INSERT INTO sops(id,name,version,trigger_json,risk,owner_policy,enabled,created_at,updated_at,definition) \
             VALUES(?1,'每日异常巡检（演示）',1,'{\"type\":\"interval\",\"secs\":3600}','low','hybrid',1,?2,?2,?3)",
            params![sop_id, now, definition.to_string()],
        )
        .map_err(|e| AppError::Db(e.to_string()))?;
    }
    store::upsert_schedule(conn, sop_id, 3600)?;
    Ok(sop_id.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::llm::MockProvider;
    use crate::infra::db;

    fn setup() -> Connection {
        let c = db::open_in_memory().unwrap();
        demo_install(&c).unwrap();
        c
    }

    #[test]
    fn demo_install_seeds_tool_sop_schedule() {
        let c = setup();
        assert_eq!(store::known_tools(&c).unwrap().len(), 1);
        assert_eq!(store::list_sops(&c, false).unwrap().len(), 1);
        assert_eq!(store::dashboard(&c).unwrap().schedules.len(), 1);
    }

    // 内置 browser 遇登录/验证码 → 工具返回 requires_human → 插人工门、run 转 wait_human。
    #[test]
    fn requires_human_tool_inserts_gate_and_waits() {
        struct HumanTool;
        impl ToolRunner for HumanTool {
            fn run(&self, tool: &str, _args: &Value, _scope: &Value) -> AppResult<Value> {
                assert_eq!(tool, "builtin:browser-navigate");
                Ok(json!({"content":[{"type":"text","text":
                    "{\"requires_human\":true,\"reason\":\"login\",\"note\":\"需人工登录\"}"}]}))
            }
        }
        let c = setup();
        let def = json!({
            "version":1,
            "nodes":[
                {"id":"n0","type":"start","config":{}},
                {"id":"n1","type":"mcp_tool","config":{"tool":"builtin:browser-navigate","args":{"url":"https://x"}}},
                {"id":"n2","type":"end","config":{}}
            ],
            "edges":[{"from":"n0","to":"n1"},{"from":"n1","to":"n2"}]
        });
        let p = crate::models::SopUpsertPayload {
            id: Some("sop-human".into()), name: "转人工".into(),
            trigger_json: "{}".into(), risk: "low".into(), owner_policy: "agent".into(),
            definition: def, expect_version: None,
            description: None,
        };
        store::upsert_sop(&c, &p).unwrap();
        // 注册工具（gateway 需已知工具才能放行）
        store::upsert_tool(&c, "builtin:browser-navigate", "builtin-browser", "mcp", "内置浏览器", "low",
            &json!({"kind":"mcp","server":"builtin-browser","tool":"navigate","read_only":true,"plane":"public"}).to_string(), true).unwrap();
        store::upsert_tool_grant(&c, "builtin:browser-navigate", Mode::Build, true, &["public".into()]).unwrap();

        let run_id = start_run(&c, "sop-human", "build", "manual", &json!({}), &HumanTool, &MockProvider).unwrap();
        let run = store::get_run(&c, &run_id).unwrap();
        assert_eq!(run.status, "wait_human");
        let gates = store::list_gates(&c, true).unwrap();
        assert!(gates.iter().any(|g| g.reason == "requires_human"), "应插入 requires_human 门");
    }

    #[test]
    fn run_stops_at_gate_and_cannot_advance() {
        let c = setup();
        let run_id = start_run(&c, "sop-demo-daily-anomaly", "build", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        let run = store::get_run(&c, &run_id).unwrap();
        assert_eq!(run.status, "wait_human", "应在人工门停住");
        // 再次推进不应越过 wait_human（不变量 1）。
        let s = advance(&c, &run_id, &DemoTools, &MockProvider).unwrap();
        assert_eq!(s, "wait_human");
        let gates = store::list_gates(&c, true).unwrap();
        assert_eq!(gates.len(), 1);
    }

    #[test]
    fn approve_gate_resumes_to_done() {
        let c = setup();
        let run_id = start_run(&c, "sop-demo-daily-anomaly", "build", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        let gate = &store::list_gates(&c, true).unwrap()[0];
        store::decide_gate(&c, &gate.id, "approve", None).unwrap();
        let s = resume_after_gate(&c, &run_id, &DemoTools, &MockProvider).unwrap();
        assert_eq!(s, "done");
        let run = store::get_run(&c, &run_id).unwrap();
        assert_eq!(run.verdict.as_deref(), Some("pass"));
        let acc = store::list_acceptance(&c, &run_id).unwrap();
        assert_eq!(acc.len(), 1);
        assert!(acc[0].passed);
        // 留了脱敏后的日志。
        let steps = store::list_steps(&c, &run_id).unwrap();
        assert!(steps.iter().any(|s| s.output_json.is_some()));
    }

    #[test]
    fn reject_gate_fails_run() {
        let c = setup();
        let run_id = start_run(&c, "sop-demo-daily-anomaly", "build", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        let gate = &store::list_gates(&c, true).unwrap()[0];
        store::decide_gate(&c, &gate.id, "reject", None).unwrap();
        let s = resume_after_gate(&c, &run_id, &DemoTools, &MockProvider).unwrap();
        assert_eq!(s, "failed");
    }

    #[test]
    fn high_risk_tool_requires_gate() {
        let c = setup();
        // 把 demo 工具改成 high，独立 SOP 单步直调。
        c.execute("UPDATE tools SET risk='high' WHERE id='demo:check_anomalies'", []).unwrap();
        let def = json!({
            "version":1,
            "nodes":[
                {"id":"n0","type":"start","config":{}},
                {"id":"n1","type":"mcp_tool","config":{"tool":"demo:check_anomalies","args":{"anomalies":1}}},
                {"id":"n2","type":"end","config":{}}
            ],
            "edges":[{"from":"n0","to":"n1"},{"from":"n1","to":"n2"}]
        });
        let p = crate::models::SopUpsertPayload {
            id: Some("sop-high".into()),
            name: "高风险直调".into(),
            trigger_json: "{}".into(),
            risk: "high".into(),
            owner_policy: "human".into(),
            definition: def,
            expect_version: None,
            description: None,
        };
        store::upsert_sop(&c, &p).unwrap();
        let run_id = start_run(&c, "sop-high", "build", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        assert_eq!(store::get_run(&c, &run_id).unwrap().status, "wait_human", "高风险必须先过人工门");
    }

    #[test]
    fn ungranted_tool_is_skipped_with_reason() {
        let c = setup();
        // 未授权工具：在该阶段跑应跳过并记录原因，不整轮失败。
        store::upsert_tool(
            &c, "demo:ungranted", "demo", "demo", "未授权工具", "low",
            &json!({"plane":"public","read_only":false}).to_string(), true,
        ).unwrap();
        let def = json!({
            "version":1,
            "nodes":[
                {"id":"n0","type":"start","config":{}},
                {"id":"n1","type":"mcp_tool","config":{"tool":"demo:ungranted","args":{}}},
                {"id":"n2","type":"end","config":{}}
            ],
            "edges":[{"from":"n0","to":"n1"},{"from":"n1","to":"n2"}]
        });
        let p = crate::models::SopUpsertPayload {
            id: Some("sop-skip".into()),
            name: "跳过验证".into(),
            trigger_json: "{}".into(),
            risk: "low".into(),
            owner_policy: "agent".into(),
            definition: def,
            expect_version: None,
            description: None,
        };
        store::upsert_sop(&c, &p).unwrap();
        let run_id = start_run(&c, "sop-skip", "plan", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        assert_ne!(store::get_run(&c, &run_id).unwrap().status, "failed", "未授权工具不应让整轮失败");
        let steps = store::list_steps(&c, &run_id).unwrap();
        let step = steps.iter().find(|s| s.node_id.as_deref() == Some("n1")).unwrap();
        assert_eq!(step.status, "skipped", "该步应标记为跳过");
        let note = step.output_json.as_deref().unwrap_or("");
        assert!(
            note.contains("跳过") && note.contains("授权"),
            "跳过原因（可读中文）应写入步骤输出供前端显示，实得：{}", note
        );
    }

    #[test]
    fn cancel_terminal_guard() {
        let c = setup();
        let run_id = start_run(&c, "sop-demo-daily-anomaly", "build", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        let s = control(&c, &run_id, "cancel", None, None, &DemoTools, &MockProvider).unwrap();
        assert_eq!(s, "cancelled");
        assert!(control(&c, &run_id, "cancel", None, None, &DemoTools, &MockProvider).is_err(), "终态不可再取消");
    }
}

#[cfg(test)]
mod agent_step_llm_tests {
    use super::*;
    use crate::domain::llm::{LlmProvider, MockProvider};
    use crate::infra::db;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    struct SpyProvider {
        calls: Arc<AtomicUsize>,
        inner: MockProvider,
    }
    impl LlmProvider for SpyProvider {
        fn name(&self) -> &str { "spy-mock" }
        fn is_mock(&self) -> bool { true }
        fn generate(&self, prompt: &str) -> AppResult<String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.inner.generate(prompt)
        }
    }

    /// 评审用：总是返回通过的 JSON 判定（非 mock）。
    struct PassVerdictProvider;
    impl LlmProvider for PassVerdictProvider {
        fn name(&self) -> &str { "verdict-pass" }
        fn is_mock(&self) -> bool { false }
        fn generate(&self, _prompt: &str) -> AppResult<String> {
            Ok(r#"{"passed":true,"note":"评审核实通过"}"#.into())
        }
    }

    #[test]
    fn agent_step_invokes_llm_and_records_provider() {
        let c = db::open_in_memory().unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let spy = SpyProvider { calls: calls.clone(), inner: MockProvider };
        let def: serde_json::Value = serde_json::from_value(json!({
            "version":1,
            "nodes":[
                {"id":"n0","type":"start","config":{}},
                {"id":"n1","type":"agent_step","config":{"goal":"总结异常"}},
                {"id":"n2","type":"end","config":{}}
            ],
            "edges":[{"from":"n0","to":"n1"},{"from":"n1","to":"n2"}]
        })).unwrap();
        let p = crate::models::SopUpsertPayload {
            id: Some("sop-agent".into()), name: "agent 推理".into(),
            trigger_json: "{}".into(), risk: "low".into(), owner_policy: "agent".into(),
            definition: def, expect_version: None,
            description: None,
        };
        store::upsert_sop(&c, &p).unwrap();
        let run_id = start_run(&c, "sop-agent", "build", "manual", &json!({}), &DemoTools, &spy).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1, "agent_step 应调用 LLM 一次");
        let run = store::get_run(&c, &run_id).unwrap();
        assert_eq!(run.status, "done");
        let steps = store::list_steps(&c, &run_id).unwrap();
        let out: serde_json::Value = serde_json::from_str(steps[1].output_json.as_deref().unwrap()).unwrap();
        assert_eq!(out["provider"], "spy-mock", "产物应标注实际 provider");
        // 审计日志应记下 provider 名。
        assert_eq!(
            c.query_row::<String, _, _>(
                "SELECT tool_command FROM step_logs WHERE step_id=?1",
                rusqlite::params![steps[1].id], |r| r.get(0)
            ).unwrap_or_default(),
            "spy-mock"
        );
    }

    #[test]
    fn llm_mode_acceptance_uses_reviewer() {
        let c = db::open_in_memory().unwrap();
        demo_install(&c).unwrap();
        // 建一条 SOP：start → agent_step → acceptance(mode=llm) → end。
        let def = serde_json::json!({
            "version": 1,
            "nodes": [
                {"id":"n0","type":"start","config":{}},
                {"id":"n1","type":"agent_step","config":{"goal":"核对数据"}},
                {"id":"n2","type":"acceptance","config":{"criteria":[
                    {"criterion":"数据与后台一致","mode":"llm"}
                ]}},
                {"id":"n3","type":"end","config":{}}
            ],
            "edges": [
                {"from":"n0","to":"n1"},{"from":"n1","to":"n2"},{"from":"n2","to":"n3"}
            ]
        });
        let sop_id = "sop-review-llm";
        c.execute(
            "INSERT INTO sops(id,name,version,trigger_json,risk,owner_policy,enabled,created_at,updated_at,definition) \
             VALUES(?1,'评审测试',1,'{}','low','agent',1,0,0,?2)",
            rusqlite::params![sop_id, def.to_string()],
        ).unwrap();
        let run_id = start_run(&c, sop_id, "build", "manual", &serde_json::json!({}), &DemoTools, &PassVerdictProvider).unwrap();
        assert_eq!(store::get_run(&c, &run_id).unwrap().status, "done");
        let acc = store::list_acceptance(&c, &run_id).unwrap();
        assert_eq!(acc.len(), 1);
        assert!(acc[0].passed, "LLM 评审通过应判 pass");
        assert_eq!(acc[0].checked_by, "llm", "LLM 模式验收须记 checked_by=llm");
    }
}

/// SOP 草稿生成的字段规范 / 不要做清单（A+B：补上旧 prompt 缺失的语义规则）。
const SOP_DRAFT_RULES: &str = r#"【节点字段规范】
- mcp_tool: config.tool = 工具 id（必须来自下方清单）；config.args = 真实参数值对象，不要填占位符字面量。
- agent_step: config.goal = 这一步要达成的目标；config.owner 可写 human|agent（默认 agent）。
- human_gate: config.reason + config.prompt，写清要人确认什么；资金/不可逆动作必须配。
- condition: config.expr 只作人类阅读的说明，运行时不执行；真正决定分支的是出边上的 when。出边至少一条不带 when 的默认分支兜底。
- acceptance: config.criteria = 可求值规则字符串数组，如 steps.n1.body.result.home_status == 200；不要模糊标准。
- review_loop: 逐项审阅本机文件循环；最简用法是 config.dir 填本机目录（可选 config.path 填单文件、config.patterns 填扩展名过滤、config.prompt、config.max_items 默认 500）；也可不填 dir，改由 config.source（默认 input）+ config.items_path（默认 review_items）消费上游输出的 review_items 数组（条目可写 {"path": "本机文件"} 或 {"dir": "本机目录"}）。目录按文件名排序展开，一项一文件。每项自动暂停一次人工门，批准通过=继续下一项，驳回=终止；出边至少一条默认分支，可选 when="terminated" 分支做优雅收尾。
- start / end: config 用 {}。

【字段引用规则】
- mcp_tool 的输出固定为 {"status": <HTTP 状态码>, "body": <工具返回体>}：status 只说明工具接口调通，业务结论在 body 里（如 body.result.home_status、body.unreachable）。
- 判据要落到 body 里的业务字段，不要只用 status（否则异常永远判不出来）；引用形如 steps.<id>.body.result.home_status。
- 判据里引用的输出字段必须在工具清单的「输出字段」列表里；清单没列出来的字段不要写（运行时会报「字段不存在」）。不确定时只引用 status。
- steps.<id>.<field> 引用上游节点输出；优先引用 mcp_tool 的输出。
- agent_step 的输出来自 LLM，不保证存在；不要用它的输出做 condition / acceptance 判断。

【不要做】
- 不要自引用占位符：args 值不要写 {{arg:x}}（会变字面量导致请求失败），填真实值。
- condition 不要所有出边都带 when（没有默认边会卡住）。
- 不要把 HTTP 200 当成业务正常的判据（它只说明接口调通）。
- human_gate 的异常分支不要接到要求业务正常的 acceptance：业务值没变，人工确认后仍会被判失败。异常分支直接到 end（或专门的收尾节点），acceptance 只放在正常分支。
- 不要编造工具 id；高风险/不可逆动作必须经 human_gate。

【可选顶层字段（会被保存采用）】
- name: SOP 名称。trigger: 调度声明，如 {"type":"interval","secs":86400}、{"type":"event","event":"new_order"}；不写则用面板缺省。
"#;

/// 一份完整、结构合法的草稿范例（含默认边、可求值规则、真实 URL）。
const SOP_DRAFT_FEWSHOT: &str = r#"{
  "version": 1,
  "name": "每日巡检 agentbi.tech",
  "trigger": {"type": "interval", "secs": 86400},
  "nodes": [
    {"id":"n0","type":"start","config":{}},
    {"id":"n1","type":"mcp_tool","config":{"tool":"agentbi:check","args":{"url":"https://agentbi.tech"}}},
    {"id":"n2","type":"condition","config":{"expr":"steps.n1.body.result.home_status == 200"}},
    {"id":"n3","type":"human_gate","config":{"reason":"异常需人工确认","prompt":"请确认是否处理本次异常"}},
    {"id":"n4","type":"acceptance","config":{"criteria":["steps.n1.body.result.home_status == 200"]}},
    {"id":"n5","type":"end","config":{}}
  ],
  "edges": [
    {"from":"n0","to":"n1"},
    {"from":"n1","to":"n2"},
    {"from":"n2","to":"n3","when":"steps.n1.body.result.home_status != 200"},
    {"from":"n2","to":"n4"},
    {"from":"n3","to":"n5"},
    {"from":"n4","to":"n5"}
  ]
}"#;

/// 自然语言 → SOP AST 草稿（§3.1 sop_parse_text）：只返回草稿，不落库、不放行。
/// 草稿仍需人工确认后走 sop_upsert；validate 检查结构合法性，未知工具Warnings 一并返回给前端提示。
/// tool_catalog 由命令层从本地工具库拼好传入（id / 用途 / 参数），domain 层不依赖 DB。
pub fn parse_sop_text(
    text: &str,
    llm: &dyn LlmProvider,
    tool_catalog: &str,
    tool_outputs: &HashMap<String, Vec<String>>,
    known_tools: &HashSet<String>,
) -> AppResult<SopDraftResult> {
    if text.trim().is_empty() {
        return Err(AppError::InvalidInput("描述不得为空".into()));
    }
    let mut prompt = String::with_capacity(2048 + tool_catalog.len());
    prompt.push_str("SOP_DRAFT: 把下面的运营需求解析成 abiFlow SOP AST。\n");
    prompt.push_str("只输出一个 JSON 对象（顶层含 version / nodes / edges），不要代码块、不要解释文字、不要 markdown 包裹。\n");
    prompt.push_str("节点类型只用 start/agent_step/mcp_tool/human_gate/condition/acceptance/review_loop/end。\n");
    prompt.push_str("资金/不可逆动作必须配 human_gate。\n\n");
    prompt.push_str("【可用工具清单（只能用这里的 id，不要编造）】\n");
    prompt.push_str(tool_catalog);
    prompt.push_str("\n\n");
    prompt.push_str(SOP_DRAFT_RULES);
    prompt.push_str("\n【正确示例（照此格式输出）】\n");
    prompt.push_str(SOP_DRAFT_FEWSHOT);
    prompt.push_str("\n\n需求：");
    prompt.push_str(text.trim());

    let raw = llm.generate(&prompt)?;
    // 尝试从模型输出里截取 JSON（容忍前后有说明文字 / markdown 代码块）。
    let json_str = extract_json_object(&raw).ok_or_else(|| {
        // 报错带上输出片段（截断）便于诊断通用 agent 到底返回了什么，不带凭据。
        let preview: String = raw.chars().take(200).collect();
        AppError::LlmError(format!(
            "LLM 未返回合法 JSON 草稿（输出前 200 字：{}）",
            preview
        ))
    })?;
    let draft: serde_json::Value = serde_json::from_str(&json_str)
        .map_err(|e| AppError::LlmError(format!("草稿 JSON 非法：{}", e)))?;
    // 结构校验（不校验工具是否已注册——草稿里可能用占位工具，交人工确认时再改）。
    let def: SopDefinition = serde_json::from_value(draft.clone())
        .map_err(|e| AppError::LlmError(format!("草稿结构不符合 AST：{}", e)))?;
    let _ = def; // 解析成功即结构基本合法
    // 语义体检只提示，不阻断：用户可在界面看到警告后自行判断是否保存。
    let warnings = lint_draft(&draft, tool_outputs, known_tools);
    Ok(SopDraftResult { draft, warnings })
}

/// 从表达式中抽出所有 `steps.<id>.<path>` 引用（跳过中文说明文字里的其他冒号）。
fn step_refs(s: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut rest = s;
    while let Some(i) = rest.find("steps.") {
        let after = &rest[i + 6..];
        let mut id_end = 0usize;
        for (j, c) in after.char_indices() {
            if c == '.' { id_end = j; break; }
            if !(c.is_ascii_alphanumeric() || c == '_' || c == '-') { break; }
        }
        if id_end == 0 { rest = after; continue; }
        let id = &after[..id_end];
        let start = id_end + 1;
        let mut end = after.len();
        for (j, c) in after[start..].char_indices() {
            if c.is_whitespace() || matches!(c, '=' | '!' | '>' | '<' | ',' | ')' | '(' | '"' | '\'') {
                end = start + j;
                break;
            }
        }
        if end > start {
            out.push((id.to_string(), after[start..end].to_string()));
        }
        rest = &after[end..];
    }
    out
}

/// 草稿语义体检（只产出 warning，不拦截保存）。
/// tool_outputs: 工具 id -> 声明的输出字段（来自 scope.output_fields）。
pub fn lint_draft(
    draft: &Value,
    tool_outputs: &HashMap<String, Vec<String>>,
    known_tools: &HashSet<String>,
) -> Vec<String> {
    let mut out = Vec::new();
    let Some(nodes) = draft.get("nodes").and_then(|v| v.as_array()) else { return out };
    let mut ids: HashSet<String> = HashSet::new();
    let mut node_tools: HashMap<String, String> = HashMap::new();

    for n in nodes {
        let Some(id) = n.get("id").and_then(|v| v.as_str()) else { continue };
        ids.insert(id.to_string());
        if n.get("type").and_then(|v| v.as_str()) != Some("mcp_tool") { continue; }
        if let Some(t) = n.get("config").and_then(|c| c.get("tool")).and_then(|v| v.as_str()) {
            node_tools.insert(id.to_string(), t.to_string());
            if !known_tools.contains(t) {
                out.push(format!("工具 {} 未注册或未启用（节点 {}）", t, id));
            }
        }
        if let Some(args) = n.get("config").and_then(|c| c.get("args")).and_then(|v| v.as_object()) {
            for (k, v) in args {
                if let Some(s) = v.as_str() {
                    let t = s.trim();
                    if t.starts_with("{{arg:") && t.ends_with("}}") {
                        out.push(format!("节点 {} 的 args.{} 用了自引用占位符 {}，会变成字面量", id, k, s));
                    }
                }
            }
        }
    }

    let mut exprs: Vec<String> = Vec::new();
    for n in nodes {
        let cfg = n.get("config");
        if let Some(e) = cfg.and_then(|c| c.get("expr")).and_then(|v| v.as_str()) {
            exprs.push(e.to_string());
        }
        if let Some(criteria) = cfg.and_then(|c| c.get("criteria")).and_then(|v| v.as_array()) {
            for c in criteria {
                if let Some(e) = c.as_str() { exprs.push(e.to_string()); }
            }
        }
    }
    if let Some(edges) = draft.get("edges").and_then(|v| v.as_array()) {
        for e in edges {
            if let Some(w) = e.get("when").and_then(|v| v.as_str()) { exprs.push(w.to_string()); }
        }
    }

    for expr in &exprs {
        for (sid, path) in step_refs(expr) {
            if !ids.contains(&sid) {
                out.push(format!("引用了不存在的步骤 {}（{}）", sid, expr));
                continue;
            }
            if path == "status" || path == "body" { continue; } // 工具输出固定含这两个顶层字段
            if let Some(tool) = node_tools.get(&sid) {
                let ok = tool_outputs.get(tool).map(|fields| {
                    fields.iter().any(|f| {
                        f == &path
                            || f.starts_with(format!("{}.", path).as_str())
                            || path.starts_with(format!("{}.", f).as_str())
                    })
                }).unwrap_or(false);
                if !ok {
                    out.push(format!(
                        "步骤 {}（工具 {}）未声明输出字段 {}，运行时可能报「字段不存在」",
                        sid, tool, path
                    ));
                }
            }
        }
    }

    if let Some(edges) = draft.get("edges").and_then(|v| v.as_array()) {
        for n in nodes {
            if n.get("type").and_then(|v| v.as_str()) != Some("condition") { continue; }
            let id = n.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let has_default = edges.iter().any(|e| {
                e.get("from").and_then(|v| v.as_str()) == Some(id) && e.get("when").is_none()
            });
            if !has_default {
                out.push(format!("condition 节点 {} 没有无 when 的默认边，可能卡住", id));
            }
        }
    }
    out
}

/// 从模型输出里提取所有合法 JSON 对象候选。兼容通用 agent（如 codebuddy-sse）的 markdown：
/// 1) ```json / ``` 代码块里的内容；2) 花括号配对找完整对象（跳过字符串内的括号）。
/// 避免 find('{')/rfind('}') 把说明文字里的 {..} 或尾部文字一起截进来导致解析失败。
fn extract_json_objects(s: &str) -> Vec<String> {
    fn try_parse(candidate: &str) -> Option<String> {
        let v: serde_json::Value = serde_json::from_str(candidate).ok()?;
        if v.is_object() {
            Some(candidate.to_string())
        } else {
            None
        }
    }

    let mut out: Vec<String> = Vec::new();
    // 1) 代码块：```json ... ``` 或裸 ``` ... ```
    let mut rest = s;
    while let Some(open) = rest.find("```") {
        let after_open = &rest[open + 3..];
        let body_start = after_open.find('\n').map(|i| i + 1).unwrap_or(0);
        let body = &after_open[body_start..];
        if let Some(close) = body.find("```") {
            if let Some(hit) = try_parse(body[..close].trim()) {
                out.push(hit);
            }
            rest = &body[close + 3..];
        } else {
            break;
        }
    }

    // 2) 花括号配对：从每个 '{' 起找配对结束（跳过字符串内的括号），逐个试解析。
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' {
            let mut depth = 0i32;
            let mut in_string = false;
            let mut escaped = false;
            let mut j = i;
            while j < bytes.len() {
                let c = bytes[j];
                if in_string {
                    if escaped {
                        escaped = false;
                    } else if c == b'\\' {
                        escaped = true;
                    } else if c == b'"' {
                        in_string = false;
                    }
                } else {
                    match c {
                        b'"' => in_string = true,
                        b'{' => depth += 1,
                        b'}' => {
                            depth -= 1;
                            if depth == 0 {
                                if let Some(hit) = try_parse(&s[i..=j]) {
                                    out.push(hit);
                                }
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                j += 1;
            }
        }
        i += 1;
    }
    out
}

/// 从候选里挑最像 SOP 草稿的（含 nodes+edges），否则退回第一个对象。
fn extract_json_object(s: &str) -> Option<String> {
    let mut cands = extract_json_objects(s);
    if let Some(pos) = cands.iter().position(|c| c.contains("\"nodes\"") && c.contains("\"edges\"")) {
        return Some(cands.remove(pos));
    }
    cands.into_iter().next()
}

#[cfg(test)]
mod sop_parse_tests {
    use super::*;
    use crate::domain::llm::MockProvider;
    use crate::infra::db;

    #[test]
    fn extract_json_object_handles_markdown_codeblock() {
        let raw = "好的，这是草稿：\n```json\n{\"version\":1,\"nodes\":[],\"edges\":[]}\n```\n希望有帮助。";
        let got = extract_json_object(raw).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&got).unwrap()["version"], 1);
    }

    #[test]
    fn extract_json_object_handles_text_with_brace_examples() {
        // 说明文字里有一个 {..} 示例，真正的草稿在后面——旧 find/rfind 会截错。
        let raw = "先说明格式 {\"type\":\"message\"}，然后给草稿：\n{\"version\":1,\"nodes\":[],\"edges\":[]}\n完。";
        let got = extract_json_object(raw).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&got).unwrap()["version"], 1);
    }

    #[test]
    fn extract_json_object_skips_braces_inside_strings() {
        // 字符串值里的 { } 不能被当成对象边界。
        let raw = "前缀 {\"note\":\"a { b } c\",\"version\":1} 后缀";
        let got = extract_json_object(raw).unwrap();
        let v: serde_json::Value = serde_json::from_str(&got).unwrap();
        assert_eq!(v["note"], "a { b } c");
        assert_eq!(v["version"], 1);
    }

    /// 捕获 prompt 的假 provider：验证工具清单 / 字段规范 / few-shot 都进了 prompt。
    struct PromptCapture {
        seen: std::sync::Mutex<String>,
    }
    impl LlmProvider for PromptCapture {
        fn name(&self) -> &str { "capture" }
        fn is_mock(&self) -> bool { true }
        fn generate(&self, prompt: &str) -> AppResult<String> {
            *self.seen.lock().unwrap() = prompt.to_string();
            Ok(json!({
                "version": 1,
                "nodes": [
                    {"id":"n0","type":"start","config":{}},
                    {"id":"n1","type":"end","config":{}}
                ],
                "edges": [{"from":"n0","to":"n1"}]
            }).to_string())
        }
    }

    #[test]
    fn prompt_includes_tool_catalog_rules_and_fewshot() {
        let cap = PromptCapture { seen: std::sync::Mutex::new(String::new()) };
        let _ = parse_sop_text(
            "每日检查异常订单",
            &cap,
            "- agentbi:check（只读检查）：参数 url，输出字段：body.result.home_status",
            &HashMap::new(),
            &HashSet::new(),
        ).unwrap();
        let p = cap.seen.lock().unwrap().clone();
        assert!(p.contains("agentbi:check"), "工具清单须进 prompt");
        assert!(p.contains("【节点字段规范】"), "字段规范须进 prompt");
        assert!(p.contains("【字段引用规则】"), "字段引用规则须进 prompt");
        assert!(p.contains("【不要做】"), "不要做清单须进 prompt");
        assert!(p.contains("{{arg:x}}"), "占位符禁自引用规则须原样进 prompt");
        assert!(p.contains("真正决定分支的是出边上的 when"), "expr 不执行的说明须进 prompt");
        assert!(p.contains("status 只说明工具接口调通"), "status 语义须进 prompt");
        assert!(p.contains("body.result.home_status"), "业务字段判据示例须进 prompt");
        assert!(!p.contains("steps.n1.status == 200"), "不得再教只用 HTTP status 的判据");
        assert!(p.contains("异常分支不要接到要求业务正常的 acceptance"), "human_gate 分支规则须进 prompt");
        assert!(p.contains("\"from\":\"n3\",\"to\":\"n5\""), "few-shot 的异常分支须直达 end");
        assert!(p.contains("每日巡检 agentbi.tech"), "few-shot 须进 prompt");
        assert!(p.ends_with("需求：每日检查异常订单"), "需求须在 prompt 末尾");
    }

    #[test]
    fn parse_text_returns_structural_draft_not_persisted() {
        let c = db::open_in_memory().unwrap();
        let before = store::list_sops(&c, false).unwrap().len();
        let r = parse_sop_text(
            "每日检查异常订单", &MockProvider, "", &HashMap::new(), &HashSet::new()
        ).unwrap();
        assert_eq!(r.draft["version"], 1);
        assert!(r.draft["nodes"].as_array().unwrap().len() >= 3);
        let after = store::list_sops(&c, false).unwrap().len();
        assert_eq!(before, after, "草稿不得落库");
        assert_eq!(r.draft["_mock"], true);
    }

    #[test]
    fn empty_input_rejected() {
        assert!(parse_sop_text("  ", &MockProvider, "", &HashMap::new(), &HashSet::new()).is_err());
    }

    #[test]
    fn lint_flags_undeclared_field_unknown_tool_and_missing_default_edge() {
        let draft = json!({
            "version": 1,
            "nodes": [
                {"id":"n0","type":"start","config":{}},
                {"id":"n1","type":"mcp_tool","config":{"tool":"agentbi:batchexists","args":{"url":"{{arg:url}}"}}},
                {"id":"n2","type":"condition","config":{"expr":"steps.n1.body.exists == true"}},
                {"id":"n3","type":"end","config":{}}
            ],
            "edges": [{"from":"n0","to":"n1"},{"from":"n1","to":"n2"},{"from":"n2","to":"n3","when":"steps.n1.body.exists == true"}]
        });
        let mut outputs = HashMap::new();
        outputs.insert("agentbi:batchexists".to_string(), vec!["body.result.exists".to_string()]);
        let known: HashSet<String> = ["agentbi:batchexists".to_string()].into_iter().collect();
        let warnings = lint_draft(&draft, &outputs, &known);
        assert!(warnings.iter().any(|w| w.contains("未声明输出字段")), "未声明字段须报出：{:?}", warnings);
        assert!(warnings.iter().any(|w| w.contains("自引用占位符")), "自引用须报出：{:?}", warnings);
        assert!(warnings.iter().any(|w| w.contains("默认边")), "缺默认边须报出：{:?}", warnings);

        // 字段在契约里声明后不再报该警告。
        outputs.insert("agentbi:batchexists".to_string(), vec!["body.exists".to_string()]);
        let clean = lint_draft(&draft, &outputs, &known);
        assert!(!clean.iter().any(|w| w.contains("未声明输出字段")), "已声明字段不应报：{:?}", clean);
    }

    // ---- 验收打回两轮 → 人工仲裁（§5 状态机）----

    /// 建一条 SOP：start → demo 工具(anomalies=3) → acceptance(要求 ==99，规则通道必失败) → end。
    fn install_reject_sop(c: &Connection) {
        demo_install(c).unwrap(); // 注册 demo 工具与三模式授权
        let def = json!({
            "version": 1,
            "nodes": [
                {"id":"n0","type":"start","config":{}},
                {"id":"n1","type":"mcp_tool","config":{"tool":"demo:check_anomalies","args":{"anomalies":3}}},
                {"id":"n2","type":"acceptance","config":{"criteria":["steps.n1.anomalies == 99"]}},
                {"id":"n3","type":"end","config":{}}
            ],
            "edges": [
                {"from":"n0","to":"n1"},{"from":"n1","to":"n2"},{"from":"n2","to":"n3"}
            ]
        });
        let p = crate::models::SopUpsertPayload {
            id: Some("sop-reject".into()), name: "打回测试".into(),
            trigger_json: "{}".into(), risk: "low".into(), owner_policy: "agent".into(),
            definition: def, expect_version: None,
            description: None,
        };
        store::upsert_sop(c, &p).unwrap();
    }

    #[test]
    fn first_acceptance_failure_marks_rejected() {
        let c = db::open_in_memory().unwrap();
        install_reject_sop(&c);
        let run_id = start_run(&c, "sop-reject", "build", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        let run = store::get_run(&c, &run_id).unwrap();
        assert_eq!(run.status, "rejected", "第 1 轮验收不过应打回");
        assert_eq!(run.reject_count, 1, "打回计数应为 1");
        let acc = store::list_acceptance(&c, &run_id).unwrap();
        assert!(acc.iter().all(|a| !a.passed), "评审不过的验收项应记 passed=false");
    }

    #[test]
    fn second_acceptance_failure_goes_to_review() {
        let c = db::open_in_memory().unwrap();
        install_reject_sop(&c);
        let run_id = start_run(&c, "sop-reject", "build", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        // 第 1 轮打回后重试：游标回起点、清空本轮验收，再跑一次仍不过 → 第 2 轮 → review。
        let s = retry_rejected(&c, &run_id, &DemoTools, &MockProvider).unwrap();
        assert_eq!(s, "rejected", "状态沿用 rejected，轮次靠 reject_count 区分");
        let run = store::get_run(&c, &run_id).unwrap();
        assert_eq!(run.status, "rejected");
        assert_eq!(run.reject_count, 2, "第 2 轮打回计数为 2（待仲裁）");
        assert!(run.note.unwrap().contains("仲裁"), "note 标注待人工仲裁");
    }

    #[test]
    fn arbitrate_resume_clears_and_retries() {
        let c = db::open_in_memory().unwrap();
        install_reject_sop(&c);
        let run_id = start_run(&c, "sop-reject", "build", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        retry_rejected(&c, &run_id, &DemoTools, &MockProvider).unwrap(); // → 打回两轮待仲裁
        assert_eq!(store::get_run(&c, &run_id).unwrap().reject_count, 2);
        // 仲裁放行：清零计数与验收留痕后重跑；规则仍不过 → 重新从第 1 轮打回开始。
        let s = arbitrate(&c, &run_id, "resume", Some("仲裁放行重跑"), &DemoTools, &MockProvider).unwrap();
        assert_eq!(s, "rejected", "放行后重跑仍不过，回到第 1 轮打回");
        let run = store::get_run(&c, &run_id).unwrap();
        assert_eq!(run.reject_count, 1, "仲裁放行应清零后再计第 1 轮");
        assert!(run.note.unwrap().contains("仲裁放行"), "仲裁说明应留痕到 run.note");
    }

    #[test]
    fn arbitrate_fail_marks_run_failed() {
        let c = db::open_in_memory().unwrap();
        install_reject_sop(&c);
        let run_id = start_run(&c, "sop-reject", "build", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        retry_rejected(&c, &run_id, &DemoTools, &MockProvider).unwrap(); // → 打回两轮待仲裁
        let s = arbitrate(&c, &run_id, "fail", Some("证据不足判失败"), &DemoTools, &MockProvider).unwrap();
        assert_eq!(s, "failed");
        let run = store::get_run(&c, &run_id).unwrap();
        assert_eq!(run.status, "failed");
        assert_eq!(run.verdict.as_deref(), Some("fail"));
        assert!(run.note.unwrap().contains("证据不足判失败"));
    }

    #[test]
    fn arbitrate_rejects_illegal_state_and_decision() {
        let c = db::open_in_memory().unwrap();
        install_reject_sop(&c);
        let run_id = start_run(&c, "sop-reject", "build", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        assert_eq!(store::get_run(&c, &run_id).unwrap().status, "rejected");
        // 非 review 状态不可仲裁
        assert!(arbitrate(&c, &run_id, "resume", None, &DemoTools, &MockProvider).is_err());
        // review 状态下非法决定被拒
        retry_rejected(&c, &run_id, &DemoTools, &MockProvider).unwrap(); // → review
        assert!(arbitrate(&c, &run_id, "bogus", None, &DemoTools, &MockProvider).is_err());
    }

    #[test]
    fn high_risk_tool_still_gated_on_retry() {
        // 资金/不可逆动作不因打回重试自动放行：把 demo 工具设为 high，
        // 第一次跑停在人工门（wait_human），不会自动进入验收打回。
        let c = db::open_in_memory().unwrap();
        install_reject_sop(&c);
        c.execute("UPDATE tools SET risk='high' WHERE id='demo:check_anomalies'", []).unwrap();
        let run_id = start_run(&c, "sop-reject", "build", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        let s = store::get_run(&c, &run_id).unwrap().status;
        assert_eq!(s, "wait_human", "高风险工具必须停人工门，不得因打回机制绕过");
    }

    // ---- 熔断：低置信度 / 原地打转转人工（§5.2 判定③）----

    /// 固定返回一段 JSON 的 provider（非 mock），用于构造低置信度/打转产物。
    struct FixedJsonProvider {
        answer: String,
    }
    impl LlmProvider for FixedJsonProvider {
        fn name(&self) -> &str { "fixed-json" }
        fn is_mock(&self) -> bool { false }
        fn generate(&self, _prompt: &str) -> AppResult<String> { Ok(self.answer.clone()) }
    }

    fn install_agent_sop(c: &Connection, nodes: serde_json::Value, edges: serde_json::Value) {
        let def = json!({"version": 1, "nodes": nodes, "edges": edges});
        let p = crate::models::SopUpsertPayload {
            id: Some("sop-breaker".into()), name: "熔断测试".into(),
            trigger_json: "{}".into(), risk: "low".into(), owner_policy: "agent".into(),
            definition: def, expect_version: None,
            description: None,
        };
        store::upsert_sop(c, &p).unwrap();
    }

    #[test]
    fn low_confidence_stops_at_human_gate() {
        let c = db::open_in_memory().unwrap();
        install_agent_sop(&c,
            json!([
                {"id":"n0","type":"start","config":{}},
                {"id":"n1","type":"agent_step","config":{"goal":"核对"}},
                {"id":"n2","type":"end","config":{}}
            ]),
            json!([{"from":"n0","to":"n1"},{"from":"n1","to":"n2"}]));
        let llm = FixedJsonProvider { answer: r#"{"confidence":0.2,"text":"不确定"}"#.into() };
        let run_id = start_run(&c, "sop-breaker", "build", "manual", &json!({}), &DemoTools, &llm).unwrap();
        let run = store::get_run(&c, &run_id).unwrap();
        assert_eq!(run.status, "wait_human", "低置信度应停人工门");
        let gates = store::list_gates(&c, true).unwrap();
        assert!(gates.iter().any(|g| g.reason == "low_confidence"), "应有低置信度门");
        // 产物未写入 outputs：验收门/后续步不应拿到这次无进展结论。
        let steps = store::list_steps(&c, &run_id).unwrap();
        assert!(steps.iter().any(|s| s.status == "wait_human"), "当前步应待人工");
    }

    #[test]
    fn loop_stops_at_human_gate_with_custom_threshold_ignored() {
        // 两步 agent_step 产出逐字相同（规范化后）→ 第二步触发原地打转门。
        // provider/mock 标注会被加入产物，两次相同 provider 不影响比对。
        let c = db::open_in_memory().unwrap();
        install_agent_sop(&c,
            json!([
                {"id":"n0","type":"start","config":{}},
                {"id":"n1","type":"agent_step","config":{"goal":"第一步"}},
                {"id":"n2","type":"agent_step","config":{"goal":"第二步"}},
                {"id":"n3","type":"end","config":{}}
            ]),
            json!([{"from":"n0","to":"n1"},{"from":"n1","to":"n2"},{"from":"n2","to":"n3"}]));
        let llm = FixedJsonProvider { answer: r#"{"text":"永远同一句"}"#.into() };
        let run_id = start_run(&c, "sop-breaker", "build", "manual", &json!({}), &DemoTools, &llm).unwrap();
        assert_eq!(store::get_run(&c, &run_id).unwrap().status, "wait_human");
        let gates = store::list_gates(&c, true).unwrap();
        assert!(gates.iter().any(|g| g.reason == "loop"), "应触发原地打转门");
    }

    #[test]
    fn normal_confidence_passes_without_gate() {
        let c = db::open_in_memory().unwrap();
        install_agent_sop(&c,
            json!([
                {"id":"n0","type":"start","config":{}},
                {"id":"n1","type":"agent_step","config":{"goal":"核对"}},
                {"id":"n2","type":"end","config":{}}
            ]),
            json!([{"from":"n0","to":"n1"},{"from":"n1","to":"n2"}]));
        let llm = FixedJsonProvider { answer: r#"{"confidence":0.9,"text":"确定"}"#.into() };
        let run_id = start_run(&c, "sop-breaker", "build", "manual", &json!({}), &DemoTools, &llm).unwrap();
        assert_eq!(store::get_run(&c, &run_id).unwrap().status, "done", "正常产物应直接完成");
        assert!(store::list_gates(&c, true).unwrap().is_empty(), "不应产生人工门");
    }

    #[test]
    fn circuit_breaker_override_resumes_run() {
        let c = db::open_in_memory().unwrap();
        install_agent_sop(&c,
            json!([
                {"id":"n0","type":"start","config":{}},
                {"id":"n1","type":"agent_step","config":{"goal":"核对"}},
                {"id":"n2","type":"end","config":{}}
            ]),
            json!([{"from":"n0","to":"n1"},{"from":"n1","to":"n2"}]));
        let llm = FixedJsonProvider { answer: r#"{"confidence":0.1,"text":"不确定"}"#.into() };
        let run_id = start_run(&c, "sop-breaker", "build", "manual", &json!({}), &DemoTools, &llm).unwrap();
        let gate = &store::list_gates(&c, true).unwrap()[0];
        assert_eq!(gate.reason, "low_confidence");
        // 人批准 → 续跑。因产物未入 outputs，重跑仍低置信度会再次停门；这里只验裁决链路通畅。
        store::decide_gate(&c, &gate.id, "approve", Some("人工确认采纳")).unwrap();
        let s = resume_after_gate(&c, &run_id, &DemoTools, &llm).unwrap();
        assert_eq!(s, "wait_human", "批准后重跑仍低置信度，再次停门待裁决");
    }

    // ---- 人工干预：暂停 / 恢复 / 接管 / 改路径（§3 v1、§5.2）----

    /// 建一条纯工具 SOP（无人工门），跑完拿到 run 后手动回退状态为 running 供干预测试。
    fn install_plain_tool_sop(c: &Connection) {
        demo_install(c).unwrap();
        let def = json!({
            "version": 1,
            "nodes": [
                {"id":"n0","type":"start","config":{}},
                {"id":"n1","type":"mcp_tool","config":{"tool":"demo:check_anomalies","args":{"anomalies":3}}},
                {"id":"n2","type":"end","config":{}}
            ],
            "edges": [{"from":"n0","to":"n1"},{"from":"n1","to":"n2"}]
        });
        let p = crate::models::SopUpsertPayload {
            id: Some("sop-control".into()), name: "干预测试".into(),
            trigger_json: "{}".into(), risk: "low".into(), owner_policy: "agent".into(),
            definition: def, expect_version: None,
            description: None,
        };
        store::upsert_sop(c, &p).unwrap();
    }

    fn running_run(c: &Connection) -> String {
        install_plain_tool_sop(c);
        let run_id = start_run(c, "sop-control", "build", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        assert_eq!(store::get_run(c, &run_id).unwrap().status, "done", "基线应跑完");
        // 测试用：回退到 running 并停在 n1（End 节点会清空游标），保留产物，模拟"运行中暂停"。
        c.execute("UPDATE runs SET status='running', current_node='n1' WHERE id=?1", params![run_id]).unwrap();
        run_id
    }

    #[test]
    fn pause_keeps_cursor_and_goes_wait_human() {
        let c = db::open_in_memory().unwrap();
        let run_id = running_run(&c);
        let before = store::get_run(&c, &run_id).unwrap();
        let s = control(&c, &run_id, "pause", None, None, &DemoTools, &MockProvider).unwrap();
        assert_eq!(s, "wait_human");
        let after = store::get_run(&c, &run_id).unwrap();
        assert_eq!(after.status, "wait_human");
        assert_eq!(after.current_node, before.current_node, "暂停不改游标（保留上下文）");
        assert_eq!(after.outputs_json, before.outputs_json, "暂停不改产物");
        let gates = store::list_gates(&c, true).unwrap();
        assert!(gates.iter().any(|g| g.run_id == run_id && g.reason == "pause"));
    }

    #[test]
    fn resume_only_releases_pause_gate_and_finishes() {
        let c = db::open_in_memory().unwrap();
        let run_id = running_run(&c);
        control(&c, &run_id, "pause", None, None, &DemoTools, &MockProvider).unwrap();
        let s = control(&c, &run_id, "resume", None, None, &DemoTools, &MockProvider).unwrap();
        assert_eq!(s, "done", "恢复后从当前步续跑到完成");
        assert!(store::list_gates(&c, true).unwrap().iter().all(|g| g.run_id != run_id), "pause 门已裁决");
    }

    #[test]
    fn resume_refuses_to_bypass_real_human_gate() {
        let c = db::open_in_memory().unwrap();
        install_plain_tool_sop(&c);
        let run_id = start_run(&c, "sop-control", "build", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        c.execute("UPDATE runs SET status='wait_human' WHERE id=?1", params![run_id]).unwrap();
        // 插一个真实人工门（非 pause）
        let sid = store::step_id_for_node(&c, &run_id, "n1").unwrap().unwrap();
        store::insert_gate(&c, &run_id, &sid, "approval", "高风险确认", None).unwrap();
        // resume 必须拒绝，不能绕过真实门
        let r = control(&c, &run_id, "resume", None, None, &DemoTools, &MockProvider);
        assert!(r.is_err(), "存在真实人工门时 resume 必须拒绝");
        assert!(r.unwrap_err().to_string().contains("真实人工门"));
    }

    #[test]
    fn takeover_marks_step_human_and_logs() {
        let c = db::open_in_memory().unwrap();
        let run_id = running_run(&c);
        let s = control(&c, &run_id, "takeover", None, Some("我来接手"), &DemoTools, &MockProvider).unwrap();
        assert_eq!(s, "wait_human");
        let sid = store::step_id_for_node(&c, &run_id, "n1").unwrap().unwrap();
        let owner: String = c.query_row("SELECT owner FROM steps WHERE id=?1", params![sid], |r| r.get(0)).unwrap();
        assert_eq!(owner, "human", "接管后当前步 owner=human");
        let gates = store::list_gates(&c, true).unwrap();
        assert!(gates.iter().any(|g| g.run_id == run_id && g.reason == "takeover"));
        let human_logs: i64 = c.query_row(
            "SELECT COUNT(*) FROM step_logs WHERE step_id=?1 AND actor='human'", params![sid], |r| r.get(0),
        ).unwrap();
        assert!(human_logs >= 1, "接管须写 actor=human 日志");
    }

    #[test]
    fn change_path_validates_target_and_keeps_context() {
        let c = db::open_in_memory().unwrap();
        let run_id = running_run(&c);
        // 非法目标节点被拒
        assert!(control(&c, &run_id, "change_path", Some("n99"), None, &DemoTools, &MockProvider).is_err());
        // 合法目标：改游标到 n2（end），outputs 保留
        let before = store::get_run(&c, &run_id).unwrap();
        let s = control(&c, &run_id, "change_path", Some("n2"), Some("跳过工具"), &DemoTools, &MockProvider).unwrap();
        assert_eq!(s, "done", "改路径到 end 后完成");
        let after = store::get_run(&c, &run_id).unwrap();
        // 比较解析后的 JSON 值而非字符串：HashMap 序列化时 key 顺序不保证稳定。
        let before_val: serde_json::Value = serde_json::from_str(&before.outputs_json).unwrap();
        let after_val: serde_json::Value = serde_json::from_str(&after.outputs_json).unwrap();
        assert_eq!(after_val, before_val, "改路径不改产物（上下文保留）");
    }

    #[test]
    fn resume_error_surfaces_note_and_error_gate() {
        let c = db::open_in_memory().unwrap();
        let run_id = running_run(&c);
        // 让验收节点无后继：advance 必报「acceptance 无后继」，无需 LLM。
        let def = json!({
            "version": 1,
            "nodes": [
                {"id":"n0","type":"start","config":{}},
                {"id":"n2","type":"acceptance","config":{"criteria":[]}}
            ],
            "edges": [{"from":"n0","to":"n2"}]
        });
        c.execute(
            "UPDATE runs SET definition_snapshot=?1, current_node='n2', status='wait_human' WHERE id=?2",
            params![def.to_string(), run_id],
        ).unwrap();
        let sid = store::step_id_for_node(&c, &run_id, "n2").unwrap().unwrap();
        let gid = {
            store::insert_gate(&c, &run_id, &sid, "pause", "暂停测试", None).unwrap();
            store::list_gates(&c, true).unwrap()[0].id.clone()
        };
        store::decide_gate(&c, &gid, "approve", None).unwrap();

        let s = resume_after_gate(&c, &run_id, &DemoTools, &MockProvider).unwrap();
        assert_eq!(s, "wait_human", "推进失败应回到 wait_human 而不是卡在 running");
        let run = store::get_run(&c, &run_id).unwrap();
        assert_eq!(run.status, "wait_human");
        let note = run.note.clone().unwrap_or_default();
        assert!(note.contains("推进失败"), "失败原因应写进 run.note：{}", note);
        let gates = store::list_gates(&c, true).unwrap();
        assert!(gates.iter().any(|g| g.run_id == run_id && g.reason == "error"), "应留一个可裁决的 error 门");
    }

    #[test]
    fn resume_review_handoff_missing_file_produces_no_error_gate() {
        let c = db::open_in_memory().unwrap();
        let run_id = running_run(&c);
        let def = json!({
            "version": 1,
            "nodes": [
                {"id":"n0","type":"start","config":{}},
                {"id":"n1","type":"mcp_tool","config":{"tool":"demo:check_anomalies","review_handoff":{
                    "mode":"paths","paths":["/definitely/missing/report/01.md"]
                }}},
                {"id":"n2","type":"end","config":{}}
            ],
            "edges": [{"from":"n0","to":"n1"},{"from":"n1","to":"n2"}]
        });
        c.execute(
            "UPDATE runs SET definition_snapshot=?1, current_node='n1', status='wait_human' WHERE id=?2",
            params![def.to_string(), run_id],
        ).unwrap();
        let sid = store::step_id_for_node(&c, &run_id, "n1").unwrap().unwrap();
        let gid = {
            store::insert_gate(&c, &run_id, &sid, "pause", "暂停测试", None).unwrap();
            store::list_gates(&c, true).unwrap()[0].id.clone()
        };
        store::decide_gate(&c, &gid, "approve", None).unwrap();

        let s = resume_after_gate(&c, &run_id, &DemoTools, &MockProvider).unwrap();
        assert_eq!(s, "done", "缺失文件不再阻断运行，应作为「无此文件」审阅项继续");
        let gates = store::list_gates(&c, true).unwrap();
        assert!(!gates.iter().any(|g| g.run_id == run_id && g.decided_at.is_none()), "不应再弹错误门");
        let out_str: String = c.query_row("SELECT output_json FROM steps WHERE id=?1", params![sid], |r| r.get(0)).unwrap();
        let out: Value = serde_json::from_str(&out_str).unwrap();
        assert_eq!(out["review_items"][0]["missing"], true);
    }

    #[test]
    fn skip_acceptance_completes_run_as_pass_with_human_trace() {
        let c = db::open_in_memory().unwrap();
        install_reject_sop(&c);
        let run_id = start_run(&c, "sop-reject", "build", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        assert_eq!(store::get_run(&c, &run_id).unwrap().status, "rejected", "基线：验收不过被打回");

        let s = control(&c, &run_id, "skip_step", None, Some("人工跳过验收"), &DemoTools, &MockProvider).unwrap();
        assert_eq!(s, "done", "跳过验收后应完成");
        let run = store::get_run(&c, &run_id).unwrap();
        assert_eq!(run.status, "done");
        assert_eq!(run.verdict.as_deref(), Some("pass"), "写了 human 通过记录应以 pass 完成");
        let acc = store::list_acceptance(&c, &run_id).unwrap();
        assert!(acc.iter().any(|a| a.checked_by == "human"), "跳过验收须留 human 通过痕迹");
    }
}

#[cfg(test)]
mod review_loop_tests {
    use super::*;
    use crate::domain::llm::MockProvider;
    use crate::infra::db;
    use serde_json::json;

    fn install_review_sop(c: &Connection, terminated_edge: bool) {
        demo_install(c).unwrap();
        let mut edges = vec![
            json!({"from":"n0","to":"rv1"}),
            json!({"from":"rv1","to":"n_end"}),
        ];
        if terminated_edge {
            edges.push(json!({"from":"rv1","to":"n_stop","when":"terminated"}));
            edges.push(json!({"from":"n_stop","to":"n_end"}));
        }
        let def = json!({
            "version": 1,
            "nodes": [
                {"id":"n0","type":"start","config":{}},
                {"id":"rv1","type":"review_loop","config":{"source":"input","items_path":"review_items"}},
                {"id":"n_stop","type":"mcp_tool","config":{"tool":"demo:check_anomalies","args":{}}},
                {"id":"n_end","type":"end","config":{}}
            ],
            "edges": edges
        });
        let p = crate::models::SopUpsertPayload {
            id: Some("sop-review".into()), name: "审阅循环测试".into(),
            trigger_json: "{}".into(), risk: "low".into(), owner_policy: "human".into(),
            definition: def, expect_version: None, description: None,
        };
        store::upsert_sop(c, &p).unwrap();
    }

    fn make_dir() -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.md"), "# 报表 A\n内容").unwrap();
        std::fs::write(dir.path().join("b.png"), b"fake-png-bytes").unwrap();
        std::fs::write(dir.path().join("c.csv"), "a,b\n1,2\n").unwrap();
        std::fs::write(dir.path().join("ignore.bin"), b"xxx").unwrap();
        let d = dir.path().to_string_lossy().into_owned();
        (dir, d)
    }

    fn approve_pending(c: &Connection, run_id: &str, decision: &str) -> String {
        let gates = store::list_gates(c, true).unwrap();
        let g = gates.iter().find(|g| g.run_id == run_id).unwrap();
        store::decide_gate(c, &g.id, decision, None).unwrap();
        resume_after_gate(c, run_id, &DemoTools, &MockProvider).unwrap()
    }

    #[test]
    fn review_loop_walks_dir_item_by_item_and_finishes() {
        let c = db::open_in_memory().unwrap();
        install_review_sop(&c, false);
        let (_dir, d) = make_dir();
        let input = json!({"review_items": [{"dir": d}]});
        let run_id = start_run(&c, "sop-review", "build", "manual", &input, &DemoTools, &MockProvider).unwrap();
        let st = store::get_review_state(&c, &run_id, "rv1").unwrap().unwrap();
        assert_eq!(st.total, 3, "只展开已知扩展名的 3 个文件，按文件名排序");
        assert_eq!(st.items[0]["title"], "a.md");
        assert_eq!(st.items[1]["title"], "b.png");
        assert_eq!(st.items[2]["title"], "c.csv");
        assert_eq!(store::get_run(&c, &run_id).unwrap().status, "wait_human");
        let g = store::list_gates(&c, true).unwrap().into_iter().find(|g| g.run_id == run_id).unwrap();
        assert_eq!(g.reason, "review_item");
        assert!(g.prompt.contains("第 1/3 项"), "prompt 应含进度：{}", g.prompt);
        assert_eq!(artifacts::list(&c, Some(&run_id), None).unwrap().len(), 1);

        assert_eq!(approve_pending(&c, &run_id, "approve"), "wait_human");
        let g = store::list_gates(&c, true).unwrap().into_iter().find(|g| g.run_id == run_id).unwrap();
        assert!(g.prompt.contains("第 2/3 项"), "第 2 项应重新暂停：{}", g.prompt);
        assert_eq!(artifacts::list(&c, Some(&run_id), None).unwrap().len(), 2);

        assert_eq!(approve_pending(&c, &run_id, "approve"), "wait_human");
        assert_eq!(artifacts::list(&c, Some(&run_id), None).unwrap().len(), 3);

        assert_eq!(approve_pending(&c, &run_id, "approve"), "done");
        assert_eq!(store::get_review_state(&c, &run_id, "rv1").unwrap().unwrap().status, "done");
    }

    #[test]
    fn review_loop_terminate_takes_terminated_branch_gracefully() {
        let c = db::open_in_memory().unwrap();
        install_review_sop(&c, true);
        let (_dir, d) = make_dir();
        let input = json!({"review_items": [{"dir": d}]});
        let run_id = start_run(&c, "sop-review", "build", "manual", &input, &DemoTools, &MockProvider).unwrap();
        assert_eq!(approve_pending(&c, &run_id, "approve"), "wait_human");
        // 第 2 项终止 → 走 when="terminated" 分支到 n_stop，run 不记 failed。
        assert_eq!(approve_pending(&c, &run_id, "reject"), "done");
        let run = store::get_run(&c, &run_id).unwrap();
        assert_eq!(run.status, "done");
        assert_ne!(run.status, "failed");
        assert_eq!(store::get_review_state(&c, &run_id, "rv1").unwrap().unwrap().status, "terminated");
        assert_eq!(artifacts::list(&c, Some(&run_id), None).unwrap().len(), 2);
        let steps = store::list_steps(&c, &run_id).unwrap();
        assert!(steps.iter().any(|s| s.node_id.as_deref() == Some("n_stop") && s.status == "done"),
            "终止分支节点应执行完成");
    }

    #[test]
    fn review_loop_terminate_without_branch_ends_partial() {
        let c = db::open_in_memory().unwrap();
        install_review_sop(&c, false);
        let (_dir, d) = make_dir();
        let input = json!({"review_items": [{"dir": d}]});
        let run_id = start_run(&c, "sop-review", "build", "manual", &input, &DemoTools, &MockProvider).unwrap();
        assert_eq!(approve_pending(&c, &run_id, "reject"), "done");
        let run = store::get_run(&c, &run_id).unwrap();
        assert_eq!(run.status, "done");
        assert_eq!(run.verdict.as_deref(), Some("partial"));
        assert!(run.note.unwrap_or_default().contains("人工终止于第 1/3 项"));
    }

    #[test]
    fn review_loop_direct_dir_from_node_config() {
        let c = db::open_in_memory().unwrap();
        demo_install(&c).unwrap();
        let (_dir, d) = make_dir();
        let def = json!({
            "version": 1,
            "nodes": [
                {"id":"n0","type":"start","config":{}},
                {"id":"rv1","type":"review_loop","config":{"dir": d, "patterns": ["png", "md"]}},
                {"id":"n_end","type":"end","config":{}}
            ],
            "edges": [{"from":"n0","to":"rv1"},{"from":"rv1","to":"n_end"}]
        });
        let p = crate::models::SopUpsertPayload {
            id: Some("sop-review-direct".into()), name: "目录直审".into(),
            trigger_json: "{}".into(), risk: "low".into(), owner_policy: "human".into(),
            definition: def, expect_version: None, description: None,
        };
        store::upsert_sop(&c, &p).unwrap();
        // run input 为空：仅靠节点配置里的 dir 展开（按文件名排序、patterns 过滤）
        let run_id = start_run(&c, "sop-review-direct", "build", "manual", &json!({}), &DemoTools, &MockProvider).unwrap();
        let st = store::get_review_state(&c, &run_id, "rv1").unwrap().unwrap();
        assert_eq!(st.total, 2);
        assert_eq!(st.items[0]["title"], "a.md");
        assert_eq!(st.items[1]["title"], "b.png");
        let owner: String = c.query_row(
            "SELECT owner FROM steps WHERE run_id=?1 AND node_id='rv1'", params![run_id], |r| r.get(0)
        ).unwrap();
        assert_eq!(owner, "human", "review_loop 是人工节点，owner 应为 human");
        let source: Option<String> = c.query_row(
            "SELECT source_path FROM artifacts WHERE run_id=?1 LIMIT 1", params![run_id], |r| r.get(0)
        ).unwrap();
        assert!(source.as_deref().is_some_and(|s| s.ends_with("a.md")), "review 产物应直引源文件");
        assert_eq!(approve_pending(&c, &run_id, "approve"), "wait_human");
        assert_eq!(approve_pending(&c, &run_id, "approve"), "done");
    }

    #[test]
    fn review_loop_path_and_limits() {
        let c = db::open_in_memory().unwrap();
        install_review_sop(&c, false);
        let (_dir, d) = make_dir();
        let input = json!({"review_items": [{"path": format!("{}/a.md", d)}]});
        let run_id = start_run(&c, "sop-review", "build", "manual", &input, &DemoTools, &MockProvider).unwrap();
        assert_eq!(store::get_review_state(&c, &run_id, "rv1").unwrap().unwrap().total, 1);
        assert_eq!(approve_pending(&c, &run_id, "approve"), "done");

        let bad = json!({"review_items": [{"path": "/nonexistent/abc.png"}]});
        let run_id = start_run(&c, "sop-review", "build", "manual", &bad, &DemoTools, &MockProvider).unwrap();
        let st = store::get_review_state(&c, &run_id, "rv1").unwrap().unwrap();
        assert_eq!(st.items[0]["missing"], true, "缺失路径也应成为审阅项");
        assert_eq!(approve_pending(&c, &run_id, "approve"), "done");
    }

    #[test]
    fn review_loop_newer_than_run_skips_stale_files() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("old.md");
        let new = dir.path().join("new.md");
        std::fs::write(&old, "# old").unwrap();
        std::fs::write(&new, "# new").unwrap();
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
        let past = std::time::UNIX_EPOCH + std::time::Duration::from_secs((now - 3600) as u64);
        std::fs::File::options().write(true).open(&old).unwrap().set_modified(past).unwrap();

        let input = json!([{"dir": dir.path().to_string_lossy()}]);
        let all = expand_review_items(&input, 10, &["md".into()], None).unwrap();
        assert_eq!(all.len(), 2);
        let fresh = expand_review_items(&input, 10, &["md".into()], Some(now - 10)).unwrap();
        assert_eq!(fresh.len(), 1);
        assert!(fresh[0]["path"].as_str().unwrap().ends_with("new.md"));
    }

    #[test]
    fn node_review_handoff_paths_resolves_cwd_and_injects_review_items() {
        struct SilentTool;
        impl ToolRunner for SilentTool {
            fn run(&self, _tool: &str, _args: &Value, _scope: &Value) -> AppResult<Value> {
                Ok(json!({"ok": true}))
            }
        }
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("report")).unwrap();
        std::fs::write(dir.path().join("report/01.md"), "# 1").unwrap();
        std::fs::write(dir.path().join("report/02.md"), "# 2").unwrap();
        let c = db::open_in_memory().unwrap();
        demo_install(&c).unwrap();
        let def = json!({
            "version": 1,
            "nodes": [
                {"id":"n0","type":"start","config":{}},
                {"id":"n1","type":"mcp_tool","config":{
                    "tool":"demo:check_anomalies",
                    "args":{"cwd": dir.path().to_string_lossy()},
                    "review_handoff":{"mode":"paths","paths":["report/01.md","report/02.md"]}
                }},
                {"id":"rv1","type":"review_loop","config":{"source":"n1","items_path":"review_items"}},
                {"id":"n_end","type":"end","config":{}}
            ],
            "edges": [{"from":"n0","to":"n1"},{"from":"n1","to":"rv1"},{"from":"rv1","to":"n_end"}]
        });
        let p = crate::models::SopUpsertPayload {
            id: Some("sop-handoff-paths".into()), name: "节点交接".into(),
            trigger_json: "{}".into(), risk: "low".into(), owner_policy: "human".into(),
            definition: def, expect_version: None, description: None,
        };
        store::upsert_sop(&c, &p).unwrap();
        let run_id = start_run(&c, "sop-handoff-paths", "build", "manual", &json!({}), &SilentTool, &MockProvider).unwrap();
        let st = store::get_review_state(&c, &run_id, "rv1").unwrap().unwrap();
        assert_eq!(st.total, 2);
        assert_eq!(st.items[0]["title"], "01.md");
        assert_eq!(st.items[1]["title"], "02.md");
    }

    #[test]
    fn node_review_handoff_paths_partial_missing_keeps_valid_items() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("ok.md"), "# ok").unwrap();
        let node = crate::domain::sop::SopNode {
            id: "n1".into(), node_type: NodeType::McpTool,
            config: json!({"review_handoff":{"mode":"paths","paths":[
                dir.path().join("ok.md").to_string_lossy(),
                dir.path().join("missing-1.md").to_string_lossy(),
                dir.path().join("missing-2.md").to_string_lossy()
            ]}}),
        };
        let mut out = json!({"ok": true});
        node_review_items(&node, &json!({}), &mut out).unwrap();
        let items = out["review_items"].as_array().unwrap();
        assert_eq!(items.len(), 3, "清单中的全部路径都应按原顺序成为审阅项");
        assert_eq!(items[0]["title"], "ok.md");
        assert!(items[0].get("missing").is_none());
        assert_eq!(items[1]["title"], "missing-1.md");
        assert_eq!(items[1]["missing"], true);
        assert_eq!(items[2]["title"], "missing-2.md");
        assert_eq!(items[2]["missing"], true);
        let expanded = expand_review_items(&out["review_items"], 10, &[], None).unwrap();
        assert_eq!(expanded.len(), 3);
        let raw = review_item_raw(expanded[1]["path"].as_str().unwrap(), "missing-1.md", true).unwrap();
        assert!(raw["artifacts"][0]["text"].as_str().unwrap().contains("无此文件"));
    }

    #[test]
    fn node_review_handoff_paths_all_missing_becomes_review_items() {
        let dir = tempfile::tempdir().unwrap();
        let node = crate::domain::sop::SopNode {
            id: "n1".into(), node_type: NodeType::McpTool,
            config: json!({"review_handoff":{"mode":"paths","paths":[
                dir.path().join("missing-1.md").to_string_lossy(),
                dir.path().join("missing-2.md").to_string_lossy()
            ]}}),
        };
        let mut out = json!({"ok": true});
        node_review_items(&node, &json!({}), &mut out).unwrap();
        let items = out["review_items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert!(items.iter().all(|i| i["missing"] == true));
    }
}
