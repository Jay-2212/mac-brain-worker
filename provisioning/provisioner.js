import { readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { materializeResourceNames, renderBootstrapConfig, renderCandidateConfig } from './config.js';
import { computeArtifactDigest } from './artifact.js';
import { canonicalJson, createCandidate, validateReleaseManifest, validateTransactionId, verifyCandidate } from './contract.js';
import { createLedger, normalizeValidationChecks, recordMutation, updateLedger, verifyLedgerIntegrity } from './ledger.js';
import { withGeneratedBearerSecret } from './secrets.js';
import { isWorkerVersionId } from './wrangler-provider.js';
import { assertCoreReleaseManifest } from './core-release-manifest.js';
import { CORE_MIGRATIONS } from '../src/core/schema.js';

export class ProvisioningError extends Error {
  constructor(code, operation) {
    super(`${operation} failed`);
    this.name = 'ProvisioningError';
    this.code = code;
    this.operation = operation;
  }
}

function clone(value) {
  return structuredClone(value);
}

function safeCode(error) {
  return typeof error?.code === 'string' && /^[a-z0-9_.-]+$/.test(error.code) ? error.code : 'operation_failed';
}

function operationError(error, operation) {
  return error instanceof ProvisioningError ? error : new ProvisioningError(safeCode(error), operation);
}

function now(clock) {
  const value = typeof clock === 'function' ? clock() : new Date();
  return value instanceof Date ? value.toISOString() : String(value);
}

async function save(store, ledger) {
  if (!store || typeof store.save !== 'function') throw new Error('ledgerStore.save is required');
  await store.save(clone(ledger));
}

function findNamed(resources, name) {
  return (resources || []).find((resource) => resource?.name === name) || null;
}

function resourceMatches(current, expected) {
  if (!current || !expected) return false;
  if (current.kind !== expected.kind) return false;
  if (current.name !== expected.name || current.providerId !== expected.providerId) return false;
  if (expected.dimensions !== undefined && current.dimensions !== expected.dimensions) return false;
  if (expected.metric !== undefined && current.metric !== expected.metric) return false;
  return true;
}

function pendingCreateIntent(ledger, kind) {
  const mutations = ledger.mutations.filter((mutation) => mutation.operation === `create-${kind}`);
  const latest = mutations.at(-1);
  return latest?.status === 'started' || latest?.classification === 'ambiguous' || (latest?.status === 'blocked' && latest?.classification === 'ambiguous');
}

function pendingMutation(ledger, operation) {
  return ledger.mutations.some((mutation) => mutation.operation === operation && mutation.status === 'started');
}

function hasSucceededCreation(ledger, kind, resource) {
  return ledger.mutations.some((mutation) => (
    mutation.operation === `create-${kind}`
    && mutation.status === 'succeeded'
    && canonicalJson(mutation.resource) === canonicalJson(resource)
  ));
}

function exactMutationResourceMatches(resource, expected) {
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)) return false;
  try {
    return canonicalJson(resource) === canonicalJson(expected);
  } catch {
    return false;
  }
}

function matchingSuccessfulCreateIndex(ledger, kind, owned) {
  let matchingIndex = -1;
  ledger.mutations.forEach((mutation, index) => {
    if (
      mutation.operation === `create-${kind}`
      && mutation.status === 'succeeded'
      && exactMutationResourceMatches(mutation.resource, owned)
    ) {
      matchingIndex = index;
    }
  });
  return matchingIndex;
}

function createIntentResource(kind, resource) {
  return {
    kind,
    name: resource.name,
    ...(kind === 'vectorize' ? { dimensions: resource.dimensions, metric: resource.metric } : {}),
  };
}

function capabilityAvailable(capabilities, key) {
  return capabilities?.[key]?.available === true;
}

function expectedMigrationSet(manifest) {
  return [manifest.migrations.schemaPath, manifest.migrations.directory];
}

function normalizeMigrationResult(result, manifest) {
  const requested = expectedMigrationSet(manifest);
  if (result?.state !== 'applied' || !Array.isArray(result.applied) || canonicalJson(result.applied) !== canonicalJson(requested)) {
    throw new ProvisioningError('migration_result_invalid', 'migrations');
  }
  return { requested, applied: clone(result.applied), state: 'applied' };
}

function setMutation(ledger, operation, status, resource, clock, extra = {}) {
  const classification = extra.classification || inferredMutationClassification(operation, status);
  return recordMutation(ledger, {
    operation,
    status,
    classification,
    ...(resource ? { resource: clone(resource) } : {}),
    ...extra,
  }, now(clock));
}

function inferredMutationClassification(operation, status) {
  if (/^create-(worker|d1|vectorize)$/.test(operation)) {
    if (status === 'started') return 'create_intent';
    if (status === 'succeeded') return 'create_succeeded';
    if (status === 'blocked') return 'ambiguous';
    if (status === 'failed') return 'create_failed';
  }
  if (/^delete-(worker|d1|vectorize)$/.test(operation)) {
    if (status === 'started') return 'delete_intent';
    if (status === 'succeeded') return 'delete_succeeded';
    if (status === 'blocked') return 'delete_blocked';
    if (status === 'failed') return 'delete_failed';
  }
  return status;
}

function isAmbiguousCreateError(error) {
  if (error?.ambiguous === true || error?.name === 'AbortError' || error?.retryable === true) return true;
  return new Set([
    'provider_timeout',
    'provider_unavailable',
    'provider_response_invalid',
    'provider_identity_invalid',
    'provider_command_failed',
    'provider_network_error',
    'operation_interrupted',
  ]).has(error?.code);
}

