import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createCandidate } from '../provisioning/contract.js';
import {
  createLedger,
  loadLedger,
  persistLedger,
  recordMutation,
  updateLedger,
} from '../provisioning/ledger.js';
import { withGeneratedBearerSecret, writeEphemeralSecretsFile } from '../provisioning/secrets.js';
import { TEST_VERSION_ID } from './worker-version-ids.js';

const MANIFEST = {
  kind: 'meridian-release-manifest',
  manifestVersion: 1,
  releaseVersion: '5.0.0-candidate.1',
  apiVersion: 'core.v1',
  schemaVersion: 'core.v1',
  profile: { name: 'core', modules: ['core', 'semantic-search'] },
  workersAI: { model: '@cf/baai/bge-base-en-v1.5', vectorDimensions: 768 },
  compatibility: { macOrchestrator: { min: '5.0.0', max: '5.x' }, migrations: { min: 0, max: 1 } },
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
  artifact: { sourceDigest: `sha256:${'a'.repeat(64)}` },
};

const ACCOUNT = { profile: 'meridian', accountId: 'a'.repeat(32) };
const INVENTORY = { worker: null, d1: [], vectorize: [] };

describe('nonsecret transaction ledger', () => {
  it('creates the complete resumable transaction shape', () => {
    const ledger = createLedger({
      transactionId: 'tx-ledger-001',
      manifest: MANIFEST,
      account: ACCOUNT,
      inventory: INVENTORY,
      now: '2026-08-14T12:00:00.000Z',
    });

    expect(ledger).toMatchObject({
      ledgerVersion: 1,
      transactionId: 'tx-ledger-001',
      state: 'planned',
      account: ACCOUNT,
      preExisting: INVENTORY,
      created: { d1: null, vectorize: null, worker: null },
      deployment: null,
      rollback: { state: 'not_started', actions: [] },
    });
    expect(ledger.secret).toEqual({ name: 'MERIDIAN_CORE_TOKEN', state: 'not_started' });
  });

  it('records mutations immutably and preserves the latest ledger state', () => {
    const ledger = createLedger({ transactionId: 'tx-ledger-002', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY, now: '2026-08-14T12:00:00.000Z' });
    const next = recordMutation(ledger, {
      operation: 'create-d1',
      status: 'started',
      resource: { name: 'meridian-d1-tx-ledger-002' },
    }, '2026-08-14T12:01:00.000Z');

    expect(ledger.mutations).toEqual([]);
    expect(next.mutations).toHaveLength(1);
    expect(next.updatedAt).toBe('2026-08-14T12:01:00.000Z');
  });

  it('persists atomically with private file permissions and rejects secret material', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-ledger-'));
    const path = join(root, 'transaction.json');
    const ledger = createLedger({ transactionId: 'tx-ledger-003', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY, now: '2026-08-14T12:00:00.000Z' });

    await persistLedger(path, ledger);
    const loaded = await loadLedger(path);
    expect(loaded.transactionId).toBe('tx-ledger-003');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await readFile(path, 'utf8')).includes('MERIDIAN_CORE_TOKEN')).toBe(true);

    await expect(persistLedger(path, { ...ledger, secretValue: 'real-secret-value' }, ['real-secret-value'])).rejects.toThrow(/secret/i);
    await rm(root, { recursive: true, force: true });
  });

  it('fails closed when a persisted ledger is edited after its integrity digest is recorded', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-ledger-integrity-'));
    const path = join(root, 'transaction.json');
    const ledger = createLedger({ transactionId: 'tx-ledger-integrity', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY, now: '2026-08-14T12:00:00.000Z' });
    await persistLedger(path, ledger);
    const edited = JSON.parse(await readFile(path, 'utf8'));
    edited.state = 'validated';
    await writeFile(path, `${JSON.stringify(edited)}\n`);

    await expect(loadLedger(path)).rejects.toThrow(/integrity/i);
    await rm(root, { recursive: true, force: true });
  });

  it('rejects validation checks that contain non-allowlisted detail fields', () => {
    const ledger = createLedger({ transactionId: 'tx-ledger-validation', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY, now: '2026-08-14T12:00:00.000Z' });

    expect(() => updateLedger(ledger, {
      validation: { state: 'passed', checks: [{ name: 'auth-negative', status: 'passed', details: 'raw provider response' }] },
    })).toThrow(/validation|detail/i);
  });

  it('rejects credential and raw-content aliases in mutation state', () => {
    const ledger = createLedger({ transactionId: 'tx-ledger-aliases', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY, now: '2026-08-14T12:00:00.000Z' });

    expect(() => recordMutation(ledger, {
      operation: 'diagnostic',
      status: 'started',
      resource: { content: 'raw provider body', credential: 'secret-value' },
    })).toThrow(/nonsecret|content|credential/i);
  });

  it('rejects arbitrary nested candidate fields from ledger state', () => {
    const ledger = createLedger({ transactionId: 'tx-ledger-candidate', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY, now: '2026-08-14T12:00:00.000Z' });
    const candidate = createCandidate({
      manifest: MANIFEST,
      transactionId: 'tx-ledger-candidate',
      accountId: ACCOUNT.accountId,
      resources: {
        worker: { kind: 'worker', name: 'meridian-core-tx-ledger-candidate', providerId: 'meridian-core-tx-ledger-candidate', createdByTransaction: true },
        d1: { kind: 'd1', name: 'meridian-d1-tx-ledger-candidate', providerId: 'd1-meridian-d1-tx-ledger-candidate', createdByTransaction: true },
        vectorize: { kind: 'vectorize', name: 'meridian-index-tx-ledger-candidate', providerId: 'meridian-index-tx-ledger-candidate', dimensions: 768, metric: 'cosine', createdByTransaction: true },
      },
      configDigest: `sha256:${'b'.repeat(64)}`,
      deployment: { workerName: 'meridian-core-tx-ledger-candidate', versionId: TEST_VERSION_ID },
    });

    expect(() => updateLedger(ledger, { candidate: { ...candidate, artifact: { ...candidate.artifact, oauthToken: 'raw-token' } } })).toThrow(/candidate|oauthToken|allowed/i);
  });
});

describe('one-shot bearer secret handoff', () => {
  it('generates cryptographic bearer material and transfers it exactly once without returning it', async () => {
    let transferred;
    const result = await withGeneratedBearerSecret(async ({ name, take }) => {
      expect(name).toBe('MERIDIAN_CORE_TOKEN');
      transferred = take();
      expect(transferred).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(() => take()).toThrow(/once|transferred/i);
      return { providerStored: true };
    }, {
      name: 'MERIDIAN_CORE_TOKEN',
      randomBytes: () => Buffer.alloc(32, 7),
    });

    expect(result).toEqual({ providerStored: true });
    expect(JSON.stringify(result)).not.toContain(transferred);
  });

  it('writes a private one-shot Wrangler secrets file and removes it on cleanup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-secret-'));
    const artifact = await writeEphemeralSecretsFile({
      name: 'MERIDIAN_CORE_TOKEN',
      value: 'ephemeral-secret-value',
      directory: root,
    });

    expect((await stat(artifact.secretFilePath)).mode & 0o777).toBe(0o600);
    expect(await readFile(artifact.secretFilePath, 'utf8')).toContain('ephemeral-secret-value');
    expect(JSON.stringify({ secretFilePath: artifact.secretFilePath })).not.toContain('ephemeral-secret-value');
    await artifact.cleanup();
    await expect(stat(artifact.secretFilePath)).rejects.toThrow();
    await rm(root, { recursive: true, force: true });
  });
});
