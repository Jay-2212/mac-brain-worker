const CORE_DEPLOYMENT_VALUE = Object.freeze({
  entrypoint: 'src/core/worker.js',
  schema_path: 'schema.sql',
  migrations_directory: 'migrations',
  secret_name: 'MERIDIAN_CORE_TOKEN',
  compatibility_date: '2026-08-14',
  bindings: Object.freeze({ d1: 'DB', vectorize: 'VECTOR_INDEX', ai: 'AI' }),
  worker_name_prefix: 'meridian-core',
  resource_name_prefixes: Object.freeze({ d1: 'meridian-core-db', vectorize: 'meridian-core-index' }),
});

export const CORE_DEPLOYMENT = Object.freeze(CORE_DEPLOYMENT_VALUE);
