import { describe, expect, it, vi } from 'vitest';
import { createCoreMockEnv } from './core-mocks.js';
import { CORE_MANIFEST } from '../../src/core/manifest.js';
import { handleRequest } from '../../src/core/worker.js';

const TOKEN = 'core-test-token';

function providerBindings(options = {}) {
  const calls = [];
  const vectors = new Map();
  const ai = {
    async run(model, input) {
      calls.push({ provider: 'AI', operation: 'run', model, input });
      if (options.aiRun) return options.aiRun(model, input);
      return { data: [Array.from({ length: 768 }, (_, index) => index / 768)] };
    },
  };
  const vectorize = {
    async upsert(items) {
      calls.push({ provider: 'Vectorize', operation: 'upsert', items });
      for (const item of items) vectors.set(item.id, item.values);
      if (options.upsert) return options.upsert(items);
      return { count: items.length };
    },
    async query(vector, optionsForQuery) {
      calls.push({ provider: 'Vectorize', operation: 'query', vector, options: optionsForQuery });
      if (options.query) return options.query(vector, optionsForQuery, vectors);
      return { matches: [...vectors.keys()].map((id, index) => ({ id, score: 1 - index / 10 })) };
    },
    async deleteByIds(ids) {
      calls.push({ provider: 'Vectorize', operation: 'deleteByIds', ids });
      if (options.deleteByIds) return options.deleteByIds(ids);
      return { count: ids.length };
    },
    async describe() {
      calls.push({ provider: 'Vectorize', operation: 'describe' });
      return { dimensions: 768, metric: 'cosine' };
    },
  };
  return { ai, vectorize, calls, vectors };
}

