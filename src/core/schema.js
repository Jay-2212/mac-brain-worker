import { CoreError } from './errors.js';

export const CORE_SCHEMA_VERSION = 2;

export const CORE_MIGRATIONS = Object.freeze([
  Object.freeze({ version: 1, name: 'core-foundation', file: 'migrations/0001_core_foundation.sql' }),
  Object.freeze({ version: 2, name: 'core-indexes', file: 'migrations/0002_core_indexes.sql' }),
]);

export const FRESH_SCHEMA_TABLES = Object.freeze([
  'sources',
  'document_versions',
  'document_chunks',
  'core_schema_migrations',
  'core_runtime_state',
  'vector_cleanup',
]);

export function assertSchemaCompatibility(row) {
  const version = row && typeof row === 'object'
    ? (row.version ?? row.schema_version)
    : undefined;
  if (version !== CORE_SCHEMA_VERSION) {
    throw new CoreError('SCHEMA_INCOMPATIBLE', 'Core schema is incompatible.', 409);
  }
  return row;
}
