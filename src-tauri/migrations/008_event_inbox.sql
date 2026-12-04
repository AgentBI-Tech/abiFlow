-- abiFlow schema v8：持久化事件收件箱（真事件源）
--
-- 外部生产者（webhook 中转脚本 / MCP 工具 / 直接写库方）把事件 INSERT 到本表；
-- scheduler::tick 每 30s 通过 DbEventSource::drain 消费未消费行并标记 consumed_at。
-- 与内存假事件源的区别：重启不丢；id 主键让同一事件重放不会重复起 run。
-- 不存任何凭据值；payload_json 由生产者写入，按业务自检，不在此处解密。
CREATE TABLE IF NOT EXISTS event_inbox (
  id           TEXT PRIMARY KEY,
  event_type   TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  occurred_at  INTEGER NOT NULL,
  consumed_at  INTEGER
);

CREATE INDEX IF NOT EXISTS idx_event_inbox_pending
  ON event_inbox(consumed_at, occurred_at);
