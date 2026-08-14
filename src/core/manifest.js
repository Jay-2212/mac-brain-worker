import {
  API_VERSION,
  CORE_PROFILE,
  EMBEDDING_MODEL,
  RELEASE_VERSION,
  SCHEMA_VERSION,
  VECTOR_DIMENSION,
  VECTOR_METRIC,
} from './contract.js';

export const CORE_MANIFEST = Object.freeze({
  api_version: API_VERSION,
  release_version: RELEASE_VERSION,
  schema_version: SCHEMA_VERSION,
  profile: CORE_PROFILE,
  modules: ['contract', 'errors', 'auth', 'identity', 'manifest'],
  embedding: {
    model: EMBEDDING_MODEL,
    dimension: VECTOR_DIMENSION,
    metric: VECTOR_METRIC,
  },
  protocol: {
    mac_orchestrator: {
      min: '1.0.0',
      max: '1.x',
    },
  },
  migration: {
    minimum_schema_version: SCHEMA_VERSION,
    legacy_absolute_paths: 'rebuild_required',
  },
});

export function getVersionResponse() {
  return CORE_MANIFEST;
}
