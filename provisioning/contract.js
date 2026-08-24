import { createHash } from 'node:crypto';

export const RELEASE_MANIFEST_KIND = 'meridian-release-manifest';
export const CANDIDATE_KIND = 'meridian-candidate';
export const CONTRACT_VERSION = 1;

const FORBIDDEN_TERMS = ['telegram', 'workflow', 'brainqueryworkflow'];
const CORE_PROFILE_MODULES = new Set(['core', 'semantic-search']);
const DIGEST_IGNORED_DIRECTORIES = new Set(['.git', 'node_modules', '.wrangler', 'coverage']);
const NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const WORKER_VERSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSACTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export class ContractError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ContractError';
  }
}

export function validateTransactionId(value) {
  if (typeof value !== 'string' || !TRANSACTION_ID_PATTERN.test(value)) throw new ContractError('transactionId must be bounded safe text');
  return value;
}

const BINDING_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,31}$/;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requiredRecord(parent, key) {
  const value = parent?.[key];
  if (!isRecord(value)) throw new ContractError(`${key} must be an object`);
  return value;
}

function requiredString(parent, key) {
  const value = parent?.[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new ContractError(`${key} must be a non-empty string`);
  }
  return value;
}

function assertExactKeys(parent, allowed, field) {
  const allowedKeys = new Set(allowed);
  const unknown = Object.keys(parent).filter((key) => !allowedKeys.has(key));
  if (unknown.length > 0) throw new ContractError(`${field} contains unknown field ${unknown[0]}`);
}

function requiredInteger(parent, key, { min = 0 } = {}) {
  const value = parent?.[key];
  if (!Number.isInteger(value) || value < min) {
    throw new ContractError(`${key} must be an integer >= ${min}`);
  }
  return value;
}

function assertDigest(value, field) {
  if (typeof value !== 'string' || !DIGEST_PATTERN.test(value)) {
    throw new ContractError(`${field} must be a sha256 digest`);
  }
}

function assertRelativePath(value, field) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.startsWith('/') ||
    value.startsWith('~') ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith('\\\\') ||
    value.includes('\\') || value.split('/').includes('..')
  ) {
    throw new ContractError(`${field} must be a relative path`);
  }
}

function assertDigestCoveredPath(value, field, { directory = false } = {}) {
  const segments = value.split('/');
  const excluded = segments.some((segment, index) => {
    const isDirectory = index < segments.length - 1 || (directory && index === segments.length - 1);
    return (
      (isDirectory && (DIGEST_IGNORED_DIRECTORIES.has(segment) || segment.startsWith('.meridian-phase5b-'))) ||
      segment === '.env' ||
      segment.startsWith('.env.') ||
      segment.startsWith('.dev.vars') ||
      segment.endsWith('.pem') ||
      segment.endsWith('.key')
    );
  });
  if (excluded) throw new ContractError(`${field} must name content included in the artifact digest`);
}

function assertNamePrefix(value, field) {
  if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
    throw new ContractError(`${field} must be a lowercase Cloudflare name prefix`);
  }
}

