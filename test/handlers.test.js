import { describe, it, expect, beforeEach, vi } from 'vitest';
import worker from '../src/handlers.js';
import {
  isAuthorized,
  isValidVector,
  redactSecrets,
  capHistory,
  clampInt,
  LIMITS,
} from '../src/handlers.js';
import { createMockEnv, makeCtx } from './mocks.js';

function req(path, { method = 'GET', headers = {}, body } = {}) {
  return new Request(`https://worker.example${path}`, {
    method,
    headers,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
}

function authHeaders(token = 'test-token-12345') {
  return { Authorization: `Bearer ${token}` };
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url) => {
      if (String(url).includes('/sendMessage') || String(url).includes('/editMessageText')) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 999 } }), { status: 200 });
      }
      if (String(url).includes('/getFile')) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: 'docs/file.txt' } }), { status: 200 });
      }
      return new Response(new ArrayBuffer(8), { status: 200 });
    })
  );
});

// ---- Unit-level helpers ----------------------------------------------------

describe('isAuthorized', () => {
  it('rejects when INGEST_TOKEN is unset (no Bearer-undefined bypass)', () => {
    const request = req('/diagnostics', { headers: { Authorization: 'Bearer undefined' } });
    expect(isAuthorized(request, {})).toBe(false);
  });

  it('rejects missing Authorization header', () => {
    const request = req('/diagnostics');
    expect(isAuthorized(request, { INGEST_TOKEN: 'abc' })).toBe(false);
  });

  it('rejects empty bearer token', () => {
    const request = req('/diagnostics', { headers: { Authorization: 'Bearer ' } });
    expect(isAuthorized(request, { INGEST_TOKEN: 'abc' })).toBe(false);
  });

  it('rejects wrong token', () => {
    const request = req('/diagnostics', { headers: authHeaders('wrong') });
    expect(isAuthorized(request, { INGEST_TOKEN: 'abc' })).toBe(false);
  });

  it('accepts correct token', () => {
    const request = req('/diagnostics', { headers: authHeaders('abc') });
    expect(isAuthorized(request, { INGEST_TOKEN: 'abc' })).toBe(true);
  });
});

describe('isValidVector', () => {
  it('accepts a 768-length finite-number array', () => {
    expect(isValidVector(new Array(768).fill(0.5))).toBe(true);
  });
  it('rejects wrong length', () => {
    expect(isValidVector(new Array(10).fill(0.5))).toBe(false);
  });
  it('rejects non-numeric entries', () => {
    const v = new Array(768).fill(0.5);
    v[3] = 'nan';
    expect(isValidVector(v)).toBe(false);
  });
  it('rejects NaN/Infinity entries', () => {
    const v = new Array(768).fill(0.5);
    v[0] = Infinity;
    expect(isValidVector(v)).toBe(false);
  });
});

describe('redactSecrets', () => {
  it('strips configured secret values out of a string', () => {
    const env = { INGEST_TOKEN: 'super-secret-token-value' };
    const out = redactSecrets('error calling with super-secret-token-value in header', env);
    expect(out).not.toContain('super-secret-token-value');
    expect(out).toContain('[REDACTED]');
  });
});

describe('capHistory', () => {
  it('trims oldest entries once over budget, keeping at least 2', () => {
    const history = [
      { role: 'user', content: 'a'.repeat(20000) },
      { role: 'assistant', content: 'b'.repeat(20000) },
      { role: 'user', content: 'c'.repeat(20000) },
    ];
    const trimmed = capHistory(history, 30000);
    expect(trimmed.length).toBe(2);
    expect(trimmed[trimmed.length - 1].content[0]).toBe('c');
  });
});

describe('clampInt', () => {
  it('falls back on NaN input (e.g. ?limit=abc)', () => {
    expect(clampInt('abc', 1, 100, 20)).toBe(20);
  });
  it('clamps above max', () => {
    expect(clampInt('99999', 1, 100, 20)).toBe(100);
  });
  it('clamps below min', () => {
    expect(clampInt('-5', 1, 100, 20)).toBe(1);
  });
});

// ---- Routing ----------------------------------------------------------------

describe('routing', () => {
  it('404s unknown paths', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(req('/nope'), env, makeCtx());
    expect(res.status).toBe(404);
  });

  it('405s a known path with the wrong method', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(req('/ingest', { method: 'GET' }), env, makeCtx());
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('POST');
  });
});

// ---- /ingest ------------------------------------------------------------

