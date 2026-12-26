use rusqlite::Connection;

use crate::domain::cron::CronExpr;
use crate::domain::event_bus::EventSource;
use crate::domain::gateway;
use crate::domain::executor::{self, ToolRunner};
use crate::domain::llm::LlmProvider;
use crate::infra::store;
use crate::models::{now_secs, AppResult, SchedulerTickResult};

/// 历史待办门自动归档阈值：超过 24 小时未裁决的门退出待办队列（审计行保留），
/// 绝不影响到期调度触发，也不替用户做批准/驳回决定。
pub const STALE_GATE_TTL_SECS: i64 = 86400;

/// 计算某到期项的下次触发时间：cron 模式用表达式求下一次匹配，否则 now + interval_secs。
fn next_run_at(interval_secs: i64, cron_expr: Option<&str>, now: i64) -> AppResult<i64> {
    match cron_expr {
        Some(expr) => CronExpr::parse(expr)?.next_after(now),
        None => Ok(now + interval_secs.max(1)),
    }
}

/// 判断 SOP 是否订阅了某事件。trigger_json 形如 {"type":"event","event":"new_order"}。
/// 解析失败 / 缺字段 / 非 event 类型一律视为不订阅（保守）。
fn subscribes_to(trigger_json: &str, event_type: &str) -> bool {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(trigger_json) else {
        return false;
    };
    v.get("type").and_then(|s| s.as_str()) == Some("event")
        && v.get("event").and_then(|s| s.as_str()) == Some(event_type)
}

/// 事件触发：消费事件队列，对每个事件找到订阅它的启用 SOP，启动 run。
/// 事件→run 与 cron 走同一个 start_run（build 模式、risk/人工门不变），只是 trigger_by="event"。
fn trigger_from_events(
    conn: &Connection,
    events: &dyn EventSource,
    tools: &dyn ToolRunner,
    llm: &dyn LlmProvider,
    started: &mut Vec<String>,
    errors: &mut Vec<String>,
) -> AppResult<()> {
    let evts = events.drain();
    if evts.is_empty() {
        return Ok(());
    }
    let sops = store::list_sops(conn, true)?; // 只启用
    for event in evts {
        for sop in &sops {
            if !subscribes_to(&sop.trigger_json, &event.event_type) {
                continue;
            }
            let input = serde_json::json!({
                "event_type": event.event_type,
                "payload": event.payload,
                "occurred_at": event.occurred_at,
            });
            match executor::start_run(
                conn,
                &sop.id,
                gateway::current_mode().as_str(),
                "event",
                &input,
                tools,
                llm,
            ) {
                Ok(run_id) => started.push(run_id),
                Err(e) => errors.push(format!("事件 {} → SOP {}: {}", event.event_type, sop.id, e)),
            }
        }
    }
    Ok(())
}

