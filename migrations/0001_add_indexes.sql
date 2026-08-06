-- Migration 0001: performance indexes for existing query patterns.
--
-- documents(path)     — equality lookups in /delete-file, fetchFileContent,
--                        searchFileContent, and filePathSearch's LIKE prefix
--                        scan all filter/group on `path`.
-- message_logs(timestamp) — /logs does ORDER BY timestamp DESC LIMIT ?.
--
-- Safe to run against an existing (populated) database: CREATE INDEX IF NOT
-- EXISTS does not touch table data or existing rows.
--
-- Apply with:
--   npx wrangler d1 execute <DB_NAME> --local --file=./migrations/0001_add_indexes.sql
--   npx wrangler d1 execute <DB_NAME> --remote --file=./migrations/0001_add_indexes.sql

CREATE INDEX IF NOT EXISTS idx_documents_path ON documents(path);
CREATE INDEX IF NOT EXISTS idx_message_logs_timestamp ON message_logs(timestamp);
