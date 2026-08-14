import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CORE_MANIFEST } from '../src/core/manifest.js';
import { CORE_DEPLOYMENT } from '../src/core/deployment.js';
import { createCoreReleaseManifest } from '../provisioning/core-release-manifest.js';
import { validateReleaseManifest } from '../provisioning/contract.js';

describe('Phase 5 integration seam', () => {
  it('generates a B manifest directly from the A Core contract', () => {
    const manifest = validateReleaseManifest(createCoreReleaseManifest({ sourceDigest: `sha256:${'a'.repeat(64)}` }));
    expect(manifest.apiVersion).toBe(CORE_MANIFEST.api_version);
    expect(manifest.schemaVersion).toBe(CORE_MANIFEST.schema_version);
    expect(manifest.workersAI).toEqual({ model: CORE_MANIFEST.embedding.model, vectorDimensions: CORE_MANIFEST.embedding.dimension });
    expect(manifest.worker).toMatchObject({
      entrypoint: CORE_DEPLOYMENT.entrypoint,
      credentialSecretName: CORE_DEPLOYMENT.secret_name,
      bindings: CORE_DEPLOYMENT.bindings,
    });
    expect(manifest.migrations).toEqual({ schemaPath: CORE_DEPLOYMENT.schema_path, directory: CORE_DEPLOYMENT.migrations_directory });
    expect(manifest.profile.modules).toEqual(['core', 'semantic-search']);
    expect(manifest.worker.entrypoint).not.toBe('src/index.js');
  });

  it('keeps the documented ownership boundary explicit', () => {
    const protocol = readFileSync(new URL('../docs/phase5/INDEXER_PROTOCOL.md', import.meta.url), 'utf8');
    expect(protocol).toMatch(/Mac Orchestrator owns installation, configuration, scheduling, and\s+lifecycle/);
    expect(protocol).toContain('/api/v1/sources/reconcile');
    expect(protocol).toContain('MERIDIAN_CORE_TOKEN');
    expect(protocol).not.toMatch(/default.*(Documents|Downloads|Desktop)/i);
  });
});
