import { CORE_DEPLOYMENT } from '../src/core/deployment.js';
import { CORE_MANIFEST } from '../src/core/manifest.js';
import { SCHEMA_VERSION } from '../src/core/contract.js';
import { CORE_MIGRATIONS } from '../src/core/schema.js';
import { validateReleaseManifest } from './contract.js';

const CORE_MIGRATION_COMPATIBILITY = Object.freeze({ min: SCHEMA_VERSION, max: SCHEMA_VERSION });

export const CORE_RELEASE_REQUIRED_PATHS = Object.freeze([
  CORE_DEPLOYMENT.entrypoint,
  CORE_DEPLOYMENT.schema_path,
  ...CORE_MIGRATIONS.map((migration) => migration.file),
]);

export function assertCoreReleaseManifest(manifest) {
  const normalized = validateReleaseManifest(manifest);
  const expected = createCoreReleaseManifest({ sourceDigest: normalized.artifact.sourceDigest, configDigest: normalized.artifact.configDigest });
  for (const [field, actual, wanted] of [
    ['releaseVersion', normalized.releaseVersion, expected.releaseVersion],
    ['apiVersion', normalized.apiVersion, expected.apiVersion],
    ['schemaVersion', normalized.schemaVersion, expected.schemaVersion],
    ['profile.modules', normalized.profile.modules.join(','), expected.profile.modules.join(',')],
    ['workersAI.model', normalized.workersAI.model, expected.workersAI.model],
    ['workersAI.vectorDimensions', normalized.workersAI.vectorDimensions, expected.workersAI.vectorDimensions],
    ['resources.vectorize.dimensions', normalized.resources.vectorize.dimensions, expected.resources.vectorize.dimensions],
    ['resources.vectorize.metric', normalized.resources.vectorize.metric, expected.resources.vectorize.metric],
    ['worker.entrypoint', normalized.worker.entrypoint, expected.worker.entrypoint],
    ['worker.compatibilityDate', normalized.worker.compatibilityDate, expected.worker.compatibilityDate],
    ['worker.credentialSecretName', normalized.worker.credentialSecretName, expected.worker.credentialSecretName],
    ['migrations.schemaPath', normalized.migrations.schemaPath, expected.migrations.schemaPath],
    ['migrations.directory', normalized.migrations.directory, expected.migrations.directory],
  ]) {
    if (actual !== wanted) throw new Error(`Core manifest ${field} does not match the checked-in Core contract`);
  }
  if (JSON.stringify(normalized.worker.bindings) !== JSON.stringify(expected.worker.bindings)) throw new Error('Core manifest bindings do not match the checked-in Core contract');
  return normalized;
}

export function createCoreReleaseManifest({ sourceDigest, configDigest } = {}) {
  const artifact = { sourceDigest };
  if (configDigest !== undefined) artifact.configDigest = configDigest;
  return validateReleaseManifest({
    kind: 'meridian-release-manifest',
    manifestVersion: 1,
    releaseVersion: CORE_MANIFEST.release_version,
    apiVersion: CORE_MANIFEST.api_version,
    schemaVersion: CORE_MANIFEST.schema_version,
    profile: { name: CORE_MANIFEST.profile, modules: ['core', 'semantic-search'] },
    workersAI: {
      model: CORE_MANIFEST.embedding.model,
      vectorDimensions: CORE_MANIFEST.embedding.dimension,
    },
    compatibility: {
      macOrchestrator: { ...CORE_MANIFEST.protocol.mac_orchestrator },
      migrations: { ...CORE_MIGRATION_COMPATIBILITY },
    },
    worker: {
      namePrefix: CORE_DEPLOYMENT.worker_name_prefix,
      entrypoint: CORE_DEPLOYMENT.entrypoint,
      compatibilityDate: CORE_DEPLOYMENT.compatibility_date,
      bindings: { ...CORE_DEPLOYMENT.bindings },
      credentialSecretName: CORE_DEPLOYMENT.secret_name,
    },
    resources: {
      d1: { namePrefix: CORE_DEPLOYMENT.resource_name_prefixes.d1 },
      vectorize: {
        namePrefix: CORE_DEPLOYMENT.resource_name_prefixes.vectorize,
        dimensions: CORE_MANIFEST.embedding.dimension,
        metric: CORE_MANIFEST.embedding.metric,
      },
    },
    migrations: {
      schemaPath: CORE_DEPLOYMENT.schema_path,
      directory: CORE_DEPLOYMENT.migrations_directory,
    },
    artifact,
  });
}
