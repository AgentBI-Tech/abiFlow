use std::path::Path;
use rusqlite::Connection;
use crate::models::{AppError, AppResult};

const MIGRATION_V1: &str = include_str!("../../migrations/001_init.sql");
const MIGRATION_V3: &str = include_str!("../../migrations/003_experience.sql");
const MIGRATION_V4: &str = include_str!("../../migrations/004_owner_delegation.sql");
const MIGRATION_V6: &str = include_str!("../../migrations/006_reject_count.sql");
const MIGRATION_V7: &str = include_str!("../../migrations/007_users.sql");
const MIGRATION_V8: &str = include_str!("../../migrations/008_event_inbox.sql");
const MIGRATION_V9: &str = include_str!("../../migrations/009_tool_description.sql");
const MIGRATION_V10: &str = include_str!("../../migrations/010_sop_description.sql");
const MIGRATION_V11: &str = include_str!("../../migrations/011_schedule_mode.sql");
const MIGRATION_V12: &str = include_str!("../../migrations/012_artifacts.sql");
const MIGRATION_V13: &str = include_str!("../../migrations/013_review_loop.sql");
const MIGRATION_V14: &str = include_str!("../../migrations/014_review_source.sql");
const SCHEMA_VERSION: i64 = 15;

/// v2 要新增的列（table, column, ALTER 语句）。逐列按存在性执行，保证幂等。
const V2_COLUMNS: &[(&str, &str, &str)] = &[
    ("runs", "definition_snapshot", "ALTER TABLE runs ADD COLUMN definition_snapshot TEXT"),
    ("runs", "current_node", "ALTER TABLE runs ADD COLUMN current_node TEXT"),
    ("runs", "outputs_json", "ALTER TABLE runs ADD COLUMN outputs_json TEXT NOT NULL DEFAULT '{}'"),
    ("runs", "branch_skipped", "ALTER TABLE runs ADD COLUMN branch_skipped TEXT NOT NULL DEFAULT '[]'"),
    ("steps", "node_id", "ALTER TABLE steps ADD COLUMN node_id TEXT"),
    ("schedules", "interval_secs", "ALTER TABLE schedules ADD COLUMN interval_secs INTEGER NOT NULL DEFAULT 86400"),
];

/// 打开（或创建）数据库并执行幂等迁移。
pub fn open(path: &Path) -> AppResult<Connection> {
    // SQLite 不会替我们建父目录；app_info 传入的 <app_data_dir>/abiflow/ 首次可能不存在。
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::Db(format!("创建数据目录失败：{}", e)))?;
    }
    let conn = Connection::open(path).map_err(|e| AppError::Db(e.to_string()))?;
    migrate(&conn)?;
    Ok(conn)
}

/// 在内存库上建表——供单元测试用，不碰磁盘。
pub fn open_in_memory() -> AppResult<Connection> {
    let conn = Connection::open_in_memory().map_err(|e| AppError::Db(e.to_string()))?;
    migrate(&conn)?;
    Ok(conn)
}