function exactInspector(provider, kind) {
  const method = {
    worker: 'inspectWorkerByProviderId',
    d1: 'inspectD1ByProviderId',
    vectorize: 'inspectVectorizeByProviderId',
  }[kind];
  return typeof provider?.[method] === 'function' ? provider[method].bind(provider) : null;
}

function exactDeleter(provider, kind) {
  const method = {
    worker: 'deleteWorkerByProviderId',
    d1: 'deleteD1ByProviderId',
    vectorize: 'deleteVectorizeByProviderId',
  }[kind];
  return typeof provider?.[method] === 'function' ? provider[method].bind(provider) : null;
}

function materializedPlan(manifest, transactionId, ledger) {
  const generated = materializeResourceNames(manifest, transactionId);
  return {
    worker: ledger.created.worker || generated.worker,
    d1: ledger.created.d1 || generated.d1,
    vectorize: ledger.created.vectorize || {
      ...generated.vectorize,
      dimensions: manifest.resources.vectorize.dimensions,
      metric: manifest.resources.vectorize.metric,
    },
  };
}

function isPathWithin(root, target) {
  const relativePath = relative(root, target);
  return relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}

async function verifyArtifactConfigPaths(configPath, parsed, { sourceRoot, entrypoint, migrationsDirectory }) {
  let artifactRoot;
  let actualConfigPath;
  try {
    artifactRoot = await realpath(sourceRoot);
    actualConfigPath = await realpath(configPath);
  } catch {
    throw new ProvisioningError('candidate_config_path_invalid', 'verify-config');
  }
  if (!isPathWithin(artifactRoot, actualConfigPath)) throw new ProvisioningError('candidate_config_path_invalid', 'verify-config');

  const assertArtifactPath = async (expectedRelativePath) => {
    try {
      const expectedPath = await realpath(resolve(artifactRoot, expectedRelativePath));
      if (!isPathWithin(artifactRoot, expectedPath)) throw new Error('outside artifact');
    } catch {
      throw new ProvisioningError('candidate_config_path_invalid', 'verify-config');
    }
  };

  await assertArtifactPath('schema.sql');

  const assertConfiguredPath = async (configuredPath, expectedRelativePath) => {
    if (typeof configuredPath !== 'string') throw new ProvisioningError('candidate_config_path_invalid', 'verify-config');
    let actualPath;
    let expectedPath;
    try {
      actualPath = await realpath(resolve(dirname(actualConfigPath), configuredPath));
      expectedPath = await realpath(resolve(artifactRoot, expectedRelativePath));
    } catch {
      throw new ProvisioningError('candidate_config_path_invalid', 'verify-config');
    }
    if (!isPathWithin(artifactRoot, actualPath) || actualPath !== expectedPath) {
      throw new ProvisioningError('candidate_config_path_invalid', 'verify-config');
    }
  };

  await assertConfiguredPath(parsed.main, entrypoint);
  if (migrationsDirectory !== undefined) {
    await assertConfiguredPath(parsed.d1_databases?.[0]?.migrations_dir, migrationsDirectory);
  }
}

async function verifyRuntimeConfig(configPath, rendered, artifactPaths) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(configPath, 'utf8'));
  } catch {
    throw new ProvisioningError('candidate_config_invalid', 'verify-config');
  }
  try {
    if (canonicalJson(parsed) !== canonicalJson(rendered.config)) throw new ProvisioningError('candidate_config_mismatch', 'verify-config');
    await verifyArtifactConfigPaths(configPath, parsed, artifactPaths);
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    throw new ProvisioningError('candidate_config_invalid', 'verify-config');
  }
}

async function recordFailure(store, ledger, operation, error, clock) {
  const safeError = error instanceof ProvisioningError ? error : new ProvisioningError(safeCode(error), operation);
  const failed = updateLedger(ledger, {
    state: 'failed',
    failure: { operation, code: safeError.code, message: `${operation} failed` },
  }, now(clock));
  await save(store, failed);
  return safeError;
}

async function ensureCapabilities(provider, manifest, operation, configPath) {
  const capabilities = await provider.inspectCapabilities({ model: manifest.workersAI.model, configPath });
  for (const key of ['workers', 'd1', 'vectorize', 'workersAI']) {
    if (!capabilityAvailable(capabilities, key)) throw new ProvisioningError('product_unavailable', operation);
  }
  if (capabilities.workersAI.modelAvailable !== true) throw new ProvisioningError('model_unavailable', operation);
  return capabilities;
}

async function verifyRecordedResource({ provider, kind, resource, configPath }) {
  const inspect = exactInspector(provider, kind);
  if (!inspect) throw new ProvisioningError('provider_identity_read_unsupported', `resume-${kind}`);
  let current;
  try {
    current = await inspect({
      name: resource.name,
      providerId: resource.providerId,
      ...(kind === 'vectorize' ? { dimensions: resource.dimensions, metric: resource.metric } : {}),
      configPath,
    });
  } catch (error) {
    throw operationError(error, `resume-${kind}`);
  }
  if (!current) throw new ProvisioningError('recorded_resource_missing', `resume-${kind}`);
  if (!resourceMatches(current, resource)) throw new ProvisioningError('resource_ownership_mismatch', `resume-${kind}`);
  return current;
}

