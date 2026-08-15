import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { API_VERSION, EMBEDDING_MODEL, SCHEMA_VERSION, VECTOR_DIMENSION, VECTOR_METRIC } from '../../src/core/contract.js';
import { ROUTES } from '../../src/core/worker.js';
import { CORE_MANIFEST } from '../../src/core/manifest.js';
import { CORE_SCHEMA_VERSION } from '../../src/core/schema.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HANDOFF = path.join(ROOT, 'docs/superpowers/specs/2026-08-14-meridian-core-contract-generalization-design.md');
const read = (relativePath) => readFileSync(path.join(ROOT, relativePath), 'utf8');

function documentedRoutes(document) {
  return [...document.matchAll(/\| `(GET|POST) (\/[^`]+)` \|/g)].map((match) => `${match[1]} ${match[2]}`);
}

function phase5CoreDocuments() {
  return readdirSync(path.join(ROOT, 'docs/superpowers/specs'))
    .filter((name) => name.endsWith('.md'))
    .map((name) => path.join(ROOT, 'docs/superpowers/specs', name))
    .filter((file) => readFileSync(file, 'utf8').includes('Phase 5A design and agent handoff'));
}

describe('Meridian Core handoff contract', () => {
  it('keeps the API, schema, and compatibility values aligned', () => {
    expect(CORE_MANIFEST.api_version).toBe(API_VERSION);
    expect(CORE_MANIFEST.schema_version).toBe(SCHEMA_VERSION);
    expect(CORE_MANIFEST.schema_version).toBe(CORE_SCHEMA_VERSION);
    expect(CORE_MANIFEST.embedding).toEqual({
      model: EMBEDDING_MODEL,
      dimension: VECTOR_DIMENSION,
      metric: VECTOR_METRIC,
    });
    expect(read('compatibility/meridian-core.json')).toContain(`"api_version": "${API_VERSION}"`);
  });

  it('documents the frozen Meridian control actions and privacy boundary', () => {
    const document = read('docs/phase5/INDEXER_CONTROL_PROTOCOL.md');
    expect(document).toContain('control_version: "1.0.0"');
    for (const action of ['preview', 'index', 'rebuild', 'probe', 'delete-source', 'delete-all']) expect(document).toContain(`\`${action}\``);
    expect(document).toContain('PURGE_CORE_DATA');
    expect(document).toMatch(/never.*(absolute|root|content|vector|token)/is);
  });

  it('documents every route exported by the Core Worker', () => {
    const document = read('docs/superpowers/specs/2026-08-14-meridian-core-contract-generalization-design.md');
    const routes = documentedRoutes(document);
    const workerRoutes = Object.entries(ROUTES).map(([name, route]) => (
      name === 'health' || name === 'version' || name === 'diagnostics' ? `GET ${route}` : `POST ${route}`
    ));
    expect(routes).toEqual(expect.arrayContaining([
      'GET /health',
      'GET /version',
      ...workerRoutes.filter((route) => route !== 'GET /health' && route !== 'GET /version'),
    ]));
    expect(routes).toHaveLength(Object.keys(ROUTES).length);
  });

  it('points to actual source-of-truth files and exact validation commands', () => {
    const document = read('docs/superpowers/specs/2026-08-14-meridian-core-contract-generalization-design.md');
    for (const source of [
      'src/core/worker.js',
      'src/core/manifest.js',
      'src/core/schema.js',
      'schema.sql',
      'migrations/0001_core_foundation.sql',
      'migrations/0002_core_indexes.sql',
      'compatibility/meridian-core.json',
      'wrangler.toml',
      'package.json',
      'scripts/core-contract-check.mjs',
      'test/core/',
    ]) {
      expect(document).toContain(`\`${source}\``);
      expect(existsSync(path.join(ROOT, source))).toBe(true);
    }
    for (const command of [
      'npm ci',
      'npm test',
      'npm run typecheck',
      'npm run dry-run',
      'node scripts/core-contract-check.mjs',
      'git diff --check',
    ]) {
      expect(document).toContain(command);
    }
  });

  it('keeps exactly one Phase 5A Core handoff document', () => {
    expect(phase5CoreDocuments()).toHaveLength(1);
    expect(path.relative(ROOT, phase5CoreDocuments()[0])).toBe(
      'docs/superpowers/specs/2026-08-14-meridian-core-contract-generalization-design.md',
    );
  });

  it('provides a safe read-only contract checker', () => {
    const output = execFileSync('node', ['scripts/core-contract-check.mjs'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    });
    expect(output).toMatch(/PASS/);
    expect(output).toContain('0 failure');
    expect(output).not.toMatch(/Bearer\s|secret|token|password|\/Users\/|\/private\/|\/tmp\/|file:\/\//i);
  });
});
