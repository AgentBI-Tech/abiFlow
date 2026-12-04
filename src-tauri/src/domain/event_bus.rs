//! 事件订阅触发（系统设计 §5.1「触发：cron + 事件订阅 + 手动」的第二类）。
//!
//! 与 `infra/events.rs` 的区别：events.rs 是「后端→前端」的 UI 刷新提示；
//! 这里处理的是「外部事件→启动 run」的调度器第二类触发。
//!
//! EventSource 是可插拔接口：
//! - InMemoryEventSource：进程内队列 + IPC 假事件注入，供本地/CI 验证；
//! - DbEventSource：持久化事件收件箱（v8 event_inbox），外部生产者（webhook 中转 /
//!   MCP 工具 / 直接写库方）落表，scheduler tick 消费；重启不丢。
//! 两者都喂给同一个 EventSource trait，调度器与核心不动。
//! 去重：同一 event_type 在 DEDUP_WINDOW_SECS 内只消费一次；事件 id 主键兜底重放幂等。

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::params;
use serde_json::Value;

use crate::infra::db;
use crate::models::{now_secs, AppResult};

/// 去重窗口：同类型事件 60 秒内只消费一次。
pub const DEDUP_WINDOW_SECS: i64 = 60;

#[derive(Clone, Debug)]
pub struct Event {
    pub event_type: String,
    pub payload: Value,
    pub occurred_at: i64,
}

/// 可插拔事件源。emit 注入事件，drain 取出待处理事件（消费后清空）。
pub trait EventSource: Send + Sync {
    fn emit(&self, event_type: &str, payload: Value);
    fn drain(&self) -> Vec<Event>;
}

/// 进程内事件源：假事件从 IPC 注入，scheduler tick 时 drain。
/// 重启后队列丢失（假事件源，符合当前阶段定位）；真事件源以后换实现即可。
pub struct InMemoryEventSource {
    queue: Mutex<VecDeque<Event>>,
    last_seen: Mutex<HashMap<String, i64>>,
}

impl InMemoryEventSource {
    pub fn new() -> Self {
        Self {
            queue: Mutex::new(VecDeque::new()),
            last_seen: Mutex::new(HashMap::new()),
        }
    }
}

impl Default for InMemoryEventSource {
    fn default() -> Self {
        Self::new()
    }
}

impl EventSource for InMemoryEventSource {
    fn emit(&self, event_type: &str, payload: Value) {
        let now = now_secs();
        // 去重：同类型在窗口内已注入过则忽略（不覆盖 payload，保持首个事件为准）。
        {
            let mut seen = match self.last_seen.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            if let Some(t) = seen.get(event_type) {
                if now.saturating_sub(*t) < DEDUP_WINDOW_SECS {
                    return;
                }
            }
            seen.insert(event_type.to_string(), now);
        }
        if let Ok(mut q) = self.queue.lock() {
            q.push_back(Event {
                event_type: event_type.to_string(),
                payload,
                occurred_at: now,
            });
        }
    }

    fn drain(&self) -> Vec<Event> {
        match self.queue.lock() {
            Ok(mut q) => q.drain(..).collect(),
            Err(_) => Vec::new(),
        }
    }
}

/// 持久化真事件源：事件落在 <app_data_dir>/abiflow/abi.db 的 event_inbox 表。
///
/// 外部生产者只需 INSERT 一行（id / event_type / payload_json / occurred_at）；
/// `emit_event` IPC 也写入同一张表。drain 在事务里取出未消费行并标记 consumed_at，
/// 所以重启不会丢未消费事件，也不会重复消费已处理事件。
pub struct DbEventSource {
    db_path: PathBuf,
}

impl DbEventSource {
    pub fn new(db_path: PathBuf) -> Self {
        Self { db_path }
    }

    fn connect(&self) -> AppResult<rusqlite::Connection> {
        // open() 幂等跑迁移，保证老库也有 event_inbox 表。
        db::open(&self.db_path)
    }

    /// 写入一条事件。payload 带字符串 id 则用它，否则生成唯一 id；重放同 id 不会重复入库。
    pub fn insert(&self, event_type: &str, payload: &Value, id: Option<String>) -> AppResult<()> {
        let conn = self.connect()?;
        let now = now_secs();
        let id = id.unwrap_or_else(|| {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            format!("{}:{}", event_type, nanos)
        });
        conn.execute(
            "INSERT OR IGNORE INTO event_inbox(id, event_type, payload_json, occurred_at, consumed_at)
             VALUES (?1, ?2, ?3, ?4, NULL)",
            params![id, event_type, payload.to_string(), now],
        )
        .map_err(|e| crate::models::AppError::Db(format!("事件入队失败：{}", e)))?;
        Ok(())
    }
}

impl EventSource for DbEventSource {
    fn emit(&self, event_type: &str, payload: Value) {
        let id = payload
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        if let Err(e) = self.insert(event_type, &payload, id) {
            eprintln!("[event_bus] 事件入队失败（{}）：{}", event_type, e);
        }
    }

