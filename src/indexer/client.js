import {
  CORE_ENDPOINTS,
  createBeginRequest,
  createCancelRequest,
  createCleanupRequest,
  createCommitRequest,
  createDeleteSourceRequest,
  createDeleteAllRequest,
  createIngestRequest,
  createSearchRequest,
} from './protocol.js';

export class IndexerRemoteError extends Error {
  constructor(code = 'remote_failed') {
    super('Meridian Core request failed.');
    this.name = 'IndexerRemoteError';
    this.code = code;
    this.retryable = true;
  }
}

function baseUrl(value, allowInsecureLocalhost) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new IndexerRemoteError('remote_url_invalid');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if ((parsed.protocol !== 'https:' && !(allowInsecureLocalhost === true && loopback && parsed.protocol === 'http:')) || parsed.username || parsed.password) throw new IndexerRemoteError('remote_url_invalid');
  return parsed;
}

export function createCoreClient({ baseUrl: rawBaseUrl, token, fetchImpl = globalThis.fetch, allowInsecureLocalhost = false } = {}) {
  const root = baseUrl(rawBaseUrl, allowInsecureLocalhost);
  if (typeof token !== 'string' || token.length === 0) throw new IndexerRemoteError('core_token_missing');
  if (typeof fetchImpl !== 'function') throw new IndexerRemoteError('fetch_unavailable');

  async function post(path, body, signal) {
    let response;
    try {
      response = await fetchImpl(new URL(path, root), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    } catch {
      throw new IndexerRemoteError('remote_unavailable');
    }
    const ok = response?.ok ?? (Number(response?.status) >= 200 && Number(response?.status) < 300);
    if (!ok) throw new IndexerRemoteError('remote_failed');
    return response;
  }

  async function get(path, signal) {
    let response;
    try {
      response = await fetchImpl(new URL(path, root), {
        method: 'GET',
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        ...(signal ? { signal } : {}),
      });
    } catch {
      throw new IndexerRemoteError('remote_unavailable');
    }
    const ok = response?.ok ?? (Number(response?.status) >= 200 && Number(response?.status) < 300);
    if (!ok) throw new IndexerRemoteError('remote_failed');
    return response;
  }

  async function json(response) {
    try {
      return await response.json();
    } catch {
      throw new IndexerRemoteError('remote_failed');
    }
  }

  return Object.freeze({
    version: async (signal) => json(await get(CORE_ENDPOINTS.version, signal)),
    diagnostics: async (signal) => json(await get(CORE_ENDPOINTS.diagnostics, signal)),
    begin: (input) => post(CORE_ENDPOINTS.reconcile, createBeginRequest(input), input?.signal),
    ingest: (input) => post(CORE_ENDPOINTS.ingest, createIngestRequest(input), input?.signal),
    commit: (input) => post(CORE_ENDPOINTS.reconcile, createCommitRequest(input), input?.signal),
    cancel: (input) => post(CORE_ENDPOINTS.reconcile, createCancelRequest(input), input?.signal),
    search: async (input) => json(await post(CORE_ENDPOINTS.search, createSearchRequest(input), input?.signal)),
    deleteSource: (input) => post(CORE_ENDPOINTS.deleteSource, createDeleteSourceRequest(input), input?.signal),
    purge: (input) => post(CORE_ENDPOINTS.purge, createDeleteAllRequest(input), input?.signal),
    cleanup: async (input) => json(await post(CORE_ENDPOINTS.cleanup, createCleanupRequest(input), input?.signal)),
  });
}
