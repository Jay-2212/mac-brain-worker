CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  text TEXT,
  path TEXT,
  modified REAL
);

CREATE TABLE IF NOT EXISTS message_logs (
  id TEXT PRIMARY KEY,               -- Unique key (chat_id-message_id)
  chat_id INTEGER,                   -- Telegram Chat ID
  message_id INTEGER,                -- Telegram Message ID
  timestamp TEXT,                    -- ISO 8601 Timestamp of execution
  status TEXT,                       -- 'RUNNING', 'SUCCESS', 'FAILED'
  error TEXT                         -- Error description if FAILED
);

-- See migrations/0001_add_indexes.sql for the rationale. Included here too
-- so a fresh install (running this file alone) gets them from the start.
CREATE INDEX IF NOT EXISTS idx_documents_path ON documents(path);
CREATE INDEX IF NOT EXISTS idx_message_logs_timestamp ON message_logs(timestamp);