fn migrate(conn: &Connection) -> AppResult<()> {
    conn.execute_batch(MIGRATION_V1)
        .map_err(|e| AppError::Db(format!("迁移 v1 失败：{}", e)))?;
    // v2: 逐列 ADD COLUMN（SQLite 无 IF NOT EXISTS），按列存在性守卫，保证幂等重放。
    for (table, column, ddl) in V2_COLUMNS {
        if !column_exists(conn, table, column)? {
            conn.execute(ddl, [])
                .map_err(|e| AppError::Db(format!("迁移 v2 失败（{}）：{}", column, e)))?;
        }
    }
    conn.execute(
        "INSERT OR IGNORE INTO schema_meta(version, applied_at) VALUES (2, CAST(strftime('%s','now') AS INTEGER))",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;
    // v3: corrections 表（全 IF NOT EXISTS，可直接重放）。
    conn.execute_batch(MIGRATION_V3)
        .map_err(|e| AppError::Db(format!("迁移 v3 失败：{}", e)))?;
    conn.execute(
        "INSERT OR IGNORE INTO schema_meta(version, applied_at) VALUES (3, CAST(strftime('%s','now') AS INTEGER))",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;
    // v4: owner_decisions 表（全 IF NOT EXISTS，可直接重放）。
    conn.execute_batch(MIGRATION_V4)
        .map_err(|e| AppError::Db(format!("迁移 v4 失败：{}", e)))?;
    conn.execute(
        "INSERT OR IGNORE INTO schema_meta(version, applied_at) VALUES (4, CAST(strftime('%s','now') AS INTEGER))",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;
    // v5: schedules.cron_expr（NULL = 旧的 interval 模式，向后兼容；非 NULL = cron 模式）。
    // SQLite ALTER 无 IF NOT EXISTS，按列存在性守卫保证幂等重放。
    if !column_exists(conn, "schedules", "cron_expr")? {
        conn.execute(
            "ALTER TABLE schedules ADD COLUMN cron_expr TEXT",
            [],
        )
        .map_err(|e| AppError::Db(format!("迁移 v5 失败（cron_expr）：{}", e)))?;
    }
    conn.execute(
        "INSERT OR IGNORE INTO schema_meta(version, applied_at) VALUES (5, CAST(strftime('%s','now') AS INTEGER))",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;
    // v6: runs.reject_count（验收打回次数）。SQLite ALTER 无 IF NOT EXISTS，按列存在性守卫保证幂等重放。
    let _ = MIGRATION_V6; // 文档性 include，实际 ALTER 在下方按列守卫执行
    if !column_exists(conn, "runs", "reject_count")? {
        conn.execute(
            "ALTER TABLE runs ADD COLUMN reject_count INTEGER NOT NULL DEFAULT 0",
            [],
        )
        .map_err(|e| AppError::Db(format!("迁移 v6 失败（reject_count）：{}", e)))?;
    }
    conn.execute(
        "INSERT OR IGNORE INTO schema_meta(version, applied_at) VALUES (6, CAST(strftime('%s','now') AS INTEGER))",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;
    // v7: users 表（全 IF NOT EXISTS，可直接重放）。
    conn.execute_batch(MIGRATION_V7)
        .map_err(|e| AppError::Db(format!("迁移 v7 失败：{}", e)))?;
    conn.execute(
        "INSERT OR IGNORE INTO schema_meta(version, applied_at) VALUES (7, CAST(strftime('%s','now') AS INTEGER))",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;
    // v8: event_inbox 真事件源收件箱（全 IF NOT EXISTS，可直接重放）。
    conn.execute_batch(MIGRATION_V8)
        .map_err(|e| AppError::Db(format!("迁移 v8 失败：{}", e)))?;
    conn.execute(
        "INSERT OR IGNORE INTO schema_meta(version, applied_at) VALUES (8, CAST(strftime('%s','now') AS INTEGER))",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;
    // v9: tools.description（人写的工具作用说明，界面展示用；执行真相仍在 scope_json）。
    // SQLite ALTER 无 IF NOT EXISTS，按列存在性守卫保证幂等重放；旧库/新库都能安全执行。
    let _ = MIGRATION_V9; // 文档性 include，实际 ALTER 在下方按列守卫执行
    if !column_exists(conn, "tools", "description")? {
        conn.execute(
            "ALTER TABLE tools ADD COLUMN description TEXT NOT NULL DEFAULT ''",
            [],
        )
        .map_err(|e| AppError::Db(format!("迁移 v9 失败（description）：{}", e)))?;
    }
    conn.execute(
        "INSERT OR IGNORE INTO schema_meta(version, applied_at) VALUES (9, CAST(strftime('%s','now') AS INTEGER))",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;
    // v10: sops.description（人写的 SOP 作用说明，界面展示用；执行真相仍在 definition AST）。
    let _ = MIGRATION_V10; // 文档性 include，实际 ALTER 在下方按列守卫执行
    if !column_exists(conn, "sops", "description")? {
        conn.execute(
            "ALTER TABLE sops ADD COLUMN description TEXT NOT NULL DEFAULT ''",
            [],
        )
        .map_err(|e| AppError::Db(format!("迁移 v10 失败（description）：{}", e)))?;
    }
    conn.execute(
        "INSERT OR IGNORE INTO schema_meta(version, applied_at) VALUES (10, CAST(strftime('%s','now') AS INTEGER))",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;
    // v11: schedules.mode + record_date（一次性定时 / 仅记日期两种新语义）。
    let _ = MIGRATION_V11; // 文档性 include，实际 ALTER 在下方按列守卫执行
    if !column_exists(conn, "schedules", "mode")? {
        conn.execute(
            "ALTER TABLE schedules ADD COLUMN mode TEXT NOT NULL DEFAULT 'interval'",
            [],
        )
        .map_err(|e| AppError::Db(format!("迁移 v11 失败（mode）：{}", e)))?;
    }
    if !column_exists(conn, "schedules", "record_date")? {
        conn.execute(
            "ALTER TABLE schedules ADD COLUMN record_date TEXT",
            [],
        )
        .map_err(|e| AppError::Db(format!("迁移 v11 失败（record_date）：{}", e)))?;
    }
    // 回填：老的 cron 行有 cron_expr，必须标成 cron，否则新界面会误显示为固定间隔。
    conn.execute(
        "UPDATE schedules SET mode='cron' WHERE cron_expr IS NOT NULL AND mode='interval'",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;
    conn.execute(
        "INSERT OR IGNORE INTO schema_meta(version, applied_at) VALUES (11, CAST(strftime('%s','now') AS INTEGER))",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;
    // v12: artifacts 表（全 IF NOT EXISTS，可直接重放）。
    conn.execute_batch(MIGRATION_V12)
        .map_err(|e| AppError::Db(format!("迁移 v12 失败：{}", e)))?;
    conn.execute(
        "INSERT OR IGNORE INTO schema_meta(version, applied_at) VALUES (12, CAST(strftime('%s','now') AS INTEGER))",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;
    // v13: human_gates.iteration（逐项人工门实例）+ review_state 表。
    if !column_exists(conn, "human_gates", "iteration")? {
        conn.execute(
            "ALTER TABLE human_gates ADD COLUMN iteration INTEGER NOT NULL DEFAULT 0",
            [],
        )
        .map_err(|e| AppError::Db(format!("迁移 v13 失败（iteration）：{}", e)))?;
    }
    conn.execute_batch(MIGRATION_V13)
        .map_err(|e| AppError::Db(format!("迁移 v13 失败：{}", e)))?;
    conn.execute(
        "INSERT OR IGNORE INTO schema_meta(version, applied_at) VALUES (13, CAST(strftime('%s','now') AS INTEGER))",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;
    // v14: artifacts.source_path（审阅源文件只读引用，不复制）。
    if !column_exists(conn, "artifacts", "source_path")? {
        conn.execute_batch(MIGRATION_V14)
            .map_err(|e| AppError::Db(format!("迁移 v14 失败：{}", e)))?;
    }
    conn.execute(
        "INSERT OR IGNORE INTO schema_meta(version, applied_at) VALUES (14, CAST(strftime('%s','now') AS INTEGER))",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;
    // v15: human_gates.archived_at（历史待办归档，保留审计行，不改 decision/decided_at/run 状态）。
    if !column_exists(conn, "human_gates", "archived_at")? {
        conn.execute(
            "ALTER TABLE human_gates ADD COLUMN archived_at INTEGER",
            [],
        )
        .map_err(|e| AppError::Db(format!("迁移 v15 失败（archived_at）：{}", e)))?;
    }
    conn.execute(
        "INSERT OR IGNORE INTO schema_meta(version, applied_at) VALUES (15, CAST(strftime('%s','now') AS INTEGER))",
        [],
    )
    .map_err(|e| AppError::Db(e.to_string()))?;
    let v: i64 = conn
        .query_row("SELECT MAX(version) FROM schema_meta", [], |r| r.get(0))
        .map_err(|e| AppError::Db(e.to_string()))?;
    if v < SCHEMA_VERSION {
        return Err(AppError::Db(format!(
            "schema 版本过低：{} < {}", v, SCHEMA_VERSION
        )));
    }
    Ok(())
}

fn column_exists(conn: &Connection, table: &str, column: &str) -> AppResult<bool> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({})", table))
        .map_err(|e| AppError::Db(e.to_string()))?;
    let names: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|e| AppError::Db(e.to_string()))?
        .filter_map(|r| r.ok())
        .collect();
    Ok(names.iter().any(|n| n == column))
}

/// 统计用户表数量（排除 sqlite_ 内部表），app_info 用。
pub fn user_table_count(conn: &Connection) -> AppResult<usize> {
    let mut stmt = conn
        .prepare("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .map_err(|e| AppError::Db(e.to_string()))?;
    let n: i64 = stmt
        .query_row([], |r| r.get(0))
        .map_err(|e| AppError::Db(e.to_string()))?;
    Ok(n as usize)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_creates_all_tables() {
        let conn = open_in_memory().expect("内存库迁移应成功");
        let n = user_table_count(&conn).expect("统计应成功");
        // 18 张业务表（含 schema_meta + v7 users + v8 event_inbox + v12 artifacts + v13 review_state）
        assert_eq!(n, 18, "应建 18 张表，实得 {}", n);
    }

    #[test]
    fn migration_is_idempotent() {
        let conn = open_in_memory().expect("首次迁移");
        // 重放不应报错：v1/v3 全 IF NOT EXISTS，v2 逐列存在性守卫。
        conn.execute_batch(MIGRATION_V1).expect("重放迁移 v1 应成功");
        for (table, column, ddl) in V2_COLUMNS {
            if !column_exists(&conn, table, column).expect("查列") {
                conn.execute(ddl, []).expect("重放迁移 v2 应成功");
            }
        }
        conn.execute_batch(MIGRATION_V3).expect("重放迁移 v3 应成功");
        conn.execute_batch(MIGRATION_V4).expect("重放迁移 v4 应成功");
        conn.execute_batch(MIGRATION_V7).expect("重放迁移 v7 应成功");
        conn.execute_batch(MIGRATION_V8).expect("重放迁移 v8 应成功");
        conn.execute_batch(MIGRATION_V13).expect("重放迁移 v13 应成功");
        let n = user_table_count(&conn).expect("统计应成功");
        assert_eq!(n, 18);
    }

    #[test]
    fn credentials_store_only_ref_not_secret() {
        let conn = open_in_memory().expect("迁移");
        // 验证表结构：只有 ref_id / storage_key / provider / label / 时间戳，没有 value 字段。
        let mut stmt = conn
            .prepare("PRAGMA table_info(credentials)")
            .expect("pragma");
        let cols: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .expect("query")
            .map(|c| c.expect("col"))
            .collect();
        assert!(cols.contains(&"ref_id".to_string()));
        assert!(cols.contains(&"storage_key".to_string()));
        assert!(!cols.iter().any(|c| c == "value" || c == "secret"), "密钥值不得入库");
    }

    #[test]
    fn open_creates_nested_parent_dir() {
        // 回归测试：app_info 传 <data>/abiflow/abi.db，父目录首次不存在，open 必须自建。
        let dir = tempfile::tempdir().expect("tempdir");
        let nested = dir.path().join("level1").join("level2").join("abi.db");
        assert!(!nested.parent().unwrap().exists(), "父目录起初不应存在");
        let conn = open(&nested).expect("open 应创建父目录并建表");
        assert!(nested.exists(), "db 文件应生成");
        assert_eq!(user_table_count(&conn).expect("统计"), 18);
    }

    /// v5：schedules.cron_expr 列存在（NULL = interval 模式）。
    #[test]
    fn schedules_cron_expr_column_ready() {
        let conn = open_in_memory().expect("迁移");
        assert!(column_exists(&conn, "schedules", "cron_expr").expect("查列"), "缺 cron_expr 列");
        let v: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_meta", [], |r| r.get(0))
            .expect("查版本");
        assert_eq!(v, SCHEMA_VERSION, "schema 版本应为最新 {}", SCHEMA_VERSION);
    }

    /// v6：runs.reject_count 列存在（验收打回计数）。
    #[test]
    fn runs_reject_count_column_ready() {
        let conn = open_in_memory().expect("迁移");
        assert!(column_exists(&conn, "runs", "reject_count").expect("查列"), "缺 reject_count 列");
        let v: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_meta", [], |r| r.get(0))
            .expect("查版本");
        assert_eq!(v, SCHEMA_VERSION, "schema 版本应为最新 {}", SCHEMA_VERSION);
    }

    /// v9：tools.description 列存在（工具作用说明，界面展示用）。
    #[test]
    fn tools_description_column_ready() {
        let conn = open_in_memory().expect("迁移");
        assert!(column_exists(&conn, "tools", "description").expect("查列"), "缺 description 列");
        let v: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_meta", [], |r| r.get(0))
            .expect("查版本");
        assert_eq!(v, SCHEMA_VERSION, "schema 版本应为最新 {}", SCHEMA_VERSION);
    }

    /// owner_decisions 表存在且字段齐全（v0.5 实际放权审计）。
    #[test]
    fn owner_decisions_table_ready() {
        let conn = open_in_memory().expect("迁移");
        let mut stmt = conn
            .prepare("PRAGMA table_info(owner_decisions)")
            .expect("pragma");
        let cols: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .expect("query")
            .map(|c| c.expect("col"))
            .collect();
        for need in ["sop_id", "node_id", "from_owner", "to_owner", "decision", "correction_count"] {
            assert!(cols.iter().any(|c| c == need), "缺列 {}", need);
        }
    }

    #[test]
    fn foreign_keys_enforced() {
        let conn = open_in_memory().expect("迁移");
        let fk: i64 = conn
            .pragma_query_value(None, "foreign_keys", |r| r.get(0))
            .expect("pragma");
        assert_eq!(fk, 1, "外键约束应开启");
    }

    /// v8：event_inbox 持久化事件表字段齐全，供真事件源使用。
    #[test]
    fn event_inbox_table_ready() {
        let conn = open_in_memory().expect("迁移");
        let mut stmt = conn
            .prepare("PRAGMA table_info(event_inbox)")
            .expect("pragma");
        let cols: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .expect("query")
            .map(|c| c.expect("col"))
            .collect();
        for need in ["id", "event_type", "payload_json", "occurred_at", "consumed_at"] {
            assert!(cols.iter().any(|c| c == need), "缺列 {}", need);
        }
    }
}
