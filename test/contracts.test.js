// ============================================================================
// OPERATIONAL-VERIFICATION CHECKLIST
// ============================================================================
// This file maps 1:1 to the highest-value read-only contracts an operator
// needs to trust before deploying: unauthenticated protected routes fail
// safely, malformed authorization never authenticates, generic public
// errors never expose provider errors or stack traces, diagnostics/log
// responses redact secrets, vector/size validation rejects invalid input
// before provider calls, the public webhook path never echoes unauthorized
// sender identifiers, and the example configuration carries no real
// deployment identifiers or credentials.
//
// Several of these are already exercised in test/handlers.test.js; rather
// than re-assert them here (and risk the two files drifting apart), this
// file documents where they're covered and only adds assertions for the
// parts of each contract that weren't already tested:
//
//   1. Unauthenticated protected routes fail safely
//      -> handlers.test.js: "requires auth" / "rejects unauthenticated
//         requests" on /ingest, /delete-file, /search, /diagnostics, /logs.
//      -> New below: /search-vector had no such test.
//   2. Malformed authorization never authenticates
//      -> handlers.test.js `describe('isAuthorized', ...)`: unset token,
//         missing header, empty bearer, wrong token.
//   3. Generic public errors do not expose provider errors or stack traces
//      -> handlers.test.js covers the ValidationError branch (malformed
//         JSON) and one internally-caught Vectorize failure.
//      -> New below: the top-level catch-all 500 path (handlers.js's
//         `export default { fetch }`) had no test of its own.
//   4. Diagnostics/log responses redact secrets
//      -> handlers.test.js: "never leaks the token even on Vectorize
//         describe() failure"; "redacts secrets that end up in a stored
//         error message".
//   5. Vector and size validation rejects invalid input before provider
//      calls
//      -> handlers.test.js proves this for /ingest (`vectors.size` stays 0).
//      -> New below: /search-vector's equivalent didn't prove "before
//         provider calls" (it only checked the status code).
//   6. The public webhook path does not echo unauthorized sender
//      identifiers
//      -> handlers.test.js: "does not reveal the sender ID to an
//         unauthorized user, and starts no workflow".
//   7. The example configuration contains no real deployment identifiers
//      or credentials
//      -> New below: previously untested entirely.
// ============================================================================

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import worker from '../src/handlers.js';
import { createMockEnv, makeCtx } from './mocks.js';
import { bodyContainsNoneOf, isValidDiagnosticsShape } from './contract-checks.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function req(pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Request(`https://worker.example${pathname}`, {
    method,
    headers,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
}

function authHeaders(token = 'test-token-12345') {
  return { Authorization: `Bearer ${token}` };
}

describe('shared verification helpers (test/contract-checks.js)', () => {
  // Every leak-detection assertion in this file (and in scripts/live-smoke.mjs)
  // routes through bodyContainsNoneOf. Without a test that exercises its
  // "found a leak" branch, a future change that made it always return
  // `ok: true` would pass every contract test vacuously.
  it('bodyContainsNoneOf detects a secret that is present', () => {
    expect(bodyContainsNoneOf('boom sekrit-value inside', ['sekrit-value']).ok).toBe(false);
  });
  it('bodyContainsNoneOf reports clean when no configured secret is present', () => {
    expect(bodyContainsNoneOf('clean body', ['sekrit-value']).ok).toBe(true);
  });

  it('isValidDiagnosticsShape accepts the shape /diagnostics actually returns', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(req('/diagnostics', { headers: authHeaders() }), env, makeCtx());
    const body = await res.json();
    expect(isValidDiagnosticsShape(body)).toBe(true);
  });
});

describe('contract 1: unauthenticated protected routes fail safely', () => {
  it('POST /search-vector requires auth', async () => {
    const { env } = createMockEnv();
    const res = await worker.fetch(
      req('/search-vector', { method: 'POST', body: { vector: new Array(768).fill(0.1) } }),
      env,
      makeCtx()
    );
    expect(res.status).toBe(401);
  });
});

describe('contract 3: generic public errors do not expose provider errors or stack traces', () => {
  it('the top-level catch-all returns a generic 500 with no secret or stack fragment when a binding throws', async () => {
    const { env } = createMockEnv();
    const secret = env.INGEST_TOKEN;
    env.DB.prepare = () => {
      throw new Error(`upstream failure for token ${secret} at handlers.js:284`);
    };

    const res = await worker.fetch(req('/diagnostics', { headers: authHeaders() }), env, makeCtx());
    expect(res.status).toBe(500);

    const bodyText = await res.text();
    expect(bodyText).toBe(JSON.stringify({ error: 'Internal server error' }));
    expect(bodyContainsNoneOf(bodyText, [secret]).ok).toBe(true);
    expect(bodyText).not.toMatch(/at [\w./]+:\d+/);
  });
});

describe('contract 5: vector and size validation rejects invalid input before provider calls', () => {
  it('POST /search-vector rejects a malformed vector without calling Vectorize or Workers AI', async () => {
    const { env } = createMockEnv();
    let vectorizeQueried = false;
    let aiCalled = false;
    env.VECTOR_INDEX.query = async () => {
      vectorizeQueried = true;
      throw new Error('should not have been called');
    };
    const originalAiRun = env.AI.run.bind(env.AI);
    env.AI.run = async (...args) => {
      aiCalled = true;
      return originalAiRun(...args);
    };

    const res = await worker.fetch(
      req('/search-vector', { method: 'POST', headers: authHeaders(), body: { vector: [1, 2, 3] } }),
      env,
      makeCtx()
    );

    expect(res.status).toBe(400);
    expect(vectorizeQueried).toBe(false);
    expect(aiCalled).toBe(false);
  });
});

describe('contract 7: example configuration contains no real deployment identifiers or credentials', () => {
  it('wrangler.toml.example uses only placeholder resource identifiers', () => {
    const content = readFileSync(path.join(REPO_ROOT, 'wrangler.toml.example'), 'utf8');
    expect(content).toMatch(/database_id\s*=\s*"REPLACE_WITH_YOUR_D1_DATABASE_ID"/);
    // No UUID-shaped token anywhere (D1 database IDs, Vectorize/Workers
    // resource IDs are all this shape) — checked against the template
    // only, never against the maintainer's real wrangler.toml.
    expect(content).not.toMatch(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/);
  });

  it('.dev.vars.example leaves every secret assignment empty', () => {
    const content = readFileSync(path.join(REPO_ROOT, '.dev.vars.example'), 'utf8');
    const assignmentLines = content.split('\n').filter((line) => /^[A-Z_]+=/.test(line));
    expect(assignmentLines.length).toBeGreaterThan(0);
    for (const line of assignmentLines) {
      expect(line).toMatch(/^[A-Z_]+=$/);
    }
  });
});

describe('offline-by-default: the live smoke script is a no-op without explicit env vars', () => {
  it('exits 0 and prints setup instructions when its required env vars are unset', () => {
    // Delete rather than set-empty: an operator with these variables
    // exported for real would otherwise make this test pass on their
    // machine and fail to catch a regression everywhere else.
    const env = { ...process.env };
    delete env.MERIDIAN_LIVE_BASE_URL;
    delete env.MERIDIAN_LIVE_INGEST_TOKEN;

    const out = execFileSync('node', ['scripts/live-smoke.mjs'], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
    });
    expect(out).toMatch(/skipped/i);
  });
});
