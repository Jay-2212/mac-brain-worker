import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalJson, createCandidate, sha256Text } from '../provisioning/contract.js';
import {
  createLedger,
  loadLedger,
  persistLedger,
  recordMutation,
  updateLedger,
  verifyLedgerIntegrity,
} from '../provisioning/ledger.js';
import { withGeneratedBearerSecret, writeEphemeralSecretsFile } from '../provisioning/secrets.js';
import { TEST_VERSION_ID } from './worker-version-ids.js';

const MANIFEST = {
  kind: 'meridian-release-manifest',
  manifestVersion: 1,
  releaseVersion: '5A.1.0',
  apiVersion: '1.0.0',
  schemaVersion: 2,
  profile: { name: 'core', modules: ['core', 'semantic-search'] },
  workersAI: { model: '@cf/baai/bge-base-en-v1.5', vectorDimensions: 768 },
  compatibility: { macOrchestrator: { min: '1.0.0', max: '1.x' }, migrations: { min: 2, max: 2 } },
  worker: {
    namePrefix: 'meridian-core',
    entrypoint: 'src/core/worker.js',
    compatibilityDate: '2026-08-14',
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

function resignLedger(ledger) {
  const unsigned = structuredClone(ledger);
  delete unsigned.integrityDigest;
  return { ...unsigned, integrityDigest: sha256Text(canonicalJson(unsigned)) };
}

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
    expect(next.mutations[0].classification).toBe('create_intent');
  });

  it('requires a preceding durable create intent before accepting a successful create marker', () => {
    const transactionId = 'tx-ledger-create-intent';
    const names = {
      name: 'meridian-d1-tx-ledger-create-intent',
      providerId: 'd1-meridian-d1-tx-ledger-create-intent',
    };
    const ledger = createLedger({ transactionId, manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY, now: '2026-08-14T12:00:00.000Z' });
    const invalidLedger = resignLedger({
      ...ledger,
      updatedAt: '2026-08-14T12:00:02.000Z',
      created: { ...ledger.created, d1: { kind: 'd1', ...names, createdByTransaction: true } },
      mutations: [{
        operation: 'create-d1',
        status: 'succeeded',
        classification: 'create_succeeded',
        resource: { kind: 'd1', ...names, createdByTransaction: true },
        recordedAt: '2026-08-14T12:00:02.000Z',
      }],
    });

    expect(() => verifyLedgerIntegrity(invalidLedger)).toThrow(/intent|preceding/i);
  });

  it('rejects a successful create marker without matching durable ledger ownership', () => {
    const transactionId = 'tx-ledger-create-ownership';
    const names = {
      name: 'meridian-d1-tx-ledger-create-ownership',
      providerId: 'd1-meridian-d1-tx-ledger-create-ownership',
    };
    const ledger = createLedger({ transactionId, manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY, now: '2026-08-14T12:00:00.000Z' });
    const intentLedger = recordMutation(ledger, {
      operation: 'create-d1',
      status: 'started',
      resource: { kind: 'd1', name: names.name },
    }, '2026-08-14T12:00:01.000Z');

    expect(() => recordMutation(intentLedger, {
      operation: 'create-d1',
      status: 'succeeded',
      resource: { kind: 'd1', ...names, createdByTransaction: true },
    }, '2026-08-14T12:00:02.000Z')).toThrow(/created|ownership|durable/i);
  });

  it('rejects a successful create marker whose resource differs from durable ledger ownership', () => {
    const transactionId = 'tx-ledger-create-match';
    const names = {
      name: 'meridian-d1-tx-ledger-create-match',
      providerId: 'd1-meridian-d1-tx-ledger-create-match',
    };
    const ledger = createLedger({ transactionId, manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY, now: '2026-08-14T12:00:00.000Z' });
    const intentLedger = recordMutation(ledger, {
      operation: 'create-d1',
      status: 'started',
      resource: { kind: 'd1', name: names.name },
    }, '2026-08-14T12:00:01.000Z');
    const owned = { kind: 'd1', ...names, createdByTransaction: true };
    const ownedLedger = resignLedger({
      ...intentLedger,
      updatedAt: '2026-08-14T12:00:01.500Z',
      created: { ...intentLedger.created, d1: owned },
    });

    expect(() => recordMutation(ownedLedger, {
      operation: 'create-d1',
      status: 'succeeded',
      resource: { kind: 'd1', name: names.name, providerId: 'd1-different', createdByTransaction: true },
    }, '2026-08-14T12:00:02.000Z')).toThrow(/match|ownership|created/i);
  });

  it('requires a durable Worker provider identity in transaction-owned state', () => {
    const ledger = createLedger({ transactionId: 'tx-ledger-worker-id', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY, now: '2026-08-14T12:00:00.000Z' });
    const worker = {
      kind: 'worker',
      name: 'meridian-core-tx-ledger-worker-id',
      providerId: 'meridian-core-tx-ledger-worker-id',
      createdByTransaction: true,
    };

    expect(() => updateLedger(ledger, {
      created: { ...ledger.created, worker },
    })).toThrow(/durable|provider identity/i);

    const durable = { ...worker, providerId: 'b'.repeat(32) };
    const validLedger = resignLedger({
      ...ledger,
      updatedAt: '2026-08-14T12:00:02.000Z',
      created: { ...ledger.created, worker: durable },
      mutations: [
        {
          operation: 'create-worker',
          status: 'started',
          classification: 'create_intent',
          resource: { kind: 'worker', name: worker.name },
          recordedAt: '2026-08-14T12:00:01.000Z',
        },
        {
          operation: 'create-worker',
          status: 'succeeded',
          classification: 'create_succeeded',
          resource: durable,
          recordedAt: '2026-08-14T12:00:02.000Z',
        },
      ],
    });
    expect(verifyLedgerIntegrity(validLedger)).toBe(true);
  });

  it('requires durable Worker IDs from storage locations and bounds rollback identities', () => {
    const ledger = createLedger({ transactionId: 'tx-ledger-worker-id-context', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY, now: '2026-08-14T12:00:00.000Z' });
    const workerName = 'meridian-core-tx-ledger-worker-id-context';

    expect(() => updateLedger(ledger, {
      created: { ...ledger.created, worker: { name: workerName, providerId: workerName, createdByTransaction: true } },
    })).toThrow(/durable|provider identity/i);

    expect(() => recordMutation(ledger, {
      operation: 'create-worker',
      status: 'succeeded',
      resource: { name: workerName, providerId: workerName },
    })).toThrow(/durable|provider identity|kind/i);

    expect(() => recordMutation(ledger, {
      operation: 'create-d1',
      status: 'succeeded',
    })).toThrow(/resource|provider/i);

    expect(() => updateLedger(ledger, {
      rollback: {
        state: 'running',
        actions: [{ resource: 'd1', providerId: 'x'.repeat(129), state: 'deleted' }],
      },
    })).toThrow(/bounded|provider identity/i);
  });

  it('bounds and revalidates the nonsecret account identity', () => {
    expect(() => createLedger({
      transactionId: 'tx-ledger-account-profile',
      manifest: MANIFEST,
      account: { profile: 'p'.repeat(193), accountId: ACCOUNT.accountId },
      inventory: INVENTORY,
    })).toThrow(/profile|bounded/i);

    const ledger = createLedger({ transactionId: 'tx-ledger-account-update', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY });
    expect(() => updateLedger(ledger, {
      account: { profile: 'meridian', accountId: 'not-an-account-id' },
    })).toThrow(/account|identity/i);
  });

  it('rejects signed account/profile and transaction identity rebinding', () => {
    const ledger = createLedger({ transactionId: 'tx-ledger-immutable-context', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY });

    expect(() => updateLedger(ledger, {
      account: { profile: 'other-profile', accountId: 'c'.repeat(32) },
    })).toThrow(/immutable|context|identity/i);
    expect(() => updateLedger(ledger, {
      transactionId: 'tx-ledger-rebound',
    })).toThrow(/immutable|context|identity/i);
  });

  it('rejects signed create ownership without a matching successful mutation', () => {
    const ledger = createLedger({ transactionId: 'tx-ledger-orphan-created', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY });
    const invalidLedger = resignLedger({
      ...ledger,
      created: {
        ...ledger.created,
        d1: { kind: 'd1', name: 'meridian-d1-orphan-created', providerId: 'orphan-d1', createdByTransaction: true },
      },
    });

    expect(() => verifyLedgerIntegrity(invalidLedger)).toThrow(/successful|provenance|created/i);
  });

  it('rejects a successful create linked to an intent with a different expected name', () => {
    const ledger = createLedger({ transactionId: 'tx-ledger-intent-name', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY });
    const owned = { kind: 'd1', name: 'meridian-d1-actual', providerId: 'd1-actual', createdByTransaction: true };
    const invalidLedger = resignLedger({
      ...ledger,
      created: { ...ledger.created, d1: owned },
      mutations: [
        {
          operation: 'create-d1',
          status: 'started',
          classification: 'create_intent',
          resource: { kind: 'd1', name: 'meridian-d1-expected' },
          recordedAt: '2026-08-14T12:00:01.000Z',
        },
        {
          operation: 'create-d1',
          status: 'succeeded',
          classification: 'create_succeeded',
          resource: owned,
          recordedAt: '2026-08-14T12:00:02.000Z',
        },
      ],
      updatedAt: '2026-08-14T12:00:02.000Z',
    });

    expect(() => verifyLedgerIntegrity(invalidLedger)).toThrow(/intent|name|match/i);
  });

  it('rejects a successful Vectorize create linked to different immutable attributes', () => {
    const ledger = createLedger({ transactionId: 'tx-ledger-intent-attributes', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY });
    const owned = {
      kind: 'vectorize',
      name: 'meridian-index-actual',
      providerId: 'meridian-index-actual',
      dimensions: 768,
      metric: 'cosine',
      createdByTransaction: true,
    };
    const invalidLedger = resignLedger({
      ...ledger,
      created: { ...ledger.created, vectorize: owned },
      mutations: [
        {
          operation: 'create-vectorize',
          status: 'started',
          classification: 'create_intent',
          resource: { kind: 'vectorize', name: owned.name, dimensions: 384, metric: 'cosine' },
          recordedAt: '2026-08-14T12:00:01.000Z',
        },
        {
          operation: 'create-vectorize',
          status: 'succeeded',
          classification: 'create_succeeded',
          resource: owned,
          recordedAt: '2026-08-14T12:00:02.000Z',
        },
      ],
      updatedAt: '2026-08-14T12:00:02.000Z',
    });

    expect(() => verifyLedgerIntegrity(invalidLedger)).toThrow(/intent|dimension|attribute|match/i);
  });

  it('validates signed transaction and complete manifest schemas', () => {
    const ledger = createLedger({ transactionId: 'tx-ledger-schema', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY });
    const invalidTransaction = resignLedger({ ...ledger, transactionId: 'invalid transaction id' });
    const invalidManifest = resignLedger({
      ...ledger,
      manifest: { ...MANIFEST, worker: { ...MANIFEST.worker, unexpected: 'field' } },
    });

    expect(() => verifyLedgerIntegrity(invalidTransaction)).toThrow(/transaction/i);
    expect(() => verifyLedgerIntegrity(invalidManifest)).toThrow(/manifest|unexpected/i);
  });

  it('rejects manifest and pre-existing context rebinding while allowing state updates', () => {
    const ledger = createLedger({ transactionId: 'tx-ledger-context', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY });
    const stateUpdate = updateLedger(ledger, { state: 'provisioning' });

    expect(stateUpdate.state).toBe('provisioning');
    expect(() => updateLedger(ledger, {
      manifest: { ...MANIFEST, releaseVersion: '5A.2.0' },
    })).toThrow(/immutable|context|manifest/i);
    expect(() => updateLedger(ledger, {
      preExisting: { ...ledger.preExisting, d1: [{ kind: 'd1', name: 'rebound-db', providerId: 'rebound-id' }] },
    })).toThrow(/immutable|context|pre.?existing/i);
  });

  it.each(['startedAt', 'updatedAt'])('rejects an invalid %s timestamp in a signed ledger', (field) => {
    const ledger = createLedger({ transactionId: `tx-ledger-${field}`, manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY });
    const invalidLedger = resignLedger({ ...ledger, [field]: 'not-an-iso-timestamp' });

    expect(() => verifyLedgerIntegrity(invalidLedger)).toThrow(/timestamp|ISO|date/i);
  });

  it('caps mutation and rollback history collections', () => {
    const ledger = createLedger({ transactionId: 'tx-ledger-caps', manifest: MANIFEST, account: ACCOUNT, inventory: INVENTORY });
    const tooManyMutations = resignLedger({
      ...ledger,
      mutations: Array.from({ length: 129 }, (_, index) => ({
        operation: `diagnostic-${index}`,
        status: 'started',
        recordedAt: '2026-08-14T12:00:01.000Z',
      })),
    });
    const tooManyRollbackActions = resignLedger({
      ...ledger,
      rollback: {
        state: 'running',
        actions: Array.from({ length: 65 }, () => ({ resource: 'd1', state: 'blocked' })),
      },
    });

    expect(() => verifyLedgerIntegrity(tooManyMutations)).toThrow(/mutation|limit|bounded/i);
    expect(() => verifyLedgerIntegrity(tooManyRollbackActions)).toThrow(/rollback|limit|bounded/i);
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
