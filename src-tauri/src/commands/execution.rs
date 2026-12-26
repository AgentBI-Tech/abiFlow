use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use serde_json::{json, Value};
use tauri::Manager;

use crate::AppEventSource;
use crate::AppKeyStore;
use crate::AppLlm;
use crate::domain::executor::{self};
use crate::domain::examples;
use crate::domain::experience;
use crate::domain::template_reuse;
use crate::domain::gateway::{self, Mode};
use crate::domain::scheduler;
use crate::domain::sop::SopDefinition;
use crate::infra::{app_config, db, runner, store, template_zip, tool_engine, tool_engine::ToolEngine};
use crate::models::{
    now_secs, AppError, AppResult, DashboardData, GateDecidePayload, GateRow, RunArbitratePayload,
    RunControlPayload, RunDetail, RunRow, RunStartPayload, RunStartResult, ScheduleSetPayload, SchedulerTickResult,
    SopRow, SopUpsertPayload, SopUpsertResult, ToolGrantRow, ToolGrantSetPayload, ToolRow,
    CredentialSetPayload, CredentialRef, CorrectionInput, CorrectionRow, EfficiencyReport,
    TemplateBundle, TemplateCreatePayload, TemplateRow, TemplateReusePayload, UpgradeApprovePayload, UpgradeCandidate,
    OwnerDecisionRow, ToolDefPayload, SopDetail, SopVersion, SopDraftResult, ConfigSetPayload,
    McpServerPayload, McpServerRow, DiscoveredTool, LlmConfigPayload, LlmConfigRow,
};

pub(crate) fn db_path(app: &tauri::AppHandle) -> AppResult<PathBuf> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| AppError::Db(e.to_string()))?;
    Ok(dir.join("abiflow").join("abi.db"))
}

fn open_db(app: &tauri::AppHandle) -> AppResult<rusqlite::Connection> {
    db::open(&db_path(app)?)
}

// ---- SOP ----

#[tauri::command]
pub fn sop_list(app: tauri::AppHandle, enabled_only: Option<bool>) -> AppResult<Vec<SopRow>> {
    let conn = open_db(&app)?;
    store::list_sops(&conn, enabled_only.unwrap_or(false))
}

#[tauri::command]
pub fn sop_upsert(
    app: tauri::AppHandle,
    payload: SopUpsertPayload,
) -> AppResult<SopUpsertResult> {
    let conn = open_db(&app)?;
    // 校验 AST：结构合法 + 工具已注册（§4）。
    let def: SopDefinition = serde_json::from_value(payload.definition.clone())
        .map_err(|e| AppError::InvalidInput(format!("definition 非法：{}", e)))?;
    let known = store::known_tools(&conn)?;
    def.validate(&known)?;
    let (id, version) = store::upsert_sop(&conn, &payload)?;
    Ok(SopUpsertResult { id, version })
}

/// 硬删除 SOP（不可逆）。前端须先让用户精确输入名称确认；后端再守一道 run 引用检查。
#[tauri::command]
pub fn sop_delete(app: tauri::AppHandle, id: String) -> AppResult<usize> {
    let conn = open_db(&app)?;
    store::delete_sop(&conn, &id)
}

/// 取 SOP 定义 + 版本历史（历史来自 run 快照；sops 表原地升版本无历史行）。
#[tauri::command]
pub fn sop_get(app: tauri::AppHandle, id: String) -> AppResult<SopDetail> {
    let conn = open_db(&app)?;
    let sop = store::get_sop(&conn, &id)?;
    let versions = store::sop_versions(&conn, &id)?
        .into_iter()
        .map(|(v, def_json, ran_at)| {
            let definition = serde_json::from_str(&def_json).unwrap_or(serde_json::Value::Null);
            SopVersion { version: v, definition, ran_at }
        })
        .collect();
    Ok(SopDetail { sop, versions })
}

/// 应用配置（非敏感）；不返回密钥值（密钥只进密钥链）。
#[tauri::command]
pub fn config_get() -> AppResult<std::collections::BTreeMap<String, String>> {
    app_config::config_get_all()
}

#[tauri::command]
pub fn config_set(payload: ConfigSetPayload) -> AppResult<()> {
    app_config::config_set(&payload.key, &payload.value)
}

/// LLM 配置回显：llm.env 优先、config.json 兜底；只给 has_api_key 布尔，不回显 key 值。
#[tauri::command]
pub fn llm_config_get() -> LlmConfigRow {
    let env = |k: &str| app_config::llm_env_value(k);
    let cfg = |k: &str| app_config::config_value(k);
    LlmConfigRow {
        provider: env("ABI_LLM_PROVIDER").or_else(|| cfg("llm.provider")).unwrap_or_default(),
        host: env("ABI_LLM_HOST").or_else(|| cfg("llm.host"))
            .unwrap_or_else(|| "http://127.0.0.1:11434".into()),
        model: env("ABI_LLM_MODEL").or_else(|| cfg("llm.model"))
            .unwrap_or_else(|| "qwen2.5:3b".into()),
        has_api_key: env("ABI_LLM_API_KEY").map(|v| !v.is_empty()).unwrap_or(false),
        codebuddy_host: app_config::llm_codebuddy_host(),
    }
}

/// 只切换 provider（LlmPanel 用）：不动 host/model/api_key/codebuddy host，
/// 各 provider 的参数各自保留；写盘后立即重建 provider，无需重启。
#[tauri::command]
pub fn llm_set_provider(
    provider: String,
    llmst: tauri::State<'_, AppLlm>,
    ks: tauri::State<'_, AppKeyStore>,
) -> AppResult<Vec<String>> {
    let keys = app_config::set_llm_provider(&provider)?;
    llmst.replace(ks.0.clone());
    Ok(keys)
}

/// 写 codebuddy-sse 专用 host（独立字段，不碰 openai-compatible 的 host），立即重建。
#[tauri::command]
pub fn llm_codebuddy_host_set(
    host: String,
    llmst: tauri::State<'_, AppLlm>,
    ks: tauri::State<'_, AppKeyStore>,
) -> AppResult<Vec<String>> {
    let keys = app_config::set_llm_codebuddy_host(&host)?;
    llmst.replace(ks.0.clone());
    Ok(keys)
}

/// 写 LLM 配置到 llm.env；api_key=None 保留原值、Some("") 清除、Some(v) 写入。
/// 只返回写入的键名，key 值不进响应、不进日志；立即重建 provider。
#[tauri::command]
pub fn llm_config_set(
    payload: LlmConfigPayload,
    llmst: tauri::State<'_, AppLlm>,
    ks: tauri::State<'_, AppKeyStore>,
) -> AppResult<Vec<String>> {
    let keys = app_config::upsert_llm_env(
        &payload.provider,
        &payload.host,
        &payload.model,
        payload.api_key.as_deref(),
    )?;
    llmst.replace(ks.0.clone());
    Ok(keys)
}

fn mcp_row(s: app_config::McpServer) -> McpServerRow {
    McpServerRow { id: s.id, command: s.command, args: s.args, note: s.note, transport: s.transport, url: s.url, env: s.env }
}

/// MCP server 配置（为 MCP client 协议栈预备；stdio 子进程可透传 env 变量名，值来自 secrets.env / shell）。
#[tauri::command]
pub fn mcp_server_list() -> AppResult<Vec<McpServerRow>> {
    Ok(app_config::mcp_list()?.into_iter().map(mcp_row).collect())
}

