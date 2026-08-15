import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CANDIDATE_KIND, CONTRACT_VERSION, canonicalJson, sha256Text, validateReleaseManifest, verifyCandidate } from './contract.js';
import { validateTransactionId } from './contract.js';

export const LEDGER_VERSION = 1;

const FORBIDDEN_KEYS = new Set([
  'secretvalue',
  'secretfile',
  'token',
  'credential',
  'bearer',
  'password',
  'authorization',
  'body',
  'content',
  'details',
  'error',
  'raw',
  'response',
  'headers',
  'value',
  'values',
  'rawbody',
  'stdout',
  'stderr',
  'privatekey',
  'apikey',
]);
const LEDGER_KEYS = new Set(['ledgerVersion', 'transactionId', 'startedAt', 'updatedAt', 'state', 'account', 'manifest', 'preExisting', 'created', 'mutations', 'candidate', 'deployment', 'migrations', 'validation', 'secret', 'failure', 'rollback', 'config', 'integrityDigest']);
const RESOURCE_KEYS = new Set(['kind', 'name', 'providerId', 'createdByTransaction', 'dimensions', 'metric', 'workerName', 'versionId', 'databaseName', 'reason']);
const CANDIDATE_KEYS = new Set(['kind', 'candidateVersion', 'transactionId', 'accountId', 'manifest', 'resources', 'deployment', 'artifact']);
const CANDIDATE_RESOURCE_KEYS = new Set(['kind', 'name', 'providerId', 'createdByTransaction', 'dimensions', 'metric']);
const MUTATION_KEYS = new Set(['operation', 'status', 'classification', 'resource', 'reason', 'recordedAt']);
const ROLLBACK_ACTION_KEYS = new Set(['resource', 'name', 'providerId', 'dimensions', 'metric', 'state', 'reason']);
const RESOURCE_KINDS = new Set(['worker', 'd1', 'vectorize']);
const LEDGER_STATES = new Set(['planned', 'provisioning', 'failed', 'validated', 'candidate_deployed', 'rolled_back']);
const MUTATION_STATES = new Set(['started', 'succeeded', 'failed', 'blocked']);
const DEPLOYMENT_STATES = new Set(['uploaded', 'deployed']);
const MIGRATION_STATES = new Set(['not_started', 'in_progress', 'applied']);
const SECRET_STATES = new Set(['not_started', 'transferring', 'staged', 'stored']);
const ROLLBACK_STATES = new Set(['not_started', 'running', 'blocked', 'failed', 'rolled_back']);
const VALIDATION_STATES = new Set(['not_started', 'running', 'passed', 'pending_acceptance']);
const VALIDATION_CHECK_STATUSES = new Set(['passed', 'failed', 'pending', 'skipped', 'blocked']);
const VALIDATION_CHECK_NAME_PATTERN = /^[a-z][a-z0-9_.:-]{0,95}$/i;
const SAFE_TEXT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._:#%+@-]{0,191}$/;
const SAFE_RELATIVE_PATH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,191}$/;
const SAFE_PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const WORKER_PROVIDER_ID_PATTERN = /^[0-9a-f]{32}$/i;
const VECTORIZE_METRICS = new Set(['cosine', 'euclidean', 'dot-product']);
const MUTATION_CLASSIFICATION_PATTERN = /^[a-z][a-z0-9_.:-]{0,63}$/i;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MAX_MUTATIONS = 128;
const MAX_ROLLBACK_ACTIONS = 64;

function clone(value) {
  return structuredClone(value);
}

function integrityPayload(ledger) {
  const payload = clone(ledger);
  delete payload.integrityDigest;
  return payload;
}

function computeIntegrityDigest(ledger) {
  return sha256Text(canonicalJson(integrityPayload(ledger)));
}

function withIntegrity(ledger) {
  const next = clone(ledger);
  next.integrityDigest = computeIntegrityDigest(next);
  return next;
}

function assertIntegrity(ledger) {
  if (typeof ledger?.integrityDigest !== 'string' || computeIntegrityDigest(ledger) !== ledger.integrityDigest) {
    throw new Error('ledger integrity verification failed');
  }
}

function nowIso(value = new Date()) {
  return value instanceof Date ? value.toISOString() : String(value);
}