async function checkCollisions({ inventory, plan, ledger, provider, configPath }) {
  for (const kind of ['worker', 'd1', 'vectorize']) {
    const recorded = ledger.created[kind];
    if (recorded && preExistingResource(ledger, kind, recorded)) {
      throw new ProvisioningError('pre_existing_resource_conflict', `resume-${kind}`);
    }
  }
  for (const kind of ['worker', 'd1', 'vectorize']) {
    const expected = plan[kind];
    const current = kind === 'worker'
      ? inventory.worker?.name === expected.name ? inventory.worker : null
      : findNamed(inventory[kind], expected.name);
    const recorded = ledger.created[kind];
    if (recorded) {
      if (recorded.createdByTransaction !== true || !hasSucceededCreation(ledger, kind, recorded)) {
        throw new ProvisioningError('uncertain_resource_ownership', `resume-${kind}`);
      }
      await verifyRecordedResource({ provider, kind, resource: recorded, configPath });
      continue;
    }
    if (pendingCreateIntent(ledger, kind)) throw new ProvisioningError('uncertain_resource_ownership', `resume-${kind}`);
    if (current) throw new ProvisioningError('resource_name_collision', `inventory-${kind}`);
  }
}

async function createResource({ kind, ledger, plan, inventory, provider, store, clock, operation, create }) {
  const recorded = ledger.created[kind];
  if (recorded) {
    if (preExistingResource(ledger, kind, recorded)) {
      throw new ProvisioningError('pre_existing_resource_conflict', `resume-${kind}`);
    }
    if (recorded.createdByTransaction !== true || !hasSucceededCreation(ledger, kind, recorded)) {
      throw new ProvisioningError('uncertain_resource_ownership', `resume-${kind}`);
    }
    return { ledger, resource: recorded };
  }
  if (pendingCreateIntent(ledger, kind)) throw new ProvisioningError('uncertain_resource_ownership', `resume-${kind}`);
  const existing = kind === 'worker'
    ? inventory.worker?.name === plan[kind].name ? inventory.worker : null
    : findNamed(inventory[kind], plan[kind].name);
  if (existing) throw new ProvisioningError('resource_name_collision', `inventory-${kind}`);

  let next = setMutation(ledger, `create-${kind}`, 'started', createIntentResource(kind, plan[kind]), clock);
  next = updateLedger(next, { state: 'provisioning' }, now(clock));
  await save(store, next);
  let resource;
  try {
    resource = await create();
  } catch (error) {
    const ambiguous = isAmbiguousCreateError(error);
    try {
      next = setMutation(next, `create-${kind}`, ambiguous ? 'blocked' : 'failed', { name: plan[kind].name }, clock, {
        classification: ambiguous ? 'ambiguous' : 'create_failed',
        reason: ambiguous ? 'provider create outcome is unresolved' : 'provider rejected create before ownership was established',
      });
      await save(store, next);
    } catch {
      // The original durable create intent remains the only trustworthy state.
    }
    throw operationError(error, operation);
  }
  if (!resource || resource.name !== plan[kind].name || typeof resource.providerId !== 'string' || resource.providerId.length === 0) {
    try {
      next = setMutation(next, `create-${kind}`, 'blocked', { name: plan[kind].name }, clock, {
        classification: 'ambiguous',
        reason: 'provider create response did not prove exact ownership',
      });
      await save(store, next);
    } catch {
      // Keep the durable started intent when the ambiguous marker cannot be saved.
    }
    throw new ProvisioningError('provider_identity_invalid', operation);
  }
  if (kind === 'vectorize' && (resource.dimensions !== plan.vectorize.dimensions || resource.metric !== plan.vectorize.metric)) {
    try {
      next = setMutation(next, `create-${kind}`, 'blocked', { name: plan[kind].name }, clock, {
        classification: 'ambiguous',
        reason: 'provider create response immutable attributes were not exact',
      });
      await save(store, next);
    } catch {
      // Keep the durable started intent when the ambiguous marker cannot be saved.
    }
    throw new ProvisioningError('provider_identity_invalid', operation);
  }
  const owned = { ...clone(resource), createdByTransaction: true };
  const successRecordedAt = now(clock);
  next = updateLedger(next, {
    created: { ...next.created, [kind]: owned },
    mutations: [...next.mutations, {
      operation: `create-${kind}`,
      status: 'succeeded',
      classification: 'create_succeeded',
      resource: clone(owned),
      recordedAt: successRecordedAt,
    }],
  }, successRecordedAt);
  await save(store, next);
  return { ledger: next, resource: owned };
}

