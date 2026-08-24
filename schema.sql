-- Fresh Meridian Core schema. Wave-0 tables are intentionally absent here;
-- the additive Core migrations can be applied to a Wave-0 database without
-- reading or rewriting its path-bearing rows.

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

CREATE INDEX IF NOT EXISTS idx_sources_active_generation
  ON sources(active_generation, status);
CREATE INDEX IF NOT EXISTS idx_document_versions_state
  ON document_versions(source_id, state);
CREATE INDEX IF NOT EXISTS idx_document_chunks_generation
  ON document_chunks(source_id, generation, ordinal);
CREATE INDEX IF NOT EXISTS idx_document_chunks_vector_state
  ON document_chunks(vector_state, source_id, generation);
CREATE INDEX IF NOT EXISTS idx_vector_cleanup_state
  ON vector_cleanup(state, created_at);

INSERT INTO core_schema_migrations (version, name)
VALUES (1, 'core-foundation') ON CONFLICT(version) DO NOTHING;
INSERT INTO core_schema_migrations (version, name)
VALUES (2, 'core-indexes') ON CONFLICT(version) DO NOTHING;
INSERT INTO core_runtime_state (key, value)
VALUES (
  'core_install',
  '{"state":"ready","legacy_upgrade":"not_applicable"}'
) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP;