function assertOnlyKeys(value, allowed, field) {
  const unknown = Object.keys(value || {}).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw new Error(`${field}.${unknown[0]} is not allowed in nonsecret state`);
}

function assertSafeText(value, field) {
  if (typeof value !== 'string' || !SAFE_TEXT_PATTERN.test(value)) throw new Error(`${field} is not bounded safe text`);
}

function assertBoundedIsoTimestamp(value, field) {
  if (typeof value !== 'string' || value.length !== 24 || !ISO_TIMESTAMP_PATTERN.test(value)) {
    throw new Error(`${field} is not a bounded ISO timestamp`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) {
    throw new Error(`${field} is not a bounded ISO timestamp`);
  }
}

function assertSafeRelativePath(value, field) {
  if (typeof value !== 'string' || !SAFE_RELATIVE_PATH_PATTERN.test(value) || value.startsWith('/') || value.split('/').includes('..')) {
    throw new Error(`${field} is not a bounded relative path`);
  }
}

function assertProviderId(value, field, { worker = false } = {}) {
  if (typeof value !== 'string' || !SAFE_PROVIDER_ID_PATTERN.test(value)) throw new Error(`${field} is not a bounded provider identity`);
  if (worker && !WORKER_PROVIDER_ID_PATTERN.test(value)) throw new Error(`${field} is not a durable Worker provider identity`);
}

function assertResourceShape(resource, field, {
  requireProviderId = false,
  allowNameWorkerId = false,
  requireDurableWorkerId = false,
  requireCompleteIdentity = false,
  requireTransactionOwnership = false,
} = {}) {
  if (resource === null || resource === undefined) return;
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)) throw new Error(`${field} must be an object`);
  assertOnlyKeys(resource, RESOURCE_KEYS, field);
  if (resource.kind !== undefined && !RESOURCE_KINDS.has(resource.kind)) throw new Error(`${field}.kind is invalid`);
  for (const key of ['kind', 'name', 'providerId', 'metric', 'workerName', 'versionId', 'databaseName', 'reason']) {
    if (resource[key] !== undefined) assertSafeText(resource[key], `${field}.${key}`);
  }
  if (requireProviderId && typeof resource.providerId !== 'string') throw new Error(`${field}.providerId is required for durable ownership`);
  if (requireCompleteIdentity) {
    if (!RESOURCE_KINDS.has(resource.kind)) throw new Error(`${field}.kind is required for durable ownership`);
    if (typeof resource.name !== 'string') throw new Error(`${field}.name is required for durable ownership`);
    if (typeof resource.providerId !== 'string') throw new Error(`${field}.providerId is required for durable ownership`);
    if (requireTransactionOwnership && resource.createdByTransaction !== true) throw new Error(`${field}.createdByTransaction is required for durable ownership`);
    if (resource.kind === 'vectorize') {
      if (!Number.isInteger(resource.dimensions) || resource.dimensions < 1) throw new Error(`${field}.dimensions is required for durable ownership`);
      if (!VECTORIZE_METRICS.has(resource.metric)) throw new Error(`${field}.metric is required and invalid for durable ownership`);
    }
  }
  if (resource.providerId !== undefined) {
    assertProviderId(resource.providerId, `${field}.providerId`, {
      worker: requireDurableWorkerId || (resource.kind === 'worker' && !(allowNameWorkerId && resource.providerId === resource.name)),
    });
  }
  if (resource.createdByTransaction !== undefined && typeof resource.createdByTransaction !== 'boolean') throw new Error(`${field}.createdByTransaction is invalid`);
  if (resource.dimensions !== undefined && (!Number.isInteger(resource.dimensions) || resource.dimensions < 1)) throw new Error(`${field}.dimensions is invalid`);
  if (resource.kind === 'vectorize' && resource.metric !== undefined && !VECTORIZE_METRICS.has(resource.metric)) throw new Error(`${field}.metric is invalid`);
}

function inferredMutationClassification(operation, status) {
  if (typeof operation === 'string' && /^create-(worker|d1|vectorize)$/.test(operation)) {
    if (status === 'started') return 'create_intent';
    if (status === 'succeeded') return 'create_succeeded';
    if (status === 'blocked') return 'ambiguous';
    if (status === 'failed') return 'create_failed';
  }
  if (typeof operation === 'string' && /^delete-(worker|d1|vectorize)$/.test(operation)) {
    if (status === 'started') return 'delete_intent';
    if (status === 'succeeded') return 'delete_succeeded';
    if (status === 'blocked') return 'delete_blocked';
    if (status === 'failed') return 'delete_failed';
  }
  return status;
}

