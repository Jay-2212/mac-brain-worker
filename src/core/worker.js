import { requireCoreAuth } from './auth.js';
import { API_VERSION, CORE_PROFILE, RELEASE_VERSION } from './contract.js';
import {
  classifyProviderError,
  CoreError,
  errorResponse,
  safeLogProviderFailure,
} from './errors.js';
import { CORE_MANIFEST } from './manifest.js';
import { createCoreStore } from './storage.js';
import {
  deleteSourceData,
  embedText,
  ingestChunks,
  purgeCoreData,
  retryCleanup,
  searchActive,
} from './services.js';

const MAX_BODY_BYTES = 2_000_000;
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

export const ROUTES = Object.freeze({
  health: '/health',
  version: '/version',
  diagnostics: '/diagnostics',
  reconcile: '/api/v1/sources/reconcile',
  ingest: '/api/v1/ingest',
  search: '/api/v1/search',
  deleteSource: '/api/v1/sources/delete',
  purge: '/api/v1/purge',
  cleanup: '/api/v1/cleanup',
});

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: JSON_HEADERS });
}

function fail(code, message, status = 400) {
  throw new CoreError(code, message, status);
}

async function callD1(operation, callback) {
  try {
    return await callback();
  } catch (error) {
    if (error instanceof CoreError) throw error;
    safeLogProviderFailure('D1', operation, error);
    throw classifyProviderError('D1', operation, error);
  }
}

async function parseBody(request) {
  const contentLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) fail('VALIDATION_ERROR', 'Request body is too large.');
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) fail('VALIDATION_ERROR', 'Request body is too large.');
  if (text.length === 0) return {};
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    fail('VALIDATION_ERROR', 'Invalid JSON body.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('VALIDATION_ERROR', 'Invalid JSON body.');
  return value;
}

function storeFor(env) {
  try {
    return createCoreStore(env);
  } catch (error) {
    safeLogProviderFailure('D1', 'query', error);
    throw classifyProviderError('D1', 'query', error);
  }
}

function routeAction(pathname, body) {
  const suffix = pathname.slice(ROUTES.reconcile.length).replace(/^\/+|\/+$/g, '');
  if (suffix) return suffix;
  const action = body.action ?? body.operation;
  return typeof action === 'string' ? action.toLowerCase() : '';
}

async function diagnostics(env) {
  const components = {
    d1: { ok: false },
    migrations: { ok: false },
    cleanup: { ok: false, pending: 0 },
    vectorize: { ok: false },
    ai: { ok: false },
  };
  let store;
  try {
    store = createCoreStore(env);
  } catch (error) {
    safeLogProviderFailure('D1', 'query', error);
    components.d1 = { ok: false, code: 'PROVIDER_ERROR' };
    components.migrations = { ok: false, code: 'PROVIDER_ERROR' };
    components.cleanup = { ok: false, pending: 0, code: 'PROVIDER_ERROR' };
  }
  try {
    if (store) {
      const migrationState = await store.readMigrationState();
      const rawLegacyState = migrationState.runtime?.legacy_upgrade;
      let legacyState = 'unknown';
      if (typeof rawLegacyState === 'string') {
        try {
          const parsed = JSON.parse(rawLegacyState);
          if (['ready', 'rebuild_required', 'not_applicable'].includes(parsed?.state)) legacyState = parsed.state;
        } catch {
          legacyState = 'unknown';
        }
      }
      components.d1 = { ok: true };
      components.migrations = { ok: true, schemaVersion: migrationState.schemaVersion, state: legacyState };
    }
  } catch (error) {
    if (error instanceof CoreError && error.code === 'SCHEMA_INCOMPATIBLE') {
      components.d1 = { ok: true };
      components.migrations = { ok: false, code: 'SCHEMA_INCOMPATIBLE' };
    } else {
      safeLogProviderFailure('D1', 'query', error);
      components.d1 = { ok: false, code: 'PROVIDER_ERROR' };
      components.migrations = { ok: false, code: 'PROVIDER_ERROR' };
    }
  }
  try {
    if (!store) throw new Error('D1 unavailable.');
    const cleanup = await store.getCleanupCounts();
    components.cleanup = { ok: true, pending: cleanup.pending };
  } catch (error) {
    if (components.d1.ok) safeLogProviderFailure('D1', 'query', error);
    components.d1 = { ok: false, code: 'PROVIDER_ERROR' };
    components.cleanup = { ok: false, pending: 0, code: 'PROVIDER_ERROR' };
  }
  try {
    if (!env?.VECTOR_INDEX || typeof env.VECTOR_INDEX.describe !== 'function') throw new Error('Vectorize unavailable.');
    await env.VECTOR_INDEX.describe();
    components.vectorize = { ok: true };
  } catch {
    safeLogProviderFailure('Vectorize', 'describe', new Error('Vectorize probe failed.'));
    components.vectorize = { ok: false, code: 'PROVIDER_ERROR' };
  }
  try {
    if (!env?.AI || typeof env.AI.run !== 'function') throw new Error('Workers AI unavailable.');
    await embedText(env.AI, 'diagnostic probe');
    components.ai = { ok: true };
  } catch {
    components.ai = { ok: false, code: 'PROVIDER_ERROR' };
  }
  return {
    profile: CORE_PROFILE,
    apiVersion: API_VERSION,
    releaseVersion: RELEASE_VERSION,
    components,
  };
}

