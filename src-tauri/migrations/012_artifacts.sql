-- v12: 工具产物（报表 / 图片 / 数据）落盘登记，DB 只存元信息，不存大二进制。
CREATE TABLE IF NOT EXISTS artifacts (
  id          TEXT PRIMARY KEY,
  run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  step_id     TEXT REFERENCES steps(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,          -- report | image | dataset | raw
  mime        TEXT NOT NULL,          -- text/markdown, text/html, image/png, text/csv, application/json...
  title       TEXT NOT NULL,
  rel_path    TEXT NOT NULL,          -- 相对产物根目录的路径，禁止绝对路径
  size_bytes  INTEGER NOT NULL,
  summary     TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_run ON artifacts(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_artifacts_step ON artifacts(step_id);