function assertMutationShape(mutation, field = 'mutation') {
  if (!mutation || typeof mutation !== 'object' || Array.isArray(mutation)) throw new Error(`${field} must be an object`);
  assertOnlyKeys(mutation, MUTATION_KEYS, field);
  assertSafeText(mutation.operation, `${field}.operation`);
  if (typeof mutation.status !== 'string' || !MUTATION_STATES.has(mutation.status)) throw new Error(`${field}.status is invalid`);
  if (mutation.classification !== undefined && (typeof mutation.classification !== 'string' || !MUTATION_CLASSIFICATION_PATTERN.test(mutation.classification))) {
    throw new Error(`${field}.classification is invalid`);
  }
  const createKind = mutation.operation.match(/^create-(worker|d1|vectorize)$/)?.[1];
  const deleteKind = mutation.operation.match(/^delete-(worker|d1|vectorize)$/)?.[1];
  if (createKind && mutation.status === 'succeeded' && (!mutation.resource || typeof mutation.resource !== 'object' || Array.isArray(mutation.resource))) {
    throw new Error(`${field}.resource is required for a successful create`);
  }
  if (createKind && mutation.status === 'succeeded' && mutation.resource.kind !== createKind) {
    throw new Error(`${field}.resource.kind must match ${createKind}`);
  }
  if (createKind && mutation.status === 'succeeded' && mutation.resource.createdByTransaction !== true) {
    throw new Error(`${field}.resource must be transaction-owned`);
  }
  if (deleteKind && mutation.status === 'succeeded' && (!mutation.resource || typeof mutation.resource !== 'object' || Array.isArray(mutation.resource))) {
    throw new Error(`${field}.resource is required for a successful delete`);
  }
  if (deleteKind && mutation.status === 'succeeded' && mutation.resource.kind !== deleteKind) {
    throw new Error(`${field}.resource.kind must match ${deleteKind}`);
  }
  if (deleteKind && mutation.status === 'succeeded' && typeof mutation.resource.name !== 'string') {
    throw new Error(`${field}.resource.name is required for a successful delete`);
  }
  if ((createKind || deleteKind) && mutation.status === 'succeeded' && mutation.resource.createdByTransaction !== true) {
    throw new Error(`${field}.resource must be transaction-owned`);
  }
  assertResourceShape(mutation.resource, `${field}.resource`, {
    requireProviderId: Boolean((createKind || deleteKind) && mutation.status === 'succeeded'),
    requireDurableWorkerId: (createKind === 'worker' || deleteKind === 'worker') && mutation.status === 'succeeded',
    requireCompleteIdentity: Boolean((createKind || deleteKind) && mutation.status === 'succeeded'),
    requireTransactionOwnership: Boolean((createKind || deleteKind) && mutation.status === 'succeeded'),
  });
  if (mutation.reason !== undefined) assertSafeText(mutation.reason, `${field}.reason`);
  if (mutation.recordedAt !== undefined) assertBoundedIsoTimestamp(mutation.recordedAt, `${field}.recordedAt`);
}

function createIntentMatchesSuccess(intent, success, kind) {
  if (!intent || typeof intent !== 'object' || intent.kind !== kind || success?.kind !== kind || intent.name !== success.name) return false;
  for (const key of ['providerId', 'dimensions', 'metric']) {
    if (intent[key] !== undefined && intent[key] !== success[key]) return false;
  }
  if (kind === 'vectorize' && (intent.dimensions !== success.dimensions || intent.metric !== success.metric)) return false;
  return true;
}