async function protectedRequest(request, env, pathname, url) {
  requireCoreAuth(request, env);
  if (pathname === ROUTES.diagnostics && request.method === 'GET') return json(await diagnostics(env));
  if (pathname === ROUTES.diagnostics) fail('METHOD_NOT_ALLOWED', 'Method not allowed.', 405);

  const isKnownRoute = pathname === ROUTES.diagnostics
    || pathname === ROUTES.ingest
    || pathname === ROUTES.search
    || pathname === ROUTES.deleteSource
    || pathname === ROUTES.purge
    || pathname === ROUTES.cleanup
    || pathname === ROUTES.reconcile
    || pathname.startsWith(`${ROUTES.reconcile}/`);
  if (!isKnownRoute) fail('NOT_FOUND', 'Not found.', 404);

  if (request.method !== 'POST') fail('METHOD_NOT_ALLOWED', 'Method not allowed.', 405);
  const body = await parseBody(request);
  const store = storeFor(env);

  if (pathname === ROUTES.reconcile || pathname.startsWith(`${ROUTES.reconcile}/`)) {
    const action = routeAction(pathname, body);
    if (action === 'begin') return json(await callD1('upsert', () => store.beginVersion(body)));
    if (action === 'commit') return json(await callD1('upsert', () => store.commitVersion(body)));
    if (action === 'cancel') return json(await callD1('upsert', () => store.cancelVersion(body)));
    fail('VALIDATION_ERROR', 'Invalid reconciliation action.');
  }
  if (pathname === ROUTES.ingest) return json(await ingestChunks(store, env.AI, env.VECTOR_INDEX, body));
  if (pathname === ROUTES.search) return json(await searchActive(store, env.AI, env.VECTOR_INDEX, body));
  if (pathname === ROUTES.deleteSource) return json(await deleteSourceData(store, env.VECTOR_INDEX, body.sourceId ?? body.source_id));
  if (pathname === ROUTES.purge) {
    if (body.confirmation !== 'PURGE_CORE_DATA' && body.confirm !== 'PURGE_CORE_DATA') {
      fail('PURGE_CONFIRMATION_REQUIRED', 'Explicit purge confirmation is required.');
    }
    return json(await purgeCoreData(store, env.VECTOR_INDEX));
  }
  if (pathname === ROUTES.cleanup) {
    const rawLimit = body.limit ?? url.searchParams.get('limit') ?? 100;
    const limit = typeof rawLimit === 'string' && /^\d+$/.test(rawLimit) ? Number(rawLimit) : rawLimit;
    return json(await retryCleanup(store, env.VECTOR_INDEX, limit));
  }
  fail('NOT_FOUND', 'Not found.', 404);
}

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/$/, '') || '/';
  try {
    if (pathname === ROUTES.health) {
      if (request.method !== 'GET') fail('METHOD_NOT_ALLOWED', 'Method not allowed.', 405);
      return json({ status: 'ok', service: 'meridian-core' });
    }
    if (pathname === ROUTES.version) {
      if (request.method !== 'GET') fail('METHOD_NOT_ALLOWED', 'Method not allowed.', 405);
      return json(CORE_MANIFEST);
    }
    return await protectedRequest(request, env, pathname, url);
  } catch (error) {
    return errorResponse(error);
  }
}

const worker = { fetch: handleRequest };
export default worker;