async function provisionInternalBody({ manifest, transactionId, expectedAccountId, provider, ledgerStore, configPath, bootstrapConfigPath, secretSink, validationRunner, clock, existingLedger, setSecretTransfer, sourceRoot }) {
  const validatedManifest = validateReleaseManifest(manifest);
  if (typeof sourceRoot !== 'string' || sourceRoot.length === 0) throw new ProvisioningError('source_root_required', 'source-digest');
  if (existingLedger) {
    try {
      verifyLedgerIntegrity(existingLedger);
    } catch {
      throw new ProvisioningError('ledger_integrity_invalid', 'resume');
    }
    if (canonicalJson(existingLedger.manifest) !== canonicalJson(validatedManifest)) throw new ProvisioningError('manifest_changed', 'resume');
  }
  const normalizedManifest = assertCoreReleaseManifest(validatedManifest);
  let actualDigest;
  try {
    actualDigest = await computeArtifactDigest(sourceRoot, {
      requiredPaths: [normalizedManifest.worker.entrypoint, normalizedManifest.migrations.schemaPath, ...CORE_MIGRATIONS.map((migration) => migration.file)],
      requiredDirectories: [normalizedManifest.migrations.directory],
    });
  } catch {
    throw new ProvisioningError('source_digest_unavailable', 'source-digest');
  }
  if (actualDigest !== normalizedManifest.artifact.sourceDigest) throw new ProvisioningError('source_digest_mismatch', 'source-digest');
  if (!provider || typeof provider.identify !== 'function' || typeof provider.inspectCapabilities !== 'function' || typeof provider.inventory !== 'function') {
    throw new ProvisioningError('provider_interface_invalid', 'provider');
  }
  const identity = await provider.identify();
  if (!identity || typeof identity.accountId !== 'string' || typeof identity.profile !== 'string') throw new ProvisioningError('provider_identity_invalid', 'identify');
  if (expectedAccountId && identity.accountId.toLowerCase() !== expectedAccountId.toLowerCase()) throw new ProvisioningError('account_context_changed', 'identify');
  let ledger = existingLedger;
  if (ledger) {
    if (ledger.account.accountId.toLowerCase() !== identity.accountId.toLowerCase() || ledger.account.profile !== identity.profile) throw new ProvisioningError('account_context_changed', 'resume');
  }
  const accountId = identity.accountId.toLowerCase();
  const effectiveTransactionId = ledger?.transactionId || transactionId;
  if (typeof effectiveTransactionId !== 'string' || effectiveTransactionId.length === 0) throw new ProvisioningError('transaction_id_required', 'transaction');
  const generatedNames = materializeResourceNames(normalizedManifest, effectiveTransactionId);
  const bootstrap = renderBootstrapConfig({
    manifest: normalizedManifest,
    accountId,
    workerName: ledger?.created.worker?.name || generatedNames.worker.name,
  });
  let runtimeBootstrapConfigPath = typeof bootstrapConfigPath === 'string' ? bootstrapConfigPath : undefined;
  const bootstrapWriter = typeof bootstrapConfigPath === 'function' ? bootstrapConfigPath : configPath;
  if (typeof bootstrapWriter === 'function') {
    const prepared = await bootstrapWriter({ text: bootstrap.text, config: bootstrap.config });
    runtimeBootstrapConfigPath = typeof prepared === 'string' ? prepared : prepared?.path;
  }
  if (typeof runtimeBootstrapConfigPath !== 'string' || runtimeBootstrapConfigPath.length === 0) throw new ProvisioningError('config_path_required', 'prepare-bootstrap-config');
  await verifyRuntimeConfig(runtimeBootstrapConfigPath, bootstrap, {
    sourceRoot,
    entrypoint: normalizedManifest.worker.entrypoint,
  });
  await ensureCapabilities(provider, normalizedManifest, 'capabilities', runtimeBootstrapConfigPath);
  const inventory = await provider.inventory({ workerName: ledger?.created.worker?.name || generatedNames.worker.name, configPath: runtimeBootstrapConfigPath });

  if (!ledger) {
    ledger = createLedger({ transactionId: effectiveTransactionId, manifest: normalizedManifest, account: { ...identity, accountId }, inventory, now: now(clock) });
    await save(ledgerStore, ledger);
  } else {
    await checkCollisions({
      inventory,
      plan: materializedPlan(normalizedManifest, effectiveTransactionId, ledger),
      ledger,
      provider,
      configPath: runtimeBootstrapConfigPath,
    });
    ledger = updateLedger(ledger, { state: 'provisioning' }, now(clock));
    await save(ledgerStore, ledger);
  }

  let plan = materializedPlan(normalizedManifest, effectiveTransactionId, ledger);
  await checkCollisions({ inventory, plan, ledger, provider, configPath: runtimeBootstrapConfigPath });
  let secretTransfer = null;

  if (typeof provider.reserveWorker !== 'function' || provider.atomicWorkerReservation !== true) throw new ProvisioningError('worker_reservation_unsupported', 'reserve-worker');
  const workerResult = await createResource({
    kind: 'worker', ledger, plan, inventory, provider, store: ledgerStore, clock,
    operation: 'reserve-worker', create: () => provider.reserveWorker({
      workerName: plan.worker.name,
      transactionId: effectiveTransactionId,
      configPath: runtimeBootstrapConfigPath,
    }),
  });
  ledger = workerResult.ledger;
  plan = materializedPlan(normalizedManifest, effectiveTransactionId, ledger);

  const d1Result = await createResource({
    kind: 'd1', ledger, plan, inventory, provider, store: ledgerStore, clock,
    operation: 'create-d1', create: () => provider.createD1({ name: plan.d1.name, binding: normalizedManifest.worker.bindings.d1, configPath: runtimeBootstrapConfigPath }),
  });
  ledger = d1Result.ledger;
  plan = materializedPlan(normalizedManifest, effectiveTransactionId, ledger);

  const vectorResult = await createResource({
    kind: 'vectorize', ledger, plan, inventory, provider, store: ledgerStore, clock,
    operation: 'create-vectorize', create: () => provider.createVectorize({
      name: plan.vectorize.name,
      dimensions: normalizedManifest.resources.vectorize.dimensions,
      metric: normalizedManifest.resources.vectorize.metric,
      binding: normalizedManifest.worker.bindings.vectorize,
      configPath: runtimeBootstrapConfigPath,
    }),
  });
  ledger = vectorResult.ledger;
  plan = materializedPlan(normalizedManifest, effectiveTransactionId, ledger);

  const rendered = renderCandidateConfig({ manifest: normalizedManifest, accountId, resources: plan });
  const existingCandidate = ledger.candidate || null;
  let runtimeConfigPath = typeof configPath === 'string' ? configPath : undefined;
  if (typeof configPath === 'function') {
    const prepared = await configPath({ text: rendered.text, digest: rendered.digest, candidate: existingCandidate });
    runtimeConfigPath = typeof prepared === 'string' ? prepared : prepared?.path;
    if (typeof runtimeConfigPath !== 'string' || runtimeConfigPath.length === 0) throw new ProvisioningError('config_path_required', 'prepare-config');
  }
  if (typeof runtimeConfigPath !== 'string' || runtimeConfigPath.length === 0) throw new ProvisioningError('config_path_required', 'prepare-config');
  await verifyRuntimeConfig(runtimeConfigPath, rendered, {
    sourceRoot,
    entrypoint: normalizedManifest.worker.entrypoint,
    migrationsDirectory: normalizedManifest.migrations.directory,
  });
  ledger = updateLedger(ledger, { config: { digest: rendered.digest }, state: 'provisioning' }, now(clock));
  await save(ledgerStore, ledger);

  if (ledger.migrations.state === 'in_progress' && provider.migrationRetrySafe !== true) {
    throw new ProvisioningError('uncertain_migration_state', 'resume-migrations');
  }
  if (ledger.secret.state === 'staged' && !ledger.deployment && !pendingMutation(ledger, 'upload-candidate')) {
    ledger = updateLedger(ledger, { secret: { ...ledger.secret, state: 'not_started' } }, now(clock));
    ledger = setMutation(ledger, 'reset-secret-stage', 'succeeded', { reason: 'pre-upload retry' }, clock);
    await save(ledgerStore, ledger);
  }

  if (ledger.secret.state === 'not_started') {
    if (typeof secretSink !== 'function') throw new ProvisioningError('secret_sink_required', 'stage-secret');
    ledger = updateLedger(ledger, { secret: { ...ledger.secret, state: 'transferring' } }, now(clock));
    await save(ledgerStore, ledger);
    let transfer;
    try {
      transfer = await withGeneratedBearerSecret(async ({ name, take }) => secretSink({ name, value: take(), workerName: plan.worker.name, configPath: runtimeConfigPath }), { name: normalizedManifest.worker.credentialSecretName });
    } catch (error) {
      throw operationError(error, 'stage-secret');
    }
    if (!transfer || typeof transfer !== 'object' || Array.isArray(transfer) || typeof transfer.secretFilePath !== 'string' || transfer.secretFilePath.length === 0) {
      throw new ProvisioningError('secret_transfer_invalid', 'stage-secret');
    }
    secretTransfer = transfer;
    setSecretTransfer?.(transfer);
    ledger = updateLedger(ledger, { secret: { name: normalizedManifest.worker.credentialSecretName, state: 'staged' } }, now(clock));
    ledger = setMutation(ledger, 'stage-secret', 'succeeded', { name: normalizedManifest.worker.credentialSecretName }, clock);
    await save(ledgerStore, ledger);
  } else if (ledger.secret.state === 'staged' || ledger.secret.state === 'transferring') {
    throw new ProvisioningError('uncertain_secret_state', 'stage-secret');
  } else if (ledger.secret.state !== 'stored') {
    throw new ProvisioningError('invalid_secret_state', 'stage-secret');
  }

  if (ledger.migrations.state !== 'applied') {
    if (ledger.migrations.state === 'in_progress') {
      ledger = updateLedger(ledger, { migrations: { ...ledger.migrations, state: 'not_started' } }, now(clock));
      ledger = setMutation(ledger, 'resume-migrations', 'succeeded', { reason: 'provider migration command is retry-safe' }, clock);
      await save(ledgerStore, ledger);
    }
    ledger = updateLedger(ledger, { migrations: { ...ledger.migrations, state: 'in_progress' } }, now(clock));
    await save(ledgerStore, ledger);
    let migrationResult;
    try {
      migrationResult = await provider.applyMigrations({
        databaseName: plan.d1.name,
        schemaPath: normalizedManifest.migrations.schemaPath,
        migrationsDir: normalizedManifest.migrations.directory,
        configPath: runtimeConfigPath,
      });
    } catch (error) {
      throw operationError(error, 'migrations');
    }
    const migrations = normalizeMigrationResult(migrationResult, normalizedManifest);
    ledger = updateLedger(ledger, { migrations }, now(clock));
    ledger = setMutation(ledger, 'migrations', 'succeeded', { databaseName: plan.d1.name }, clock);
    await save(ledgerStore, ledger);
  }

  if (!ledger.deployment || ledger.deployment.state !== 'deployed') {
    if (!ledger.deployment) {
      if (pendingMutation(ledger, 'upload-candidate')) throw new ProvisioningError('uncertain_deployment_state', 'upload-candidate');
      ledger = setMutation(ledger, 'upload-candidate', 'started', { workerName: plan.worker.name }, clock);
      await save(ledgerStore, ledger);
      let uploaded;
      try {
        uploaded = await provider.uploadCandidate({
          workerName: plan.worker.name,
          configPath: runtimeConfigPath,
          secretFilePath: secretTransfer?.secretFilePath,
          message: `Meridian candidate config ${rendered.digest}`,
        });
      } catch (error) {
        throw operationError(error, 'upload');
      }
      if (!uploaded || uploaded.workerName !== plan.worker.name || !isWorkerVersionId(uploaded.versionId)) throw new ProvisioningError('provider_identity_invalid', 'upload-candidate');
      ledger = updateLedger(ledger, {
        created: ledger.created,
        secret: { name: normalizedManifest.worker.credentialSecretName, state: 'stored' },
        deployment: { workerName: plan.worker.name, versionId: uploaded.versionId, state: 'uploaded' },
      }, now(clock));
      ledger = setMutation(ledger, 'upload-candidate', 'succeeded', { workerName: plan.worker.name, versionId: uploaded.versionId }, clock);
      await save(ledgerStore, ledger);
    }
    if (!isWorkerVersionId(ledger.deployment?.versionId)) throw new ProvisioningError('provider_identity_invalid', 'deployment');
    if (ledger.deployment.state === 'uploaded') {
      ledger = setMutation(ledger, 'deploy-candidate', 'started', { workerName: plan.worker.name, versionId: ledger.deployment.versionId }, clock);
      await save(ledgerStore, ledger);
      try {
        await provider.deployCandidate({ workerName: plan.worker.name, versionId: ledger.deployment.versionId, configPath: runtimeConfigPath, message: `Meridian candidate config ${rendered.digest}` });
      } catch (error) {
        throw operationError(error, 'deploy');
      }
      ledger = updateLedger(ledger, { deployment: { ...ledger.deployment, state: 'deployed' } }, now(clock));
      ledger = setMutation(ledger, 'deploy-candidate', 'succeeded', { workerName: plan.worker.name, versionId: ledger.deployment.versionId }, clock);
      await save(ledgerStore, ledger);
    }
  }

  let observed;
  try {
    observed = await provider.inspectCandidate({ workerName: plan.worker.name, versionId: ledger.deployment.versionId, configPath: runtimeConfigPath });
  } catch (error) {
    throw operationError(error, 'inspect-candidate');
  }
  if (observed?.versionId !== ledger.deployment.versionId || observed?.workerName !== plan.worker.name) throw new ProvisioningError('candidate_identity_mismatch', 'inspect-candidate');
  const deployment = { workerName: plan.worker.name, versionId: ledger.deployment.versionId };
  const candidate = existingCandidate || createCandidate({
    manifest: normalizedManifest,
    transactionId: effectiveTransactionId,
    accountId,
    resources: plan,
    configDigest: rendered.digest,
    deployment,
  });
  verifyCandidate(candidate, {
    accountId,
    transactionId: effectiveTransactionId,
    sourceDigest: normalizedManifest.artifact.sourceDigest,
    configDigest: rendered.digest,
    resources: plan,
    deployment,
  });
  ledger = updateLedger(ledger, { candidate, config: { digest: rendered.digest } }, now(clock));
  await save(ledgerStore, ledger);
  if (typeof validationRunner === 'function') {
    ledger = updateLedger(ledger, { validation: { state: 'running', checks: [] } }, now(clock));
    await save(ledgerStore, ledger);
    const validation = await validationRunner({ candidate, deployment: ledger.deployment, observed });
    let checks;
    try {
      checks = normalizeValidationChecks(validation?.checks ?? []);
    } catch {
      throw new ProvisioningError('validation_result_invalid', 'validation');
    }
    const validationComplete = validation?.complete === true && checks.length > 0 && checks.every(({ status }) => status === 'passed');
    const validationState = validationComplete ? 'passed' : 'pending_acceptance';
    ledger = updateLedger(ledger, { validation: { state: validationState, checks } }, now(clock));
    ledger = updateLedger(ledger, { state: validationState === 'passed' ? 'validated' : 'candidate_deployed' }, now(clock));
    await save(ledgerStore, ledger);
  } else {
    ledger = updateLedger(ledger, { validation: { state: 'pending_acceptance', checks: [] }, state: 'candidate_deployed' }, now(clock));
    await save(ledgerStore, ledger);
  }
  return { ledger, candidate, renderedConfig: rendered };
}