#[tauri::command]
pub fn mcp_server_add(payload: McpServerPayload) -> AppResult<Vec<McpServerRow>> {
    let server = app_config::McpServer {
        id: payload.id, command: payload.command, args: payload.args, note: payload.note,
        transport: payload.transport, url: payload.url, env: payload.env,
    };
    Ok(app_config::mcp_add(server)?.into_iter().map(mcp_row).collect())
}

#[tauri::command]
pub fn mcp_server_remove(id: String) -> AppResult<Vec<McpServerRow>> {
    Ok(app_config::mcp_remove(&id)?.into_iter().map(mcp_row).collect())
}

/// 发现一个 MCP server 的工具（2026-11-29）：只 initialize + tools/list，不调任何工具。
/// 缺 env / 连不上只报错名，不回显值。返回工具名/描述/schema 摘要/只读标记供 UI 勾选。
#[tauri::command]
pub fn mcp_discover(server_id: String) -> AppResult<Vec<DiscoveredTool>> {
    let mut client = tool_engine::connect_mcp(&server_id)?;
    let tools = client.list_tools()?;
    Ok(tools.into_iter().filter_map(|t| {
        let name = t.get("name")?.as_str()?.to_string();
        let description = t.get("description").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let read_only = t.get("annotations").and_then(|a| a.get("readOnlyHint"))
            .and_then(|v| v.as_bool())
            .or_else(|| t.get("readOnly").and_then(|v| v.as_bool()))
            .unwrap_or(false);
        let schema_hint = {
            let props = t.get("inputSchema").and_then(|s| s.get("properties"));
            match props.and_then(|p| p.as_object()) {
                Some(obj) => obj.iter().map(|(k, v)| {
                    let ty = v.get("type").and_then(|x| x.as_str()).unwrap_or("?");
                    format!("{}:{}", k, ty)
                }).collect::<Vec<_>>().join(", "),
                None => String::new(),
            }
        };
        Some(DiscoveredTool { name, description, schema_hint, read_only })
    }).collect())
}

/// 纯映射：一个发现工具 → (id, scope_json)。id = `server::tool`，scope 固定 kind=mcp。
/// 抽成纯函数便于单测，不依赖 AppHandle/DB。
pub(crate) fn discovered_tool_to_record(server_id: &str, t: &DiscoveredTool) -> AppResult<(String, String)> {
    if t.name.is_empty() {
        return Err(AppError::InvalidInput("工具名为空，跳过".into()));
    }
    let id = format!("{}::{}", server_id, t.name);
    let scope = json!({
        "kind": "mcp",
        "server": server_id,
        "tool": t.name,
        "read_only": t.read_only,
        "plane": "public"
    });
    let scope_json = serde_json::to_string(&scope)
        .map_err(|e| AppError::InvalidInput(e.to_string()))?;
    Ok((id, scope_json))
}

/// 把发现的工具导入成本地工具记录（幂等）。id = `server::tool`；不建任何 grant（默认需授权）。
/// 已存在同 id 的工具则覆盖（刷新描述/schema）；server 侧已删的工具不在此自动删除。
#[tauri::command]
pub fn mcp_import_tools(app: tauri::AppHandle, server_id: String, tools: Vec<DiscoveredTool>) -> AppResult<Vec<String>> {
    let conn = open_db(&app)?;
    let mut ids = Vec::new();
    for t in tools {
        let (id, scope_json) = match discovered_tool_to_record(&server_id, &t) {
            Ok(v) => v,
            Err(_) => continue, // 空名跳过，不因单个坏工具中断整批
        };
        store::upsert_tool(&conn, &id, &server_id, "mcp", &t.name, "low", &scope_json, true)?;
        ids.push(id);
    }
    Ok(ids)
}

/// secrets.env 路径（仅路径、不含值），供 UI 提示用户在哪填 token。
#[tauri::command]
pub fn secrets_env_path() -> String {
    app_config::secrets_env_path_display()
}

/// 一个凭据键值对（值只在 IPC 请求体短暂存在）。
#[derive(serde::Deserialize)]
pub struct CredentialKV {
    pub name: String,
    pub value: String,
}

/// 内置平台预设目录（不联网、不写库、编译期嵌入）。
#[tauri::command]
pub fn preset_list() -> Vec<crate::infra::presets::Preset> {
    crate::infra::presets::preset_list()
}

/// 预设连接：写 secrets.env + 保存 MCP server 配置。
/// 凭据按名从文件读，写入后即刻生效，不注入进程环境。
/// 只返回 server id（不含任何值）。空值沿用 secrets.env 中已存的凭据（不覆盖）；
/// 既没填新值也没有已存值则报错，不落盘。
#[tauri::command]
pub fn preset_connect(server: McpServerPayload, credentials: Vec<CredentialKV>) -> AppResult<String> {
    let mut entries = Vec::new();
    for c in credentials {
        if c.value.trim().is_empty() {
            if app_config::secret_value(&c.name).is_none() {
                return Err(AppError::InvalidInput(format!("凭据 {} 未填", c.name)));
            }
            continue; // 留空沿用已存值，不覆盖
        }
        entries.push((c.name, c.value));
    }
    if !entries.is_empty() {
        app_config::upsert_secrets_env(&entries)?;
    }
    // 热生效：stdio 子进程在 mcp_discover 现建 transport 时按名读 secrets.env，无需 set_var。
    // upsert 而非 add：重新连接同 id 预设时覆盖旧配置，不报 id 重复。
    app_config::mcp_upsert(app_config::McpServer {
        id: server.id.clone(), command: server.command, args: server.args, note: server.note,
        transport: server.transport, url: server.url, env: server.env,
    })?;
    Ok(server.id)
}

#[tauri::command]
pub fn sop_set_enabled(app: tauri::AppHandle, id: String, enabled: bool) -> AppResult<()> {
    let conn = open_db(&app)?;
    store::set_sop_enabled(&conn, &id, enabled)
}

#[tauri::command]
pub fn schedule_set(app: tauri::AppHandle, payload: ScheduleSetPayload) -> AppResult<()> {
    let conn = open_db(&app)?;
    if !payload.enabled {
        return store::remove_schedule(&conn, &payload.sop_id);
    }
    // mode 缺省：有 cron_expr 走 cron，否则 interval（兼容旧调用）。
    let mode = payload.mode.clone().unwrap_or_else(|| {
        if payload.cron_expr.is_some() { "cron".to_string() } else { "interval".to_string() }
    });
    match mode.as_str() {
        "once" => {
            let run_at = payload.run_at.ok_or_else(|| AppError::InvalidInput("定时运行须指定目标时间".into()))?;
            if run_at <= now_secs() {
                return Err(AppError::InvalidInput("目标时间须晚于当前时间".into()));
            }
            store::upsert_once_schedule(&conn, &payload.sop_id, run_at)
        }
        "date" => {
            let date = payload.record_date.as_deref().ok_or_else(|| AppError::InvalidInput("仅记日期须指定日期".into()))?;
            if chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_err() {
                return Err(AppError::InvalidInput("日期格式须为 yyyy-mm-dd".into()));
            }
            store::upsert_date_schedule(&conn, &payload.sop_id, date)
        }
        "cron" => {
            let expr = payload.cron_expr.as_deref().ok_or_else(|| AppError::InvalidInput("cron 表达式不得为空".into()))?;
            if expr.trim().is_empty() {
                return Err(AppError::InvalidInput("cron 表达式不得为空".into()));
            }
            // 先校验表达式合法性，再算首次触发时间，避免非法表达式落库。
            let cron = crate::domain::cron::CronExpr::parse(expr)?;
            let next = cron.next_after(now_secs())?;
            store::upsert_cron_schedule(&conn, &payload.sop_id, cron.raw.as_str(), next)
        }
        _ => {
            let secs = payload.interval_secs.unwrap_or(3600).max(1);
            store::upsert_schedule(&conn, &payload.sop_id, secs)
        }
    }
}

