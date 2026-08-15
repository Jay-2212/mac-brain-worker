import {
  CORE_ENDPOINTS,
  createBeginRequest,
  createCancelRequest,
  createCleanupRequest,
  createCommitRequest,
  createDeleteSourceRequest,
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

  return Object.freeze({
    begin: (input) => post(CORE_ENDPOINTS.reconcile, createBeginRequest(input)),
    ingest: (input) => post(CORE_ENDPOINTS.ingest, createIngestRequest(input)),
    commit: (input) => post(CORE_ENDPOINTS.reconcile, createCommitRequest(input)),
    cancel: (input) => post(CORE_ENDPOINTS.reconcile, createCancelRequest(input)),
    search: (input) => post(CORE_ENDPOINTS.search, createSearchRequest(input)),
    deleteSource: (input) => post(CORE_ENDPOINTS.deleteSource, createDeleteSourceRequest(input), input?.signal),
    cleanup: (input) => post(CORE_ENDPOINTS.cleanup, createCleanupRequest(input)),
  });
}