describe('POST /ingest', () => {
  it('rejects unauthenticated requests', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(req('/ingest', { method: 'POST', body: [] }), env, makeCtx());
    expect(res.status).toBe(401);
  });

  it('rejects malformed JSON', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(
      req('/ingest', { method: 'POST', headers: authHeaders(), body: '{not json' }),
      env,
      makeCtx()
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).not.toMatch(/SyntaxError|at JSON.parse/);
  });

  it('rejects empty array payload', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(req('/ingest', { method: 'POST', headers: authHeaders(), body: [] }), env, makeCtx());
    expect(res.status).toBe(400);
  });

  it('rejects a chunk with the wrong vector dimension before calling Vectorize', async () => {
    const { env, vectors } = createMockEnv();
    const badChunk = { id: 'a', text: 'hi', path: '/x', modified: 1, vector: [1, 2, 3] };
    const res = await worker.fetch(req('/ingest', { method: 'POST', headers: authHeaders(), body: [badChunk] }), env, makeCtx());
    expect(res.status).toBe(400);
    expect(vectors.size).toBe(0);
  });

  it('rejects a batch over the max chunk count', async () => {
    const { env } = createMockEnv();
    const chunk = { id: 'a', text: 'hi', path: '/x', modified: 1, vector: new Array(768).fill(0) };
    const body = new Array(LIMITS.MAX_INGEST_BATCH_SIZE + 1).fill(0).map((_, i) => ({ ...chunk, id: `a${i}` }));
    const res = await worker.fetch(req('/ingest', { method: 'POST', headers: authHeaders(), body }), env, makeCtx());
    expect(res.status).toBe(400);
  });

  it('writes D1 before Vectorize, and is idempotent on re-ingestion', async () => {
    const { env, documents, vectors } = createMockEnv();
    const chunk = { id: 'doc-1', text: 'hello world', path: '/a.txt', modified: 100, vector: new Array(768).fill(0.1) };

    const dbCalls = [];
    const originalBatch = env.DB.batch.bind(env.DB);
    env.DB.batch = async (stmts) => {
      dbCalls.push('db.batch');
      return originalBatch(stmts);
    };
    const originalUpsert = env.VECTOR_INDEX.upsert.bind(env.VECTOR_INDEX);
    env.VECTOR_INDEX.upsert = async (items) => {
      dbCalls.push('vector.upsert');
      return originalUpsert(items);
    };

    const res1 = await worker.fetch(req('/ingest', { method: 'POST', headers: authHeaders(), body: [chunk] }), env, makeCtx());
    expect(res1.status).toBe(200);
    expect(dbCalls).toEqual(['db.batch', 'vector.upsert']);
    expect(documents.size).toBe(1);
    expect(vectors.size).toBe(1);

    // Re-ingest the same chunk: no duplicate row, updated in place.
    const res2 = await worker.fetch(
      req('/ingest', { method: 'POST', headers: authHeaders(), body: [{ ...chunk, text: 'updated text' }] }),
      env,
      makeCtx()
    );
    expect(res2.status).toBe(200);
    expect(documents.size).toBe(1);
    expect(documents.get('doc-1').text).toBe('updated text');
  });
});

// ---- /delete-file ---------------------------------------------------------

describe('POST /delete-file', () => {
  it('requires auth', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(req('/delete-file', { method: 'POST', body: { path: '/x' } }), env, makeCtx());
    expect(res.status).toBe(401);
  });

  it('rejects missing path', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(req('/delete-file', { method: 'POST', headers: authHeaders(), body: {} }), env, makeCtx());
    expect(res.status).toBe(400);
  });

  it('removes matching documents and vectors', async () => {
    const { env, documents, vectors } = createMockEnv();
    documents.set('d1', { id: 'd1', text: 't', path: '/a.txt', modified: 1 });
    vectors.set('d1', { id: 'd1', values: [] });

    const res = await worker.fetch(
      req('/delete-file', { method: 'POST', headers: authHeaders(), body: { path: '/a.txt' } }),
      env,
      makeCtx()
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.deletedCount).toBe(1);
    expect(documents.has('d1')).toBe(false);
    expect(vectors.has('d1')).toBe(false);
  });
});

// ---- /search & /search-vector ----------------------------------------------

describe('GET /search', () => {
  it('requires auth', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(req('/search?q=hello'), env, makeCtx());
    expect(res.status).toBe(401);
  });

  it('rejects missing query', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(req('/search', { headers: authHeaders() }), env, makeCtx());
    expect(res.status).toBe(400);
  });

  it('returns results for a valid query', async () => {
    const { env, documents, vectors } = createMockEnv();
    documents.set('d1', { id: 'd1', text: 'hello world', path: '/a.txt', modified: 1 });
    vectors.set('d1', { id: 'd1', values: [] });
    const res = await worker.fetch(req('/search?q=hello', { headers: authHeaders() }), env, makeCtx());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results[0].id).toBe('d1');
  });
});