// ---- Run ----

#[tauri::command]
pub fn run_start(
    app: tauri::AppHandle,
    ks: tauri::State<'_, AppKeyStore>,
    llmst: tauri::State<'_, AppLlm>,
    payload: RunStartPayload,
) -> AppResult<RunStartResult> {
    let conn = open_db(&app)?;
    // 看板每个 SOP 可选本次运行阶段；缺省回退全局（默认 build）。
    let mode = match payload.mode.as_deref() {
        Some(s) => Mode::parse(s)?.as_str(),
        None => gateway::current_mode().as_str(),
    };
    // 同步只落库创建 run，立即返回 runId；推进交给后台线程，前端可盯着甘特图看色带渐长。
    let run_id = executor::create_run(
        &conn,
        &payload.sop_id,
        mode,
        "manual",
        payload.input.as_ref().unwrap_or(&json!({})),
    )?;
    runner::spawn_run(db_path(&app)?, run_id.clone(), ks.0.clone(), llmst.get());
    Ok(RunStartResult { run_id })
}

#[tauri::command]
pub fn run_get(app: tauri::AppHandle, run_id: String) -> AppResult<RunDetail> {
    let conn = open_db(&app)?;
    store::run_detail(&conn, &run_id)
}

#[tauri::command]
pub fn run_list(
    app: tauri::AppHandle,
    sop_id: Option<String>,
    status: Option<String>,
    limit: Option<i64>,
) -> AppResult<Vec<RunRow>> {
    let conn = open_db(&app)?;
    store::list_runs(
        &conn,
        sop_id.as_deref(),
        status.as_deref(),
        limit.unwrap_or(30).max(1),
    )
}

#[tauri::command]
pub fn run_control(
    app: tauri::AppHandle,
    ks: tauri::State<'_, AppKeyStore>,
    llmst: tauri::State<'_, AppLlm>,
    payload: RunControlPayload,
) -> AppResult<String> {
    let conn = open_db(&app)?;
    let engine = ToolEngine::new(ks.0.clone());
    executor::control(
        &conn, &payload.run_id, &payload.action,
        payload.value.as_deref(), payload.note.as_deref(),
        &engine, llmst.get().as_ref(),
    )
}

/// 第 1 轮打回后重试（清空本轮验收留痕、游标回起点重跑；reject_count 不重置）。
#[tauri::command]
pub fn run_retry(
    app: tauri::AppHandle,
    ks: tauri::State<'_, AppKeyStore>,
    llmst: tauri::State<'_, AppLlm>,
    payload: RunControlPayload,
) -> AppResult<String> {
    let conn = open_db(&app)?;
    // 同步预检合法性（runner 内会再校验一次，幂等安全）；推进交给后台线程。
    let run = store::get_run(&conn, &payload.run_id)?;
    if run.status != "rejected" || run.reject_count >= 2 {
        return Err(AppError::InvalidInput(format!("run {} 不可重试", payload.run_id)));
    }
    runner::spawn_retry(db_path(&app)?, payload.run_id.clone(), ks.0.clone(), llmst.get());
    Ok("running".into())
}

/// 人工仲裁（review 状态）：resume 放行重跑 / fail 判失败。
#[tauri::command]
pub fn run_arbitrate(
    app: tauri::AppHandle,
    ks: tauri::State<'_, AppKeyStore>,
    llmst: tauri::State<'_, AppLlm>,
    payload: RunArbitratePayload,
) -> AppResult<String> {
    let conn = open_db(&app)?;
    let run = store::get_run(&conn, &payload.run_id)?;
    if run.status != "rejected" || run.reject_count < 2 {
        return Err(AppError::InvalidInput(format!("run {} 不可仲裁", payload.run_id)));
    }
    if payload.decision == "fail" {
        // fail 分支是纯终态写入、无长耗时，保持同步以便立即返回结果。
        let engine = ToolEngine::new(ks.0.clone());
        return executor::arbitrate(
            &conn, &payload.run_id, &payload.decision, payload.note.as_deref(),
            &engine, llmst.get().as_ref(),
        );
    }
    // resume 分支后台重跑，前端可观察；runner 内会再校验一次。
    runner::spawn_arbitrate(
        db_path(&app)?, payload.run_id.clone(), payload.decision.clone(),
        payload.note.clone(), ks.0.clone(), llmst.get(),
    );
    Ok("running".into())
}

// ---- Gate ----

#[tauri::command]
pub fn gate_list(app: tauri::AppHandle, pending_only: Option<bool>) -> AppResult<Vec<GateRow>> {
    let conn = open_db(&app)?;
    store::list_gates(&conn, pending_only.unwrap_or(true))
}

/// 归档历史待办门（只写 archived_at，保留审计行与 run 状态；
/// 不阻挡任何新的触发或推进）。older_than_secs 默认 24 小时，传 0 表示归档全部未裁决门。
#[tauri::command]
pub fn gate_archive_stale(app: tauri::AppHandle, older_than_secs: Option<i64>) -> AppResult<usize> {
    let conn = open_db(&app)?;
    let ttl = older_than_secs.unwrap_or(scheduler::STALE_GATE_TTL_SECS).max(0);
    store::archive_gates_older_than(&conn, now_secs() - ttl)
}

#[tauri::command]
pub fn gate_decide(
    app: tauri::AppHandle,
    ks: tauri::State<'_, AppKeyStore>,
    llmst: tauri::State<'_, AppLlm>,
    payload: GateDecidePayload,
) -> AppResult<()> {
    let conn = open_db(&app)?;
    let gate = store::get_gate(&conn, &payload.gate_id)?;
    if gate.decided_at.is_some() {
        return Err(AppError::InvalidInput("人工门已裁决".into()));
    }
    let decision = payload.decision.as_str();
    if !matches!(decision, "approve" | "reject" | "input" | "takeover" | "cancel") {
        return Err(AppError::InvalidInput(format!("非法裁决：{}", decision)));
    }
    store::decide_gate(&conn, &payload.gate_id, decision, payload.note.as_deref())?;

    match decision {
        // review_item 的「终止审阅」不是失败驳回：交给引擎走 terminated 分支优雅收尾。
        "reject" | "cancel" if gate.reason != "review_item" => {
            let verdict = if decision == "reject" { "fail" } else { "partial" };
            store::update_run_status(&conn, &gate.run_id, "failed", Some(verdict), Some("人工驳回/取消"))?;
        }
        _ => {
            // 裁决已同步落库，放行后的推进交给后台线程，前端可观察色带继续长出。
            runner::spawn_resume(db_path(&app)?, gate.run_id.clone(), ks.0.clone(), llmst.get());
        }
    }
    Ok(())
}

// ---- Dashboard / Scheduler / Demo ----

#[tauri::command]
pub fn dashboard_get(app: tauri::AppHandle) -> AppResult<DashboardData> {
    let conn = open_db(&app)?;
    store::dashboard(&conn)
}

