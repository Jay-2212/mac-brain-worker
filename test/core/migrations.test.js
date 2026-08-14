import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CORE_MIGRATIONS,
  CORE_SCHEMA_VERSION,
  FRESH_SCHEMA_TABLES,
  assertSchemaCompatibility,
} from '../../src/core/schema.js';
import { createCoreStore } from '../../src/core/storage.js';
import { createCoreMockEnv } from './core-mocks.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('Core schema contract', () => {
  it('defines deterministic contiguous migrations through schema version 2', () => {
    expect(CORE_SCHEMA_VERSION).toBe(2);
    expect(CORE_MIGRATIONS).toEqual([
      { version: 1, name: 'core-foundation', file: 'migrations/0001_core_foundation.sql' },
      { version: 2, name: 'core-indexes', file: 'migrations/0002_core_indexes.sql' },
    ]);
    expect(CORE_MIGRATIONS.map((migration) => migration.version)).toEqual([1, 2]);
  });

  it('declares only the six Core-owned tables in the fresh schema', () => {
    expect(FRESH_SCHEMA_TABLES).toEqual([
      'sources',
      'document_versions',
      'document_chunks',
      'core_schema_migrations',
      'core_runtime_state',
      'vector_cleanup',
    ]);
    const schema = readFileSync(path.join(ROOT, 'schema.sql'), 'utf8');
    for (const table of FRESH_SCHEMA_TABLES) expect(schema).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`));
    expect(schema).not.toMatch(/message_logs|documents\b/);
    expect(schema).toMatch(/INSERT INTO core_schema_migrations/i);
    expect(schema).toMatch(/INSERT INTO core_runtime_state/i);
    expect(schema).toMatch(/core_install/i);
    expect(schema).toMatch(/ready/i);
    expect(schema).toMatch(/not_applicable/i);
    expect(schema).not.toMatch(/rebuild_required/i);
  });

  it('keeps the Wave-0 upgrade additive and records privacy-safe rebuild state', () => {
    const foundation = readFileSync(path.join(ROOT, 'migrations/0001_core_foundation.sql'), 'utf8');
    const indexes = readFileSync(path.join(ROOT, 'migrations/0002_core_indexes.sql'), 'utf8');
    expect(foundation).not.toMatch(/DROP TABLE|DELETE FROM (documents|message_logs)/i);
    expect(foundation).not.toMatch(/FROM (documents|message_logs)/i);
    expect(foundation).toMatch(/CREATE TABLE IF NOT EXISTS sources/i);
    expect(foundation).toMatch(/rebuild_required/i);
    expect(foundation).toMatch(/absolute paths and lack opaque source IDs/i);
    expect(foundation).toMatch(/INSERT INTO core_schema_migrations/i);
    expect(indexes).toMatch(/CREATE INDEX IF NOT EXISTS/i);
    expect(indexes).toMatch(/INSERT INTO core_schema_migrations/i);
  });

  it('accepts only the complete ordered migration ledger', () => {
    const ledger = [
      { version: 1, name: 'core-foundation' },
      { version: 2, name: 'core-indexes' },
    ];
    expect(assertSchemaCompatibility(ledger)).toEqual(ledger);
    expect(() => assertSchemaCompatibility([{ version: 2, name: 'core-indexes' }])).toThrow(/schema/i);
    expect(() => assertSchemaCompatibility([
      { version: 1, name: 'core-foundation' },
      { version: 2, name: 'wrong-name' },
    ])).toThrow(/schema/i);
    expect(() => assertSchemaCompatibility(null)).toThrow(/schema/i);
  });

  it('readMigrationState rejects incomplete or mismatched ledgers', async () => {
    const complete = createCoreStore(createCoreMockEnv({ migrations: [
      { version: 1, name: 'core-foundation' },
      { version: 2, name: 'core-indexes' },
    ] }).env);
    expect((await complete.readMigrationState()).schemaVersion).toBe(2);

    const incomplete = createCoreStore(createCoreMockEnv({ migrations: [
      { version: 1, name: 'core-foundation' },
    ] }).env);
    await expect(incomplete.readMigrationState()).rejects.toThrow(/schema/i);
  });
});