function authorizedInit(body, method = 'POST') {
  return {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
}

async function jsonResponse(response) {
  return response.json();
}

function createEnv(options = {}) {
  const core = createCoreMockEnv({
    migrations: [
      { version: 1, name: 'core-foundation' },
      { version: 2, name: 'core-indexes' },
    ],
    ...(options.coreOptions ?? {}),
  });
  const providers = providerBindings(options);
  return {
    env: { ...core.env, DB: core.env.DB, AI: providers.ai, VECTOR_INDEX: providers.vectorize, MERIDIAN_CORE_TOKEN: TOKEN },
    state: core.state,
    calls: providers.calls,
    key: core.key,
  };
}

async function seedActiveSource(env) {
  const begin = await handleRequest(new Request('https://core.test/api/v1/sources/reconcile/begin', authorizedInit({
    sourceId: 'source-123',
    generation: 'generation-a',
    relativePath: 'notes/brief.md',
    displayName: 'brief.md',
    expectedChunks: 1,
  })), env);
  expect(begin.status).toBe(200);
  const ingest = await handleRequest(new Request('https://core.test/api/v1/ingest', authorizedInit({
    sourceId: 'source-123',
    generation: 'generation-a',
    chunks: [{ ordinal: 0, text: 'safe document chunk' }],
  })), env);
  expect(ingest.status).toBe(200);
  const commit = await handleRequest(new Request('https://core.test/api/v1/sources/reconcile/commit', authorizedInit({
    sourceId: 'source-123',
    generation: 'generation-a',
  })), env);
  expect(commit.status).toBe(200);
}

describe('Core Worker routes', () => {
  it('serves public health and version while protecting Core routes', async () => {
    const { env } = createEnv();
    const health = await handleRequest(new Request('https://core.test/health'), env);
    expect(health.status).toBe(200);
    expect(await jsonResponse(health)).toEqual({ status: 'ok', service: 'meridian-core' });

    const version = await handleRequest(new Request('https://core.test/version'), env);
    expect(version.status).toBe(200);
    expect(await jsonResponse(version)).toEqual(CORE_MANIFEST);

    for (const path of [
      '/diagnostics',
      '/api/v1/sources/reconcile/begin',
      '/api/v1/ingest',
      '/api/v1/search',
      '/api/v1/sources/delete',
      '/api/v1/purge',
      '/api/v1/cleanup',
    ]) {
      const response = await handleRequest(new Request(`https://core.test${path}`, { method: path === '/diagnostics' ? 'GET' : 'POST' }), env);
      expect(response.status).toBe(401);
      expect(await jsonResponse(response)).toEqual({ error: { code: 'UNAUTHORIZED', message: 'Authentication required.' } });
    }
  });

  it('begins, ingests, commits, and searches only active-generation data', async () => {
    const { env, calls, state } = createEnv();
    await seedActiveSource(env);

    const search = await handleRequest(new Request('https://core.test/api/v1/search', authorizedInit({ query: 'safe query', topK: 5 })), env);
    expect(search.status).toBe(200);
    const body = await jsonResponse(search);
    expect(body.results).toHaveLength(1);
    expect(body).not.toHaveProperty('query');
    expect(body.results[0]).toMatchObject({
      sourceId: 'source-123',
      generation: 'generation-a',
      ordinal: 0,
      relativePath: 'notes/brief.md',
      snippet: 'safe document chunk',
    });
    expect(body.results[0]).not.toHaveProperty('text');
    expect(body.results[0]).toHaveProperty('score');
    expect(calls.some((call) => call.provider === 'AI' && call.operation === 'run')).toBe(true);
    expect(calls.some((call) => call.provider === 'Vectorize' && call.operation === 'upsert')).toBe(true);
    expect(calls.some((call) => call.provider === 'Vectorize' && call.operation === 'query')).toBe(true);
    expect(state.sources.get('source-123').active_generation).toBe('generation-a');
  });

  it.each([
    'https://example.com',
    '/usr/bin',
    'C:/docs',
  ])('accepts semantic query text %j through POST /api/v1/search and its providers', async (query) => {
    const { env, calls } = createEnv();
    const response = await handleRequest(new Request('https://core.test/api/v1/search', authorizedInit({ query })), env);

    expect(response.status).toBe(200);
    expect(await jsonResponse(response)).toEqual({ results: [] });
    expect(calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'AI', operation: 'run', input: { text: [query] } }),
      expect.objectContaining({ provider: 'Vectorize', operation: 'query', options: { topK: 10, returnMetadata: 'none' } }),
    ]));
  });

  it('stages every chunk as pending before the first provider call', async () => {
    let observedPending;
    const { env, state } = createEnv({
      aiRun: vi.fn(async () => {
        if (observedPending === undefined) observedPending = [...state.chunks.values()].map((row) => row.vector_state);
        return { data: [Array.from({ length: 768 }, (_, index) => index / 768)] };
      }),
    });
    const begin = await handleRequest(new Request('https://core.test/api/v1/sources/reconcile/begin', authorizedInit({
      sourceId: 'source-123', generation: 'generation-a', relativePath: 'notes/brief.md', expectedChunks: 2,
    })), env);
    expect(begin.status).toBe(200);
    const ingest = await handleRequest(new Request('https://core.test/api/v1/ingest', authorizedInit({
      sourceId: 'source-123', generation: 'generation-a', chunks: [
        { ordinal: 0, text: 'first chunk' },
        { ordinal: 1, text: 'second chunk' },
      ],
    })), env);
    expect(ingest.status).toBe(200);
    expect(observedPending).toEqual(['pending', 'pending']);
  });

  it('returns a safe D1 provider error when reconciliation D1 fails', async () => {
    const { env, calls } = createEnv({ coreOptions: { firstFailure: true } });
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
      const response = await handleRequest(new Request('https://core.test/api/v1/sources/reconcile/begin', authorizedInit({
        sourceId: 'source-123', generation: 'generation-a', relativePath: 'notes/brief.md', expectedChunks: 1,
      })), env);
      expect(response.status).toBe(502);
      expect(await jsonResponse(response)).toEqual({ error: { code: 'PROVIDER_ERROR', message: 'Provider operation failed.' } });
      expect(calls).toEqual([]);
      expect(JSON.stringify(warnings)).toContain('D1');
      expect(JSON.stringify(warnings)).not.toContain('raw body');
    } finally {
      console.warn = originalWarn;
    }
  });

  it('returns a safe D1 provider error when reconciliation has no D1 binding', async () => {
    const { env, calls } = createEnv();
    delete env.DB;
    const response = await handleRequest(new Request('https://core.test/api/v1/sources/reconcile/commit', authorizedInit({
      sourceId: 'source-123', generation: 'generation-a',
    })), env);
    expect(response.status).toBe(502);
    expect(await jsonResponse(response)).toEqual({ error: { code: 'PROVIDER_ERROR', message: 'Provider operation failed.' } });
    expect(calls).toEqual([]);
  });

  it('does not call providers or misclassify a staging D1 failure as Workers AI', async () => {
    const { env, calls, state } = createEnv({ coreOptions: { appendFailure: true } });
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
      const begin = await handleRequest(new Request('https://core.test/api/v1/sources/reconcile/begin', authorizedInit({
        sourceId: 'source-123', generation: 'generation-a', relativePath: 'notes/brief.md', expectedChunks: 1,
      })), env);
      expect(begin.status).toBe(200);
      const ingest = await handleRequest(new Request('https://core.test/api/v1/ingest', authorizedInit({
        sourceId: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'safe chunk' }],
      })), env);
      expect(ingest.status).toBe(502);
      expect(await jsonResponse(ingest)).toEqual({ error: { code: 'PROVIDER_ERROR', message: 'Provider operation failed.' } });
      expect(calls).toEqual([]);
      expect(JSON.stringify(warnings)).toContain('D1');
      expect(JSON.stringify(warnings)).not.toContain('Workers AI');
      expect(state.chunks.size).toBe(0);
    } finally {
      console.warn = originalWarn;
    }
  });

  it('rejects a Workers AI embedding with the wrong dimension before Vectorize upsert', async () => {
    const { env, calls, state } = createEnv({
      aiRun: vi.fn(async () => ({ data: [[1, 2, 3]] })),
    });
    const begin = await handleRequest(new Request('https://core.test/api/v1/sources/reconcile/begin', authorizedInit({
      sourceId: 'source-123', generation: 'generation-a', relativePath: 'notes/brief.md', expectedChunks: 1,
    })), env);
    expect(begin.status).toBe(200);
    const ingest = await handleRequest(new Request('https://core.test/api/v1/ingest', authorizedInit({
      sourceId: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'safe chunk' }],
    })), env);
    expect(ingest.status).toBe(502);
    expect(await jsonResponse(ingest)).toEqual({ error: { code: 'PROVIDER_ERROR', message: 'Provider operation failed.' } });
    expect(calls.some((call) => call.provider === 'Vectorize' && call.operation === 'upsert')).toBe(false);
    expect([...state.chunks.values()][0].vector_state).toBe('failed');
  });

  it('returns generic provider errors and leaves a failed replacement staged', async () => {
    const { env, state, key } = createEnv({
      aiRun: vi.fn(async () => { throw new Error('provider body secret-token /Users/jay/private.md'); }),
    });
    const begin = await handleRequest(new Request('https://core.test/api/v1/sources/reconcile/begin', authorizedInit({
      sourceId: 'source-123', generation: 'generation-a', relativePath: 'notes/brief.md', expectedChunks: 1,
    })), env);
    expect(begin.status).toBe(200);
    const ingest = await handleRequest(new Request('https://core.test/api/v1/ingest', authorizedInit({
      sourceId: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'safe chunk' }],
    })), env);
    expect(ingest.status).toBe(502);
    expect(await jsonResponse(ingest)).toEqual({ error: { code: 'PROVIDER_ERROR', message: 'Provider operation failed.' } });
    expect(state.versions.get(key('source-123', 'generation-a')).state).toBe('staging');
    expect([...state.chunks.values()][0].vector_state).toBe('failed');
    expect([...state.chunks.values()][0].vector_error).toBe('PROVIDER_ERROR');
  });

  it('keeps the old active generation searchable after a failed replacement', async () => {
    let aiCalls = 0;
    const { env, state } = createEnv({
      aiRun: vi.fn(async () => {
        aiCalls += 1;
        if (aiCalls === 2) throw new Error('replacement provider failure');
        return { data: [Array.from({ length: 768 }, (_, index) => index / 768)] };
      }),
    });
    await seedActiveSource(env);
    const begin = await handleRequest(new Request('https://core.test/api/v1/sources/reconcile/begin', authorizedInit({
      sourceId: 'source-123', generation: 'generation-b', relativePath: 'notes/new.md', expectedChunks: 1,
    })), env);
    expect(begin.status).toBe(200);
    const failed = await handleRequest(new Request('https://core.test/api/v1/ingest', authorizedInit({
      sourceId: 'source-123', generation: 'generation-b', chunks: [{ ordinal: 0, text: 'replacement chunk' }],
    })), env);
    expect(failed.status).toBe(502);
    const search = await handleRequest(new Request('https://core.test/api/v1/search', authorizedInit({ query: 'safe query' })), env);
    expect(search.status).toBe(200);
    expect((await jsonResponse(search)).results).toMatchObject([{ generation: 'generation-a', snippet: 'safe document chunk' }]);
    expect(state.sources.get('source-123').active_generation).toBe('generation-a');
  });

  it('deletes a source idempotently and records remote cleanup outcomes', async () => {
    const { env, calls, state } = createEnv();
    await seedActiveSource(env);
    const first = await handleRequest(new Request('https://core.test/api/v1/sources/delete', authorizedInit({ sourceId: 'source-123' })), env);
    expect(first.status).toBe(200);
    expect(await jsonResponse(first)).toMatchObject({ state: 'deleted' });
    const second = await handleRequest(new Request('https://core.test/api/v1/sources/delete', authorizedInit({ sourceId: 'source-123' })), env);
    expect(second.status).toBe(200);
    expect(await jsonResponse(second)).toMatchObject({ state: 'deleted' });
    expect(calls.filter((call) => call.provider === 'Vectorize' && call.operation === 'deleteByIds')).toHaveLength(1);
    expect(state.sources.get('source-123').active_generation).toBe(null);
  });

  it('does not acknowledge source deletion while a cleanup batch remains', async () => {
    const cleanup = Array.from({ length: 1001 }, (_, index) => {
      const vectorId = index.toString(16).padStart(64, '0');
      return [vectorId, {
        vector_id: vectorId,
        source_id: 'source-123',
        generation: 'generation-a',
        ordinal: index,
        state: 'queued',
        attempts: 0,
        last_error: null,
        created_at: `cleanup-${index.toString().padStart(4, '0')}`,
      }];
    });
    const { env, state } = createEnv({ coreOptions: { cleanup } });
    const pending = () => [...state.cleanup.values()].filter((row) => row.state === 'queued' || row.state === 'retry').length;
    const first = await handleRequest(new Request('https://core.test/api/v1/sources/delete', authorizedInit({ sourceId: 'source-123' })), env);
    expect(first.status).toBe(502);
    expect(pending()).toBe(1);

    const second = await handleRequest(new Request('https://core.test/api/v1/sources/delete', authorizedInit({ sourceId: 'source-123' })), env);
    expect(second.status).toBe(200);
    expect(pending()).toBe(0);
  });

  it('requires explicit purge confirmation and follows prepare-delete-record-purge ordering', async () => {
    const { env, calls, state } = createEnv();
    await seedActiveSource(env);
    const denied = await handleRequest(new Request('https://core.test/api/v1/purge', authorizedInit({})), env);
    expect(denied.status).toBe(400);
    expect(await jsonResponse(denied)).toEqual({ error: { code: 'PURGE_CONFIRMATION_REQUIRED', message: 'Request failed.' } });
    expect(calls.filter((call) => call.provider === 'Vectorize' && call.operation === 'deleteByIds')).toHaveLength(0);
    expect(state.sources.has('source-123')).toBe(true);

    const booleanOnly = await handleRequest(new Request('https://core.test/api/v1/purge', authorizedInit({ confirm: true })), env);
    expect(booleanOnly.status).toBe(400);
    const legacyField = await handleRequest(new Request('https://core.test/api/v1/purge', authorizedInit({ confirm: 'PURGE_CORE_DATA' })), env);
    expect(legacyField.status).toBe(400);
    const confirmed = await handleRequest(new Request('https://core.test/api/v1/purge', authorizedInit({ confirmation: 'PURGE_CORE_DATA' })), env);
    expect(confirmed.status).toBe(200);
    expect(await jsonResponse(confirmed)).toEqual({ purged: true });
    expect(state.sources.size).toBe(0);
    expect(calls.filter((call) => call.provider === 'Vectorize' && call.operation === 'deleteByIds')).toHaveLength(1);
    const cleanupCall = state.calls.findIndex((call) => typeof call.sql === 'string' && /UPDATE VECTOR_CLEANUP SET STATE/i.test(call.sql));
    const deleteChunksCall = state.calls.findIndex((call) => typeof call.sql === 'string' && /DELETE FROM DOCUMENT_CHUNKS/i.test(call.sql));
    expect(cleanupCall).toBeGreaterThanOrEqual(0);
    expect(deleteChunksCall).toBeGreaterThan(cleanupCall);
  });

  it('retries cleanup within a bounded limit and reports each outcome', async () => {
    const { env, calls } = createEnv({ deleteByIds: vi.fn(async () => { throw new Error('vector provider body'); }) });
    await seedActiveSource(env);
    const deleted = await handleRequest(new Request('https://core.test/api/v1/sources/delete', authorizedInit({ sourceId: 'source-123' })), env);
    expect(deleted.status).toBe(502);
    const retry = await handleRequest(new Request('https://core.test/api/v1/cleanup?limit=10', authorizedInit(undefined)), env);
    expect(retry.status).toBe(502);
    expect(calls.filter((call) => call.provider === 'Vectorize' && call.operation === 'deleteByIds')).toHaveLength(2);
  });

  it('returns safe structured diagnostics with component probes', async () => {
    const { env, calls } = createEnv();
    const response = await handleRequest(new Request('https://core.test/diagnostics', authorizedInit(undefined, 'GET')), env);
    expect(response.status).toBe(200);
    const body = await jsonResponse(response);
    expect(body).toMatchObject({
      profile: 'core',
      components: {
        d1: { ok: true },
        migrations: { ok: true, schemaVersion: 2 },
        vectorize: { ok: true },
        ai: { ok: true },
        cleanup: { ok: true, pending: 0 },
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/secret|document|private|Users|tmp/i);
    expect(calls.some((call) => call.provider === 'Vectorize' && call.operation === 'describe')).toBe(true);
  });

  it('reports safe migration and cleanup state and marks D1 diagnostics failures not ok', async () => {
    const healthy = createEnv();
    healthy.state.cleanup.set('a'.repeat(64), {
      vector_id: 'a'.repeat(64), source_id: 'source-123', generation: 'generation-a', ordinal: 0,
      state: 'queued', attempts: 0, last_error: null, created_at: 'cleanup-1',
    });
    const healthyResponse = await handleRequest(new Request('https://core.test/diagnostics', authorizedInit(undefined, 'GET')), healthy.env);
    expect(healthyResponse.status).toBe(200);
    expect(await jsonResponse(healthyResponse)).toMatchObject({
      components: {
        d1: { ok: true },
        migrations: { ok: true, schemaVersion: 2 },
        cleanup: { ok: true, pending: 1 },
      },
    });

    const failed = createEnv({ coreOptions: { allFailure: true } });
    const failedResponse = await handleRequest(new Request('https://core.test/diagnostics', authorizedInit(undefined, 'GET')), failed.env);
    expect(failedResponse.status).toBe(200);
    const failedBody = await jsonResponse(failedResponse);
    expect(failedBody.components.d1).toMatchObject({ ok: false, code: 'PROVIDER_ERROR' });
    expect(JSON.stringify(failedBody)).not.toContain('raw body');
    expect(failed.calls.some((call) => call.provider === 'Vectorize' && call.operation === 'describe')).toBe(true);
    expect(failed.calls.some((call) => call.provider === 'AI' && call.operation === 'run')).toBe(true);

    const unavailable = createEnv();
    delete unavailable.env.DB;
    const unavailableResponse = await handleRequest(new Request('https://core.test/diagnostics', authorizedInit(undefined, 'GET')), unavailable.env);
    expect(unavailableResponse.status).toBe(200);
    const unavailableBody = await jsonResponse(unavailableResponse);
    expect(unavailableBody.components).toMatchObject({
      d1: { ok: false, code: 'PROVIDER_ERROR' },
      migrations: { ok: false, code: 'PROVIDER_ERROR' },
      cleanup: { ok: false, pending: 0, code: 'PROVIDER_ERROR' },
    });
    expect(unavailable.calls.some((call) => call.provider === 'Vectorize' && call.operation === 'describe')).toBe(true);
    expect(unavailable.calls.some((call) => call.provider === 'AI' && call.operation === 'run')).toBe(true);
  });

  it('reports the exact cleanup pending count beyond the cleanup batch limit', async () => {
    const { env, state } = createEnv();
    for (let index = 0; index < 1001; index += 1) {
      const vectorId = index.toString(16).padStart(64, '0');
      state.cleanup.set(vectorId, {
        vector_id: vectorId, source_id: 'source-123', generation: 'generation-a', ordinal: index,
        state: 'queued', attempts: 0, last_error: null, created_at: `cleanup-${index.toString().padStart(4, '0')}`,
      });
    }
    const response = await handleRequest(new Request('https://core.test/diagnostics', authorizedInit(undefined, 'GET')), env);
    expect(response.status).toBe(200);
    const body = await jsonResponse(response);
    expect(body.components.cleanup).toEqual({ ok: true, pending: 1001 });
    expect(JSON.stringify(body)).not.toContain('vector_id');
  });

  it('returns a bounded snippet and never echoes a token-bearing query on success', async () => {
    const { env } = createEnv();
    const begin = await handleRequest(new Request('https://core.test/api/v1/sources/reconcile/begin', authorizedInit({
      sourceId: 'source-123', generation: 'generation-a', relativePath: 'notes/brief.md', expectedChunks: 1,
    })), env);
    expect(begin.status).toBe(200);
    const content = 'document-secret '.repeat(200);
    const ingest = await handleRequest(new Request('https://core.test/api/v1/ingest', authorizedInit({
      sourceId: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: content }],
    })), env);
    expect(ingest.status).toBe(200);
    const commit = await handleRequest(new Request('https://core.test/api/v1/sources/reconcile/commit', authorizedInit({
      sourceId: 'source-123', generation: 'generation-a',
    })), env);
    expect(commit.status).toBe(200);
    const query = 'query-token-secret';
    const search = await handleRequest(new Request('https://core.test/api/v1/search', authorizedInit({ query })), env);
    expect(search.status).toBe(200);
    const body = await jsonResponse(search);
    expect(JSON.stringify(body)).not.toContain(query);
    expect(body.results[0]).not.toHaveProperty('text');
    expect(body.results[0].snippet.length).toBeLessThanOrEqual(1000);
    expect(body.results[0].snippet).toContain('document-secret');
  });

  it('returns 405 for known Core routes with unsupported methods', async () => {
    const { env } = createEnv();
    for (const path of ['/health', '/version', '/api/v1/search', '/api/v1/purge']) {
      const response = await handleRequest(new Request(`https://core.test${path}`, {
        method: path === '/health' || path === '/version' ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${TOKEN}` },
      }), env);
      expect(response.status).toBe(405);
    }
    const diagnostics = await handleRequest(new Request('https://core.test/diagnostics', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    }), env);
    expect(diagnostics.status).toBe(405);
  });
});