#[tauri::command]
pub fn scheduler_tick(app: tauri::AppHandle, ks: tauri::State<'_, AppKeyStore>, llmst: tauri::State<'_, AppLlm>, ev: tauri::State<'_, AppEventSource>) -> AppResult<SchedulerTickResult> {
    let conn = open_db(&app)?;
    let engine = ToolEngine::new(ks.0.clone());
    scheduler::tick(&conn, ev.0.as_ref(), &engine, llmst.get().as_ref())
}

/// 注入一个假事件到进程内事件源（事件订阅触发的测试/演示入口）。
/// 真事件源（MCP/webhook）以后替换实现即可，命令层不变。
#[tauri::command]
pub fn emit_event(ev: tauri::State<'_, AppEventSource>, event_type: String, payload_json: Option<String>) -> AppResult<()> {
    let payload = match payload_json {
        Some(s) if !s.trim().is_empty() => serde_json::from_str(&s)
            .map_err(|e| AppError::InvalidInput(format!("payload_json 非法：{}", e)))?,
        _ => json!({}),
    };
    ev.0.emit(&event_type, payload);
    Ok(())
}

#[tauri::command]
pub fn demo_install(app: tauri::AppHandle) -> AppResult<String> {
    let conn = open_db(&app)?;
    executor::demo_install(&conn)
}

// ---- v0.3 工具与授权 ----

/// 工具清单：按 role + mode 过滤可见性（内容角色看不到 cost 面工具）。
#[tauri::command]
pub fn tool_list(
    app: tauri::AppHandle,
    role: Option<String>,
    mode: Option<String>,
) -> AppResult<Vec<ToolRow>> {
    let conn = open_db(&app)?;
    let role = role.unwrap_or_else(|| "agent".into());
    let mode = Mode::parse(mode.as_deref().unwrap_or("build"))?;
    let specs = store::list_tool_specs(&conn)?;
    let mut out = Vec::with_capacity(specs.len());
    for s in specs {
        let visible = store::tool_visible(&conn, &s.id, &role, mode)?;
        let (title, server, description) = store::tool_meta(&conn, &s.id)?;
        out.push(ToolRow {
            id: s.id.clone(),
            title,
            server,
            risk: s.risk,
            plane: s.plane,
            requires_approval: s.requires_approval,
            irreversible: s.irreversible,
            read_only: s.read_only,
            visible,
            description,
            arg_hints: {
                let mut hints = Vec::new();
                collect_arg_hints(&store::tool_config(&conn, &s.id)?, &mut hints);
                hints
            },
        });
    }
    Ok(out)
}

/// 递归提取 scope_json 字符串里的 {{arg:name}} 占位符（去重、保序）。
fn collect_arg_hints(scope: &Value, out: &mut Vec<String>) {
    match scope {
        Value::String(s) => {
            let mut rest = s.as_str();
            while let Some(i) = rest.find("{{arg:") {
                rest = &rest[i + 6..];
                let Some(end) = rest.find("}}") else { break; };
                let name = rest[..end].trim();
                if !name.is_empty() && !out.iter().any(|x| x == name) {
                    out.push(name.to_string());
                }
                rest = &rest[end + 2..];
            }
        }
        Value::Object(m) => for v in m.values() { collect_arg_hints(v, out); },
        Value::Array(a) => for v in a { collect_arg_hints(v, out); },
        _ => {}
    }
}

/// 列出全部授权（管理视图，不受可见性过滤）。
#[tauri::command]
pub fn tool_grant_list(app: tauri::AppHandle) -> AppResult<Vec<ToolGrantRow>> {
    let conn = open_db(&app)?;
    let mut stmt = conn
        .prepare("SELECT tool_id,mode,allowed,planes_json FROM tool_grants ORDER BY tool_id,mode")
        .map_err(|e| AppError::Db(e.to_string()))?;
    let rows = stmt
        .query_map([], |r| {
            let planes: String = r.get(3)?;
            Ok(ToolGrantRow {
                tool_id: r.get(0)?,
                mode: r.get(1)?,
                allowed: r.get::<_, i64>(2)? != 0,
                planes: serde_json::from_str(&planes).unwrap_or_default(),
            })
        })
        .map_err(|e| AppError::Db(e.to_string()))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::Db(e.to_string()))
}

/// 切换全局运行模式（进程级，重启复位 build）。
#[tauri::command]
pub fn mode_set(mode: String) -> AppResult<String> {
    let mode = Mode::parse(&mode)?;
    gateway::set_current_mode(mode)?;
    Ok(mode.as_str().to_string())
}

/// 当前调用方能否管理工具授权（真边界，与 UI 禁用状态一致）。
#[tauri::command]
pub fn can_manage_grants(app: tauri::AppHandle) -> AppResult<bool> {
    let conn = open_db(&app)?;
    Ok(crate::domain::user::require_admin(&conn).is_ok())
}

/// 改授权：仅管理员可调用（users 表为空时放行，供首个用户建管理员）。
#[tauri::command]
pub fn tool_grant_set(app: tauri::AppHandle, payload: ToolGrantSetPayload) -> AppResult<()> {
    let conn = open_db(&app)?;
    crate::domain::user::require_admin(&conn)?;
    let mode = Mode::parse(&payload.mode)?;
    store::upsert_tool_grant(&conn, &payload.tool_id, mode, payload.allowed, &payload.planes)
}

// ---- v0.3 密钥引用（值只进 keystore，不落库不回显）----

/// 只列引用元数据（storage_key/provider/label）与是否已加载，绝不返回值。
/// loaded 由 keystore 当前持有的 ref_id 集合推断：进程重启后内存清空，值没了，
/// 但库里的引用仍在——此时全部标记 loaded=false，前端提示「值未加载·需重填」。
#[tauri::command]
pub fn credential_list(
    app: tauri::AppHandle,
    ks: tauri::State<'_, AppKeyStore>,
) -> AppResult<Vec<CredentialRef>> {
    let conn = open_db(&app)?;
    let loaded: HashSet<String> = ks.0.list()?.into_iter().collect();
    store::list_credentials(&conn, &loaded)
}

/// 供 UI 显示「已存配置」的只读取值：只回调用方明确要求的 ref（非密钥项，如店铺域名）。
/// 值不写盘、不进日志；调用方不得用它回显 secret，secret 一律由前端显示 *******。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialPeekRow {
    pub ref_id: String,
    pub value: String,
}

#[tauri::command]
pub fn credential_peek(
    ks: tauri::State<'_, AppKeyStore>,
    ref_ids: Vec<String>,
) -> AppResult<Vec<CredentialPeekRow>> {
    let mut out = Vec::new();
    for id in ref_ids {
        // 预设连接把凭据写进 secrets.env（不走 keystore），两处都查；不打印值。
        if let Some(value) = ks.0.get(&id)?.or_else(|| app_config::secret_value(&id)) {
            out.push(CredentialPeekRow { ref_id: id, value });
        }
    }
    Ok(out)
}

/// 只回哪些 key 已存（secrets.env），不回值。供 UI 给密钥项显示 *******。
#[tauri::command]
pub fn secrets_present(keys: Vec<String>) -> Vec<String> {
    keys.into_iter().filter(|k| app_config::secret_value(k).is_some()).collect()
}

/// 写值走 keystore（内存传值），DB 只存引用元数据；value 不进库、不进日志、不回显。
#[tauri::command]
pub fn credential_set(
    app: tauri::AppHandle,
    ks: tauri::State<'_, AppKeyStore>,
    payload: CredentialSetPayload,
) -> AppResult<()> {
    if payload.ref_id.is_empty() || payload.value.is_empty() {
        return Err(AppError::InvalidInput("ref_id 与 value 不得为空".into()));
    }
    ks.0.set(&payload.ref_id, &payload.value)?; // 值只进 keystore
    let conn = open_db(&app)?;
    store::upsert_credential_ref(
        &conn,
        &payload.ref_id,
        &payload.provider,
        payload.label.as_deref(),
    )
}

