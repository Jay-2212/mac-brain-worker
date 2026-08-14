import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { canonicalJson, sha256Text, validateReleaseManifest } from './contract.js';

export const LEDGER_VERSION = 1;

const FORBIDDEN_KEYS = new Set([
  'secretvalue',
  'token',
  'password',
  'authorization',
  'rawbody',
  'stdout',
  'stderr',
  'privatekey',
  'apikey',
]);
const VALIDATION_STATES = new Set(['not_started', 'running', 'passed', 'pending_acceptance']);
const VALIDATION_CHECK_STATUSES = new Set(['passed', 'failed', 'pending', 'skipped', 'blocked']);
const VALIDATION_CHECK_NAME_PATTERN = /^[a-z][a-z0-9_.:-]{0,95}$/i;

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
  if (typeof transactionId !== 'string' || transactionId.length === 0) throw new Error('transactionId is required');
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
    account: { profile: account.profile, accountId: account.accountId },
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
  assertValidationShape(ledger);
  assertNonsecret(ledger);
  return ledger;
}

export function recordMutation(ledger, mutation, now = new Date()) {
  if (!mutation || typeof mutation !== 'object' || Array.isArray(mutation)) throw new Error('mutation must be an object');
  assertIntegrity(ledger);
  assertNonsecret(mutation);
  const next = clone(ledger);
  next.mutations.push({ ...clone(mutation), recordedAt: nowIso(now) });
  next.updatedAt = nowIso(now);
  const signed = withIntegrity(next);
  assertValidationShape(signed);
  assertNonsecret(signed);
  return signed;
}

export function updateLedger(ledger, patch, now = new Date()) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('ledger patch must be an object');
  assertIntegrity(ledger);
  const next = { ...clone(ledger), ...clone(patch), updatedAt: nowIso(now) };
  const signed = withIntegrity(next);
  assertValidationShape(signed);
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
  assertValidationShape(ledger);
  assertNonsecret(ledger, sensitiveValues);
  assertIntegrity(ledger);
  return true;
}