function assertNoForbiddenTerms(value, field = 'manifest') {
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    const forbidden = FORBIDDEN_TERMS.find((term) => lower.includes(term));
    if (forbidden) throw new ContractError(`${field} must not reference ${forbidden}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoForbiddenTerms(item, `${field}[${index}]`));
    return;
  }
  if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      assertNoForbiddenTerms(key, `${field}.${key}`);
      assertNoForbiddenTerms(child, `${field}.${key}`);
    }
  }
}

function assertNoAbsolutePaths(value, field = 'manifest') {
  if (typeof value === 'string') {
    if (value.startsWith('/') || value.startsWith('~') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')) {
      throw new ContractError(`${field} must not contain an absolute path`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoAbsolutePaths(item, `${field}[${index}]`));
    return;
  }
  if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      assertNoAbsolutePaths(child, `${field}.${key}`);
    }
  }
}

function clone(value) {
  try {
    return structuredClone(value);
  } catch (error) {
    throw new ContractError(`manifest is not cloneable: ${error instanceof Error ? error.message : 'invalid value'}`);
  }
}

export function validateReleaseManifest(input) {
  if (!isRecord(input)) throw new ContractError('manifest must be an object');
  const manifest = clone(input);
  assertExactKeys(manifest, ['kind', 'manifestVersion', 'releaseVersion', 'apiVersion', 'schemaVersion', 'profile', 'workersAI', 'compatibility', 'worker', 'resources', 'migrations', 'artifact'], 'manifest');

  if (manifest.kind !== RELEASE_MANIFEST_KIND) throw new ContractError(`kind must be ${RELEASE_MANIFEST_KIND}`);
  if (manifest.manifestVersion !== CONTRACT_VERSION) throw new ContractError(`manifestVersion must be ${CONTRACT_VERSION}`);
  if (!/^[0-9A-Za-z]+\.[0-9A-Za-z]+\.[0-9A-Za-z]+(?:-[0-9A-Za-z.-]+)?$/.test(requiredString(manifest, 'releaseVersion'))) {
    throw new ContractError('releaseVersion must be a semver-like version');
  }
  requiredString(manifest, 'apiVersion');
  requiredInteger(manifest, 'schemaVersion', { min: 1 });

  const profile = requiredRecord(manifest, 'profile');
  assertExactKeys(profile, ['name', 'modules'], 'profile');
  requiredString(profile, 'name');
  if (!Array.isArray(profile.modules) || profile.modules.length === 0 || profile.modules.some((module) => typeof module !== 'string' || module.length === 0)) {
    throw new ContractError('profile.modules must contain at least one module name');
  }
  if (new Set(profile.modules).size !== profile.modules.length || !profile.modules.includes('core') || profile.modules.some((module) => !CORE_PROFILE_MODULES.has(module))) {
    throw new ContractError('profile.modules must be the unique Core-only module set: core and semantic-search');
  }

  const workersAI = requiredRecord(manifest, 'workersAI');
  assertExactKeys(workersAI, ['model', 'vectorDimensions'], 'workersAI');
  requiredString(workersAI, 'model');
  requiredInteger(workersAI, 'vectorDimensions', { min: 1 });

  const compatibility = requiredRecord(manifest, 'compatibility');
  assertExactKeys(compatibility, ['macOrchestrator', 'migrations'], 'compatibility');
  const macOrchestrator = requiredRecord(compatibility, 'macOrchestrator');
  assertExactKeys(macOrchestrator, ['min', 'max'], 'compatibility.macOrchestrator');
  requiredString(macOrchestrator, 'min');
  requiredString(macOrchestrator, 'max');
  const migrations = requiredRecord(compatibility, 'migrations');
  assertExactKeys(migrations, ['min', 'max'], 'compatibility.migrations');
  const migrationMin = requiredInteger(migrations, 'min');
  const migrationMax = requiredInteger(migrations, 'max');
  if (migrationMin > migrationMax) throw new ContractError('compatibility.migrations.min must not exceed max');

  const worker = requiredRecord(manifest, 'worker');
  assertExactKeys(worker, ['namePrefix', 'entrypoint', 'compatibilityDate', 'bindings', 'credentialSecretName'], 'worker');
  assertNamePrefix(requiredString(worker, 'namePrefix'), 'worker.namePrefix');
  const entrypoint = requiredString(worker, 'entrypoint');
  assertRelativePath(entrypoint, 'worker.entrypoint');
  assertDigestCoveredPath(entrypoint, 'worker.entrypoint');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(requiredString(worker, 'compatibilityDate'))) {
    throw new ContractError('worker.compatibilityDate must be YYYY-MM-DD');
  }
  const bindings = requiredRecord(worker, 'bindings');
  assertExactKeys(bindings, ['d1', 'vectorize', 'ai'], 'worker.bindings');
  for (const key of ['d1', 'vectorize', 'ai']) {
    const binding = requiredString(bindings, key);
    if (!BINDING_NAME_PATTERN.test(binding)) throw new ContractError(`worker.bindings.${key} must be an uppercase identifier`);
  }
  const forbiddenBinding = Object.keys(bindings).find((key) => FORBIDDEN_TERMS.some((term) => key.toLowerCase().includes(term)));
  if (forbiddenBinding) throw new ContractError(`worker.bindings must not reference ${forbiddenBinding}`);
  if (Object.keys(bindings).some((key) => !['d1', 'vectorize', 'ai'].includes(key))) {
    throw new ContractError('worker.bindings may only contain d1, vectorize, and ai');
  }
  const credentialSecretName = requiredString(worker, 'credentialSecretName');
  if (!SECRET_NAME_PATTERN.test(credentialSecretName)) throw new ContractError('worker.credentialSecretName must be an uppercase secret name');

  const resources = requiredRecord(manifest, 'resources');
  assertExactKeys(resources, ['d1', 'vectorize'], 'resources');
  const d1 = requiredRecord(resources, 'd1');
  assertExactKeys(d1, ['namePrefix'], 'resources.d1');
  assertNamePrefix(requiredString(d1, 'namePrefix'), 'resources.d1.namePrefix');
  const vectorize = requiredRecord(resources, 'vectorize');
  assertExactKeys(vectorize, ['namePrefix', 'dimensions', 'metric'], 'resources.vectorize');
  assertNamePrefix(requiredString(vectorize, 'namePrefix'), 'resources.vectorize.namePrefix');
  const vectorDimensions = requiredInteger(vectorize, 'dimensions', { min: 1 });
  if (vectorDimensions !== workersAI.vectorDimensions) {
    throw new ContractError('resources.vectorize.dimensions must match workersAI.vectorDimensions');
  }
  const metric = requiredString(vectorize, 'metric');
  if (!['cosine', 'euclidean', 'dot-product'].includes(metric)) {
    throw new ContractError('resources.vectorize.metric must be cosine, euclidean, or dot-product');
  }

  const migrationPaths = requiredRecord(manifest, 'migrations');
  assertExactKeys(migrationPaths, ['schemaPath', 'directory'], 'migrations');
  const schemaPath = requiredString(migrationPaths, 'schemaPath');
  const migrationsDirectory = requiredString(migrationPaths, 'directory');
  assertRelativePath(schemaPath, 'migrations.schemaPath');
  assertRelativePath(migrationsDirectory, 'migrations.directory');
  assertDigestCoveredPath(schemaPath, 'migrations.schemaPath');
  assertDigestCoveredPath(migrationsDirectory, 'migrations.directory', { directory: true });

  const artifact = requiredRecord(manifest, 'artifact');
  assertExactKeys(artifact, ['sourceDigest', 'configDigest'], 'artifact');
  assertDigest(artifact.sourceDigest, 'artifact.sourceDigest');
  if (artifact.configDigest !== undefined) assertDigest(artifact.configDigest, 'artifact.configDigest');

  assertNoAbsolutePaths(manifest);
  assertNoForbiddenTerms(manifest);
  return manifest;
}

function sortForCanonicalJson(value) {
  if (Array.isArray(value)) return value.map(sortForCanonicalJson);
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortForCanonicalJson(value[key])]));
  }
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    throw new ContractError('canonical JSON cannot contain undefined or executable values');
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(sortForCanonicalJson(value));
}

export function sha256Text(value) {
  if (typeof value !== 'string') throw new ContractError('sha256Text expects a string');
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

function assertResource(resource, field) {
  if (!isRecord(resource)) throw new ContractError(`${field} must be an object`);
  requiredString(resource, 'name');
  requiredString(resource, 'providerId');
}

function assertDeployment(deployment, field = 'deployment') {
  if (!isRecord(deployment)) throw new ContractError(`${field} must be an object`);
  assertExactKeys(deployment, ['workerName', 'versionId'], field);
  if (typeof deployment.workerName !== 'string' || !NAME_PATTERN.test(deployment.workerName)) {
    throw new ContractError(`${field}.workerName must be a legal Cloudflare Worker name`);
  }
  if (typeof deployment.versionId !== 'string' || !WORKER_VERSION_ID_PATTERN.test(deployment.versionId)) {
    throw new ContractError(`${field}.versionId must be a provider Worker version ID`);
  }
}

function candidatePayload(candidate) {
  return {
    ...candidate,
    artifact: { ...candidate.artifact, candidateDigest: null },
  };
}

export function createCandidate({ manifest, transactionId, accountId, resources, configDigest, deployment }) {
  const normalizedManifest = validateReleaseManifest(manifest);
  validateTransactionId(transactionId);
  if (typeof accountId !== 'string' || !/^[0-9a-f]{32}$/i.test(accountId)) throw new ContractError('accountId must be a 32-character provider account ID');
  assertDigest(configDigest, 'configDigest');
  if (!isRecord(resources)) throw new ContractError('resources must be an object');
  for (const key of ['worker', 'd1', 'vectorize']) assertResource(resources[key], `resources.${key}`);
  assertDeployment(deployment);

  const candidate = {
    kind: CANDIDATE_KIND,
    candidateVersion: CONTRACT_VERSION,
    transactionId,
    accountId,
    manifest: normalizedManifest,
    resources: clone(resources),
    deployment: clone(deployment),
    artifact: {
      sourceDigest: normalizedManifest.artifact.sourceDigest,
      configDigest,
      candidateDigest: null,
    },
  };
  candidate.artifact.candidateDigest = sha256Text(canonicalJson(candidatePayload(candidate)));
  return candidate;
}

export function verifyCandidate(candidate, expected = {}) {
  if (!isRecord(candidate) || candidate.kind !== CANDIDATE_KIND || candidate.candidateVersion !== CONTRACT_VERSION) {
    throw new ContractError('candidate kind or version is invalid');
  }
  validateReleaseManifest(candidate.manifest);
  validateTransactionId(candidate.transactionId);
  if (expected.transactionId && candidate.transactionId !== expected.transactionId) throw new ContractError('candidate transaction ID does not match expected transaction');
  if (typeof candidate.accountId !== 'string' || !/^[0-9a-f]{32}$/i.test(candidate.accountId)) {
    throw new ContractError('candidate account ID is invalid');
  }
  for (const key of ['worker', 'd1', 'vectorize']) assertResource(candidate.resources?.[key], `candidate.resources.${key}`);
  assertDeployment(candidate.deployment);
  assertDigest(candidate.artifact?.sourceDigest, 'candidate.artifact.sourceDigest');
  assertDigest(candidate.artifact?.configDigest, 'candidate.artifact.configDigest');
  assertDigest(candidate.artifact?.candidateDigest, 'candidate.artifact.candidateDigest');
  if (expected.accountId && candidate.accountId !== expected.accountId) throw new ContractError('candidate account ID does not match expected account');
  if (expected.sourceDigest && candidate.artifact.sourceDigest !== expected.sourceDigest) throw new ContractError('candidate source digest does not match expected digest');
  if (expected.configDigest && candidate.artifact.configDigest !== expected.configDigest) throw new ContractError('candidate config digest does not match expected digest');
  if (expected.deployment) {
    assertDeployment(expected.deployment, 'expected.deployment');
    if (candidate.deployment.workerName !== expected.deployment.workerName || candidate.deployment.versionId !== expected.deployment.versionId) {
      throw new ContractError('candidate deployment does not match expected deployment');
    }
  }
  if (expected.resources) {
    for (const key of ['worker', 'd1', 'vectorize']) {
      const expectedResource = expected.resources[key];
      const candidateResource = candidate.resources[key];
      if (expectedResource?.name && candidateResource.name !== expectedResource.name) {
        throw new ContractError(`candidate ${key} name does not match expected resource`);
      }
      if (expectedResource?.providerId && candidateResource.providerId !== expectedResource.providerId) {
        throw new ContractError(`candidate ${key} provider ID does not match expected resource`);
      }
      for (const attribute of ['dimensions', 'metric']) {
        if (expectedResource?.[attribute] !== undefined && candidateResource[attribute] !== expectedResource[attribute]) {
          throw new ContractError(`candidate ${key} ${attribute} does not match expected resource`);
        }
      }
    }
  }
  const computed = sha256Text(canonicalJson(candidatePayload(candidate)));
  if (computed !== candidate.artifact.candidateDigest) throw new ContractError('candidate digest does not verify');
  return { ok: true, candidateDigest: computed };
}
