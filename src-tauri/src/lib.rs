pub mod commands;
pub mod domain;
pub mod infra;
pub mod models;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use tauri::Manager;

use crate::domain::event_bus::{DbEventSource, EventSource};
use crate::domain::keystore::{KeyStore, MemoryKeyStore};
use crate::domain::llm::{self, LlmProvider};
use crate::domain::scheduler;
use crate::infra::app_config;
use crate::infra::db;
use crate::infra::events;
use crate::infra::tool_engine::ToolEngine;

struct SchedulerStop(Arc<AtomicBool>);
/// 密钥链实例（框架期为进程内存实现；接真实店铺时替换为 OS 密钥链，trait 不变）。
pub struct AppKeyStore(pub Arc<dyn KeyStore>);
/// LLM Provider（默认 Mock）。用 RwLock 包一层，切换 provider 时重建并替换，
/// 无需重启；调用方 get() 拿 Arc 快照，读锁不阻塞 generate。
#[derive(Clone)]
pub struct AppLlm(pub Arc<RwLock<Arc<dyn LlmProvider>>>);

impl AppLlm {
    /// 取当前 provider 的快照（Arc 克隆，读锁即时释放）。
    pub fn get(&self) -> Arc<dyn LlmProvider> {
        self.0.read().expect("llm 锁中毒").clone()
    }
    /// 重建并替换 provider（切换配置后调用，立即生效）。
    pub fn replace(&self, ks: Arc<dyn KeyStore>) {
        let next = build_llm(ks);
        *self.0.write().expect("llm 锁中毒") = next;
    }
}
/// 事件源（可插拔；当前持久化 DB 真事件源，进程内假源仅用于单测）。
pub struct AppEventSource(pub Arc<dyn EventSource>);

