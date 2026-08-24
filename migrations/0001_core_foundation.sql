-- Core foundation migration.
--
-- This migration is additive. It deliberately does not inspect, rewrite, or
-- delete Wave-0 `documents` or `message_logs` rows: those rows contain paths
-- and do not have an opaque source identity that Core can safely infer.

CREATE TABLE IF NOT EXISTS sources (
  source_id TEXT PRIMARY KEY,
  relative_path TEXT,
  display_name TEXT,
  modified_at TEXT,
  content_hash TEXT,
  active_generation TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleted')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS document_versions (
  source_id TEXT NOT NULL REFERENCES sources(source_id),
  generation TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  display_name TEXT,
  modified_at TEXT,
  content_hash TEXT,
  expected_chunks INTEGER NOT NULL CHECK (expected_chunks >= 0),
  state TEXT NOT NULL DEFAULT 'staging' CHECK (state IN ('staging', 'active', 'superseded', 'cancelled')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  committed_at TEXT,
  cancelled_at TEXT,
  PRIMARY KEY (source_id, generation)
);

CREATE TABLE IF NOT EXISTS document_chunks (
  source_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  chunk_text TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  vector_id TEXT NOT NULL UNIQUE,
  vector_state TEXT NOT NULL DEFAULT 'pending' CHECK (vector_state IN ('pending', 'ready', 'failed')),
  vector_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (source_id, generation, ordinal),
  FOREIGN KEY (source_id, generation) REFERENCES document_versions(source_id, generation)
);

CREATE TABLE IF NOT EXISTS core_schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS core_runtime_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS vector_cleanup (
  vector_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'retry', 'purged')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO core_schema_migrations (version, name)
VALUES (1, 'core-foundation') ON CONFLICT(version) DO NOTHING;

INSERT OR REPLACE INTO core_runtime_state (key, value)
VALUES (
  'legacy_upgrade',
  '{"state":"rebuild_required","reason":"absolute paths and lack opaque source IDs"}'
);
