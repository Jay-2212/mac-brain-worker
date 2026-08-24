import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { computeArtifactDigest } from '../provisioning/artifact.js';
import { materializeResourceNames } from '../provisioning/config.js';
import { canonicalJson, sha256Text } from '../provisioning/contract.js';
import { createLedger, recordMutation, updateLedger } from '../provisioning/ledger.js';
import { provision, rollback } from '../provisioning/provisioner.js';
import { TEST_VERSION_ID } from './worker-version-ids.js';
import { materializeCoreArtifact } from '../scripts/core-artifact.mjs';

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
const OTHER_ACCOUNT = { profile: 'meridian', accountId: 'c'.repeat(32) };
const WORKER_PROVIDER_ID = 'b'.repeat(32);
const temporaryConfigRoots = [];
let ARTIFACT_ROOT;

beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), 'meridian-provisioning-artifact-'));
  ARTIFACT_ROOT = join(root, 'artifact');
  const artifact = await materializeCoreArtifact({ sourceRoot: process.cwd(), destination: ARTIFACT_ROOT });
  MANIFEST.artifact.sourceDigest = artifact.sourceDigest;
});

afterAll(async () => {
  if (ARTIFACT_ROOT) await rm(join(ARTIFACT_ROOT, '..'), { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(temporaryConfigRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function clone(value) {
  return structuredClone(value);
}

function resignLedger(ledger) {
  const unsigned = clone(ledger);
  delete unsigned.integrityDigest;
  return { ...unsigned, integrityDigest: sha256Text(canonicalJson(unsigned)) };
}

class FakeProvider {
  constructor({ failAt = null, preExisting = {}, vectorizeAttributesDrift = false, atomicDeleteByProviderId = true, atomicWorkerReservation = true, migrationRetrySafe = false, migrationState = 'applied', migrationApplied = null, observedWorkerName = null, deleteNoOp = false, deleteReplacement = null, account = ACCOUNT, crashAfterCreate = null, createOutcomeError = null, deleteFailAt = null, deleteInterruptAt = null, inspectFailAt = null } = {}) {
    this.failAt = failAt;
    this.vectorizeAttributesDrift = vectorizeAttributesDrift;
    this.migrationRetrySafe = migrationRetrySafe;
    this.migrationState = migrationState;
    this.atomicWorkerReservation = atomicWorkerReservation;
    this.migrationApplied = migrationApplied;
    this.observedWorkerName = observedWorkerName;
    this.deleteNoOp = deleteNoOp;
    this.deleteReplacement = deleteReplacement;
    this.account = account;
    this.crashAfterCreate = crashAfterCreate;
    this.createOutcomeError = createOutcomeError;
    this.deleteFailAt = deleteFailAt;
    this.deleteInterruptAt = deleteInterruptAt;
    this.inspectFailAt = inspectFailAt;
    this.calls = [];
    this.configPaths = [];
    this.resources = {
      worker: preExisting.worker || null,
      d1: clone(preExisting.d1 || []),
      vectorize: clone(preExisting.vectorize || []),
    };
    if (!atomicDeleteByProviderId) {
      this.deleteD1ByProviderId = undefined;
      this.deleteVectorizeByProviderId = undefined;
    }
    if (!atomicWorkerReservation) this.reserveWorker = undefined;
  }

  maybeFail(operation) {
    if (this.failAt === operation) {
      const error = new Error(`${operation} provider body contains document contents`);
      error.code = `fake_${operation}_failed`;
      throw error;
    }
  }

  createOutcomeErrorFor(kind) {
    if (this.createOutcomeError?.kind !== kind) return null;
    const error = new Error('provider create outcome is unresolved');
    error.code = this.createOutcomeError.code;
    if (this.createOutcomeError.retryable !== undefined) error.retryable = this.createOutcomeError.retryable;
    return error;
  }

  async identify() {
    this.calls.push('identify');
    return this.account;
  }

  async inspectCapabilities({ configPath } = {}) {
    this.calls.push('capabilities');
    this.configPaths.push({ operation: 'capabilities', configPath });
    return {
      workers: { available: true },
      d1: { available: true },
      vectorize: { available: true },
      workersAI: { available: true, modelAvailable: true },
    };
  }

  async inventory({ workerName, configPath } = {}) {
    this.calls.push('inventory');
    this.configPaths.push({ operation: 'inventory', configPath });
    return {
      worker: this.resources.worker?.name === workerName ? clone(this.resources.worker) : null,
      d1: clone(this.resources.d1),
      vectorize: clone(this.resources.vectorize),
    };
  }

  async reserveWorker({ workerName, configPath }) {
    this.calls.push('reserve-worker');
    this.configPaths.push({ operation: 'reserve-worker', configPath });
    this.maybeFail('reserve-worker');
    if (this.resources.worker) throw new Error('worker name already exists');
    const outcomeError = this.createOutcomeErrorFor('worker');
    if (outcomeError && !this.createOutcomeError.persistResource) throw outcomeError;
    const resource = { kind: 'worker', name: workerName, providerId: WORKER_PROVIDER_ID };
    this.resources.worker = clone(resource);
    if (outcomeError) throw outcomeError;
    if (this.crashAfterCreate === 'worker') {
      throw Object.assign(new Error('provider outcome is ambiguous'), { code: 'provider_timeout', ambiguous: true });
    }
    return resource;
  }

  async createD1({ name, configPath }) {
    this.calls.push('create-d1');
    this.configPaths.push({ operation: 'create-d1', configPath });
    this.maybeFail('d1');
    const outcomeError = this.createOutcomeErrorFor('d1');
    if (outcomeError && !this.createOutcomeError.persistResource) throw outcomeError;
    const resource = { kind: 'd1', name, providerId: `d1-${name}` };
    this.resources.d1.push(resource);
    if (outcomeError) throw outcomeError;
    if (this.crashAfterCreate === 'd1') {
      throw Object.assign(new Error('provider outcome is ambiguous'), { code: 'provider_timeout', ambiguous: true });
    }
    return resource;
  }

  async createVectorize({ name, dimensions, metric, configPath }) {
    this.calls.push('create-vectorize');
    this.configPaths.push({ operation: 'create-vectorize', configPath });
    this.maybeFail('vectorize');
    const outcomeError = this.createOutcomeErrorFor('vectorize');
    if (outcomeError && !this.createOutcomeError.persistResource) throw outcomeError;
    const resource = { kind: 'vectorize', name, providerId: name, dimensions: this.vectorizeAttributesDrift ? dimensions / 2 : dimensions, metric };
    this.resources.vectorize.push(resource);
    if (outcomeError) throw outcomeError;
    if (this.crashAfterCreate === 'vectorize') {
      throw Object.assign(new Error('provider outcome is ambiguous'), { code: 'provider_timeout', ambiguous: true });
    }
    return resource;
  }

  async stageSecret({ name, value }) {
    this.calls.push({ operation: 'stage-secret', name, valueLength: value.length });
    this.maybeFail('secret');
    return { secretFilePath: 'ephemeral-secret-file.json' };
  }

  async applyMigrations({ configPath } = {}) {
    this.calls.push('migrations');
    this.configPaths.push({ operation: 'migrations', configPath });
    this.maybeFail('migration');
    return { state: this.migrationState, applied: this.migrationApplied || ['schema.sql', 'migrations'] };
  }

  async uploadCandidate({ workerName, secretFilePath, configPath }) {
    this.calls.push({ operation: 'upload', secretFilePath });
    this.configPaths.push({ operation: 'upload', configPath });
    this.maybeFail('upload');
    this.resources.worker = { ...(this.resources.worker || { kind: 'worker', providerId: WORKER_PROVIDER_ID }), name: workerName };
    return { workerName, versionId: TEST_VERSION_ID };
  }

  async deployCandidate({ versionId, configPath }) {
    this.calls.push('deploy');
    this.configPaths.push({ operation: 'deploy', configPath });
    this.maybeFail('deploy');
    return { versionId, state: 'deployed' };
  }

  async inspectCandidate({ workerName, versionId, configPath }) {
    this.calls.push('inspect-candidate');
    this.configPaths.push({ operation: 'inspect-candidate', configPath });
    return { workerName: this.observedWorkerName || workerName, versionId, state: 'observed' };
  }

  async inspectWorkerByProviderId({ name, providerId }) {
    this.calls.push({ operation: 'inspect-worker', name, providerId });
    if (this.inspectFailAt === 'worker') throw Object.assign(new Error('provider read failed'), { code: 'provider_timeout' });
    const resource = this.resources.worker;
    return resource && resource.providerId === providerId ? clone(resource) : resource ? clone(resource) : null;
  }

  async inspectD1ByProviderId({ providerId }) {
    this.calls.push({ operation: 'inspect-d1', providerId });
    if (this.inspectFailAt === 'd1') throw Object.assign(new Error('provider read failed'), { code: 'provider_timeout' });
    return clone(this.resources.d1.find((resource) => resource.providerId === providerId) || null);
  }

  async inspectVectorizeByProviderId({ providerId }) {
    this.calls.push({ operation: 'inspect-vectorize', providerId });
    if (this.inspectFailAt === 'vectorize') throw Object.assign(new Error('provider read failed'), { code: 'provider_timeout' });
    return clone(this.resources.vectorize.find((resource) => resource.providerId === providerId) || null);
  }

  deleteFailure(kind) {
    if (this.deleteFailAt !== kind && this.deleteInterruptAt !== kind) return null;
    const error = new Error('cleanup outcome is uncertain');
    error.code = this.deleteInterruptAt === kind ? 'provider_timeout' : `fake_delete_${kind}_failed`;
    error.ambiguous = this.deleteInterruptAt === kind;
    return error;
  }

  async deleteWorkerByProviderId({ name, providerId }) {
    this.calls.push({ operation: 'delete-worker', name, providerId });
    const current = this.resources.worker;
    if (!current) return { kind: 'worker', name, providerId, state: 'already_absent' };
    if (current.providerId !== providerId || current.name !== name) throw new Error('provider ID mismatch');
    const failure = this.deleteFailure('worker');
    if (failure && this.deleteInterruptAt !== 'worker') throw failure;
    if (!this.deleteNoOp) this.resources.worker = this.deleteReplacement?.kind === 'worker'
      ? { kind: 'worker', name: this.deleteReplacement.name, providerId }
      : null;
    if (failure) throw failure;
    return { kind: 'worker', name, providerId, state: 'deleted' };
  }

  async deleteD1ByProviderId({ name, providerId }) {
    this.calls.push({ operation: 'delete-d1', name, providerId });
    const current = this.resources.d1.find((resource) => resource.providerId === providerId);
    if (!current) return { kind: 'd1', name, providerId, state: 'already_absent' };
    if (current.name !== name) throw new Error('provider ID mismatch');
    const failure = this.deleteFailure('d1');
    if (failure && this.deleteInterruptAt !== 'd1') throw failure;
    if (this.deleteReplacement?.kind === 'd1') {
      this.resources.d1 = [{ kind: 'd1', name: this.deleteReplacement.name, providerId }];
    } else if (!this.deleteNoOp) this.resources.d1 = this.resources.d1.filter((resource) => resource.name !== name);
    if (failure) throw failure;
    return { name, state: 'deleted' };
  }

  async deleteVectorizeByProviderId({ name, providerId, dimensions, metric }) {
    this.calls.push({ operation: 'delete-vectorize', name, providerId });
    const current = this.resources.vectorize.find((resource) => resource.providerId === providerId);
    if (!current) return { kind: 'vectorize', name, providerId, dimensions, metric, state: 'already_absent' };
    if (current.name !== name || current.dimensions !== dimensions || current.metric !== metric) throw new Error('provider attributes mismatch');
    const failure = this.deleteFailure('vectorize');
    if (failure && this.deleteInterruptAt !== 'vectorize') throw failure;
    if (this.deleteReplacement?.kind === 'vectorize') {
      this.resources.vectorize = [{ kind: 'vectorize', name: this.deleteReplacement.name, providerId, dimensions, metric }];
    } else if (!this.deleteNoOp) this.resources.vectorize = this.resources.vectorize.filter((resource) => resource.name !== name);
    if (failure) throw failure;
    return { name, state: 'deleted' };
  }
}

function memoryStore({ failAtSave = null } = {}) {
  let current = null;
  let saveCount = 0;
  return {
    async load() { return current ? clone(current) : null; },
    async save(ledger) {
      saveCount += 1;
      if (saveCount === failAtSave) {
        failAtSave = null;
        throw Object.assign(new Error('ledger store interrupted'), { code: 'ledger_store_interrupted' });
      }
      current = clone(ledger);
    },
    get() { return current ? clone(current) : null; },
    saves() { return saveCount; },
  };
}

function options(provider, store, transactionId = 'tx-provision-001', extra = {}) {
  return {
    manifest: MANIFEST,
    sourceRoot: ARTIFACT_ROOT,
    transactionId,
    provider,
    ledgerStore: store,
    configPath: async ({ text }) => {
      const root = await mkdtemp(join(ARTIFACT_ROOT, '.meridian-phase5b-test-'));
      temporaryConfigRoots.push(root);
      const path = join(root, 'wrangler.jsonc');
      await writeFile(path, text);
      return path;
    },
    secretSink: ({ name, value }) => provider.stageSecret({ name, value }),
    validationRunner: async () => ({ complete: true, checks: [
      { name: 'auth-negative', status: 'passed' },
      { name: 'synthetic-ingest-search-delete', status: 'passed' },
    ] }),
    clock: () => '2026-08-14T12:00:00.000Z',
    ...extra,
  };
}

function signedCreateLedger(ledger, kind, resource, recordedAt = '2026-08-14T12:00:02.000Z') {
  const intent = {
    kind,
    ...(resource.name !== undefined ? { name: resource.name } : {}),
    ...(kind === 'vectorize' && resource.dimensions !== undefined ? { dimensions: resource.dimensions, metric: resource.metric } : {}),
  };
  return resignLedger({
    ...ledger,
    created: { ...ledger.created, [kind]: clone(resource) },
    mutations: [
      ...ledger.mutations,
      {
        operation: `create-${kind}`,
        status: 'started',
        classification: 'create_intent',
        resource: intent,
        recordedAt: '2026-08-14T12:00:01.000Z',
      },
      {
        operation: `create-${kind}`,
        status: 'succeeded',
        classification: 'create_succeeded',
        resource: clone(resource),
        recordedAt,
      },
    ],
    updatedAt: recordedAt,
  });
}

function durableOwnedResource(kind, transactionId) {
  const names = materializeResourceNames(MANIFEST, transactionId);
  if (kind === 'worker') {
    return { kind, name: names.worker.name, providerId: WORKER_PROVIDER_ID, createdByTransaction: true };
  }
  if (kind === 'd1') {
    return { kind, name: names.d1.name, providerId: `d1-${names.d1.name}`, createdByTransaction: true };
  }
  return {
    kind,
    name: names.vectorize.name,
    providerId: names.vectorize.name,
    dimensions: MANIFEST.resources.vectorize.dimensions,
    metric: MANIFEST.resources.vectorize.metric,
    createdByTransaction: true,
  };
}

function rollbackCompletionAction(resource, state = 'deleted') {
  return {
    resource: resource.kind,
    name: resource.name,
    providerId: resource.providerId,
    ...(resource.kind === 'vectorize' ? { dimensions: resource.dimensions, metric: resource.metric } : {}),
    state,
  };
}

describe('transactional provisioning', () => {
  it('provisions a clean namespace in the required order and returns no secret', async () => {
    const provider = new FakeProvider();
    const store = memoryStore();
    const result = await provision(options(provider, store));

    expect(result.ledger.state).toBe('validated');
    expect(result.candidate.deployment).toEqual({
      workerName: result.ledger.created.worker.name,
      versionId: TEST_VERSION_ID,
    });
    expect(result.ledger.candidate).toEqual(result.candidate);
    expect(result.ledger.created.d1.createdByTransaction).toBe(true);
    expect(result.ledger.created.vectorize.createdByTransaction).toBe(true);
    expect(result.ledger.created.worker.providerId).toBe(WORKER_PROVIDER_ID);
    expect(result.ledger.mutations.filter(({ operation }) => operation.startsWith('create-')).map(({ operation, status, classification }) => [operation, status, classification])).toEqual([
      ['create-worker', 'started', 'create_intent'],
      ['create-worker', 'succeeded', 'create_succeeded'],
      ['create-d1', 'started', 'create_intent'],
      ['create-d1', 'succeeded', 'create_succeeded'],
      ['create-vectorize', 'started', 'create_intent'],
      ['create-vectorize', 'succeeded', 'create_succeeded'],
    ]);
    expect(result.ledger.secret).toEqual({ name: 'MERIDIAN_CORE_TOKEN', state: 'stored' });
    expect(JSON.stringify(result)).not.toMatch(/secret-value|document contents/);
    expect(provider.calls.map((call) => typeof call === 'string' ? call : call.operation)).toEqual([
      'identify', 'capabilities', 'inventory', 'reserve-worker', 'create-d1', 'create-vectorize', 'stage-secret', 'migrations', 'upload', 'deploy', 'inspect-candidate',
    ]);
    expect(provider.calls.find((call) => typeof call === 'object' && call.operation === 'upload').secretFilePath).toBe('ephemeral-secret-file.json');
  });

  it('fails closed before any Cloudflare resource mutation without atomic Worker reservation', async () => {
    const provider = new FakeProvider({ atomicWorkerReservation: false });
    const store = memoryStore();

    await expect(provision(options(provider, store, 'tx-no-worker-reservation'))).rejects.toMatchObject({ code: 'worker_reservation_unsupported' });
    expect(provider.calls).toEqual(['identify', 'capabilities', 'inventory']);
    expect(provider.resources.d1).toHaveLength(0);
    expect(provider.resources.vectorize).toHaveLength(0);
    expect(provider.resources.worker).toBeNull();
  });

  it.each(['worker', 'd1', 'vectorize'])('records an ambiguous %s create and never adopts it on resume', async (kind) => {
    const provider = new FakeProvider({ crashAfterCreate: kind });
    const store = memoryStore();
    const transactionId = `tx-ambiguous-${kind}`;

    await expect(provision(options(provider, store, transactionId))).rejects.toMatchObject({ code: 'provider_timeout' });
    const firstLedger = store.get();
    const createMutations = firstLedger.mutations.filter(({ operation }) => operation === `create-${kind}`);
    expect(createMutations.at(-1)).toMatchObject({ status: 'blocked', classification: 'ambiguous' });

    provider.crashAfterCreate = null;
    await expect(provision(options(provider, store, transactionId))).rejects.toMatchObject({ code: 'uncertain_resource_ownership' });
    expect(provider.calls.filter((call) => call === `create-${kind}` || call === 'reserve-worker' && kind === 'worker')).toHaveLength(1);
  });

  it.each([
    ['worker', 'provider_unavailable'],
    ['d1', 'provider_unavailable'],
    ['vectorize', 'provider_unavailable'],
    ['worker', 'provider_http_error'],
    ['d1', 'provider_http_error'],
    ['vectorize', 'provider_http_error'],
  ])('treats retryable %s during %s create as unresolved ownership and never retries it', async (kind, code) => {
    const provider = new FakeProvider({ createOutcomeError: { kind, code, retryable: true } });
    const store = memoryStore();
    const transactionId = `tx-retryable-${kind}-${code}`;
    const createCall = kind === 'worker' ? 'reserve-worker' : `create-${kind}`;

    await expect(provision(options(provider, store, transactionId))).rejects.toMatchObject({ code });
    expect(store.get().mutations.at(-1)).toMatchObject({
      operation: `create-${kind}`,
      status: 'blocked',
      classification: 'ambiguous',
    });

    provider.createOutcomeError = null;
    await expect(provision(options(provider, store, transactionId))).rejects.toMatchObject({ code: 'uncertain_resource_ownership' });
    expect(provider.calls.filter((call) => call === createCall)).toHaveLength(1);
  });

  it('fails closed on an ambiguous Worker response even when no resource is visible on retry', async () => {
    const provider = new FakeProvider();
    const originalReserve = provider.reserveWorker.bind(provider);
    provider.reserveWorker = async ({ workerName, configPath }) => {
      provider.calls.push('reserve-worker');
      provider.configPaths.push({ operation: 'reserve-worker', configPath });
      return { kind: 'worker', name: workerName };
    };
    const store = memoryStore();
    const transactionId = 'tx-ambiguous-worker-response';

    await expect(provision(options(provider, store, transactionId))).rejects.toMatchObject({ code: 'provider_identity_invalid' });
    expect(store.get().mutations.at(-1)).toMatchObject({ operation: 'create-worker', status: 'blocked', classification: 'ambiguous' });

    provider.reserveWorker = originalReserve;
    await expect(provision(options(provider, store, transactionId))).rejects.toMatchObject({ code: 'uncertain_resource_ownership' });
    expect(provider.calls.filter((call) => call === 'reserve-worker')).toHaveLength(1);
  });

  it('fails closed when a create boundary reports an invalid provider identity', async () => {
    const provider = new FakeProvider();
    provider.createD1 = async ({ name }) => {
      provider.calls.push('create-d1');
      provider.resources.d1.push({ kind: 'd1', name, providerId: `d1-${name}` });
      throw Object.assign(new Error('provider identity was not proven'), { code: 'provider_identity_invalid' });
    };
    const store = memoryStore();
    const transactionId = 'tx-identity-invalid-create';

    await expect(provision(options(provider, store, transactionId))).rejects.toMatchObject({ code: 'provider_identity_invalid' });
    expect(store.get().mutations.at(-1)).toMatchObject({ operation: 'create-d1', status: 'blocked', classification: 'ambiguous' });

    await expect(provision(options(provider, store, transactionId))).rejects.toMatchObject({ code: 'uncertain_resource_ownership' });
    expect(provider.calls.filter((call) => call === 'create-d1')).toHaveLength(1);
  });

  it('does not cross a ledger-store interruption after Worker creation into D1 mutation', async () => {
    const provider = new FakeProvider();
    const store = memoryStore({ failAtSave: 3 });
    const transactionId = 'tx-worker-ledger-interruption';

    await expect(provision(options(provider, store, transactionId))).rejects.toBeTruthy();
    expect(provider.calls).not.toContain('create-d1');
    expect(store.get().mutations.at(-1)).toMatchObject({ operation: 'create-worker', status: 'started', classification: 'create_intent' });

    await expect(provision(options(provider, store, transactionId))).rejects.toMatchObject({ code: 'uncertain_resource_ownership' });
    expect(provider.calls.filter((call) => call === 'reserve-worker')).toHaveLength(1);
  });

  it('rejects an account change before resuming a recorded resource', async () => {
    const provider = new FakeProvider({ failAt: 'vectorize' });
    const store = memoryStore();
    const transactionId = 'tx-account-change-resume';
    await expect(provision(options(provider, store, transactionId))).rejects.toBeTruthy();

    provider.failAt = null;
    provider.account = OTHER_ACCOUNT;
    await expect(provision(options(provider, store, transactionId))).rejects.toMatchObject({ code: 'account_context_changed' });
    expect(provider.calls.filter((call) => call === 'reserve-worker')).toHaveLength(1);
  });

  it('accepts an unchanged account ID with different hexadecimal casing on resume', async () => {
    const provider = new FakeProvider({ failAt: 'vectorize' });
    const store = memoryStore();
    const transactionId = 'tx-account-case-resume';
    await expect(provision(options(provider, store, transactionId))).rejects.toBeTruthy();

    provider.failAt = null;
    provider.account = { ...ACCOUNT, accountId: ACCOUNT.accountId.toUpperCase() };
    await expect(provision(options(provider, store, transactionId))).resolves.toMatchObject({ ledger: { state: 'validated' } });
  });

  it('uses one account-pinned bootstrap config for capability, inventory, and resource creation', async () => {
    const provider = new FakeProvider();
    await provision(options(provider, memoryStore(), 'tx-bootstrap-config-001'));

    const bootstrapOperations = provider.configPaths.filter(({ operation }) => ['capabilities', 'inventory', 'create-d1', 'create-vectorize'].includes(operation));
    expect(bootstrapOperations).not.toHaveLength(0);
    expect(new Set(bootstrapOperations.map(({ configPath }) => configPath)).size).toBe(1);
    expect(bootstrapOperations.every(({ configPath }) => typeof configPath === 'string' && configPath.length > 0)).toBe(true);
  });

  it('preserves unrelated pre-existing resources while provisioning unique names', async () => {
    const provider = new FakeProvider({
      preExisting: {
        d1: [{ kind: 'd1', name: 'unrelated-db', providerId: 'old-d1' }],
        vectorize: [{ kind: 'vectorize', name: 'unrelated-index', providerId: 'unrelated-index', dimensions: 768, metric: 'cosine' }],
      },
    });
    const result = await provision(options(provider, memoryStore(), 'tx-provision-002'));

    expect(result.ledger.preExisting.d1).toEqual([{ kind: 'd1', name: 'unrelated-db', providerId: 'old-d1' }]);
    expect(provider.resources.d1.some(({ name }) => name === 'unrelated-db')).toBe(true);
    expect(provider.resources.vectorize.some(({ name }) => name === 'unrelated-index')).toBe(true);
  });

  it('fails closed on an exact name collision before creating anything', async () => {
    const names = materializeResourceNames(MANIFEST, 'tx-provision-003');
    const provider = new FakeProvider({ preExisting: { d1: [{ kind: 'd1', name: names.d1.name, providerId: 'pre-existing-id' }] } });

    await expect(provision(options(provider, memoryStore(), 'tx-provision-003'))).rejects.toMatchObject({ code: 'resource_name_collision' });
    expect(provider.calls).toEqual(['identify', 'capabilities', 'inventory']);
    expect(provider.calls.some((call) => call === 'delete-d1')).toBe(false);
  });

  it.each([
    ['d1', 'create-d1'],
    ['vectorize', 'create-vectorize'],
    ['secret', 'stage-secret'],
    ['migration', 'migrations'],
    ['upload', 'upload'],
    ['deploy', 'deploy'],
  ])('records a safe failed ledger at the %s boundary', async (failure, expectedCall) => {
    const provider = new FakeProvider({ failAt: failure });
    const store = memoryStore();

    await expect(provision(options(provider, store, `tx-failure-${failure}`))).rejects.toMatchObject({ code: `fake_${failure}_failed` });
    const ledger = store.get();
    expect(ledger.state).toBe('failed');
    expect(ledger.failure.operation).toBe(expectedCall);
    expect(ledger.failure.message).not.toMatch(/document contents/);
  });

  it('resumes a partial failure without recreating a recorded D1', async () => {
    const provider = new FakeProvider({ failAt: 'vectorize' });
    const store = memoryStore();
    await expect(provision(options(provider, store, 'tx-resume-001'))).rejects.toBeTruthy();
    provider.failAt = null;

    const result = await provision(options(provider, store, 'tx-resume-001'));
    expect(result.ledger.state).toBe('validated');
    expect(provider.calls.filter((call) => call === 'create-d1')).toHaveLength(1);
    expect(provider.calls.filter((call) => call === 'create-vectorize')).toHaveLength(2);
  });

  it('rejects a resume when any release-manifest field changes', async () => {
    const provider = new FakeProvider({ failAt: 'vectorize' });
    const store = memoryStore();
    await expect(provision(options(provider, store, 'tx-resume-manifest-001'))).rejects.toBeTruthy();
    provider.failAt = null;

    const changedManifest = {
      ...MANIFEST,
      worker: { ...MANIFEST.worker, entrypoint: 'src/changed-index.js' },
    };
    await expect(provision(options(provider, store, 'tx-resume-manifest-001', { manifest: changedManifest }))).rejects.toMatchObject({ code: 'manifest_changed' });
    expect(provider.calls.filter((call) => call === 'create-vectorize')).toHaveLength(1);
  });

  it('rejects a caller-supplied ledger whose integrity digest is stale', async () => {
    const provider = new FakeProvider();
    const store = memoryStore();
    const ledger = createLedger({ transactionId: 'tx-invalid-ledger-001', manifest: MANIFEST, account: ACCOUNT, inventory: { worker: null, d1: [], vectorize: [] }, now: '2026-08-14T12:00:00.000Z' });
    ledger.created.d1 = { kind: 'd1', name: 'tampered', providerId: 'tampered', createdByTransaction: true };

    await expect(provision(options(provider, store, ledger.transactionId, { ledger }))).rejects.toMatchObject({ code: 'ledger_integrity_invalid' });
    expect(provider.calls).toEqual([]);
  });

  it('rejects a caller-supplied ledger whose transaction ID differs from the requested resume ID', async () => {
    const provider = new FakeProvider();
    const store = memoryStore();
    const ledger = createLedger({ transactionId: 'tx-ledger-original', manifest: MANIFEST, account: ACCOUNT, inventory: { worker: null, d1: [], vectorize: [] }, now: '2026-08-14T12:00:00.000Z' });

    await expect(provision(options(provider, store, 'tx-requested-different', { ledger }))).rejects.toMatchObject({ code: 'transaction_id_mismatch' });
    expect(provider.calls).toEqual([]);
  });

  it('rejects a signed successful create marker without durable ownership before resume can create again', async () => {
    const transactionId = 'tx-invalid-success-marker';
    const names = materializeResourceNames(MANIFEST, transactionId);
    const provider = new FakeProvider();
    const store = memoryStore();
    const ledger = createLedger({ transactionId, manifest: MANIFEST, account: ACCOUNT, inventory: { worker: null, d1: [], vectorize: [] }, now: '2026-08-14T12:00:00.000Z' });
    const invalidLedger = resignLedger({
      ...ledger,
      updatedAt: '2026-08-14T12:00:01.000Z',
      mutations: [{
        operation: 'create-d1',
        status: 'succeeded',
        classification: 'create_succeeded',
        resource: { kind: 'd1', name: names.d1.name, providerId: `d1-${names.d1.name}`, createdByTransaction: true },
        recordedAt: '2026-08-14T12:00:01.000Z',
      }],
    });

    await expect(provision(options(provider, store, transactionId, { ledger: invalidLedger }))).rejects.toMatchObject({ code: 'ledger_integrity_invalid' });
    expect(provider.calls).toEqual([]);
  });

  it('rejects a signed exact provider resource without durable create provenance before resume work', async () => {
    const transactionId = 'tx-orphan-exact-resource';
    const names = materializeResourceNames(MANIFEST, transactionId);
    const provider = new FakeProvider();
    const store = memoryStore();
    const orphan = { kind: 'd1', name: names.d1.name, providerId: `d1-${names.d1.name}` };
    provider.resources.d1.push(orphan);
    const ledger = createLedger({ transactionId, manifest: MANIFEST, account: ACCOUNT, inventory: { worker: null, d1: [], vectorize: [] }, now: '2026-08-14T12:00:00.000Z' });
    const invalidLedger = resignLedger({
      ...ledger,
      created: { ...ledger.created, d1: { ...orphan, createdByTransaction: true } },
    });

    await expect(provision(options(provider, store, transactionId, { ledger: invalidLedger }))).rejects.toMatchObject({ code: 'ledger_integrity_invalid' });
    expect(provider.calls).toEqual([]);
  });

  it('rejects invalid signed transaction and manifest state before provider work', async () => {
    const transactionId = 'tx-invalid-signed-context';
    const provider = new FakeProvider();
    const store = memoryStore();
    const ledger = createLedger({ transactionId, manifest: MANIFEST, account: ACCOUNT, inventory: { worker: null, d1: [], vectorize: [] }, now: '2026-08-14T12:00:00.000Z' });
    const invalidTransaction = resignLedger({ ...ledger, transactionId: 'invalid transaction id' });
    const invalidManifest = resignLedger({
      ...ledger,
      manifest: { ...MANIFEST, worker: { ...MANIFEST.worker, unexpected: 'field' } },
    });

    await expect(provision(options(provider, store, invalidTransaction.transactionId, { ledger: invalidTransaction }))).rejects.toMatchObject({ code: 'ledger_integrity_invalid' });
    await expect(provision(options(provider, store, transactionId, { ledger: invalidManifest }))).rejects.toMatchObject({ code: 'ledger_integrity_invalid' });
    expect(provider.calls).toEqual([]);
  });

  it('rejects an invalid fresh transaction ID before any provider call', async () => {
    const provider = new FakeProvider();

    await expect(provision(options(provider, memoryStore(), 'invalid transaction id'))).rejects.toThrow(/transactionId/i);
    expect(provider.calls).toEqual([]);
  });

  it('requires a fresh transaction ID before ledger loading or any provider call', async () => {
    const provider = new FakeProvider();
    const baseStore = memoryStore();
    const loadCalls = [];
    const store = {
      ...baseStore,
      async load(...args) {
        loadCalls.push(args);
        return baseStore.load(...args);
      },
    };
    const request = options(provider, store, 'tx-missing-fresh-id');
    request.transactionId = undefined;

    await expect(provision(request)).rejects.toThrow(/transactionId/i);
    expect(loadCalls).toEqual([]);
    expect(provider.calls).toEqual([]);
  });

  it.each([
    ['name', (resource) => ({ ...resource, providerId: 'pre-existing-provider-id' })],
    ['provider ID', (resource) => ({ ...resource, name: 'pre-existing-index' })],
  ])('rejects a resume when created vectorize resource overlaps immutable pre-existing context by %s before exact reads', async (_match, makePreExisting) => {
    const transactionId = `tx-resume-pre-existing-${_match.replace(' ', '-')}`;
    const names = materializeResourceNames(MANIFEST, transactionId);
    const owned = {
      kind: 'vectorize',
      name: names.vectorize.name,
      providerId: names.vectorize.name,
      dimensions: MANIFEST.resources.vectorize.dimensions,
      metric: MANIFEST.resources.vectorize.metric,
      createdByTransaction: true,
    };
    const preExisting = makePreExisting(owned);
    const provider = new FakeProvider({ preExisting: { vectorize: [preExisting] } });
    const store = memoryStore();
    const baseLedger = createLedger({
      transactionId,
      manifest: MANIFEST,
      account: ACCOUNT,
      inventory: { worker: null, d1: [], vectorize: [preExisting] },
      now: '2026-08-14T12:00:00.000Z',
    });
    const conflictedLedger = signedCreateLedger(baseLedger, 'vectorize', owned);

    await expect(provision(options(provider, store, transactionId, { ledger: conflictedLedger }))).rejects.toMatchObject({ code: 'pre_existing_resource_conflict' });
    expect(provider.calls.some((call) => typeof call === 'object' && call.operation === 'inspect-vectorize')).toBe(false);
    expect(provider.calls.some((call) => call === 'create-vectorize')).toBe(false);
  });

  it('fails closed when the runtime config path does not contain the rendered account-bound config', async () => {
    const provider = new FakeProvider();
    const store = memoryStore();
    const resultOptions = options(provider, store, 'tx-config-mismatch-001', {
      configPath: async ({ text }) => {
        const root = await mkdtemp(join(tmpdir(), 'meridian-config-mismatch-'));
        temporaryConfigRoots.push(root);
        const path = join(root, 'wrangler.jsonc');
        await writeFile(path, text.replace(/"account_id": "[^"]+"/, '"account_id": "b'.padEnd(33, '0') + '"'));
        return path;
      },
    });

    await expect(provision(resultOptions)).rejects.toMatchObject({ code: 'candidate_config_mismatch' });
    expect(provider.calls).not.toContain('upload');
  });

  it('fails closed when a generated runtime config resolves outside the hashed artifact root', async () => {
    const provider = new FakeProvider();
    const store = memoryStore();
    const outsideRoot = await mkdtemp(join(tmpdir(), 'meridian-config-outside-'));
    temporaryConfigRoots.push(outsideRoot);
    const resultOptions = options(provider, store, 'tx-config-outside-artifact-001', {
      configPath: async ({ text }) => {
        const path = join(outsideRoot, 'wrangler.jsonc');
        await writeFile(path, text);
        return path;
      },
    });

    await expect(provision(resultOptions)).rejects.toMatchObject({ code: 'candidate_config_path_invalid' });
    expect(provider.calls).not.toContain('capabilities');
  });

  it('re-stages an ephemeral secret after a migration failure before upload when the provider attests retry safety', async () => {
    const provider = new FakeProvider({ failAt: 'migration', migrationRetrySafe: true });
    const store = memoryStore();
    await expect(provision(options(provider, store, 'tx-resume-migration-001'))).rejects.toBeTruthy();
    provider.failAt = null;

    const result = await provision(options(provider, store, 'tx-resume-migration-001'));
    expect(result.ledger.state).toBe('validated');
    expect(provider.calls.filter((call) => typeof call === 'object' && call.operation === 'stage-secret')).toHaveLength(2);
  });

  it('fails closed on an uncertain migration state without provider retry-safety evidence', async () => {
    const provider = new FakeProvider({ failAt: 'migration' });
    const store = memoryStore();
    await expect(provision(options(provider, store, 'tx-uncertain-migration-001'))).rejects.toBeTruthy();
    provider.failAt = null;

    await expect(provision(options(provider, store, 'tx-uncertain-migration-001'))).rejects.toMatchObject({ code: 'uncertain_migration_state' });
    expect(provider.calls.filter((call) => call === 'migrations')).toHaveLength(1);
    expect(provider.calls.filter((call) => typeof call === 'object' && call.operation === 'stage-secret')).toHaveLength(1);
  });

  it('fails closed when the migration provider does not attest the exact applied set', async () => {
    const provider = new FakeProvider({ migrationState: 'uncertain' });
    const store = memoryStore();

    await expect(provision(options(provider, store, 'tx-invalid-migration-result-001'))).rejects.toMatchObject({ code: 'migration_result_invalid' });
    expect(provider.calls).not.toContain('upload');
    expect(store.get().migrations.state).toBe('in_progress');
  });

  it('does not persist arbitrary validation details in the ledger', async () => {
    const provider = new FakeProvider();
    const store = memoryStore();

    await expect(provision(options(provider, store, 'tx-unsafe-validation-001', {
      validationRunner: async () => ({ complete: true, checks: [{ name: 'auth-negative', status: 'passed', details: 'secret-value' }] }),
    }))).rejects.toMatchObject({ code: 'validation_result_invalid' });
    expect(JSON.stringify(store.get())).not.toContain('secret-value');
    expect(JSON.stringify(store.get())).not.toContain('details');
  });

  it('does not mark an incomplete or failed validation as validated', async () => {
    const provider = new FakeProvider();
    const pending = await provision(options(provider, memoryStore(), 'tx-pending-validation-001', {
      validationRunner: async () => ({ complete: true, checks: [] }),
    }));
    expect(pending.ledger.state).toBe('candidate_deployed');
    expect(pending.ledger.validation.state).toBe('pending_acceptance');

    const failed = await provision(options(new FakeProvider(), memoryStore(), 'tx-failed-validation-001', {
      validationRunner: async () => ({ complete: true, checks: [{ name: 'auth-negative', status: 'failed' }] }),
    }));
    expect(failed.ledger.state).toBe('candidate_deployed');
    expect(failed.ledger.validation.state).toBe('pending_acceptance');
  });

  it('fails closed when post-deploy inspection returns a different Worker name', async () => {
    const provider = new FakeProvider({ observedWorkerName: 'another-worker' });
    const store = memoryStore();

    await expect(provision(options(provider, store, 'tx-observed-worker-mismatch-001'))).rejects.toMatchObject({ code: 'candidate_identity_mismatch' });
    expect(store.get().state).toBe('failed');
  });

  it('does not adopt or delete a resource after an interrupted unrecorded create', async () => {
    const transactionId = 'tx-interrupted-001';
    const names = materializeResourceNames(MANIFEST, transactionId);
    const provider = new FakeProvider({ preExisting: { d1: [{ kind: 'd1', name: names.d1.name, providerId: 'unknown-id' }] } });
    const store = memoryStore();
    const ledger = createLedger({ transactionId, manifest: MANIFEST, account: ACCOUNT, inventory: { worker: null, d1: [], vectorize: [] }, now: '2026-08-14T12:00:00.000Z' });
    await store.save(recordMutation(ledger, { operation: 'create-d1', status: 'started', resource: { name: names.d1.name } }, '2026-08-14T12:00:01.000Z'));

    await expect(provision(options(provider, store, transactionId))).rejects.toMatchObject({ code: 'uncertain_resource_ownership' });
    expect(provider.calls.some((call) => call === 'delete-d1')).toBe(false);
  });

  it('fails closed when a provider returns mismatched Vectorize attributes', async () => {
    const provider = new FakeProvider({ vectorizeAttributesDrift: true });
    const store = memoryStore();

    await expect(provision(options(provider, store, 'tx-vector-attributes-001'))).rejects.toMatchObject({ code: 'provider_identity_invalid' });
    expect(store.get().state).toBe('failed');
  });

  it('rejects a manifest whose source digest does not match the selected artifact root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-source-'));
    const artifact = await materializeCoreArtifact({ sourceRoot: process.cwd(), destination: join(root, 'artifact') });
    const actualDigest = artifact.sourceDigest;
    const manifest = { ...MANIFEST, artifact: { sourceDigest: `sha256:${'b'.repeat(64)}` } };

    await expect(provision({ ...options(new FakeProvider(), memoryStore(), 'tx-source-digest-001'), manifest, sourceRoot: artifact.output })).rejects.toMatchObject({ code: 'source_digest_mismatch' });
    expect(actualDigest).not.toBe(manifest.artifact.sourceDigest);
    await rm(root, { recursive: true, force: true });
  });
});

describe('ownership-safe rollback', () => {
  it.each(['worker', 'd1', 'vectorize'])('fails closed when a later unresolved %s create follows an older terminal completion', async (kind) => {
    const transactionId = `tx-rollback-later-create-${kind}`;
    const owned = durableOwnedResource(kind, transactionId);
    const provider = new FakeProvider();
    const store = memoryStore();
    const baseLedger = createLedger({
      transactionId,
      manifest: MANIFEST,
      account: ACCOUNT,
      inventory: { worker: null, d1: [], vectorize: [] },
      now: '2026-08-14T12:00:00.000Z',
    });
    let completedLedger = signedCreateLedger(baseLedger, kind, owned);
    completedLedger = recordMutation(completedLedger, {
      operation: `delete-${kind}`,
      status: 'started',
      classification: 'delete_intent',
      resource: clone(owned),
    }, '2026-08-14T12:00:03.000Z');
    completedLedger = recordMutation(completedLedger, {
      operation: `delete-${kind}`,
      status: 'succeeded',
      classification: 'delete_succeeded',
      resource: clone(owned),
    }, '2026-08-14T12:00:04.000Z');
    completedLedger = updateLedger(completedLedger, {
      rollback: { state: 'rolled_back', actions: [rollbackCompletionAction(owned)] },
    }, '2026-08-14T12:00:05.000Z');
    const pendingLedger = recordMutation(completedLedger, {
      operation: `create-${kind}`,
      status: 'started',
      classification: 'create_intent',
      resource: {
        kind,
        name: owned.name,
        ...(kind === 'vectorize' ? { dimensions: owned.dimensions, metric: owned.metric } : {}),
      },
    }, '2026-08-14T12:00:06.000Z');

    const result = await rollback({ ledger: pendingLedger, provider, ledgerStore: store, clock: () => '2026-08-15T12:01:00.000Z' });

    expect(result.rollback.state).toBe('blocked');
    expect(result.rollback.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ resource: kind, state: 'ownership_unproven' }),
    ]));
    expect(provider.calls).toEqual(['identify']);
  });

  it('rejects incomplete Vectorize ownership before rollback can forge exact absence', async () => {
    const transactionId = 'tx-rollback-incomplete-vectorize';
    const provider = new FakeProvider();
    const incomplete = { kind: 'vectorize', providerId: 'incomplete-vectorize-id', createdByTransaction: true };
    const baseLedger = createLedger({
      transactionId,
      manifest: MANIFEST,
      account: ACCOUNT,
      inventory: { worker: null, d1: [], vectorize: [] },
      now: '2026-08-14T12:00:00.000Z',
    });
    const invalidLedger = signedCreateLedger(baseLedger, 'vectorize', incomplete);

    await expect(rollback({ ledger: invalidLedger, provider, ledgerStore: memoryStore() })).rejects.toMatchObject({ code: 'ledger_integrity_invalid' });
    expect(provider.calls).toEqual([]);
  });

  it('does not trust an earlier delete success after a later matching delete intent', async () => {
    const transactionId = 'tx-rollback-later-delete-intent';
    const owned = durableOwnedResource('d1', transactionId);
    const provider = new FakeProvider();
    provider.resources.d1.push(clone(owned));
    const baseLedger = createLedger({
      transactionId,
      manifest: MANIFEST,
      account: ACCOUNT,
      inventory: { worker: null, d1: [], vectorize: [] },
      now: '2026-08-14T12:00:00.000Z',
    });
    let ledger = signedCreateLedger(baseLedger, 'd1', owned);
    ledger = recordMutation(ledger, {
      operation: 'delete-d1',
      status: 'started',
      classification: 'delete_intent',
      resource: clone(owned),
    }, '2026-08-14T12:00:03.000Z');
    ledger = recordMutation(ledger, {
      operation: 'delete-d1',
      status: 'succeeded',
      classification: 'delete_succeeded',
      resource: clone(owned),
    }, '2026-08-14T12:00:04.000Z');
    ledger = recordMutation(ledger, {
      operation: 'delete-d1',
      status: 'started',
      classification: 'delete_intent',
      resource: clone(owned),
    }, '2026-08-14T12:00:05.000Z');
    ledger = updateLedger(ledger, {
      rollback: { state: 'rolled_back', actions: [rollbackCompletionAction(owned)] },
    }, '2026-08-14T12:00:06.000Z');

    const result = await rollback({ ledger, provider, ledgerStore: memoryStore(), clock: () => '2026-08-15T12:01:00.000Z' });

    expect(result.rollback.state).toBe('rolled_back');
    expect(provider.calls.some((call) => typeof call === 'object' && call.operation === 'inspect-d1')).toBe(true);
    expect(provider.calls.some((call) => typeof call === 'object' && call.operation === 'delete-d1')).toBe(true);
    expect(result.mutations.filter(({ operation, status, classification }) => operation === 'delete-d1' && status === 'succeeded' && classification === 'delete_succeeded')).toHaveLength(2);
  });

  it.each(['rolled_back', 'blocked'])('does not trust an unbound %s rollback completion marker', async (terminalState) => {
    const transactionId = `tx-rollback-forged-${terminalState}`;
    const provider = new FakeProvider();
    const store = memoryStore();
    const names = materializeResourceNames(MANIFEST, transactionId);
    const owned = {
      kind: 'vectorize',
      name: names.vectorize.name,
      providerId: names.vectorize.name,
      dimensions: MANIFEST.resources.vectorize.dimensions,
      metric: MANIFEST.resources.vectorize.metric,
      createdByTransaction: true,
    };
    provider.resources.vectorize.push(clone(owned));
    const baseLedger = createLedger({ transactionId, manifest: MANIFEST, account: ACCOUNT, inventory: { worker: null, d1: [], vectorize: [] }, now: '2026-08-14T12:00:00.000Z' });
    const forgedLedger = resignLedger({
      ...signedCreateLedger(baseLedger, 'vectorize', owned),
      rollback: { state: terminalState, actions: [{ resource: 'vectorize', state: 'already_absent' }] },
      updatedAt: '2026-08-14T12:00:03.000Z',
    });

    const result = await rollback({ ledger: forgedLedger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });

    expect(provider.calls.some((call) => typeof call === 'object' && call.operation === 'inspect-vectorize')).toBe(true);
    expect(provider.calls.some((call) => typeof call === 'object' && call.operation === 'delete-vectorize')).toBe(true);
    expect(result.rollback.state).not.toBe('rolled_back');
    expect(provider.resources.vectorize).toEqual([]);
  });

  it.each([
    ['name', (owned) => ({ ...owned, providerId: 'pre-existing-d1-id' })],
    ['provider ID', (owned) => ({ ...owned, name: 'pre-existing-db' })],
  ])('does not trust terminal rolled_back completion when transaction-owned resource overlaps pre-existing snapshot by %s', async (_match, makePreExisting) => {
    const transactionId = `tx-rollback-terminal-pre-existing-${_match.replace(' ', '-')}`;
    const owned = {
      kind: 'd1',
      name: materializeResourceNames(MANIFEST, transactionId).d1.name,
      providerId: 'owned-d1-id',
      createdByTransaction: true,
    };
    const preExisting = makePreExisting(owned);
    const provider = new FakeProvider({ preExisting: { d1: [preExisting] } });
    const store = memoryStore();
    const baseLedger = createLedger({
      transactionId,
      manifest: MANIFEST,
      account: ACCOUNT,
      inventory: { worker: null, d1: [preExisting], vectorize: [] },
      now: '2026-08-14T12:00:00.000Z',
    });
    const createdLedger = signedCreateLedger(baseLedger, 'd1', owned);
    const terminalLedger = resignLedger({
      ...createdLedger,
      mutations: [
        ...createdLedger.mutations,
        {
          operation: 'delete-d1',
          status: 'succeeded',
          classification: 'delete_succeeded',
          resource: clone(owned),
          recordedAt: '2026-08-14T12:00:03.000Z',
        },
      ],
      rollback: {
        state: 'rolled_back',
        actions: [{ resource: 'd1', name: owned.name, providerId: owned.providerId, state: 'deleted' }],
      },
      updatedAt: '2026-08-14T12:00:03.000Z',
    });

    const result = await rollback({ ledger: terminalLedger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });

    expect(result.rollback.state).toBe('blocked');
    expect(result.rollback.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ resource: 'd1', state: 'pre_existing_resource' }),
    ]));
    expect(provider.calls.some((call) => typeof call === 'object' && call.operation === 'inspect-d1')).toBe(false);
    expect(provider.calls.some((call) => typeof call === 'object' && call.operation === 'delete-d1')).toBe(false);
  });

  it('fails closed on a successful delete completion marker without a durable resource', async () => {
    const transactionId = 'tx-rollback-missing-delete-resource';
    const owned = {
      kind: 'd1',
      name: materializeResourceNames(MANIFEST, transactionId).d1.name,
      providerId: 'owned-d1-id',
      createdByTransaction: true,
    };
    const provider = new FakeProvider();
    const store = memoryStore();
    const baseLedger = createLedger({
      transactionId,
      manifest: MANIFEST,
      account: ACCOUNT,
      inventory: { worker: null, d1: [], vectorize: [] },
      now: '2026-08-14T12:00:00.000Z',
    });

    expect(() => recordMutation(baseLedger, {
      operation: 'delete-d1',
      status: 'succeeded',
      classification: 'delete_succeeded',
    }, '2026-08-14T12:00:03.000Z')).toThrow(/resource/i);

    const createdLedger = signedCreateLedger(baseLedger, 'd1', owned);
    const invalidLedger = resignLedger({
      ...createdLedger,
      mutations: [
        ...createdLedger.mutations,
        {
          operation: 'delete-d1',
          status: 'succeeded',
          classification: 'delete_succeeded',
          recordedAt: '2026-08-14T12:00:03.000Z',
        },
      ],
      rollback: {
        state: 'rolled_back',
        actions: [{ resource: 'd1', name: owned.name, providerId: owned.providerId, state: 'deleted' }],
      },
      updatedAt: '2026-08-14T12:00:03.000Z',
    });

    await expect(rollback({ ledger: invalidLedger, provider, ledgerStore: store })).rejects.toMatchObject({ code: 'ledger_integrity_invalid' });
    expect(provider.calls).toEqual([]);
  });

  it('deletes only exact transaction-owned resources and is idempotent', async () => {
    const provider = new FakeProvider();
    const store = memoryStore();
    const result = await provision(options(provider, store, 'tx-rollback-001'));
    const once = await rollback({ ledger: result.ledger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });
    const deleteCalls = provider.calls.filter((call) => typeof call === 'object' && call.operation.startsWith('delete-'));
    const twice = await rollback({ ledger: once, provider, ledgerStore: store, clock: () => '2026-08-14T12:02:00.000Z' });

    expect(once.rollback.state).toBe('rolled_back');
    expect(deleteCalls).toHaveLength(3);
    expect(deleteCalls.map(({ operation, providerId }) => [operation, providerId])).toEqual([
      ['delete-vectorize', result.ledger.created.vectorize.providerId],
      ['delete-d1', result.ledger.created.d1.providerId],
      ['delete-worker', result.ledger.created.worker.providerId],
    ]);
    expect(provider.calls.filter((call) => typeof call === 'object' && call.operation.startsWith('inspect-')).map(({ operation, providerId }) => [operation, providerId])).toEqual([
      ['inspect-vectorize', result.ledger.created.vectorize.providerId],
      ['inspect-vectorize', result.ledger.created.vectorize.providerId],
      ['inspect-d1', result.ledger.created.d1.providerId],
      ['inspect-d1', result.ledger.created.d1.providerId],
      ['inspect-worker', result.ledger.created.worker.providerId],
      ['inspect-worker', result.ledger.created.worker.providerId],
    ]);
    expect(provider.resources).toEqual({ worker: null, d1: [], vectorize: [] });
    expect(twice.rollback.state).toBe('rolled_back');
    expect(provider.calls.filter((call) => typeof call === 'object' && call.operation.startsWith('delete-'))).toHaveLength(3);
  });

  it('records an exact-read cleanup failure and retries without guessing ownership', async () => {
    const provider = new FakeProvider({ inspectFailAt: 'vectorize' });
    const store = memoryStore();
    const result = await provision(options(provider, store, 'tx-rollback-read-failure'));

    const failed = await rollback({ ledger: result.ledger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });
    expect(failed.rollback.state).toBe('failed');
    expect(failed.rollback.actions).toEqual([expect.objectContaining({ resource: 'vectorize', state: 'inspect_failed' })]);
    expect(provider.calls.some((call) => typeof call === 'object' && call.operation.startsWith('delete-'))).toBe(false);

    provider.inspectFailAt = null;
    const retried = await rollback({ ledger: failed, provider, ledgerStore: store, clock: () => '2026-08-14T12:02:00.000Z' });
    expect(retried.rollback.state).toBe('rolled_back');
    expect(provider.resources).toEqual({ worker: null, d1: [], vectorize: [] });
  });

  it('records failed cleanup and retries only after the provider failure is cleared', async () => {
    const provider = new FakeProvider({ deleteFailAt: 'vectorize' });
    const store = memoryStore();
    const result = await provision(options(provider, store, 'tx-rollback-delete-failure'));

    const failed = await rollback({ ledger: result.ledger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });
    expect(failed.rollback.state).toBe('failed');
    expect(failed.rollback.actions).toEqual([expect.objectContaining({ resource: 'vectorize', state: 'delete_failed' })]);
    expect(provider.resources.vectorize).toHaveLength(1);
    expect(provider.resources.d1).toHaveLength(1);
    expect(provider.resources.worker).not.toBeNull();

    provider.deleteFailAt = null;
    const retried = await rollback({ ledger: failed, provider, ledgerStore: store, clock: () => '2026-08-14T12:02:00.000Z' });
    expect(retried.rollback.state).toBe('rolled_back');
    expect(provider.resources).toEqual({ worker: null, d1: [], vectorize: [] });
  });

  it('records an interrupted delete and treats the exact absence as idempotent on retry', async () => {
    const provider = new FakeProvider({ deleteInterruptAt: 'vectorize' });
    const store = memoryStore();
    const result = await provision(options(provider, store, 'tx-rollback-delete-interrupted'));

    const interrupted = await rollback({ ledger: result.ledger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });
    expect(interrupted.rollback.state).toBe('failed');
    expect(interrupted.rollback.actions).toEqual([expect.objectContaining({ resource: 'vectorize', state: 'delete_interrupted' })]);
    expect(provider.resources.vectorize).toHaveLength(0);

    provider.deleteInterruptAt = null;
    const retried = await rollback({ ledger: interrupted, provider, ledgerStore: store, clock: () => '2026-08-14T12:02:00.000Z' });
    expect(retried.rollback.state).toBe('rolled_back');
    expect(retried.rollback.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ resource: 'vectorize', state: 'already_absent' }),
    ]));
  });

  it('treats exact provider-ID absence as idempotent without an inventory fallback', async () => {
    const provider = new FakeProvider();
    const store = memoryStore();
    const result = await provision(options(provider, store, 'tx-rollback-exact-absence'));
    provider.resources.vectorize = [];
    provider.inventory = async () => {
      throw Object.assign(new Error('inventory is unavailable'), { code: 'provider_unavailable', retryable: true });
    };

    const rolledBack = await rollback({ ledger: result.ledger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });

    expect(rolledBack.rollback.state).toBe('rolled_back');
    expect(rolledBack.rollback.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ resource: 'vectorize', state: 'already_absent' }),
    ]));
    expect(provider.resources).toEqual({ worker: null, d1: [], vectorize: [] });
  });

  it('rejects rollback after the provider account changes without inspecting or deleting', async () => {
    const provider = new FakeProvider();
    const result = await provision(options(provider, memoryStore(), 'tx-rollback-account-change'));
    provider.account = OTHER_ACCOUNT;

    await expect(rollback({ ledger: result.ledger, provider, ledgerStore: memoryStore() })).rejects.toMatchObject({ code: 'account_context_changed' });
    expect(provider.calls.filter((call) => typeof call === 'object' && (call.operation.startsWith('inspect-') || call.operation.startsWith('delete-')))).toHaveLength(0);
  });

  it('blocks automatic rollback when the provider lacks atomic provider-ID deletion', async () => {
    const provider = new FakeProvider({ atomicDeleteByProviderId: false });
    const store = memoryStore();
    const result = await provision(options(provider, store, 'tx-rollback-no-atomic-delete'));
    const rolledBack = await rollback({ ledger: result.ledger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });

    expect(rolledBack.rollback.state).toBe('blocked');
    expect(rolledBack.rollback.actions).toEqual([expect.objectContaining({ resource: 'vectorize', state: 'delete_unsupported' })]);
    expect(provider.calls.some((call) => typeof call === 'object' && call.operation.startsWith('delete-'))).toBe(false);
    expect(provider.resources.vectorize).toHaveLength(1);
    expect(provider.resources.d1).toHaveLength(1);
  });

  it('blocks rollback when an atomic delete hook does not prove post-delete absence', async () => {
    const provider = new FakeProvider({ deleteNoOp: true });
    const store = memoryStore();
    const result = await provision(options(provider, store, 'tx-rollback-unverified-delete'));
    const rolledBack = await rollback({ ledger: result.ledger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });

    expect(rolledBack.rollback.state).toBe('blocked');
    expect(rolledBack.rollback.actions).toEqual([expect.objectContaining({ resource: 'vectorize', state: 'delete_unverified' })]);
    expect(provider.resources.vectorize).toHaveLength(1);
  });

  it('blocks rollback when the recorded provider ID survives under another name', async () => {
    const provider = new FakeProvider({ deleteReplacement: { kind: 'vectorize', name: 'replacement-index' } });
    const store = memoryStore();
    const result = await provision(options(provider, store, 'tx-rollback-id-survives'));
    const rolledBack = await rollback({ ledger: result.ledger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });

    expect(rolledBack.rollback.state).toBe('blocked');
    expect(rolledBack.rollback.actions).toEqual([expect.objectContaining({ resource: 'vectorize', state: 'delete_unverified' })]);
  });

  it('blocks rollback when an owned provider ID is already present under another name', async () => {
    const provider = new FakeProvider();
    const store = memoryStore();
    const result = await provision(options(provider, store, 'tx-rollback-id-moved'));
    const vector = provider.resources.vectorize[0];
    vector.name = 'replacement-index';

    const rolledBack = await rollback({ ledger: result.ledger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });

    expect(rolledBack.rollback.state).toBe('blocked');
    expect(rolledBack.rollback.actions).toEqual([expect.objectContaining({ resource: 'vectorize', state: 'ownership_mismatch' })]);
    expect(provider.calls.some((call) => typeof call === 'object' && call.operation === 'delete-vectorize')).toBe(false);
  });

  it('blocks rollback when the provider identifier no longer matches', async () => {
    const transactionId = 'tx-rollback-002';
    const names = materializeResourceNames(MANIFEST, transactionId);
    const provider = new FakeProvider({ preExisting: { d1: [{ kind: 'd1', name: names.d1.name, providerId: 'different-id' }] } });
    const ledger = createLedger({ transactionId, manifest: MANIFEST, account: ACCOUNT, inventory: { worker: null, d1: [{ kind: 'd1', name: names.d1.name, providerId: 'different-id' }], vectorize: [] }, now: '2026-08-14T12:00:00.000Z' });
    const recordedLedger = signedCreateLedger(ledger, 'd1', { kind: 'd1', name: names.d1.name, providerId: 'owned-id', createdByTransaction: true });
    const store = memoryStore();

    const result = await rollback({ ledger: recordedLedger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });
    expect(result.rollback.state).toBe('blocked');
    expect(result.rollback.actions).toEqual([expect.objectContaining({ resource: 'd1', state: 'pre_existing_resource' })]);
    expect(provider.calls.some((call) => typeof call === 'object' && call.operation === 'delete-d1')).toBe(false);
  });

  it('blocks rollback when a ledger claims ownership of a pre-existing resource', async () => {
    const transactionId = 'tx-rollback-003';
    const names = materializeResourceNames(MANIFEST, transactionId);
    const preExisting = { kind: 'd1', name: names.d1.name, providerId: 'pre-existing-id' };
    const provider = new FakeProvider({ preExisting: { d1: [preExisting] } });
    const ledger = createLedger({ transactionId, manifest: MANIFEST, account: ACCOUNT, inventory: { worker: null, d1: [preExisting], vectorize: [] }, now: '2026-08-14T12:00:00.000Z' });
    const ownedLedger = signedCreateLedger(ledger, 'd1', { ...preExisting, createdByTransaction: true });
    const store = memoryStore();

    const result = await rollback({ ledger: ownedLedger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });
    expect(result.rollback.state).toBe('blocked');
    expect(result.rollback.actions).toEqual([expect.objectContaining({ resource: 'd1', state: 'pre_existing_resource' })]);
    expect(provider.calls.some((call) => typeof call === 'object' && call.operation === 'delete-d1')).toBe(false);
  });

  it('does not use successful delete evidence recorded before the matching create', async () => {
    const transactionId = 'tx-rollback-delete-before-create';
    const owned = {
      kind: 'd1',
      name: materializeResourceNames(MANIFEST, transactionId).d1.name,
      providerId: 'owned-d1-id',
      createdByTransaction: true,
    };
    const provider = new FakeProvider();
    provider.resources.d1.push(clone(owned));
    const baseLedger = createLedger({
      transactionId,
      manifest: MANIFEST,
      account: ACCOUNT,
      inventory: { worker: null, d1: [], vectorize: [] },
      now: '2026-08-14T12:00:00.000Z',
    });
    const temporallyInvalidLedger = resignLedger({
      ...baseLedger,
      created: { ...baseLedger.created, d1: clone(owned) },
      mutations: [
        {
          operation: 'delete-d1',
          status: 'succeeded',
          classification: 'delete_succeeded',
          resource: clone(owned),
          recordedAt: '2026-08-14T12:00:01.000Z',
        },
        {
          operation: 'create-d1',
          status: 'started',
          classification: 'create_intent',
          resource: { kind: 'd1', name: owned.name },
          recordedAt: '2026-08-14T12:00:02.000Z',
        },
        {
          operation: 'create-d1',
          status: 'succeeded',
          classification: 'create_succeeded',
          resource: clone(owned),
          recordedAt: '2026-08-14T12:00:03.000Z',
        },
      ],
      rollback: {
        state: 'rolled_back',
        actions: [{ resource: 'd1', name: owned.name, providerId: owned.providerId, state: 'deleted' }],
      },
      updatedAt: '2026-08-14T12:00:03.000Z',
    });

    const result = await rollback({ ledger: temporallyInvalidLedger, provider, ledgerStore: memoryStore(), clock: () => '2026-08-15T12:01:00.000Z' });

    expect(result.rollback.state).toBe('rolled_back');
    expect(provider.calls.some((call) => typeof call === 'object' && call.operation === 'inspect-d1')).toBe(true);
    expect(provider.calls.some((call) => typeof call === 'object' && call.operation === 'delete-d1')).toBe(true);
    const createSuccessIndex = result.mutations.findIndex((mutation) => mutation.operation === 'create-d1' && mutation.status === 'succeeded');
    const deleteSuccessIndexes = result.mutations
      .map((mutation, index) => mutation.operation === 'delete-d1' && mutation.status === 'succeeded' ? index : -1)
      .filter((index) => index >= 0);
    expect(deleteSuccessIndexes.at(-1)).toBeGreaterThan(createSuccessIndex);
  });

  it('blocks rollback when a created marker has no matching succeeded creation mutation', async () => {
    const transactionId = 'tx-rollback-004';
    const names = materializeResourceNames(MANIFEST, transactionId);
    const provider = new FakeProvider();
    const owned = { kind: 'd1', name: names.d1.name, providerId: 'owned-id' };
    provider.resources.d1.push(owned);
    const ledger = createLedger({ transactionId, manifest: MANIFEST, account: ACCOUNT, inventory: { worker: null, d1: [], vectorize: [] }, now: '2026-08-14T12:00:00.000Z' });
    expect(() => updateLedger(ledger, {
      created: { ...ledger.created, d1: { ...owned, createdByTransaction: true } },
    })).toThrow(/successful|provenance|created/i);
    expect(provider.calls.some((call) => typeof call === 'object' && call.operation === 'delete-d1')).toBe(false);
  });

  it('blocks rollback when a create intent has no durable provider result', async () => {
    const transactionId = 'tx-rollback-unresolved-create';
    const names = materializeResourceNames(MANIFEST, transactionId);
    const provider = new FakeProvider();
    const ledger = createLedger({ transactionId, manifest: MANIFEST, account: ACCOUNT, inventory: { worker: null, d1: [], vectorize: [] }, now: '2026-08-14T12:00:00.000Z' });
    const pendingLedger = recordMutation(ledger, { operation: 'create-d1', status: 'started', resource: { name: names.d1.name } }, '2026-08-14T12:00:01.000Z');
    const store = memoryStore();

    const result = await rollback({ ledger: pendingLedger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });

    expect(result.rollback.state).toBe('blocked');
    expect(result.rollback.actions).toEqual([expect.objectContaining({ resource: 'd1', state: 'ownership_unproven' })]);
  });

  it.each(['rolled_back', 'blocked'])('does not trust a %s terminal state with an unresolved create intent', async (terminalState) => {
    const transactionId = `tx-rollback-terminal-pending-${terminalState}`;
    const provider = new FakeProvider();
    const ledger = createLedger({ transactionId, manifest: MANIFEST, account: ACCOUNT, inventory: { worker: null, d1: [], vectorize: [] }, now: '2026-08-14T12:00:00.000Z' });
    const pendingLedger = recordMutation(ledger, {
      operation: 'create-d1',
      status: 'started',
      resource: { name: materializeResourceNames(MANIFEST, transactionId).d1.name },
    }, '2026-08-14T12:00:01.000Z');
    const terminalLedger = updateLedger(pendingLedger, {
      rollback: { state: terminalState, actions: [] },
    }, '2026-08-14T12:00:02.000Z');
    const store = memoryStore();

    const result = await rollback({ ledger: terminalLedger, provider, ledgerStore: store, clock: () => '2026-08-15T12:01:00.000Z' });

    expect(result.rollback.state).toBe('blocked');
    expect(result.rollback.actions).toEqual([expect.objectContaining({ resource: 'd1', state: 'ownership_unproven' })]);
    expect(provider.calls).toEqual(['identify']);
  });

  it('blocks rollback when a Vectorize create intent has no durable provider result', async () => {
    const transactionId = 'tx-rollback-unresolved-vectorize';
    const provider = new FakeProvider();
    const ledger = createLedger({ transactionId, manifest: MANIFEST, account: ACCOUNT, inventory: { worker: null, d1: [], vectorize: [] }, now: '2026-08-14T12:00:00.000Z' });
    const pendingLedger = recordMutation(ledger, { operation: 'create-vectorize', status: 'started', resource: { name: materializeResourceNames(MANIFEST, transactionId).vectorize.name } }, '2026-08-14T12:00:01.000Z');
    const store = memoryStore();

    const result = await rollback({ ledger: pendingLedger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });

    expect(result.rollback.state).toBe('blocked');
    expect(result.rollback.actions).toEqual([expect.objectContaining({ resource: 'vectorize', state: 'ownership_unproven' })]);
  });

  it('blocks rollback when a Worker reservation intent has no durable provider result', async () => {
    const transactionId = 'tx-rollback-unresolved-worker';
    const provider = new FakeProvider();
    const ledger = createLedger({ transactionId, manifest: MANIFEST, account: ACCOUNT, inventory: { worker: null, d1: [], vectorize: [] }, now: '2026-08-14T12:00:00.000Z' });
    const pendingLedger = recordMutation(ledger, { operation: 'create-worker', status: 'started', resource: { name: materializeResourceNames(MANIFEST, transactionId).worker.name } }, '2026-08-14T12:00:01.000Z');
    const store = memoryStore();

    const result = await rollback({ ledger: pendingLedger, provider, ledgerStore: store, clock: () => '2026-08-14T12:01:00.000Z' });

    expect(result.rollback.state).toBe('blocked');
    expect(result.rollback.actions).toEqual([expect.objectContaining({ resource: 'worker', state: 'ownership_unproven' })]);
  });
});