/// 扫描到期调度 + 消费事件队列，触发 run。
/// 每个 due 项：先标记 running 防重入，触发后按结果回写下一次时间。
pub fn tick(
    conn: &Connection,
    events: &dyn EventSource,
    tools: &dyn ToolRunner,
    llm: &dyn LlmProvider,
) -> AppResult<SchedulerTickResult> {
    let now = now_secs();
    let mut started = Vec::new();
    let mut errors = Vec::new();

    // 本次是本次，历史是历史：旧待办门只归档出待办队列，不阻挡任何到期/手动触发。
    let _ = store::archive_gates_older_than(conn, now - STALE_GATE_TTL_SECS)?;

    // 第二类触发：先消费事件（事件无 next_run_at，不走 schedules 表）。
    trigger_from_events(conn, events, tools, llm, &mut started, &mut errors)?;

    // 第一类触发：interval / cron / once due（date 仅记日期，永不到期）。
    let due = store::list_due_schedules(conn, now)?;
    for due_item in due {
        let sop_id = &due_item.sop_id;
        if due_item.mode == "date" {
            continue;
        }
        // 一次性定时触发后整行删除，不计算下次时间；其余模式按日历对齐或 now+间隔推进。
        let is_once = due_item.mode == "once";
        let next = if is_once {
            now
        } else {
            match next_run_at(due_item.interval_secs, due_item.cron_expr.as_deref(), now) {
                Ok(n) => n,
                Err(e) => {
                    errors.push(format!("{}: cron 表达式非法：{}", sop_id, e));
                    continue;
                }
            }
        };
        // 占位标记：本次 tick 期间该项不再被选中。
        store::mark_schedule(conn, sop_id, next, now, "running")?;
        match executor::start_run(
            conn,
            sop_id,
            gateway::current_mode().as_str(),
            "scheduler",
            &serde_json::json!({}),
            tools,
            llm,
        ) {
            Ok(run_id) => {
                started.push(run_id);
                if is_once {
                    store::remove_schedule(conn, sop_id)?;
                } else {
                    store::mark_schedule(conn, sop_id, next, now, "idle")?;
                }
            }
            Err(e) => {
                errors.push(format!("{}: {}", sop_id, e));
                if is_once {
                    // 用户拍板：一次性任务失败也清除，不重试。
                    store::remove_schedule(conn, sop_id)?;
                } else {
                    store::mark_schedule(conn, sop_id, next, now, "error")?;
                }
            }
        }
    }
    Ok(SchedulerTickResult { started, errors })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::event_bus::{DbEventSource, InMemoryEventSource};
    use crate::domain::executor::DemoTools;
    use crate::domain::llm::MockProvider;
    use crate::infra::db;
    use crate::infra::store;
    use crate::models::SopUpsertPayload;

    #[test]
    fn tick_starts_due_schedule_once() {
        let c = db::open_in_memory().unwrap();
        executor::demo_install(&c).unwrap();
        let llm = MockProvider;
        let src = InMemoryEventSource::new();
        // 把 next_run_at 提前到过去。
        c.execute("UPDATE schedules SET next_run_at=1", []).unwrap();
        let r = tick(&c, &src, &DemoTools, &llm).unwrap();
        assert_eq!(r.started.len(), 1, "应触发一条 run");
        assert!(r.errors.is_empty());
        // 同一时刻再 tick 不应重复触发（next 已推到未来）。
        let r2 = tick(&c, &src, &DemoTools, &llm).unwrap();
        assert!(r2.started.is_empty());
    }

    #[test]
    fn pending_gates_never_block_due_schedule_and_stale_gates_archive() {
        let c = db::open_in_memory().unwrap();
        executor::demo_install(&c).unwrap();
        // 制造一条历史待办门（模拟长期未处理的演示调度）。
        c.execute("INSERT INTO runs(id,sop_id,sop_version,status,mode,trigger_by) VALUES ('run-old','sop-demo-daily-anomaly',1,'wait_human','build','scheduler')", []).unwrap();
        c.execute("INSERT INTO steps(id,run_id,seq,node_type,owner,status) VALUES ('step-old','run-old',1,'human_gate','human','wait_human')", []).unwrap();
        let old_gate = store::insert_gate(&c, "run-old", "step-old", "anomaly_review", "历史待办", None).unwrap();
        c.execute("UPDATE human_gates SET requested_at=1 WHERE id=?1", rusqlite::params![&old_gate]).unwrap();
        // 到期调度照常触发，不因历史门而跳过本次。
        c.execute("UPDATE schedules SET next_run_at=1", []).unwrap();
        let r = tick(&c, &InMemoryEventSource::new(), &DemoTools, &MockProvider).unwrap();
        assert_eq!(r.started.len(), 1, "本次触发不得被历史待办门挡住");
        assert!(store::list_gates(&c, true).unwrap().iter().all(|g| g.id != old_gate), "超期门应退出待办队列");
        assert_eq!(store::list_gates(&c, false).unwrap().iter().filter(|g| g.id == old_gate).count(), 1, "归档不删审计行");
    }

    #[test]
    fn cron_schedule_aligns_to_calendar_boundary() {
        use crate::infra::store;
        let c = db::open_in_memory().unwrap();
        executor::demo_install(&c).unwrap();
        let llm = MockProvider;
        let src = InMemoryEventSource::new();
        let sop_id = "sop-demo-daily-anomaly";
        store::upsert_cron_schedule(&c, sop_id, "0 9 * * *", 1).unwrap();
        let r = tick(&c, &src, &DemoTools, &llm).unwrap();
        assert_eq!(r.started.len(), 1, "cron 到期应触发 run");
        assert!(r.errors.is_empty(), "cron 合法不应报错：{:?}", r.errors);
        let next: i64 = c
            .query_row(
                "SELECT next_run_at FROM schedules WHERE sop_id=?1",
                rusqlite::params![sop_id],
                |r| r.get(0),
            )
            .unwrap();
        let expected = CronExpr::parse("0 9 * * *").unwrap().next_after(now_secs()).unwrap();
        assert_eq!(next, expected, "下次触发应对齐到下一个本地 9 点");
    }

    #[test]
    fn bad_cron_expr_reports_error_without_starting_run() {
        use crate::infra::store;
        let c = db::open_in_memory().unwrap();
        executor::demo_install(&c).unwrap();
        let llm = MockProvider;
        let src = InMemoryEventSource::new();
        let sop_id = "sop-demo-daily-anomaly";
        store::upsert_cron_schedule(&c, sop_id, "not a cron", 1).unwrap();
        let r = tick(&c, &src, &DemoTools, &llm).unwrap();
        assert!(r.started.is_empty(), "非法 cron 不应触发 run");
        assert_eq!(r.errors.len(), 1, "应报 1 条错误");
        assert!(r.errors[0].contains("cron 表达式非法"), "错误信息应点明 cron");
    }

    #[test]
    fn once_schedule_fires_then_row_is_removed() {
        let c = db::open_in_memory().unwrap();
        executor::demo_install(&c).unwrap();
        let sop_id = "sop-demo-daily-anomaly";
        store::upsert_once_schedule(&c, sop_id, 1).unwrap();
        let src = InMemoryEventSource::new();
        let r = tick(&c, &src, &DemoTools, &MockProvider).unwrap();
        assert_eq!(r.started.len(), 1, "一次性调度到期应触发一次");
        let n: i64 = c
            .query_row("SELECT COUNT(*) FROM schedules WHERE sop_id=?1", rusqlite::params![sop_id], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0, "触发后应删除调度行");
        let r2 = tick(&c, &src, &DemoTools, &MockProvider).unwrap();
        assert!(r2.started.is_empty(), "删除后不应重复触发");
    }

    #[test]
    fn date_only_schedule_never_fires_and_is_visible_in_dashboard() {
        let c = db::open_in_memory().unwrap();
        executor::demo_install(&c).unwrap();
        let sop_id = "sop-demo-daily-anomaly";
        store::upsert_date_schedule(&c, sop_id, "2026-12-24").unwrap();
        let src = InMemoryEventSource::new();
        let r = tick(&c, &src, &DemoTools, &MockProvider).unwrap();
        assert!(r.started.is_empty(), "仅记日期模式不应自动执行");
        let dash = store::dashboard(&c).unwrap();
        let s = dash.schedules.iter().find(|x| x.sop_id == sop_id).unwrap();
        assert_eq!(s.mode, "date");
        assert_eq!(s.record_date.as_deref(), Some("2026-12-24"));
        assert!(s.run_at.is_none(), "date 模式没有触发时刻");
    }

    #[test]
    fn cron_upsert_marks_mode_cron() {
        let c = db::open_in_memory().unwrap();
        executor::demo_install(&c).unwrap();
        let sop_id = "sop-demo-daily-anomaly";
        store::upsert_cron_schedule(&c, sop_id, "0 9 * * *", 1893456000).unwrap();
        let mode: String = c
            .query_row("SELECT mode FROM schedules WHERE sop_id=?1", rusqlite::params![sop_id], |r| r.get(0))
            .unwrap();
        assert_eq!(mode, "cron", "cron 行应标 mode=cron，避免界面误显示为固定间隔");
    }

    // ---- 事件触发 ----

    #[test]
    fn subscribes_to_parses_trigger_json() {
        assert!(subscribes_to(r#"{"type":"event","event":"new_order"}"#, "new_order"));
        assert!(!subscribes_to(r#"{"type":"event","event":"new_order"}"#, "stock_change"));
        assert!(!subscribes_to(r#"{"type":"cron","event":"new_order"}"#, "new_order"));
        assert!(!subscribes_to("not json", "new_order"));
        assert!(!subscribes_to(r#"{"event":"new_order"}"#, "new_order")); // 缺 type
    }

    #[test]
    fn event_triggers_matching_sop() {
        use crate::infra::store;
        let c = db::open_in_memory().unwrap();
        executor::demo_install(&c).unwrap();
        let llm = MockProvider;
        let src = InMemoryEventSource::new();
        let sop_id = "sop-event-new-order";
        // 新建一个启用 SOP，trigger_json 声明订阅 new_order 事件。
        store::upsert_sop(&c, &SopUpsertPayload {
            id: Some(sop_id.into()),
            name: "新订单处理".into(),
            trigger_json: r#"{"type":"event","event":"new_order"}"#.into(),
            risk: "low".into(),
            owner_policy: "agent".into(),
            // 用 demo 已注册的工具定义，保证 start_run 不被未注册工具挡住。
            definition: serde_json::json!({
                "version": 1,
                "nodes": [
                    {"id":"n0","type":"start","config":{}},
                    {"id":"n1","type":"mcp_tool","config":{"tool":"demo:check_anomalies","args":{"anomalies":3},"timeout_s":60}},
                    {"id":"n2","type":"human_gate","config":{"reason":"anomaly_review","prompt":"转人工？"}},
                    {"id":"n3","type":"acceptance","config":{"criteria":["steps.n1.anomalies == 3"]}},
                    {"id":"n4","type":"end","config":{}}
                ],
                "edges": [
                    {"from":"n0","to":"n1"},{"from":"n1","to":"n2"},
                    {"from":"n2","to":"n3"},{"from":"n3","to":"n4"}
                ]
            }),
            expect_version: None,
            description: None,
        }).unwrap();
        store::set_sop_enabled(&c, sop_id, true).unwrap();

        src.emit("new_order", serde_json::json!({"id":"o1"}));
        let r = tick(&c, &src, &DemoTools, &llm).unwrap();
        assert_eq!(r.started.len(), 1, "事件应触发一条 run");
        assert!(r.errors.is_empty(), "{:?}", r.errors);
        // 同一事件（队列已空）再 tick 不应再触发。
        let r2 = tick(&c, &src, &DemoTools, &llm).unwrap();
        assert!(r2.started.is_empty());
    }

    #[test]
    fn event_with_no_subscriber_starts_nothing() {
        let c = db::open_in_memory().unwrap();
        executor::demo_install(&c).unwrap();
        let llm = MockProvider;
        let src = InMemoryEventSource::new();
        src.emit("unknown_event", serde_json::json!({}));
        let r = tick(&c, &src, &DemoTools, &llm).unwrap();
        assert!(r.started.is_empty(), "无订阅者不应触发 run");
        assert!(r.errors.is_empty());
    }

    #[test]
    fn db_event_source_triggers_run_and_is_replay_safe() {
        use crate::infra::store;
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("abi.db");
        let c = db::open(&path).unwrap();
        executor::demo_install(&c).unwrap();
        let llm = MockProvider;
        let src = DbEventSource::new(path);
        let sop_id = "sop-event-db-source";
        store::upsert_sop(&c, &SopUpsertPayload {
            id: Some(sop_id.into()),
            name: "新订单处理（持久事件源）".into(),
            trigger_json: r#"{"type":"event","event":"new_order"}"#.into(),
            risk: "low".into(),
            owner_policy: "agent".into(),
            definition: serde_json::json!({
                "version": 1,
                "nodes": [
                    {"id":"n0","type":"start","config":{}},
                    {"id":"n1","type":"mcp_tool","config":{"tool":"demo:check_anomalies","args":{"anomalies":3},"timeout_s":60}},
                    {"id":"n2","type":"human_gate","config":{"reason":"anomaly_review","prompt":"转人工？"}},
                    {"id":"n3","type":"acceptance","config":{"criteria":["steps.n1.anomalies == 3"]}},
                    {"id":"n4","type":"end","config":{}}
                ],
                "edges": [
                    {"from":"n0","to":"n1"},{"from":"n1","to":"n2"},
                    {"from":"n2","to":"n3"},{"from":"n3","to":"n4"}
                ]
            }),
            expect_version: None,
            description: None,
        }).unwrap();
        store::set_sop_enabled(&c, sop_id, true).unwrap();

        src.emit("new_order", serde_json::json!({"id":"o1"}));
        let r = tick(&c, &src, &DemoTools, &llm).unwrap();
        assert_eq!(r.started.len(), 1, "持久事件应触发一条 run");
        assert!(r.errors.is_empty(), "{:?}", r.errors);
        let trigger: String = c
            .query_row(
                "SELECT trigger_by FROM runs WHERE id=?1",
                rusqlite::params![&r.started[0]],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(trigger, "event", "run 应由事件触发");

        // 同一 id 重放：不重复入表、不重复起 run。
        src.emit("new_order", serde_json::json!({"id":"o1"}));
        let r2 = tick(&c, &src, &DemoTools, &llm).unwrap();
        assert!(r2.started.is_empty(), "重放同一事件不应再起 run");
    }
}
