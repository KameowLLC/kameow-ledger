-- 收到的 Mercury webhook 事件。用事件 ID 去重（Mercury 可能重送同一個事件）；處理成功才寫入。
CREATE TABLE webhook_events (
  id            TEXT PRIMARY KEY,
  event_type    TEXT NOT NULL,
  resource_id   TEXT,
  outcome       TEXT NOT NULL,
  received_at   TEXT NOT NULL
);
CREATE INDEX ix_webhook_received ON webhook_events(received_at);