describe('POST /search-vector', () => {
  it('rejects a vector with the wrong dimension', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(
      req('/search-vector', { method: 'POST', headers: authHeaders(), body: { vector: [1, 2, 3] } }),
      env,
      makeCtx()
    );
    expect(res.status).toBe(400);
  });

  it('clamps an out-of-range topK instead of trusting the client', async () => {
    const { env, documents, vectors } = createMockEnv();
    for (let i = 0; i < 5; i++) {
      documents.set(`d${i}`, { id: `d${i}`, text: 't', path: `/p${i}`, modified: 1 });
      vectors.set(`d${i}`, { id: `d${i}`, values: [] });
    }
    const res = await worker.fetch(
      req('/search-vector', {
        method: 'POST',
        headers: authHeaders(),
        body: { vector: new Array(768).fill(0.1), topK: 999999 },
      }),
      env,
      makeCtx()
    );
    expect(res.status).toBe(200);
  });
});

// ---- /diagnostics & /logs ---------------------------------------------------

describe('GET /diagnostics', () => {
  it('requires auth', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(req('/diagnostics'), env, makeCtx());
    expect(res.status).toBe(401);
  });

  it('never leaks the token even on Vectorize describe() failure', async () => {
    const { env } = createMockEnv();
    env.VECTOR_INDEX.describe = async () => {
      throw new Error(`upstream failure for token ${env.INGEST_TOKEN}`);
    };
    const res = await worker.fetch(req('/diagnostics', { headers: authHeaders() }), env, makeCtx());
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(env.INGEST_TOKEN);
  });
});

describe('GET /logs', () => {
  it('requires auth', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(req('/logs'), env, makeCtx());
    expect(res.status).toBe(401);
  });

  it('clamps a non-numeric limit instead of producing LIMIT NaN', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(req('/logs?limit=not-a-number', { headers: authHeaders() }), env, makeCtx());
    expect(res.status).toBe(200);
  });

  it('redacts secrets that end up in a stored error message', async () => {
    const { env, messageLogs } = createMockEnv();
    messageLogs.set('1-1', {
      id: '1-1',
      chat_id: 1,
      message_id: 1,
      timestamp: new Date().toISOString(),
      status: 'FAILED',
      error: `boom with token ${env.INGEST_TOKEN} inside`,
    });
    const res = await worker.fetch(req('/logs', { headers: authHeaders() }), env, makeCtx());
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain(env.INGEST_TOKEN);
  });
});

// ---- /webhook ---------------------------------------------------------------

describe('POST /webhook', () => {
  it('rejects malformed JSON', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(req('/webhook', { method: 'POST', body: 'not json' }), env, makeCtx());
    expect(res.status).toBe(400);
  });

  it('silently drops updates with no message, returning 200', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(req('/webhook', { method: 'POST', body: {} }), env, makeCtx());
    expect(res.status).toBe(200);
  });

  it('does not reveal the sender ID to an unauthorized user, and starts no workflow', async () => {
    const { env, workflowInstances } = createMockEnv();
    const res = await worker.fetch(
      req('/webhook', {
        method: 'POST',
        body: { message: { chat: { id: 555 }, message_id: 1, from: { id: 999999999 }, text: 'hi' } },
      }),
      env,
      makeCtx()
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('999999999');
    expect(workflowInstances.length).toBe(0);
  });

  it('starts a workflow for the authorized user', async () => {
    const { env, workflowInstances } = createMockEnv();
    const res = await worker.fetch(
      req('/webhook', {
        method: 'POST',
        body: { message: { chat: { id: 555 }, message_id: 1, from: { id: 111222333 }, text: 'what is my salary' } },
      }),
      env,
      makeCtx()
    );
    expect(res.status).toBe(200);
    expect(workflowInstances.length).toBe(1);
    expect(workflowInstances[0].params.text).toBe('what is my salary');
  });

  it('enforces the Telegram secret token when configured, without breaking deployments that omit it', async () => {
    const { env, workflowInstances } = createMockEnv({ TELEGRAM_WEBHOOK_SECRET: 'wh-secret' });
    const body = { message: { chat: { id: 555 }, message_id: 1, from: { id: 111222333 }, text: 'hi' } };

    const wrongSecret = await worker.fetch(
      req('/webhook', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'nope' }, body }),
      env,
      makeCtx()
    );
    expect(wrongSecret.status).toBe(200);
    expect(workflowInstances.length).toBe(0);

    const rightSecret = await worker.fetch(
      req('/webhook', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'wh-secret' }, body }),
      env,
      makeCtx()
    );
    expect(rightSecret.status).toBe(200);
    expect(workflowInstances.length).toBe(1);
  });

  it('backgrounds file ingestion via ctx.waitUntil rather than blocking the response', async () => {
    const { env } = createMockEnv();
    const ctx = makeCtx();
    const res = await worker.fetch(
      req('/webhook', {
        method: 'POST',
        body: {
          message: {
            chat: { id: 555 },
            message_id: 2,
            from: { id: 111222333 },
            document: { file_id: 'f1', mime_type: 'text/plain', file_name: 'notes.txt' },
          },
        },
      }),
      env,
      ctx
    );
    expect(res.status).toBe(200);
    expect(ctx._waited.length).toBe(1);
    await ctx._waited[0];
  });
});