async function provisionInternal(options) {
  let secretTransfer = null;
  try {
    return await provisionInternalBody({
      ...options,
      setSecretTransfer(transfer) {
        secretTransfer = transfer;
      },
    });
  } finally {
    if (typeof secretTransfer?.cleanup === 'function') {
      try {
        await secretTransfer.cleanup();
      } catch {
        throw new ProvisioningError('secret_cleanup_failed', 'cleanup-secret');
      }
    }
  }
}

export async function provision(options) {
  const transactionId = options?.transactionId;
  if (!options?.ledger) validateTransactionId(transactionId);
  const existingLedger = options?.ledger || (options?.ledgerStore && typeof options.ledgerStore.load === 'function' && transactionId ? await options.ledgerStore.load(transactionId) : null);
  if (existingLedger && transactionId && existingLedger.transactionId !== transactionId) {
    throw new ProvisioningError('transaction_id_mismatch', 'resume');
  }
  let trackedLedger = existingLedger;
  const trackedStore = options?.ledgerStore ? {
    async save(next) {
      const result = await options.ledgerStore.save(next);
      trackedLedger = clone(next);
      return result;
    },
  } : options?.ledgerStore;
  try {
    return await provisionInternal({ ...options, ledgerStore: trackedStore, existingLedger });
  } catch (error) {
    if (trackedLedger && options?.ledgerStore) {
      try {
        verifyLedgerIntegrity(trackedLedger);
      } catch {
        throw new ProvisioningError('ledger_integrity_invalid', 'resume');
      }
      const operation = error instanceof ProvisioningError ? error.operation : 'provision';
      const safeError = await recordFailure(options.ledgerStore, trackedLedger, operation, error, options.clock);
      throw safeError;
    }
    throw error instanceof ProvisioningError ? error : new ProvisioningError(safeCode(error), 'provision');
  }
}