function assertCreateMutationInvariants(ledger) {
  for (const kind of ['worker', 'd1', 'vectorize']) {
    const operation = `create-${kind}`;
    const owned = ledger.created[kind];
    if (owned !== null && owned !== undefined) {
      if (owned.kind !== kind || owned.createdByTransaction !== true || typeof owned.providerId !== 'string') {
        throw new Error(`ledger.created.${kind} has no durable transaction ownership`);
      }
      const hasSuccess = ledger.mutations.some((mutation) => (
        mutation.operation === operation
        && mutation.status === 'succeeded'
        && canonicalJson(mutation.resource) === canonicalJson(owned)
      ));
      if (!hasSuccess) throw new Error(`ledger.created.${kind} has no matching successful create mutation`);
    }
    ledger.mutations.forEach((mutation, index) => {
      if (mutation.operation !== operation || mutation.status !== 'succeeded') return;
      const hasIntent = ledger.mutations.slice(0, index).some((candidate) => (
        candidate.operation === operation
        && candidate.status === 'started'
        && createIntentMatchesSuccess(candidate.resource, mutation.resource, kind)
      ));
      if (!hasIntent) throw new Error(`ledger.mutations[${index}] successful create has no preceding matching durable intent`);
      if (!owned || owned.createdByTransaction !== true || typeof owned.providerId !== 'string') {
        throw new Error(`ledger.mutations[${index}] successful create has no durable ledger ownership`);
      }
      if (canonicalJson(mutation.resource) !== canonicalJson(owned)) {
        throw new Error(`ledger.mutations[${index}] successful create does not match ledger.created.${kind}`);
      }
    });
  }
}

export function normalizeValidationChecks(checks) {
  if (!Array.isArray(checks)) throw new Error('validation checks must be an array');
  return checks.map((check, index) => {
    if (!check || typeof check !== 'object' || Array.isArray(check)) throw new Error(`ledger.validation.checks[${index}] is invalid`);
    const unknownKeys = Object.keys(check).filter((key) => !['name', 'status', 'code'].includes(key));
    if (unknownKeys.length > 0) throw new Error(`ledger.validation.checks[${index}] contains non-allowlisted field`);
    if (typeof check.name !== 'string' || !VALIDATION_CHECK_NAME_PATTERN.test(check.name)) throw new Error(`ledger.validation.checks[${index}].name is invalid`);
    if (typeof check.status !== 'string' || !VALIDATION_CHECK_STATUSES.has(check.status)) throw new Error(`ledger.validation.checks[${index}].status is invalid`);
    const normalized = { name: check.name, status: check.status };
    if (check.code !== undefined && (typeof check.code !== 'string' || !VALIDATION_CHECK_NAME_PATTERN.test(check.code))) {
      throw new Error(`ledger.validation.checks[${index}].code is invalid`);
    }
    if (check.code !== undefined) normalized.code = check.code;
    return normalized;
  });
}

function assertValidationShape(ledger) {
  const validation = ledger?.validation;
  if (!validation || typeof validation !== 'object' || Array.isArray(validation)) throw new Error('ledger.validation must be an object');
  if (typeof validation.state !== 'string' || !VALIDATION_STATES.has(validation.state)) throw new Error('ledger.validation.state is invalid');
  normalizeValidationChecks(validation.checks);
}

function assertCandidateShape(candidate, ledger) {
  if (candidate === null || candidate === undefined) return;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new Error('ledger.candidate must be an object');
  assertOnlyKeys(candidate, CANDIDATE_KEYS, 'ledger.candidate');
  if (candidate.kind !== CANDIDATE_KIND || candidate.candidateVersion !== CONTRACT_VERSION) throw new Error('ledger.candidate kind or version is invalid');
  if (candidate.transactionId !== ledger.transactionId || candidate.accountId?.toLowerCase() !== ledger.account.accountId?.toLowerCase()) throw new Error('ledger.candidate identity is invalid');
  if (canonicalJson(candidate.manifest) !== canonicalJson(ledger.manifest)) throw new Error('ledger.candidate manifest is invalid');
  if (!candidate.resources || typeof candidate.resources !== 'object' || Array.isArray(candidate.resources)) throw new Error('ledger.candidate.resources is invalid');
  assertOnlyKeys(candidate.resources, new Set(['worker', 'd1', 'vectorize']), 'ledger.candidate.resources');
  for (const kind of ['worker', 'd1', 'vectorize']) {
    const resource = candidate.resources[kind];
    if (!resource || typeof resource !== 'object' || Array.isArray(resource)) throw new Error(`ledger.candidate.resources.${kind} is invalid`);
    assertOnlyKeys(resource, CANDIDATE_RESOURCE_KEYS, `ledger.candidate.resources.${kind}`);
    assertResourceShape(resource, `ledger.candidate.resources.${kind}`, {
      requireProviderId: true,
      requireDurableWorkerId: kind === 'worker',
      requireCompleteIdentity: true,
      requireTransactionOwnership: true,
    });
    if (!ledger.created[kind]) throw new Error(`ledger.candidate.resources.${kind} has no recorded resource`);
  }
  if (!ledger.deployment || ledger.deployment.state !== 'deployed') throw new Error('ledger.candidate deployment is not final');
  if (!ledger.config) throw new Error('ledger.candidate config is not recorded');
  if (!candidate.deployment || typeof candidate.deployment !== 'object' || Array.isArray(candidate.deployment)) throw new Error('ledger.candidate.deployment is invalid');
  assertOnlyKeys(candidate.deployment, new Set(['workerName', 'versionId']), 'ledger.candidate.deployment');
  if (!candidate.artifact || typeof candidate.artifact !== 'object' || Array.isArray(candidate.artifact)) throw new Error('ledger.candidate.artifact is invalid');
  assertOnlyKeys(candidate.artifact, new Set(['sourceDigest', 'configDigest', 'candidateDigest']), 'ledger.candidate.artifact');
  try {
    verifyCandidate(candidate, {
      transactionId: ledger.transactionId,
      accountId: ledger.account.accountId,
      sourceDigest: ledger.manifest.artifact.sourceDigest,
      configDigest: ledger.config.digest,
      resources: ledger.created,
      deployment: { workerName: ledger.deployment.workerName, versionId: ledger.deployment.versionId },
    });
  } catch {
    throw new Error('ledger.candidate does not verify');
  }
}

