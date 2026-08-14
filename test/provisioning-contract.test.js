import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  createCandidate,
  sha256Text,
  validateReleaseManifest,
  verifyCandidate,
} from '../provisioning/contract.js';
import { OTHER_TEST_VERSION_ID, TEST_VERSION_ID } from './worker-version-ids.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const ACCOUNT_ID = 'a'.repeat(32);

function validManifest(overrides = {}) {
  return {
    kind: 'meridian-release-manifest',
    manifestVersion: 1,
    releaseVersion: '5.0.0-candidate.1',
    apiVersion: 'core.v1',
    schemaVersion: 'core.v1',
    profile: {
      name: 'core',
      modules: ['core', 'semantic-search'],
    },
    workersAI: {
      model: '@cf/baai/bge-base-en-v1.5',
      vectorDimensions: 768,
    },
    compatibility: {
      macOrchestrator: { min: '5.0.0', max: '5.x' },
      migrations: { min: 0, max: 1 },
    },
    worker: {
      namePrefix: 'meridian-core',
      entrypoint: 'src/index.js',
      compatibilityDate: '2026-08-01',
      bindings: { d1: 'DB', vectorize: 'VECTOR_INDEX', ai: 'AI' },
      credentialSecretName: 'MERIDIAN_CORE_TOKEN',
    },
    resources: {
      d1: { namePrefix: 'meridian-d1' },
      vectorize: { namePrefix: 'meridian-index', dimensions: 768, metric: 'cosine' },
    },
    migrations: { schemaPath: 'schema.sql', directory: 'migrations' },
    artifact: { sourceDigest: DIGEST },
    ...overrides,
  };
}

