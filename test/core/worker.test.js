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
    async delete(ids) {
      calls.push({ provider: 'Vectorize', operation: 'delete', ids });
      if (options.delete) return options.delete(ids);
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
    expect(await jsonResponse(health)).toMatchObject({ status: 'ok', profile: 'core' });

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
    expect(body.results[0]).toMatchObject({
      sourceId: 'source-123',
      generation: 'generation-a',
      ordinal: 0,
      relativePath: 'notes/brief.md',
      text: 'safe document chunk',
    });
    expect(body.results[0]).toHaveProperty('score');
    expect(calls.some((call) => call.provider === 'AI' && call.operation === 'run')).toBe(true);
    expect(calls.some((call) => call.provider === 'Vectorize' && call.operation === 'upsert')).toBe(true);
    expect(calls.some((call) => call.provider === 'Vectorize' && call.operation === 'query')).toBe(true);
    expect(state.sources.get('source-123').active_generation).toBe('generation-a');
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
    expect((await jsonResponse(search)).results).toMatchObject([{ generation: 'generation-a', text: 'safe document chunk' }]);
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
    expect(calls.filter((call) => call.provider === 'Vectorize' && call.operation === 'delete')).toHaveLength(1);
    expect(state.sources.get('source-123').active_generation).toBe(null);
  });

  it('requires explicit purge confirmation and follows prepare-delete-record-purge ordering', async () => {
    const { env, calls, state } = createEnv();
    await seedActiveSource(env);
    const denied = await handleRequest(new Request('https://core.test/api/v1/purge', authorizedInit({})), env);
    expect(denied.status).toBe(400);
    expect(await jsonResponse(denied)).toEqual({ error: { code: 'PURGE_CONFIRMATION_REQUIRED', message: 'Request failed.' } });
    expect(calls.filter((call) => call.provider === 'Vectorize' && call.operation === 'delete')).toHaveLength(0);
    expect(state.sources.has('source-123')).toBe(true);

    const confirmed = await handleRequest(new Request('https://core.test/api/v1/purge', authorizedInit({ confirm: true })), env);
    expect(confirmed.status).toBe(200);
    expect(await jsonResponse(confirmed)).toEqual({ purged: true });
    expect(state.sources.size).toBe(0);
    expect(calls.filter((call) => call.provider === 'Vectorize' && call.operation === 'delete')).toHaveLength(1);
    const cleanupCall = state.calls.findIndex((call) => typeof call.sql === 'string' && /UPDATE VECTOR_CLEANUP SET STATE/i.test(call.sql));
    const deleteChunksCall = state.calls.findIndex((call) => typeof call.sql === 'string' && /DELETE FROM DOCUMENT_CHUNKS/i.test(call.sql));
    expect(cleanupCall).toBeGreaterThanOrEqual(0);
    expect(deleteChunksCall).toBeGreaterThan(cleanupCall);
  });

  it('retries cleanup within a bounded limit and reports each outcome', async () => {
    const { env, calls } = createEnv({ delete: vi.fn(async () => { throw new Error('vector provider body'); }) });
    await seedActiveSource(env);
    const deleted = await handleRequest(new Request('https://core.test/api/v1/sources/delete', authorizedInit({ sourceId: 'source-123' })), env);
    expect(deleted.status).toBe(502);
    const retry = await handleRequest(new Request('https://core.test/api/v1/cleanup?limit=10', authorizedInit(undefined)), env);
    expect(retry.status).toBe(502);
    expect(calls.filter((call) => call.provider === 'Vectorize' && call.operation === 'delete')).toHaveLength(2);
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
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/secret|document|private|Users|tmp/i);
    expect(calls.some((call) => call.provider === 'Vectorize' && call.operation === 'describe')).toBe(true);
  });
});
