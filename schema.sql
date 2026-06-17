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