/// LLM 配置：优先读 llm.env（按变量名），再回退 config.json；重启生效（AppLlm 在 setup 构建一次）。
/// 凭据不进进程环境，值不回显。
fn build_llm(ks: Arc<dyn crate::domain::keystore::KeyStore>) -> Arc<dyn LlmProvider> {
    let cfg = |k: &str| app_config::config_value(k);
    let env = |k: &str| app_config::llm_env_value(k);
    let provider = env("ABI_LLM_PROVIDER")
        .or_else(|| cfg("llm.provider")).unwrap_or_default();
    // codebuddy-sse 用独立 host，与 openai-compatible 的 host/model/api_key 互不覆盖。
    let host = if provider.eq_ignore_ascii_case("codebuddy-sse") {
        env("ABI_LLM_CODEBUDDY_HOST").unwrap_or_else(|| "http://127.0.0.1:8899".into())
    } else {
        env("ABI_LLM_HOST")
            .or_else(|| cfg("llm.host")).unwrap_or_else(|| "http://127.0.0.1:11434".into())
    };
    let model = env("ABI_LLM_MODEL")
        .or_else(|| cfg("llm.model")).unwrap_or_else(|| "qwen2.5:3b".into());
    // API key 只从 llm.env 按名读，不进 config.json / 进程环境（config_set 已拒绝密钥类键名）。
    let api_key = env("ABI_LLM_API_KEY").unwrap_or_default();
    llm::from_config(&provider, &host, &model, &api_key, ks)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();
            // 后端→前端事件推送：store 状态变更后 emit，前端只当刷新提示。
            events::init(handle.clone());
            // 配置/MCP server 文件与 abi.db 同目录；须在 build_llm 之前注入。
            if let Ok(dir) = handle.path().app_data_dir() {
                app_config::set_data_dir(dir.join("abiflow"));
            }
            // LLM / secrets 凭据按变量名从 env 文件读，不注入进程环境：
            // build_llm 与 MCP stdio spawn 各自按需读取，文件写入后即刻生效。
            let stop = Arc::new(AtomicBool::new(false));
            app.manage(SchedulerStop(stop.clone()));
            let ks: Arc<dyn KeyStore> = Arc::new(MemoryKeyStore::new());
            app.manage(AppKeyStore(ks.clone()));
            let llm: Arc<dyn LlmProvider> = build_llm(ks.clone());
            let llm_state = AppLlm(Arc::new(RwLock::new(llm)));
            app.manage(llm_state.clone());
            // 真事件源：持久化到 event_inbox 表，重启不丢；IPC emit_event 也写同一张表。
            let db_path = handle.path().app_data_dir()?.join("abiflow").join("abi.db");
            let events: Arc<dyn EventSource> = Arc::new(DbEventSource::new(db_path.clone()));
            app.manage(AppEventSource(events.clone()));
            let engine = ToolEngine::new(ks);
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_secs(30));
                if stop.load(Ordering::Relaxed) {
                    break;
                }
                if let Ok(conn) = db::open(&db_path) {
                    // 每次 tick 取当前 provider（切换后立即生效，不用旧快照）。
                    let llm = llm_state.get();
                    let _ = scheduler::tick(&conn, events.as_ref(), &engine, llm.as_ref());
                }
            });
            Ok(())
        })
        .on_window_event(|app, event| {
            if let tauri::WindowEvent::Destroyed = event {
                if let Some(state) = app.try_state::<SchedulerStop>() {
                    state.0.store(true, Ordering::Relaxed);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::app::app_info,
            commands::execution::sop_list,
            commands::execution::sop_get,
            commands::execution::sop_upsert,
            commands::execution::sop_delete,
            commands::execution::builtin_tools_install,
            commands::execution::builtin_tool_install,
            commands::execution::builtin_tool_remove,
            commands::execution::builtin_tools_uninstall_all,
            commands::execution::credential_peek,
            commands::execution::secrets_present,
            commands::execution::config_get,
            commands::execution::config_set,
            commands::execution::llm_config_get,
            commands::execution::llm_config_set,
            commands::execution::llm_set_provider,
            commands::execution::llm_codebuddy_host_set,
            commands::execution::mcp_server_list,
            commands::execution::mcp_server_add,
            commands::execution::mcp_server_remove,
            commands::execution::mcp_discover,
            commands::execution::mcp_import_tools,
            commands::execution::secrets_env_path,
            commands::execution::preset_list,
            commands::execution::preset_connect,
            commands::rest_bridge::m2_import,
            commands::rest_bridge::m2_import_preset,
            commands::artifacts::artifact_list,
            commands::artifacts::artifact_read,
            commands::artifacts::artifact_export_dir_cmd,
            commands::artifacts::artifact_root_get,
            commands::artifacts::artifact_root_set,
            commands::artifacts::artifact_export_dir_get,
            commands::artifacts::artifact_export_dir_set,
            commands::execution::sop_set_enabled,
            commands::execution::schedule_set,
            commands::execution::run_start,
            commands::execution::mode_set,
            commands::execution::can_manage_grants,
            commands::execution::run_get,
            commands::execution::run_list,
            commands::execution::run_control,
            commands::execution::run_retry,
            commands::execution::run_arbitrate,
            commands::execution::gate_list,
            commands::execution::gate_archive_stale,
            commands::execution::gate_decide,
            commands::execution::dashboard_get,
            commands::execution::scheduler_tick,
            commands::execution::emit_event,
            commands::execution::demo_install,
            commands::execution::tool_list,
            commands::execution::tool_grant_list,
            commands::execution::tool_grant_set,
            commands::execution::credential_list,
            commands::execution::credential_set,
            commands::execution::credential_remove,
            commands::execution::template_create,
            commands::execution::template_list,
            commands::execution::template_export,
            commands::execution::template_import,
            commands::execution::template_params,
            commands::execution::template_reuse,
            commands::execution::correction_add,
            commands::execution::correction_list,
            commands::execution::upgrade_candidate_list,
            commands::execution::upgrade_approve,
            commands::execution::owner_decision_list,
            commands::execution::report_get,
            commands::execution::tool_upsert,
            commands::execution::tool_get,
            commands::execution::tool_remove,
            commands::execution::example_tools_install,
            commands::execution::shopify_tools_install,
            commands::execution::maintenance_sop_install,
            commands::execution::delegation_demo_install,
            commands::execution::run_as_agent,
            commands::execution::sop_parse_text,
            commands::execution::llm_status,
            commands::execution::user_list,
            commands::execution::user_current,
            commands::execution::user_add,
            commands::execution::user_login,
            commands::execution::user_logout,
            commands::execution::user_set_role,
            commands::execution::user_remove,
            commands::execution::user_update,
            commands::execution::user_reset_password,
        ])
        .run(tauri::generate_context!())
        .expect("abiFlow 启动失败");
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 冒烟：领域层建表在内存库可用，不需要 GUI 或真实数据目录。
    #[test]
    fn smoke_schema_ready() {
        let conn = infra::db::open_in_memory().expect("建表应成功");
        assert_eq!(infra::db::user_table_count(&conn).expect("统计"), 18); // v7 users + v8 event_inbox + v12 artifacts + v13 review_state
        // v0.5：放权演示 SOP 可安装，n1 为 human-owned（可放权对象）。
        let id = domain::examples::install_delegation_demo(&conn).expect("安装演示 SOP");
        assert_eq!(id, "sop-delegation-demo");
    }
}