    fn drain(&self) -> Vec<Event> {
        let mut conn = match self.connect() {
            Ok(c) => c,
            Err(e) => {
                eprintln!("[event_bus] 打开事件库失败：{}", e);
                return Vec::new();
            }
        };
        let tx = match conn.transaction() {
            Ok(t) => t,
            Err(e) => {
                eprintln!("[event_bus] 事件事务失败：{}", e);
                return Vec::new();
            }
        };
        let rows: Vec<(String, String, String, i64)> = {
            let mut stmt = match tx.prepare(
                "SELECT id, event_type, payload_json, occurred_at
                   FROM event_inbox WHERE consumed_at IS NULL ORDER BY occurred_at ASC",
            ) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("[event_bus] 查询待消费事件失败：{}", e);
                    return Vec::new();
                }
            };
            let iter = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            });
            match iter {
                Ok(it) => it.filter_map(|r| r.ok()).collect(),
                Err(e) => {
                    eprintln!("[event_bus] 读取待消费事件失败：{}", e);
                    return Vec::new();
                }
            }
        };

        // 60s 同类型防抖：窗口内同类型的后续事件直接标记已消费（不触发 run）。
        // 去重放在 drain 而非 insert，直接写库的外部生产者也受同一口径约束。
        let mut last_seen: HashMap<String, i64> = HashMap::new();
        let mut events = Vec::new();
        let mut consumed_ids = Vec::new();
        for (id, event_type, payload_json, occurred_at) in rows {
            if let Some(prev) = last_seen.get(&event_type) {
                if occurred_at.saturating_sub(*prev) < DEDUP_WINDOW_SECS {
                    consumed_ids.push(id);
                    continue;
                }
            }
            last_seen.insert(event_type.clone(), occurred_at);
            let payload = serde_json::from_str(&payload_json).unwrap_or(Value::Null);
            events.push(Event {
                event_type,
                payload,
                occurred_at,
            });
            consumed_ids.push(id);
        }
        let now = now_secs();
        for id in consumed_ids {
            if let Err(e) = tx.execute(
                "UPDATE event_inbox SET consumed_at=?1 WHERE id=?2",
                params![now, id],
            ) {
                eprintln!("[event_bus] 标记事件已消费失败：{}", e);
                return Vec::new();
            }
        }
        if let Err(e) = tx.commit() {
            eprintln!("[event_bus] 提交事件消费失败：{}", e);
            return Vec::new();
        }
        events
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn emit_then_drain_returns_event() {
        let src = InMemoryEventSource::new();
        src.emit("new_order", json!({"id": "o1"}));
        let events = src.drain();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event_type, "new_order");
        assert_eq!(events[0].payload["id"], "o1");
        assert!(src.drain().is_empty(), "drain 后应清空");
    }

    #[test]
    fn dedup_same_type_within_window() {
        let src = InMemoryEventSource::new();
        src.emit("stock_change", json!({"sku": "a"}));
        src.emit("stock_change", json!({"sku": "b"}));
        let events = src.drain();
        assert_eq!(events.len(), 1, "同类型 60s 内应只入队一次");
        assert_eq!(events[0].payload["sku"], "a", "保留首个事件");
    }

    #[test]
    fn different_types_both_queued() {
        let src = InMemoryEventSource::new();
        src.emit("new_order", json!({}));
        src.emit("stock_change", json!({}));
        let events = src.drain();
        assert_eq!(events.len(), 2);
    }

    #[test]
    fn same_type_after_window_is_allowed() {
        let src = InMemoryEventSource::new();
        src.emit("new_order", json!({"n": 1}));
        // 人为把 last_seen 推到窗口之外。
        {
            let mut seen = src.last_seen.lock().unwrap();
            seen.insert("new_order".into(), now_secs() - DEDUP_WINDOW_SECS - 1);
        }
        src.emit("new_order", json!({"n": 2}));
        let events = src.drain();
        assert_eq!(events.len(), 2, "超出去重窗口后应可再次入队");
    }

    // ---- DbEventSource（持久化真事件源）----

    #[test]
    fn db_source_survives_restart_and_consumes_once() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("abi.db");
        DbEventSource::new(path.clone()).emit("new_order", json!({"id": "o1"}));
        // 换一个实例（模拟进程重启）仍能读到未消费事件。
        let events = DbEventSource::new(path.clone()).drain();
        assert_eq!(events.len(), 1, "重启后未消费事件应仍在");
        assert_eq!(events[0].event_type, "new_order");
        assert_eq!(events[0].payload["id"], "o1");
        assert!(DbEventSource::new(path).drain().is_empty(), "消费后不应重复返回");
    }

    #[test]
    fn db_source_event_id_is_idempotent() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("abi.db");
        let src = DbEventSource::new(path.clone());
        src.emit("new_order", json!({"id": "o1", "n": 1}));
        src.emit("new_order", json!({"id": "o1", "n": 2}));
        let conn = db::open(&path).expect("db");
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM event_inbox", [], |r| r.get(0))
            .expect("count");
        assert_eq!(n, 1, "同 id 重放只入表一次");
        assert_eq!(src.drain().len(), 1);
    }

    #[test]
    fn db_source_dedups_same_type_within_window() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("abi.db");
        let src = DbEventSource::new(path);
        src.emit("stock_change", json!({"id": "a"}));
        src.emit("stock_change", json!({"id": "b"}));
        let events = src.drain();
        assert_eq!(events.len(), 1, "60s 内同类型只消费一次");
        assert_eq!(events[0].payload["id"], "a", "保留首个事件");
    }

    #[test]
    fn db_source_allows_same_type_after_window() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("abi.db");
        let conn = db::open(&path).expect("db");
        conn.execute(
            "INSERT INTO event_inbox(id, event_type, payload_json, occurred_at, consumed_at)
             VALUES ('old-1', 'new_order', '{\"id\":\"old-1\"}', ?1, NULL)",
            params![now_secs() - DEDUP_WINDOW_SECS - 1],
        )
        .expect("insert old event");
        let events = DbEventSource::new(path).drain();
        assert_eq!(events.len(), 1, "超出窗口的同类型事件应可消费");
    }
}