function assertLedgerShape(ledger) {
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) throw new Error('ledger must be an object');
  assertOnlyKeys(ledger, LEDGER_KEYS, 'ledger');
  if (typeof ledger.ledgerVersion !== 'number' || ledger.ledgerVersion !== LEDGER_VERSION) throw new Error(`ledgerVersion must be ${LEDGER_VERSION}`);
  if (typeof ledger.state !== 'string' || !LEDGER_STATES.has(ledger.state)) throw new Error('ledger.state is invalid');
  validateTransactionId(ledger.transactionId);
  validateReleaseManifest(ledger.manifest);
  assertBoundedIsoTimestamp(ledger.startedAt, 'ledger.startedAt');
  assertBoundedIsoTimestamp(ledger.updatedAt, 'ledger.updatedAt');
  for (const key of ['account', 'preExisting', 'created']) {
    if (!ledger[key] || typeof ledger[key] !== 'object' || Array.isArray(ledger[key])) throw new Error(`ledger.${key} is invalid`);
  }
  assertOnlyKeys(ledger.account, new Set(['profile', 'accountId']), 'ledger.account');
  assertSafeText(ledger.account.profile, 'ledger.account.profile');
  if (typeof ledger.account.accountId !== 'string' || !/^[0-9a-f]{32}$/i.test(ledger.account.accountId)) throw new Error('ledger.account.accountId is invalid');
  assertOnlyKeys(ledger.preExisting, new Set(['worker', 'd1', 'vectorize']), 'ledger.preExisting');
  assertOnlyKeys(ledger.created, new Set(['worker', 'd1', 'vectorize']), 'ledger.created');
  assertResourceShape(ledger.preExisting.worker, 'ledger.preExisting.worker', { allowNameWorkerId: true });
  assertResourceShape(ledger.created.worker, 'ledger.created.worker', {
    requireProviderId: true,
    requireDurableWorkerId: true,
    requireCompleteIdentity: true,
    requireTransactionOwnership: true,
  });
  for (const kind of ['d1', 'vectorize']) {
    if (!Array.isArray(ledger.preExisting[kind])) throw new Error(`ledger.preExisting.${kind} must be an array`);
    ledger.preExisting[kind].forEach((resource, index) => assertResourceShape(resource, `ledger.preExisting.${kind}[${index}]`));
    assertResourceShape(ledger.created[kind], `ledger.created.${kind}`, {
      requireProviderId: true,
      requireCompleteIdentity: true,
      requireTransactionOwnership: true,
    });
  }
  if (!Array.isArray(ledger.mutations)) throw new Error('ledger.mutations must be an array');
  if (ledger.mutations.length > MAX_MUTATIONS) throw new Error(`ledger.mutations exceeds safe limit of ${MAX_MUTATIONS}`);
  ledger.mutations.forEach((mutation, index) => assertMutationShape(mutation, `ledger.mutations[${index}]`));
  assertCreateMutationInvariants(ledger);
  if (ledger.deployment !== null) {
    assertOnlyKeys(ledger.deployment, new Set(['workerName', 'versionId', 'state']), 'ledger.deployment');
    assertSafeText(ledger.deployment.workerName, 'ledger.deployment.workerName');
    assertSafeText(ledger.deployment.versionId, 'ledger.deployment.versionId');
    if (!DEPLOYMENT_STATES.has(ledger.deployment.state)) throw new Error('ledger.deployment.state is invalid');
  }
  assertOnlyKeys(ledger.migrations, new Set(['requested', 'applied', 'state']), 'ledger.migrations');
  if (!Array.isArray(ledger.migrations.requested) || !Array.isArray(ledger.migrations.applied) || !MIGRATION_STATES.has(ledger.migrations.state)) throw new Error('ledger.migrations is invalid');
  [...ledger.migrations.requested, ...ledger.migrations.applied].forEach((value) => assertSafeRelativePath(value, 'ledger.migrations.path'));
  assertValidationShape(ledger);
  assertOnlyKeys(ledger.secret, new Set(['name', 'state']), 'ledger.secret');
  assertSafeText(ledger.secret.name, 'ledger.secret.name');
  if (!SECRET_STATES.has(ledger.secret.state)) throw new Error('ledger.secret.state is invalid');
  if (ledger.failure !== null) {
    assertOnlyKeys(ledger.failure, new Set(['operation', 'code', 'message']), 'ledger.failure');
    assertSafeText(ledger.failure.operation, 'ledger.failure.operation');
    assertSafeText(ledger.failure.code, 'ledger.failure.code');
    assertSafeText(ledger.failure.message, 'ledger.failure.message');
  }
  assertOnlyKeys(ledger.rollback, new Set(['state', 'actions']), 'ledger.rollback');
  if (!ROLLBACK_STATES.has(ledger.rollback.state) || !Array.isArray(ledger.rollback.actions)) throw new Error('ledger.rollback is invalid');
  if (ledger.rollback.actions.length > MAX_ROLLBACK_ACTIONS) throw new Error(`ledger.rollback.actions exceeds safe limit of ${MAX_ROLLBACK_ACTIONS}`);
  ledger.rollback.actions.forEach((action, index) => {
    assertOnlyKeys(action, ROLLBACK_ACTION_KEYS, `ledger.rollback.actions[${index}]`);
    assertSafeText(action.resource, `ledger.rollback.actions[${index}].resource`);
    if (!RESOURCE_KINDS.has(action.resource)) throw new Error(`ledger.rollback.actions[${index}].resource is invalid`);
    if (action.name !== undefined) assertSafeText(action.name, `ledger.rollback.actions[${index}].name`);
    if (action.providerId !== undefined) assertProviderId(action.providerId, `ledger.rollback.actions[${index}].providerId`, { worker: action.resource === 'worker' });
    if (action.dimensions !== undefined && (!Number.isInteger(action.dimensions) || action.dimensions < 1)) throw new Error(`ledger.rollback.actions[${index}].dimensions is invalid`);
    if (action.metric !== undefined) assertSafeText(action.metric, `ledger.rollback.actions[${index}].metric`);
    assertSafeText(action.state, `ledger.rollback.actions[${index}].state`);
    if (action.reason !== undefined) assertSafeText(action.reason, `ledger.rollback.actions[${index}].reason`);
  });
  if (ledger.config !== undefined) {
    assertOnlyKeys(ledger.config, new Set(['digest']), 'ledger.config');
    assertSafeText(ledger.config.digest, 'ledger.config.digest');
  }
  assertCandidateShape(ledger.candidate, ledger);
  if (typeof ledger.integrityDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(ledger.integrityDigest)) throw new Error('ledger.integrityDigest is invalid');
}