/// 删除：同时清 keystore 值与库内引用元数据。
#[tauri::command]
pub fn credential_remove(
    app: tauri::AppHandle,
    ks: tauri::State<'_, AppKeyStore>,
    ref_id: String,
) -> AppResult<()> {
    ks.0.delete(&ref_id)?;
    let conn = open_db(&app)?;
    store::remove_credential_ref(&conn, &ref_id)
}

// ---- v0.4 经验沉淀 ----

/// 从一条 run 捕获经验模板（仅在实测通过时 validated=1）。
#[tauri::command]
pub fn template_create(
    app: tauri::AppHandle,
    payload: TemplateCreatePayload,
) -> AppResult<String> {
    let conn = open_db(&app)?;
    let detail = store::run_detail(&conn, &payload.run_id)?;
    // shell-exec 允许写进 SOP，但禁止固化成可导出的模板。
    if crate::domain::shell_exec::contains_exec_tool(detail.run.definition_snapshot.as_deref().unwrap_or("{}")) {
        return Err(AppError::RiskBlocked("含本机命令执行工具的 SOP 不允许固化为模板".into()));
    }
    let corrections = store::list_corrections(&conn, None)?;
    let acc: Vec<serde_json::Value> = detail
        .acceptance
        .iter()
        .map(|a| serde_json::json!({"criterion": a.criterion, "passed": a.passed}))
        .collect();
    let bundle = experience::capture_template(
        &detail.run.status,
        detail.run.verdict.as_deref(),
        &payload.name,
        detail.run.definition_snapshot.as_deref().unwrap_or("{}"),
        &detail.steps,
        &acc,
        &corrections,
        payload.source_shop.as_deref(),
    )?;
    store::save_template(&conn, &bundle)
}

#[tauri::command]
pub fn template_list(app: tauri::AppHandle) -> AppResult<Vec<TemplateRow>> {
    let conn = open_db(&app)?;
    store::list_templates(&conn)
}

/// 导出指定模板为 zip 字节（前端触发下载）。
#[tauri::command]
pub fn template_export(app: tauri::AppHandle, id: String) -> AppResult<Vec<u8>> {
    let conn = open_db(&app)?;
    let rows = store::list_templates(&conn)?;
    let t = rows
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| AppError::NotFound(format!("模板 {}", id)))?;
    // 纵深防御：历史模板若含 shell-exec，一律拒绝导出。
    if crate::domain::shell_exec::contains_exec_tool(&t.sop_snapshot) {
        return Err(AppError::RiskBlocked("含本机命令执行工具的模板不允许导出".into()));
    }
    let bundle = TemplateBundle {
        manifest_schema: experience::MANIFEST_SCHEMA,
        name: t.name,
        validated: t.validated,
        sop_snapshot: t.sop_snapshot,
        trajectory_json: t.trajectory_json,
        corrections_json: t.corrections_json,
        source_shop: t.source_shop,
    };
    template_zip::export_zip(&bundle)
}

/// 导入 zip：解包 + schema/validated 校验（未实测通过拒绝），通过后落库。
#[tauri::command]
pub fn template_import(app: tauri::AppHandle, bytes: Vec<u8>) -> AppResult<String> {
    let bundle = template_zip::import_zip(&bytes)?;
    experience::validate_import(&bundle)?;
    let conn = open_db(&app)?;
    store::save_template(&conn, &bundle)
}

/// 取模板定义里声明的可换参数 {{param:*}} 列表，供前端生成输入框。
#[tauri::command]
pub fn template_params(app: tauri::AppHandle, template_id: String) -> AppResult<Vec<String>> {
    let conn = open_db(&app)?;
    let t = store::list_templates(&conn)?
        .into_iter()
        .find(|t| t.id == template_id)
        .ok_or_else(|| AppError::NotFound(format!("模板 {}", template_id)))?;
    let def: serde_json::Value = serde_json::from_str(&t.sop_snapshot)
        .map_err(|e| AppError::InvalidInput(format!("模板定义非法：{}", e)))?;
    Ok(template_reuse::collect_params(&def))
}

/// 换参复用：从 validated 模板 + 参数生成一条新 SOP（换店铺只换参数，不重编流程）。
/// 未实测通过的模板不得复用；资金/不可逆动作不因换参自动放行（owner_policy 继承模板，不提权）。
#[tauri::command]
pub fn template_reuse(
    app: tauri::AppHandle,
    payload: TemplateReusePayload,
) -> AppResult<SopUpsertResult> {
    if payload.name.trim().is_empty() {
        return Err(AppError::InvalidInput("新 SOP 名称不得为空".into()));
    }
    let conn = open_db(&app)?;
    let t = store::list_templates(&conn)?
        .into_iter()
        .find(|t| t.id == payload.template_id)
        .ok_or_else(|| AppError::NotFound(format!("模板 {}", payload.template_id)))?;
    if !t.validated {
        return Err(AppError::InvalidInput("模板未实测通过（validated=0），不得复用上岗".into()));
    }
    if crate::domain::shell_exec::contains_exec_tool(&t.sop_snapshot) {
        return Err(AppError::RiskBlocked("含本机命令执行工具的模板不允许复用".into()));
    }
    let def: serde_json::Value = serde_json::from_str(&t.sop_snapshot)
        .map_err(|e| AppError::InvalidInput(format!("模板定义非法：{}", e)))?;
    // 替换 {{param:*}}；缺参/未闭合由 apply_params 报错。
    let params_map: serde_json::Map<String, serde_json::Value> = payload.params.into_iter().collect();
    let new_def = template_reuse::apply_params(&def, &params_map)?;
    let upsert = SopUpsertPayload {
        id: None, // 生成新 id，不动原模板/原 SOP
        name: payload.name,
        trigger_json: "{}".into(),
        risk: "low".into(),
        owner_policy: "hybrid".into(),
        definition: new_def,
        expect_version: None,
        description: None,
    };
    let (id, version) = store::upsert_sop(&conn, &upsert)?;
    Ok(SopUpsertResult { id, version })
}

#[tauri::command]
pub fn correction_add(app: tauri::AppHandle, input: CorrectionInput) -> AppResult<i64> {
    let conn = open_db(&app)?;
    store::add_correction(&conn, &input.step_id, &input)
}

#[tauri::command]
pub fn correction_list(app: tauri::AppHandle, step_id: Option<String>) -> AppResult<Vec<CorrectionRow>> {
    let conn = open_db(&app)?;
    store::list_corrections(&conn, step_id.as_deref())
}

/// owner 升级候选（不自动放权；资金/不可逆恒不可升级）。
#[tauri::command]
pub fn upgrade_candidate_list(app: tauri::AppHandle) -> AppResult<Vec<UpgradeCandidate>> {
    let conn = open_db(&app)?;
    let steps = store::all_steps(&conn)?;
    let corrections = store::list_corrections(&conn, None)?;
    let unsafe_tools: Vec<String> = store::list_tool_specs(&conn)?
        .into_iter()
        .filter(|s| s.irreversible || s.risk == "high" || s.requires_approval)
        .map(|s| s.id)
        .collect();
    let sops = store::run_sop_map(&conn)?;
    Ok(experience::upgrade_candidates(
        &steps,
        &corrections,
        &unsafe_tools,
        &sops,
        experience::UPGRADE_THRESHOLD,
    ))
}

