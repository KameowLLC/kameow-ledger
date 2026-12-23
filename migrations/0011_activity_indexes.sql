-- 「紀錄」頁依時間列出所有事件：排程工作和操作紀錄要能依時間排序。
CREATE INDEX IF NOT EXISTS ix_runs_started ON sync_runs(started_at);
CREATE INDEX IF NOT EXISTS ix_audit_at ON audit_log(at);
