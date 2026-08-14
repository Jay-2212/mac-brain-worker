import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  API_VERSION,
  CORE_PROFILE,
  EMBEDDING_MODEL,
  SCHEMA_VERSION,
  VECTOR_DIMENSION,
  VECTOR_METRIC,
} from '../../src/core/contract.js';
import { CORE_MANIFEST, getVersionResponse } from '../../src/core/manifest.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('Core compatibility manifest', () => {
  it('matches the checked-in machine-readable manifest exactly', () => {
    const checkedIn = JSON.parse(readFileSync(path.join(REPO_ROOT, 'compatibility/meridian-core.json'), 'utf8'));
    expect(CORE_MANIFEST).toEqual(checkedIn);
    expect(getVersionResponse()).toEqual(checkedIn);
  });

  it('aligns API, schema, profile, and embedding contract values', () => {
    expect(CORE_MANIFEST.api_version).toBe(API_VERSION);
    expect(CORE_MANIFEST.schema_version).toBe(SCHEMA_VERSION);
    expect(CORE_MANIFEST.profile).toBe(CORE_PROFILE);
    expect(CORE_MANIFEST.embedding.model).toBe(EMBEDDING_MODEL);
    expect(CORE_MANIFEST.embedding.dimension).toBe(VECTOR_DIMENSION);
    expect(CORE_MANIFEST.embedding.metric).toBe(VECTOR_METRIC);
    expect(CORE_MANIFEST.protocol.mac_orchestrator.min).toBe('1.0.0');
    expect(CORE_MANIFEST.protocol.mac_orchestrator.max).toBe('1.x');
    expect(CORE_MANIFEST.migration.minimum_schema_version).toBe(SCHEMA_VERSION);
  });

  it('contains no deployment credentials or absolute local paths', () => {
    const serialized = JSON.stringify(CORE_MANIFEST);
    expect(serialized).not.toMatch(/Bearer\s|token|secret|password/i);
    expect(serialized).not.toMatch(/(?:^|[" ])\/(?:Users|tmp)\//);
  });
});