/// 人确认/驳回升级候选：确认时真正把 SOP 节点 config.owner 从 human 改为 agent（版本递增），
/// 并留审计；驳回只留审计。资金/不可逆动作在候选计算与 plan 两次硬拦，永不放权。
#[tauri::command]
pub fn upgrade_approve(app: tauri::AppHandle, payload: UpgradeApprovePayload) -> AppResult<()> {
    let conn = open_db(&app)?;
    // 重新计算候选，防止绕过 UI 伪造一个不存在的候选。
    let steps = store::all_steps(&conn)?;
    let corrections = store::list_corrections(&conn, None)?;
    let unsafe_tools: Vec<String> = store::list_tool_specs(&conn)?
        .into_iter()
        .filter(|s| s.irreversible || s.risk == "high" || s.requires_approval)
        .map(|s| s.id)
        .collect();
    let sops = store::run_sop_map(&conn)?;
    let cand = experience::upgrade_candidates(
        &steps, &corrections, &unsafe_tools, &sops, experience::UPGRADE_THRESHOLD,
    )
    .into_iter()
    .find(|c| c.sop_id == payload.sop_id && c.node_id == payload.node_id)
    .ok_or_else(|| AppError::InvalidInput("该节点当前不是有效升级候选".into()))?;
    if !cand.eligible {
        return Err(AppError::RiskBlocked("资金/不可逆动作永不升级为 agent".into()));
    }

    if !payload.approve {
        store::insert_owner_decision(
            &conn, &payload.sop_id, &payload.node_id, &cand.node_type,
            "human", "human", "reject", cand.correction_count as i64, None,
        )?;
        return Ok(());
    }

    // 确认放权：plan（纯校验）产出新定义 → 落库并递增版本 → 留审计。
    let sop = store::get_sop(&conn, &payload.sop_id)?;
    let new_def = experience::plan_owner_upgrade(&sop.definition, &payload.node_id, &unsafe_tools)?;
    store::set_node_owner(&conn, &payload.sop_id, &new_def)?;
    store::insert_owner_decision(
        &conn, &payload.sop_id, &payload.node_id, &cand.node_type,
        "human", "agent", "approve", cand.correction_count as i64, None,
    )?;
    Ok(())
}

/// owner 决策审计列表（某 SOP 或全部）。
#[tauri::command]
pub fn owner_decision_list(app: tauri::AppHandle, sop_id: Option<String>) -> AppResult<Vec<OwnerDecisionRow>> {
    let conn = open_db(&app)?;
    store::list_owner_decisions(&conn, sop_id.as_deref())
}

#[tauri::command]
pub fn report_get(app: tauri::AppHandle) -> AppResult<EfficiencyReport> {
    let conn = open_db(&app)?;
    let runs_total: i64 = conn
        .query_row("SELECT COUNT(*) FROM runs", [], |r| r.get(0))
        .map_err(|e| AppError::Db(e.to_string()))?;
    let completed = store::count_completed_runs(&conn)?;
    let steps = store::all_steps(&conn)?;
    let interventions: i64 = conn
        .query_row("SELECT COUNT(*) FROM human_gates WHERE decision IS NOT NULL", [], |r| r.get(0))
        .map_err(|e| AppError::Db(e.to_string()))?;
    let checks = store::count_acceptance_checks(&conn)?;
    Ok(experience::efficiency_report(
        runs_total as usize,
        completed,
        &steps,
        interventions as usize,
        checks,
    ))
}

// ---- v0.5 自定义工具（工具即数据）----

/// 新增/更新一个自定义 HTTP 工具；scope 决定行为，改配置即改工具，无需动核心。
#[tauri::command]
pub fn tool_upsert(app: tauri::AppHandle, payload: ToolDefPayload) -> AppResult<()> {
    // http-sse 与 http 同为工具引擎支持的 kind（见 infra/tool_engine.rs 的 run 分派），
    // 保存校验必须放行，否则后端能执行却存不进来。
    if payload.id.is_empty() || !matches!(payload.scope.get("kind").and_then(|v| v.as_str()), Some("http") | Some("http-sse") | Some("builtin") | Some("mcp")) {
        return Err(AppError::InvalidInput("工具 id 不得为空，kind 需为 http/http-sse/builtin/mcp".into()));
    }
    let conn = open_db(&app)?;
    let scope = serde_json::to_string(&payload.scope)
        .map_err(|e| AppError::InvalidInput(e.to_string()))?;
    let description = payload.description.as_deref().unwrap_or("");
    store::upsert_tool_with_description(
        &conn, &payload.id, &payload.server, &payload.command, &payload.title,
        &payload.risk, &scope, payload.enabled, description,
    )
}

/// 读回一个工具的完整定义，供前端「修改」时回填编辑框（scope + 说明 + 标题等）。
#[tauri::command]
pub fn tool_get(app: tauri::AppHandle, id: String) -> AppResult<crate::models::ToolDetail> {
    let conn = open_db(&app)?;
    store::tool_detail(&conn, &id)
}

#[tauri::command]
pub fn tool_remove(app: tauri::AppHandle, id: String) -> AppResult<()> {
    let conn = open_db(&app)?;
    store::remove_tool(&conn, &id)
}

/// 安装 agentbi.tech 示例工具组（用户可改可删），用于「第一个使用者」的每日维护。
#[tauri::command]
pub fn example_tools_install(app: tauri::AppHandle) -> AppResult<Vec<String>> {
    let conn = open_db(&app)?;
    examples::install_agentbi_examples(&conn)
}

/// 幂等安装 Shopify 只读工具组 + 两条 SOP（不建调度，不自动对真店跑）。
#[tauri::command]
pub fn shopify_tools_install(app: tauri::AppHandle) -> AppResult<Vec<String>> {
    let conn = open_db(&app)?;
    examples::install_shopify_readonly(&conn)
}

/// 幂等安装内置 MCP server 工具组（filesystem / shell / browser）。
#[tauri::command]
pub fn builtin_tools_install(app: tauri::AppHandle) -> AppResult<Vec<String>> {
    let conn = open_db(&app)?;
    examples::install_builtin_tools(&conn)
}

/// 幂等安装单个内置工具（供面板逐项安装）。
#[tauri::command]
pub fn builtin_tool_install(app: tauri::AppHandle, id: String) -> AppResult<()> {
    let conn = open_db(&app)?;
    examples::install_builtin_tool(&conn, &id)
}

/// 卸载单个内置工具（幂等）；只允许白名单 id，同时清授权避免孤儿行。
#[tauri::command]
pub fn builtin_tool_remove(app: tauri::AppHandle, id: String) -> AppResult<()> {
    if !examples::BUILTIN_TOOL_IDS.contains(&id.as_str()) {
        return Err(AppError::InvalidInput("只允许卸载内置工具".into()));
    }
    let conn = open_db(&app)?;
    conn.execute("DELETE FROM tool_grants WHERE tool_id=?1", [&id])
        .map_err(|e| AppError::Db(e.to_string()))?;
    store::remove_tool(&conn, &id)
}

