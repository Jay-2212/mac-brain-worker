#!/usr/bin/env node
// ============================================================================
// OPTIONAL LIVE SMOKE CHECK — read-only, opt-in, off by default.
// ============================================================================
// `npm test` never runs this. It is not part of CI. It exists for a human
// operator who has already deployed Meridian to a real Cloudflare account
// and wants to confirm the deployed Worker honors the same contracts the
// offline test suite (test/contracts.test.js) proves against mocks.
//
// Every check here is read-only:
//   - No /ingest, /delete-file, /search-vector, or /search call — those
//     write to D1/Vectorize or spend a Workers AI call.
//   - No /logs call — its response carries Telegram chat/message IDs, and
//     this script must never print anything it fetches.
//   - The one /webhook probe sends a body with no "message" key, which
//     handlers.js returns 200 for before touching D1, Vectorize, Workers AI,
//     or the Telegram API — see handleWebhook's early return. It proves the
//     endpoint is reachable and doesn't 5xx; it does NOT prove the
//     TELEGRAM_WEBHOOK_SECRET check, the AUTHORIZED_USER_ID check, or the
//     agent pipeline work — a 200 here is indistinguishable from "wrong
//     secret", "unauthorized sender", or "no message", all of which also
//     return a bare 200 by design.
//
// Required environment variables (never read from a file, never printed):
//   MERIDIAN_LIVE_BASE_URL     e.g. https://your-worker.your-subdomain.workers.dev
//   MERIDIAN_LIVE_INGEST_TOKEN the real INGEST_TOKEN for that deployment
//
// If either is unset, this prints setup instructions and exits 0 (so it's
// safe to run by accident in a clean clone — it will not fail a build).
// ============================================================================

import { bodyContainsNoneOf, isValidDiagnosticsShape } from '../test/contract-checks.js';

const baseUrl = process.env.MERIDIAN_LIVE_BASE_URL;
const token = process.env.MERIDIAN_LIVE_INGEST_TOKEN;

if (!baseUrl || !token) {
  console.log(
    [
      'Live smoke check skipped: set MERIDIAN_LIVE_BASE_URL and',
      'MERIDIAN_LIVE_INGEST_TOKEN to run it against a real deployment.',
      '',
      'This performs read-only checks only (see comments in this file for',
      'exactly what it does and does not prove) and never ingests, deletes,',
      'sends a Telegram message, or writes to D1/Vectorize.',
      '',
      '  MERIDIAN_LIVE_BASE_URL=https://<your-worker>.workers.dev \\',
      '  MERIDIAN_LIVE_INGEST_TOKEN=<your INGEST_TOKEN> \\',
      '  npm run smoke:live',
    ].join('\n')
  );
  process.exit(0);
}

const results = [];

function record(name, ok) {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} — ${name}`);
}

async function run() {
  // 1. Unauthenticated protected route fails safely (contract 1).
  {
    const res = await fetch(new URL('/diagnostics', baseUrl));
    const text = await res.text();
    record(
      'unauthenticated GET /diagnostics returns 401 and never echoes the token',
      res.status === 401 && bodyContainsNoneOf(text, [token]).ok
    );
  }

  // 2. Malformed authorization never authenticates (contract 2).
  {
    const res = await fetch(new URL('/diagnostics', baseUrl), {
      headers: { Authorization: 'Bearer not-the-real-token' },
    });
    record('wrong bearer token on GET /diagnostics returns 401', res.status === 401);
  }

  // 3. Correct token succeeds with the expected shape, and the response
  //    never echoes the token back (contracts 3 & 4 combined, read-only).
  {
    const res = await fetch(new URL('/diagnostics', baseUrl), {
      headers: { Authorization: `Bearer ${token}` },
    });
    const text = await res.text();
    let shapeOk = false;
    try {
      shapeOk = isValidDiagnosticsShape(JSON.parse(text));
    } catch {
      shapeOk = false;
    }
    record(
      'authenticated GET /diagnostics returns 200 with the expected shape and no token leak',
      res.status === 200 && shapeOk && bodyContainsNoneOf(text, [token]).ok
    );
  }

  // 4. Route table matches locally-tested expectations: GET on a POST-only
  //    route is rejected before any binding is touched (safe: the router
  //    checks the method before calling the handler).
  {
    const res = await fetch(new URL('/ingest', baseUrl));
    record('GET /ingest (wrong method) returns 405', res.status === 405);
  }

  // 5. Public webhook path is reachable and doesn't 5xx on a body with no
  //    message — see the caveat in the file header about what this does
  //    and does not prove.
  {
    const res = await fetch(new URL('/webhook', baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    record('POST /webhook with no message returns 200 without erroring', res.status === 200);
  }

  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(`${results.length - failed.length}/${results.length} checks passed.`);
  if (failed.length > 0) {
    console.log('Failed checks:', failed.map((r) => r.name).join('; '));
    process.exit(1);
  }
}

run().catch((err) => {
  // Never print err.message here — it could echo the base URL or other
  // request detail back into logs. Print the error's constructor name only.
  console.error(`Live smoke check crashed: ${err?.constructor?.name || 'Error'}`);
  process.exit(1);
});
