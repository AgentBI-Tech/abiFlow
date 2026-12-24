-- v13: 通用人工审阅循环——逐项人工门实例与展开状态。
-- human_gates.iteration 由 db.rs 按列存在性守卫 ALTER（SQLite ALTER 无 IF NOT EXISTS）。
CREATE TABLE IF NOT EXISTS review_state (
  run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  node_id     TEXT NOT NULL,
  items_json  TEXT NOT NULL,          -- 展开后的待审阅项元信息（不含大二进制）
  idx         INTEGER NOT NULL DEFAULT 0,
  total       INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'reviewing',  -- reviewing | done | terminated
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (run_id, node_id)
);