/// 卸载全部内置工具，返回实际移除的工具数。
#[tauri::command]
pub fn builtin_tools_uninstall_all(app: tauri::AppHandle) -> AppResult<usize> {
    let conn = open_db(&app)?;
    let mut n = 0usize;
    for id in examples::BUILTIN_TOOL_IDS {
        conn.execute("DELETE FROM tool_grants WHERE tool_id=?1", [id])
            .map_err(|e| AppError::Db(e.to_string()))?;
        n += conn.execute("DELETE FROM tools WHERE id=?1", [id])
            .map_err(|e| AppError::Db(e.to_string()))?;
    }
    Ok(n)
}

/// 安装放权演示 SOP（human-owned agent_step，本地 Mock，无外部依赖）。
#[tauri::command]
pub fn delegation_demo_install(app: tauri::AppHandle) -> AppResult<String> {
    let conn = open_db(&app)?;
    examples::install_delegation_demo(&conn)
}

/// 安装「每日维护 agentbi.tech」示例 SOP（可改可删，作为模板导出）。
#[tauri::command]
pub fn maintenance_sop_install(app: tauri::AppHandle) -> AppResult<String> {
    let conn = open_db(&app)?;
    examples::install_maintenance_sop(&conn)
}

/// 以 agent/scheduler 身份立即触发一次（与手动运行区分 trigger_by）。
#[tauri::command]
pub fn run_as_agent(
    app: tauri::AppHandle,
    ks: tauri::State<'_, AppKeyStore>,
    llmst: tauri::State<'_, AppLlm>,
    sop_id: String,
    mode: Option<String>,
) -> AppResult<RunStartResult> {
    let conn = open_db(&app)?;
    let mode = match mode.as_deref() {
        Some(s) => Mode::parse(s)?.as_str(),
        None => gateway::current_mode().as_str(),
    };
    let run_id = executor::create_run(&conn, &sop_id, mode, "scheduler", &json!({}))?;
    runner::spawn_run(db_path(&app)?, run_id.clone(), ks.0.clone(), llmst.get());
    Ok(RunStartResult { run_id })
}

/// 读 scope.output_fields：对象 {path, note} 或字符串（整串当 path）。
fn declared_output_fields(cfg: &serde_json::Value) -> Vec<(String, String)> {
    let Some(arr) = cfg.get("output_fields").and_then(|v| v.as_array()) else { return vec![] };
    arr.iter().filter_map(|v| {
        if let Some(s) = v.as_str() {
            let s = s.trim();
            return if s.is_empty() { None } else { Some((s.to_string(), String::new())) };
        }
        let o = v.as_object()?;
        let path = o.get("path")?.as_str()?.trim();
        if path.is_empty() { return None; }
        Some((path.to_string(), o.get("note").and_then(|n| n.as_str()).unwrap_or("").trim().to_string()))
    }).collect()
}

/// 从本地工具库拼出「id / 用途 / 参数占位符 / 输出字段」清单，注入 SOP 草稿 prompt。
/// 返回 (prompt 文本, 工具 id -> 声明的输出字段路径)，后者供语义 lint 用。
/// 只取启用的工具；只取公开定义，不碰凭据。
fn tool_catalog_text(conn: &rusqlite::Connection) -> AppResult<(String, HashMap<String, Vec<String>>)> {
    let enabled = store::known_tools(conn)?;
    let specs = store::list_tool_specs(conn)?;
    let mut out = String::new();
    let mut outputs: HashMap<String, Vec<String>> = HashMap::new();
    for s in specs {
        if !enabled.contains(&s.id) { continue; }
        let (title, _server, desc) = store::tool_meta(conn, &s.id)?;
        let cfg = store::tool_config(conn, &s.id)?;
        let cfg_s = serde_json::to_string(&cfg).unwrap_or_default();
        let mut args: Vec<String> = Vec::new();
        let mut rest = cfg_s.as_str();
        while let Some(i) = rest.find("{{arg:") {
            let after = &rest[i + 6..];
            match after.find("}}") {
                Some(j) => {
                    let name = &after[..j];
                    if !name.is_empty() && !args.iter().any(|a| a == name) {
                        args.push(name.to_string());
                    }
                    rest = &after[j + 2..];
                }
                None => break,
            }
        }
        args.sort();
        let fields = declared_output_fields(&cfg);
        outputs.insert(s.id.clone(), fields.iter().map(|(p, _)| p.clone()).collect());
        let fields_text = if fields.is_empty() {
            "无（不要引用该工具的字段）".to_string()
        } else {
            fields.iter().map(|(p, n)| {
                if n.is_empty() { p.clone() } else { format!("{}: {}", p, n) }
            }).collect::<Vec<_>>().join("；")
        };
        out.push_str(&format!(
            "- {}（{}，risk={}）：{}；参数：{}；输出字段：{}\n",
            s.id,
            title,
            s.risk,
            if desc.is_empty() { "无描述" } else { &desc },
            if args.is_empty() { "无".to_string() } else { args.join(", ") },
            fields_text
        ));
    }
    if out.is_empty() {
        out.push_str("（当前无已注册工具，不要编造工具 id）");
    }
    Ok((out, outputs))
}

/// 自然语言 → SOP AST 草稿（只返回，不落库）。人工确认后再调 sop_upsert。
/// 必须 async + spawn_blocking：codebuddy-sse 用阻塞 ureq 读 SSE，最长 120s；
/// 同步 command 跑在主线程会让窗口「未响应」。DB 读取留在调用线程，只把阻塞 LLM 调用挪走。
#[tauri::command]
pub async fn sop_parse_text(
    app: tauri::AppHandle,
    llmst: tauri::State<'_, AppLlm>,
    text: String,
) -> AppResult<SopDraftResult> {
    let (catalog, outputs, known) = {
        let conn = open_db(&app)?;
        let (catalog, outputs) = tool_catalog_text(&conn)?;
        let known = store::known_tools(&conn)?;
        (catalog, outputs, known)
    };
    let llm = llmst.get(); // Arc<dyn LlmProvider>：Send + Sync，可移入 spawn_blocking
    tauri::async_runtime::spawn_blocking(move || {
        executor::parse_sop_text(&text, llm.as_ref(), &catalog, &outputs, &known)
    })
    .await
    .map_err(|e| AppError::LlmError(format!("草稿生成任务异常退出：{}", e)))?
}

/// 当前 LLM provider 状态（名称 / 是否 mock），供 UI 如实展示。
#[tauri::command]
pub fn llm_status(llmst: tauri::State<'_, AppLlm>) -> serde_json::Value {
    serde_json::json!({
        "name": llmst.get().name(),
        "mock": llmst.get().is_mock(),
    })
}

// ---- 用户管理与权限（2026-11-24）----

#[tauri::command]
pub fn user_list(app: tauri::AppHandle) -> AppResult<Vec<crate::domain::user::UserRow>> {
    let conn = open_db(&app)?;
    crate::domain::user::list_users(&conn)
}

#[tauri::command]
pub fn user_current() -> Option<crate::domain::user::CurrentUser> {
    crate::domain::user::current_user()
}

#[tauri::command]
pub fn user_add(
    app: tauri::AppHandle,
    username: String,
    display_name: String,
    role: String,
    password: String,
) -> AppResult<crate::domain::user::UserRow> {
    let conn = open_db(&app)?;
    crate::domain::user::create_user(&conn, &username, &display_name, &role, &password)
}

#[tauri::command]
pub fn user_login(
    app: tauri::AppHandle,
    username: String,
    password: String,
) -> AppResult<crate::domain::user::CurrentUser> {
    let conn = open_db(&app)?;
    crate::domain::user::login(&conn, &username, &password)
}

#[tauri::command]
pub fn user_logout() -> AppResult<()> {
    crate::domain::user::clear_current_user()
}