describe('Phase 5B release contract', () => {
  it('normalizes a complete Core-only release manifest', () => {
    const manifest = validateReleaseManifest(validManifest());

    expect(manifest.kind).toBe('meridian-release-manifest');
    expect(manifest.profile.modules).toEqual(['core', 'semantic-search']);
    expect(manifest.workersAI.vectorDimensions).toBe(768);
  });

  it('rejects missing release and compatibility fields', () => {
    const manifest = validManifest();
    delete manifest.apiVersion;

    expect(() => validateReleaseManifest(manifest)).toThrow(/apiVersion/i);
  });

  it('rejects Telegram and Workflow coupling in modules or bindings', () => {
    expect(() => validateReleaseManifest(validManifest({
      profile: { name: 'core', modules: ['core', 'telegram'] },
    }))).toThrow(/telegram|Core-only/i);

    expect(() => validateReleaseManifest(validManifest({
      worker: {
        ...validManifest().worker,
        bindings: { d1: 'DB', vectorize: 'VECTOR_INDEX', ai: 'AI', workflow: 'BRAIN_WORKFLOW' },
      },
    }))).toThrow(/workflow/i);
  });

  it('rejects modules outside the explicit Core-only allowlist', () => {
    expect(() => validateReleaseManifest(validManifest({
      profile: { name: 'core', modules: ['core', 'telegram-search'] },
    }))).toThrow(/Core-only|module/i);

    expect(() => validateReleaseManifest(validManifest({
      profile: { name: 'core', modules: ['core', 'indexer'] },
    }))).toThrow(/Core-only|module/i);

    expect(() => validateReleaseManifest(validManifest({
      profile: { name: 'core', modules: ['core', 'core'] },
    }))).toThrow(/Core-only|module/i);
  });

  it('rejects absolute paths and AI/Vectorize dimension drift', () => {
    expect(() => validateReleaseManifest(validManifest({
      worker: { ...validManifest().worker, entrypoint: '/Users/jay/src/index.js' },
    }))).toThrow(/relative|absolute|path/i);

    expect(() => validateReleaseManifest(validManifest({
      worker: { ...validManifest().worker, entrypoint: '..\\outside.js' },
    }))).toThrow(/relative|path/i);

    expect(() => validateReleaseManifest(validManifest({
      resources: {
        d1: { namePrefix: 'meridian-d1' },
        vectorize: { namePrefix: 'meridian-index', dimensions: 384, metric: 'cosine' },
      },
    }))).toThrow(/dimension/i);
  });

  it('rejects manifest paths excluded from the artifact digest', () => {
    expect(() => validateReleaseManifest(validManifest({
      worker: { ...validManifest().worker, entrypoint: '.dev.vars' },
    }))).toThrow(/digest|artifact/i);

    expect(() => validateReleaseManifest(validManifest({
      migrations: { schemaPath: '.env', directory: 'migrations' },
    }))).toThrow(/digest|artifact/i);

    expect(() => validateReleaseManifest(validManifest({
      migrations: { schemaPath: 'schema.sql', directory: '.meridian-phase5b-generated' },
    }))).toThrow(/digest|artifact/i);
  });

  it('rejects unknown fields and non-identifier Core binding aliases', () => {
    expect(() => validateReleaseManifest(validManifest({ unexpected: 'must-not-persist' }))).toThrow(/unknown|unexpected/i);
    expect(() => validateReleaseManifest(validManifest({
      worker: { ...validManifest().worker, bindings: { d1: 'document contents', vectorize: 'VECTOR_INDEX', ai: 'AI' } },
    }))).toThrow(/binding/i);
  });

  it('canonicalizes object key order and produces a SHA-256 digest', () => {
    expect(canonicalJson({ b: 2, a: { d: 4, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 4 }, b: 2 }));
    expect(sha256Text('meridian')).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('creates and verifies an immutable candidate with exact provider identifiers', () => {
    const candidate = createCandidate({
      manifest: validManifest(),
      transactionId: 'tx-contract-001',
      accountId: ACCOUNT_ID,
      resources: {
        worker: { name: 'meridian-core-tx-contract-001', providerId: 'worker-name' },
        d1: { name: 'meridian-d1-tx-contract-001', providerId: 'd1-provider-id' },
        vectorize: { name: 'meridian-index-tx-contract-001', providerId: 'meridian-index-tx-contract-001', dimensions: 768, metric: 'cosine' },
      },
      configDigest: `sha256:${'b'.repeat(64)}`,
      deployment: {
        workerName: 'meridian-core-tx-contract-001',
        versionId: TEST_VERSION_ID,
      },
    });

    expect(verifyCandidate(candidate, {
      accountId: ACCOUNT_ID,
      transactionId: 'tx-contract-001',
      sourceDigest: DIGEST,
      configDigest: `sha256:${'b'.repeat(64)}`,
      resources: candidate.resources,
      deployment: candidate.deployment,
    }).ok).toBe(true);

    expect(candidate.deployment).toEqual({
      workerName: 'meridian-core-tx-contract-001',
      versionId: TEST_VERSION_ID,
    });

    expect(() => verifyCandidate(candidate, { transactionId: 'tx-other-001' })).toThrow(/transaction/i);
    expect(() => verifyCandidate(candidate, {
      deployment: { workerName: candidate.deployment.workerName, versionId: OTHER_TEST_VERSION_ID },
    })).toThrow(/deployment|version/i);

    const changedResources = structuredClone(candidate.resources);
    changedResources.vectorize.metric = 'euclidean';
    expect(() => verifyCandidate(candidate, { resources: changedResources })).toThrow(/metric/i);

    const tampered = structuredClone(candidate);
    tampered.resources.d1.providerId = 'different-provider-id';
    expect(() => verifyCandidate(tampered, {
      accountId: ACCOUNT_ID,
      sourceDigest: DIGEST,
      configDigest: `sha256:${'b'.repeat(64)}`,
    })).toThrow(/digest|provider/i);

    expect(() => createCandidate({
      manifest: validManifest(),
      transactionId: 'tx-contract-without-version',
      accountId: ACCOUNT_ID,
      resources: candidate.resources,
      configDigest: `sha256:${'b'.repeat(64)}`,
    })).toThrow(/deployment|version/i);
  });
});