function assertNonsecret(value, sensitiveValues = [], field = 'ledger') {
  if (typeof value === 'string') {
    if (value.startsWith('/') || value.startsWith('~') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')) {
      throw new Error(`${field} must not contain an absolute local path`);
    }
    for (const secret of sensitiveValues) {
      if (typeof secret === 'string' && secret.length > 0 && value.includes(secret)) {
        throw new Error(`${field} contains secret material`);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNonsecret(item, sensitiveValues, `${field}[${index}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      const normalized = key.toLowerCase().replace(/[^a-z]/g, '');
      if (FORBIDDEN_KEYS.has(normalized)) throw new Error(`${field}.${key} is not allowed in nonsecret state`);
      assertNonsecret(child, sensitiveValues, `${field}.${key}`);
    }
  }
}

export function createLedger({ transactionId, manifest, account, inventory, now = new Date() }) {
  validateTransactionId(transactionId);
  const normalizedManifest = validateReleaseManifest(manifest);
  if (!account || typeof account.profile !== 'string' || !/^[0-9a-f]{32}$/i.test(account.accountId || '')) {
    throw new Error('account profile and nonsecret accountId are required');
  }
  const timestamp = nowIso(now);
  const ledger = withIntegrity({
    ledgerVersion: LEDGER_VERSION,
    transactionId,
    startedAt: timestamp,
    updatedAt: timestamp,
    state: 'planned',
    account: { profile: account.profile, accountId: account.accountId.toLowerCase() },
    manifest: normalizedManifest,
    preExisting: clone(inventory || { worker: null, d1: [], vectorize: [] }),
    created: { worker: null, d1: null, vectorize: null },
    mutations: [],
    candidate: null,
    deployment: null,
    migrations: { requested: [], applied: [], state: 'not_started' },
    validation: { state: 'not_started', checks: [] },
    secret: { name: normalizedManifest.worker.credentialSecretName, state: 'not_started' },
    failure: null,
    rollback: { state: 'not_started', actions: [] },
  });
  assertLedgerShape(ledger);
  assertNonsecret(ledger);
  return ledger;
}

export function recordMutation(ledger, mutation, now = new Date()) {
  assertMutationShape(mutation);
  assertIntegrity(ledger);
  assertNonsecret(mutation);
  const next = clone(ledger);
  next.mutations.push({
    ...clone(mutation),
    classification: mutation.classification || inferredMutationClassification(mutation.operation, mutation.status),
    recordedAt: nowIso(now),
  });
  next.updatedAt = nowIso(now);
  const signed = withIntegrity(next);
  assertLedgerShape(signed);
  assertNonsecret(signed);
  return signed;
}

export function updateLedger(ledger, patch, now = new Date()) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('ledger patch must be an object');
  assertIntegrity(ledger);
  const next = { ...clone(ledger), ...clone(patch), updatedAt: nowIso(now) };
  const sameTransaction = next.transactionId === ledger.transactionId;
  const sameAccount = next.account && ledger.account
    && next.account.profile === ledger.account.profile
    && typeof next.account.accountId === 'string'
    && typeof ledger.account.accountId === 'string'
    && next.account.accountId.toLowerCase() === ledger.account.accountId.toLowerCase();
  const sameManifest = canonicalJson(next.manifest) === canonicalJson(ledger.manifest);
  const samePreExisting = canonicalJson(next.preExisting) === canonicalJson(ledger.preExisting);
  if (!sameTransaction || !sameAccount || !sameManifest || !samePreExisting) {
    throw new Error('ledger transaction identity, account context, manifest, and pre-existing snapshot are immutable');
  }
  const signed = withIntegrity(next);
  assertLedgerShape(signed);
  assertNonsecret(signed);
  return signed;
}

export async function persistLedger(path, ledger, sensitiveValues = []) {
  if (typeof path !== 'string' || path.length === 0) throw new Error('ledger path is required');
  if (!ledger || ledger.ledgerVersion !== LEDGER_VERSION) throw new Error(`ledgerVersion must be ${LEDGER_VERSION}`);
  verifyLedgerIntegrity(ledger, sensitiveValues);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(ledger, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await chmod(temporaryPath, 0o600);
    await rename(temporaryPath, path);
    await chmod(path, 0o600);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function loadLedger(path) {
  const parsed = JSON.parse(await readFile(path, 'utf8'));
  if (!parsed || parsed.ledgerVersion !== LEDGER_VERSION) throw new Error(`ledgerVersion must be ${LEDGER_VERSION}`);
  verifyLedgerIntegrity(parsed);
  return parsed;
}

export function verifyLedgerIntegrity(ledger, sensitiveValues = []) {
  assertLedgerShape(ledger);
  assertNonsecret(ledger, sensitiveValues);
  assertIntegrity(ledger);
  return true;
}