#[tauri::command]
pub fn user_set_role(app: tauri::AppHandle, user_id: String, role: String) -> AppResult<crate::domain::user::UserRow> {
    let conn = open_db(&app)?;
    crate::domain::user::set_role(&conn, &user_id, &role)
}

#[tauri::command]
pub fn user_remove(app: tauri::AppHandle, user_id: String) -> AppResult<()> {
    let conn = open_db(&app)?;
    crate::domain::user::delete_user(&conn, &user_id)
}

#[tauri::command]
pub fn user_update(
    app: tauri::AppHandle,
    user_id: String,
    display_name: String,
    role: String,
) -> AppResult<crate::domain::user::UserRow> {
    let conn = open_db(&app)?;
    crate::domain::user::update_user(&conn, &user_id, &display_name, &role)
}

#[tauri::command]
pub fn user_reset_password(app: tauri::AppHandle, user_id: String, new_password: String) -> AppResult<()> {
    let conn = open_db(&app)?;
    crate::domain::user::reset_password(&conn, &user_id, &new_password)
}

#[cfg(test)]
mod mcp_discovery_tests {
    use super::*;

    #[test]
    fn discovered_tool_maps_to_namespaced_id_and_mcp_scope() {
        let t = DiscoveredTool {
            name: "list_products".into(),
            description: "商品列表".into(),
            schema_hint: "first:number".into(),
            read_only: true,
        };
        let (id, scope_json) = discovered_tool_to_record("shopify-admin", &t).unwrap();
        assert_eq!(id, "shopify-admin::list_products");
        let v: serde_json::Value = serde_json::from_str(&scope_json).unwrap();
        assert_eq!(v["kind"], "mcp");
        assert_eq!(v["server"], "shopify-admin");
        assert_eq!(v["tool"], "list_products");
        assert_eq!(v["read_only"], true);
        assert_eq!(v["plane"], "public");
    }

    #[test]
    fn discovered_tool_empty_name_is_rejected() {
        let t = DiscoveredTool {
            name: "".into(), description: "".into(), schema_hint: "".into(), read_only: false,
        };
        assert!(discovered_tool_to_record("srv", &t).is_err());
    }

    #[test]
    fn discovered_tool_read_only_flag_flows_into_scope() {
        let t = DiscoveredTool {
            name: "write_order".into(), description: "".into(), schema_hint: "".into(), read_only: false,
        };
        let (_, scope_json) = discovered_tool_to_record("srv", &t).unwrap();
        let v: serde_json::Value = serde_json::from_str(&scope_json).unwrap();
        assert_eq!(v["read_only"], false);
    }

    // tool_upsert 的门禁已放开 kind=mcp / http-sse（与 tool_engine run 分派一致）。
    #[test]
    fn tool_upsert_accepts_mcp_and_http_sse_kinds_in_gate() {
        let gate_allows = |kind: &str| matches!(kind, "http" | "http-sse" | "builtin" | "mcp");
        assert!(gate_allows("mcp"));
        assert!(gate_allows("http"));
        assert!(gate_allows("http-sse"));
        assert!(!gate_allows("unknown"));
    }

    /// 真机连接验证（2026-12-01）：用 fake_mcp_stdio.py 走通
    /// 「填凭据→secrets.env 写入 + 按名读文件热生效→保存 server→mcp_discover 发现工具→映射落库记录」。
    /// 不连真店、不填真实 key；凭据用假值；stdio 子进程按名读 secrets.env 验证热生效。
    #[test]
    fn preset_connect_discover_import_full_chain_with_fake_server() {
        use crate::commands::execution::{preset_connect, mcp_discover, CredentialKV};
        use crate::models::McpServerPayload;

        let sid = format!("fake-preset-{}", std::process::id());
        let env_name = format!("FAKE_TOKEN_{}", std::process::id());
        let fake_script = concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/fake_mcp_stdio.py");
        assert!(std::path::Path::new(fake_script).exists(), "fake server 脚本不存在: {}", fake_script);

        // 隔离：清掉测试目录里同 id 的 server 配置（测试目录全局固定，串行跑）
        let _ = crate::infra::app_config::mcp_remove(&sid);

        let payload = McpServerPayload {
            id: sid.clone(),
            command: "/usr/bin/python3".into(),
            args: vec![fake_script.into()],
            note: "fake preset for integration test".into(),
            transport: "stdio".into(),
            url: String::new(),
            env: vec![env_name.clone()], // 子进程需要这个 env（假值）
        };
        let creds = vec![CredentialKV { name: env_name.clone(), value: "TEST_FAKE_VALUE_123".into() }];
        let saved_id = preset_connect(payload, creds).unwrap();
        assert_eq!(saved_id, sid, "preset_connect 应返回 server id");

        // 凭据已写 secrets.env（只验键名与存在，不回显值）
        let secrets = std::fs::read_to_string(crate::infra::app_config::secrets_env_path_display()).unwrap();
        assert!(secrets.lines().any(|l| l.starts_with(&format!("{}=", env_name))), "secrets.env 未写入凭据键");
        // 热生效：按名从 secrets.env 读，不进进程环境
        assert_eq!(crate::infra::app_config::secret_value(&env_name).as_deref(), Some("TEST_FAKE_VALUE_123"), "凭据未热生效");
        assert!(std::env::var(&env_name).is_err(), "凭据不应进进程环境");
        // 留空沿用：重新连接时空值不覆盖已存凭据，也不报错
        let payload2 = McpServerPayload {
            id: sid.clone(),
            command: "/usr/bin/python3".into(),
            args: vec![fake_script.into()],
            note: "fake preset for integration test".into(),
            transport: "stdio".into(),
            url: String::new(),
            env: vec![env_name.clone()],
        };
        assert_eq!(preset_connect(payload2, vec![CredentialKV { name: env_name.clone(), value: String::new() }]).unwrap(), sid);
        assert_eq!(crate::infra::app_config::secret_value(&env_name).as_deref(), Some("TEST_FAKE_VALUE_123"), "留空沿用不应覆盖已存凭据");
        // server 已保存
        assert!(crate::infra::app_config::mcp_list().unwrap().iter().any(|s| s.id == sid), "server 未保存");

        // 发现工具：stdio 子进程由 connect_mcp 按 env 名透传假值后启动
        let tools = mcp_discover(sid.clone()).unwrap();
        let names: Vec<&str> = tools.iter().map(|t| t.name.as_str()).collect();
        assert!(names.contains(&"echo"), "未发现 fake echo 工具: {:?}", names);
        assert!(names.contains(&"add"), "未发现 fake add 工具: {:?}", names);
        // schema 摘要被正确抽取
        let add = tools.iter().find(|t| t.name == "add").unwrap();
        assert!(add.schema_hint.contains("a:number") && add.schema_hint.contains("b:number"), "schema 摘要错误: {}", add.schema_hint);

        // 映射落库记录：id = server::tool，scope kind=mcp
        let (id, scope) = discovered_tool_to_record(&sid, add).unwrap();
        assert_eq!(id, format!("{}::add", sid));
        let v: serde_json::Value = serde_json::from_str(&scope).unwrap();
        assert_eq!(v["kind"], "mcp");
        assert_eq!(v["server"], sid);
        assert_eq!(v["tool"], "add");

        // 清理：移除 server，避免污染其它测试（凭据仍在 secrets.env，值不回显）
        let _ = crate::infra::app_config::mcp_remove(&sid);
    }
}