function rollbackAction(ledger, action, clock) {
  return updateLedger(ledger, {
    rollback: { ...ledger.rollback, actions: [...ledger.rollback.actions, action] },
  }, now(clock));
}

function preExistingResource(ledger, kind, owned) {
  const resources = kind === 'worker'
    ? [ledger.preExisting?.worker]
    : ledger.preExisting?.[kind] || [];
  return resources.find((resource) => resource && (
    resource.name === owned.name || (resource.providerId && resource.providerId === owned.providerId)
  )) || null;
}

function validTransactionOwnedResource(ledger, kind, resource) {
  return Boolean(
    resource
    && resource.kind === kind
    && resource.createdByTransaction === true
    && hasSucceededCreation(ledger, kind, resource)
  );
}

function matchingDeleteClassification(state) {
  return state === 'deleted' ? 'delete_succeeded' : state === 'already_absent' ? 'delete_absent' : null;
}

function hasMatchingSuccessfulDelete(ledger, kind, owned, action) {
  const classification = matchingDeleteClassification(action?.state);
  if (!classification) return false;
  const createIndex = matchingSuccessfulCreateIndex(ledger, kind, owned);
  if (createIndex < 0) return false;
  const matchingDeletes = ledger.mutations
    .map((mutation, mutationIndex) => ({ mutation, mutationIndex }))
    .filter(({ mutation, mutationIndex }) => {
    if (
      mutation.operation !== `delete-${kind}`
      || mutationIndex <= createIndex
      || !mutation.resource
      || typeof mutation.resource !== 'object'
      || Array.isArray(mutation.resource)
    ) return false;
    return exactMutationResourceMatches(mutation.resource, owned);
  });
  const latest = matchingDeletes.at(-1);
  if (!latest || latest.mutation.status !== 'succeeded' || latest.mutation.classification !== classification) return false;
  if (classification === 'delete_absent') return true;
  return matchingDeletes.some(({ mutation, mutationIndex }) => (
    mutationIndex > createIndex
    && mutationIndex < latest.mutationIndex
    && mutation.status === 'started'
    && mutation.classification === 'delete_intent'
  ));
}

