import { describe, expect, it, vi } from 'vitest';
import { createCoreMockEnv } from './core-mocks.js';
import { handleRequest } from '../../src/core/worker.js';

const TOKEN = 'secret-core-token';

function createSecurityEnv() {
  const core = createCoreMockEnv();
  const calls = [];
  const env = {
    ...core.env,
    MERIDIAN_CORE_TOKEN: TOKEN,
    AI: { run: vi.fn(async (...args) => { calls.push(['AI', ...args]); return { data: [[1, 2, 3]] }; }) },
    VECTOR_INDEX: {
      upsert: vi.fn(async (...args) => { calls.push(['upsert', ...args]); return {}; }),
      query: vi.fn(async (...args) => { calls.push(['query', ...args]); return { matches: [] }; }),
      deleteByIds: vi.fn(async (...args) => { calls.push(['deleteByIds', ...args]); return {}; }),
      describe: vi.fn(async (...args) => { calls.push(['describe', ...args]); return {}; }),
    },
  };
  return { env, calls, state: core.state };
}

function authRequest(path, body) {
  return new Request(`https://core.test${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('Core Worker privacy and input security', () => {
  it.each([
    '/Users/jay/private.md',
    '/tmp/private.md',
    'file:///Users/jay/private.md',
    'file://localhost/tmp/private.md',
    'C:\\Users\\jay\\private.md',
    '..\\private.md',
    '../private.md',
    'notes/\u0000private.md',
  ])('rejects unsafe path identity %j before provider or D1 calls', async (relativePath) => {
    const { env, calls, state } = createSecurityEnv();
    const response = await handleRequest(authRequest('/api/v1/sources/reconcile/begin', {
      sourceId: 'source-123', generation: 'generation-a', relativePath, expectedChunks: 1,
    }), env);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    expect(calls).toEqual([]);
    expect(state.calls).toEqual([]);
  });

  it('rejects unsafe search query values before AI, Vectorize, or D1 calls', async () => {
    const { env, calls, state } = createSecurityEnv();
    const response = await handleRequest(authRequest('/api/v1/search', { query: 'file://localhost/tmp/private.md' }), env);
    expect(response.status).toBe(400);
    expect(calls).toEqual([]);
    expect(state.calls).toEqual([]);
  });

  it('bounds JSON bodies and query parameters without echoing input', async () => {
    const { env, calls, state } = createSecurityEnv();
    const oversized = new Request('https://core.test/api/v1/search', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'x'.repeat(3_000_000) }),
    });
    const response = await handleRequest(oversized, env);
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).not.toContain('x'.repeat(100));
    expect(calls).toEqual([]);
    expect(state.calls).toEqual([]);
  });

  it('keeps tokens, document contents, vectors, provider bodies, and paths out of diagnostics and logs', async () => {
    const { env } = createSecurityEnv();
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
      env.AI.run.mockRejectedValueOnce(new Error('raw provider body secret-core-token /Users/jay/private.md document-secret vector-secret'));
      const failure = await handleRequest(authRequest('/api/v1/search', { query: 'safe query' }), env);
      expect(failure.status).toBe(502);
      const diagnostics = await handleRequest(new Request('https://core.test/diagnostics', {
        headers: { authorization: `Bearer ${TOKEN}` },
      }), env);
      expect(diagnostics.status).toBe(200);
      const serialized = `${JSON.stringify(await failure.json())}${JSON.stringify(await diagnostics.json())}${JSON.stringify(warnings)}`;
      for (const secret of ['secret-core-token', 'document-secret', 'vector-secret', 'raw provider body', '/Users/jay/private.md']) {
        expect(serialized).not.toContain(secret);
      }
    } finally {
      console.warn = originalWarn;
    }
  });
});
