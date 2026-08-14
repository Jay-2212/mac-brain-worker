-- Core query indexes. This migration is additive and does not depend on Wave-0
-- Telegram or document tables.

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
VALUES (2, 'core-indexes') ON CONFLICT(version) DO NOTHING;