function hasUnresolvedCreateWithoutOwnership(ledger) {
  return ['vectorize', 'd1', 'worker'].some((kind) => (
    pendingCreateIntent(ledger, kind)
  ));
}

function rollbackActionMatchesCompletion(ledger, kind, action) {
  const owned = ledger.created[kind];
  if (!validTransactionOwnedResource(ledger, kind, owned)) return false;
  if (preExistingResource(ledger, kind, owned)) return false;
  if (action?.resource !== kind || action.name !== owned.name || action.providerId !== owned.providerId) return false;
  if (kind === 'vectorize' && (action.dimensions !== owned.dimensions || action.metric !== owned.metric)) return false;
  return hasMatchingSuccessfulDelete(ledger, kind, owned, action);
}

function rollbackCompleted(ledger, kind) {
  return ledger.rollback.actions.some((action) => (
    ['deleted', 'already_absent'].includes(action.state)
    && rollbackActionMatchesCompletion(ledger, kind, action)
  ));
}

function unboundRollbackCompletion(ledger) {
  return ledger.rollback.actions.find((action) => (
    ['deleted', 'already_absent'].includes(action.state)
    && !rollbackActionMatchesCompletion(ledger, action.resource, action)
  )) || null;
}

function canReturnRollbackTerminal(ledger) {
  if (hasUnresolvedCreateWithoutOwnership(ledger)) return false;
  if (unboundRollbackCompletion(ledger)) return false;
  if (ledger.rollback.state === 'blocked') return true;
  if (ledger.rollback.state !== 'rolled_back') return false;
  return ['vectorize', 'd1', 'worker'].every((kind) => !ledger.created[kind] || rollbackCompleted(ledger, kind));
}

function cleanupErrorIsInterrupted(error) {
  return error?.name === 'AbortError' || ['provider_timeout', 'operation_interrupted'].includes(error?.code);
}

function rollbackActionFor(kind, owned, state, reason) {
  return {
    resource: kind,
    name: owned?.name,
    providerId: owned?.providerId,
    ...(kind === 'vectorize' && owned?.dimensions !== undefined ? { dimensions: owned.dimensions, metric: owned.metric } : {}),
    state,
    ...(reason ? { reason } : {}),
  };
}

async function saveRollbackFailure({ ledger, kind, owned, state, rollbackState, reason, ledgerStore, clock }) {
  let next = rollbackAction(ledger, rollbackActionFor(kind, owned, state, reason), clock);
  next = updateLedger(next, { rollback: { ...next.rollback, state: rollbackState } }, now(clock));
  await save(ledgerStore, next);
  return next;
}

export async function rollback({ ledger, provider, ledgerStore, configPath, clock = () => new Date().toISOString() }) {
  if (!ledger || !provider || !ledgerStore) throw new Error('ledger, provider, and ledgerStore are required');
  try {
    verifyLedgerIntegrity(ledger);
  } catch {
    throw new ProvisioningError('ledger_integrity_invalid', 'rollback');
  }
  if (typeof provider.identify !== 'function') throw new ProvisioningError('provider_interface_invalid', 'rollback');
  const identity = await provider.identify();
  if (identity?.accountId?.toLowerCase() !== ledger.account.accountId?.toLowerCase() || identity?.profile !== ledger.account.profile) {
    throw new ProvisioningError('account_context_changed', 'rollback');
  }
  if (canReturnRollbackTerminal(ledger)) return ledger;
  let next = updateLedger(ledger, { rollback: { ...ledger.rollback, state: 'running' } }, now(clock));
  await save(ledgerStore, next);
  if (!next.created.worker && pendingCreateIntent(next, 'worker')) {
    next = rollbackAction(next, { resource: 'worker', state: 'ownership_unproven', reason: 'create result was not durably recorded' }, clock);
    next = updateLedger(next, { rollback: { ...next.rollback, state: 'blocked' } }, now(clock));
    await save(ledgerStore, next);
    return next;
  }

  for (const kind of ['vectorize', 'd1', 'worker']) {
    if (pendingCreateIntent(next, kind)) {
      next = rollbackAction(next, { resource: kind, state: 'ownership_unproven', reason: 'create result was not durably recorded' }, clock);
      next = updateLedger(next, { rollback: { ...next.rollback, state: 'blocked' } }, now(clock));
      await save(ledgerStore, next);
      return next;
    }
    if (rollbackCompleted(next, kind)) continue;
    const owned = next.created[kind];
    if (!owned) {
      if (pendingCreateIntent(next, kind)) {
        next = rollbackAction(next, { resource: kind, state: 'ownership_unproven', reason: 'create result was not durably recorded' }, clock);
        next = updateLedger(next, { rollback: { ...next.rollback, state: 'blocked' } }, now(clock));
        await save(ledgerStore, next);
        return next;
      }
      continue;
    }
    if (owned.createdByTransaction !== true) {
      return saveRollbackFailure({ ledger: next, kind, owned, state: 'pre_existing_resource', rollbackState: 'blocked', ledgerStore, clock });
    }
    if (preExistingResource(next, kind, owned)) {
      return saveRollbackFailure({ ledger: next, kind, owned, state: 'pre_existing_resource', rollbackState: 'blocked', ledgerStore, clock });
    }
    if (!hasSucceededCreation(next, kind, owned)) {
      return saveRollbackFailure({ ledger: next, kind, owned, state: 'ownership_unproven', rollbackState: 'blocked', ledgerStore, clock });
    }

    const inspect = exactInspector(provider, kind);
    const deleteByProviderId = exactDeleter(provider, kind);
    if (!inspect) {
      return saveRollbackFailure({
        ledger: next,
        kind,
        owned,
        state: 'inspect_unsupported',
        rollbackState: 'blocked',
        reason: 'provider does not expose an exact provider-ID read operation',
        ledgerStore,
        clock,
      });
    }
    let current;
    try {
      current = await inspect({
        name: owned.name,
        providerId: owned.providerId,
        ...(kind === 'vectorize' ? { dimensions: owned.dimensions, metric: owned.metric } : {}),
        configPath,
      });
    } catch (error) {
      if (error?.code === 'provider_not_found') current = null;
      else {
        return saveRollbackFailure({ ledger: next, kind, owned, state: 'inspect_failed', rollbackState: 'failed', ledgerStore, clock });
      }
    }

    if (current && !resourceMatches(current, owned)) {
      return saveRollbackFailure({ ledger: next, kind, owned, state: 'ownership_mismatch', rollbackState: 'blocked', ledgerStore, clock });
    }

    if (!current) {
      next = setMutation(next, `delete-${kind}`, 'succeeded', owned, clock, {
        classification: 'delete_absent',
        reason: 'exact provider identity is already absent',
      });
      next = rollbackAction(next, rollbackActionFor(kind, owned, 'already_absent'), clock);
      await save(ledgerStore, next);
      continue;
    }

    if (!deleteByProviderId) {
      return saveRollbackFailure({
        ledger: next,
        kind,
        owned,
        state: 'delete_unsupported',
        rollbackState: 'blocked',
        reason: 'provider does not expose an atomic provider-ID delete operation',
        ledgerStore,
        clock,
      });
    }

    next = setMutation(next, `delete-${kind}`, 'started', owned, clock, { classification: 'delete_intent' });
    await save(ledgerStore, next);
    let deleteError = null;
    try {
      await deleteByProviderId({
        name: owned.name,
        providerId: owned.providerId,
        ...(kind === 'vectorize' ? { dimensions: owned.dimensions, metric: owned.metric } : {}),
        configPath,
      });
    } catch (error) {
      deleteError = error;
    }

    let after;
    try {
      after = await inspect({
        name: owned.name,
        providerId: owned.providerId,
        ...(kind === 'vectorize' ? { dimensions: owned.dimensions, metric: owned.metric } : {}),
        configPath,
      });
    } catch (error) {
      if (error?.code === 'provider_not_found') after = null;
      else {
        const state = deleteError && cleanupErrorIsInterrupted(deleteError) ? 'delete_interrupted' : 'delete_unverified';
        next = setMutation(next, `delete-${kind}`, 'failed', owned, clock, { classification: state, reason: 'post-delete exact read was not available' });
        return saveRollbackFailure({ ledger: next, kind, owned, state, rollbackState: 'failed', ledgerStore, clock });
      }
    }

    if (deleteError) {
      const state = cleanupErrorIsInterrupted(deleteError) ? 'delete_interrupted' : 'delete_failed';
      next = setMutation(next, `delete-${kind}`, 'failed', owned, clock, {
        classification: state,
        reason: 'provider cleanup outcome was not acknowledged',
      });
      return saveRollbackFailure({ ledger: next, kind, owned, state, rollbackState: 'failed', ledgerStore, clock });
    }

    if (after) {
      next = setMutation(next, `delete-${kind}`, 'blocked', owned, clock, {
        classification: 'delete_unverified',
        reason: resourceMatches(after, owned) ? 'exact provider identity remains present' : 'provider identity changed during cleanup',
      });
      return saveRollbackFailure({ ledger: next, kind, owned, state: 'delete_unverified', rollbackState: 'blocked', ledgerStore, clock });
    }

    next = setMutation(next, `delete-${kind}`, 'succeeded', owned, clock, { classification: 'delete_succeeded' });
    next = rollbackAction(next, rollbackActionFor(kind, owned, 'deleted'), clock);
    await save(ledgerStore, next);
  }

  const unboundCompletion = unboundRollbackCompletion(next);
  if (unboundCompletion) {
    next = rollbackAction(next, {
      resource: unboundCompletion.resource,
      state: 'completion_unproven',
      reason: 'rollback completion lacked exact ownership and delete provenance',
    }, clock);
    next = updateLedger(next, { rollback: { ...next.rollback, state: 'blocked' } }, now(clock));
    await save(ledgerStore, next);
    return next;
  }

  next = updateLedger(next, { state: 'rolled_back', rollback: { ...next.rollback, state: 'rolled_back' } }, now(clock));
  await save(ledgerStore, next);
  return next;
}
