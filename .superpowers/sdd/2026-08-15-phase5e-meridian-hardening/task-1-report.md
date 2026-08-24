# Meridian Phase 5E Task 1 Report

## Outcome

Implemented account-safe Cloudflare transport and provider identity for the
existing Wrangler provider. No Task 2-7 files or transaction-ledger behavior
were changed. No live Cloudflare mutation was performed.

## Changed files

- Created `provisioning/cloudflare-api.js`.
  - Uses the fixed `https://api.cloudflare.com/client/v4/` origin.
  - Binds every request to the validated configured account ID.
  - Uses `redirect: "error"`, an abortable bounded timeout, generic errors,
    and strict Cloudflare JSON-envelope validation.
  - Requests a fresh in-memory credential from the token supplier per call.
  - Implements account-scoped Worker create/read/delete, D1 read/delete by
    UUID, and Vectorize read/delete by exact index name.
- Modified `provisioning/wrangler-provider.js`.
  - Keeps the existing noninteractive Wrangler create, list, migration,
    upload, deploy, and inspect command arguments unchanged.
  - Obtains the authenticated session credential through `wrangler auth token
    --json` via the injected runner when no test supplier is provided.
  - Adds Worker durable-ID reservation plus exact read verification.
  - Adds exact-ID inspection and pre-read deletion methods for Worker, D1,
    and Vectorize, including Vectorize immutable dimension/metric checks.
  - Converts runner failures to bounded provider errors without raw output.
- Created `test/cloudflare-api.test.js`.
  - Covers fixed origin/account binding, redirect rejection, timeout
    classification, status/body redaction, JSON validation, and per-call
    in-memory credential use.
- Modified `test/wrangler-provider.test.js`.
  - Covers Worker create/read identity, ambiguous create rejection, exact
    read-before-delete paths, Vectorize attribute drift, Wrangler credential
    acquisition, and absence of name-only delete commands.

## TDD evidence

### Transport red

Command:

```text
npm test -- test/cloudflare-api.test.js
```

Result: exit 1. The focused suite failed before implementation because
`provisioning/cloudflare-api.js` did not exist (`Cannot find module
../provisioning/cloudflare-api.js`).

### Transport green

Command:

```text
npm test -- test/cloudflare-api.test.js
```

Result:

```text
Test Files  1 passed (1)
Tests       5 passed (5)
```

The first post-implementation run exposed three test assertion-shape errors;
the tests were corrected and rerun. No production error or raw provider data
was emitted.

### Provider red

Command:

```text
npm test -- test/wrangler-provider.test.js
```

Result: exit 1 with 26 tests collected and 6 failures. The new tests failed
because `reserveWorker` and the exact provider-ID methods were not present;
the failure was the intended missing-interface failure.

### Provider and regression green

Focused command:

```text
npm test -- test/cloudflare-api.test.js test/wrangler-provider.test.js
```

Result:

```text
Test Files  2 passed (2)
Tests       31 passed (31)
```

Full suite:

```text
npm test
```

Result:

```text
Test Files  26 passed (26)
Tests       302 passed (302)
```

Type and syntax checks:

```text
npm run typecheck
```

Result: exit 0. The repository typecheck completed without output errors.

Because the existing typecheck script does not include `provisioning/`, the
two changed provisioning modules were also checked directly:

```text
node --check provisioning/cloudflare-api.js
node --check provisioning/wrangler-provider.js
```

Result: exit 0 for both commands.

Additional hygiene check:

```text
git diff --check
```

Result: exit 0 with no whitespace errors.

## Security and privacy checks

- The API origin is fixed in code; callers cannot supply a redirecting or
  alternate host.
- The account ID is validated and embedded in every resource path. Resource
  reads/deletes use the exact durable Worker ID, D1 UUID, or Vectorize index
  name rather than a name-based search or delete.
- Credentials are obtained only in memory. The production Wrangler path uses
  the authenticated session's `auth token --json` command without putting the
  credential in process arguments, and the existing process runner continues
  to scrub credential-bearing environment variables.
- The API client requests a fresh credential for each call and never writes or
  caches it.
- Redirects are rejected, requests are bounded by an abortable timeout, and
  fetch/runner failures expose only bounded classifications.
- HTTP status failures, malformed JSON, malformed provider identities, and
  immutable Vectorize drift do not include response bodies or credential
  values in thrown errors.
- New test credentials are generated at runtime and are not literal fixture
  values. Focused test output was inspected and contained no generated
  credential or response-body sentinel.
- Core-only boundaries and existing Wrangler command arguments remain
  unchanged. No live account, resource, deployment, or secret was touched.

## Official API references used

- [Cloudflare Workers Beta create/get/delete API](https://developers.cloudflare.com/api/resources/workers/subresources/beta/)
- [Cloudflare D1 API](https://developers.cloudflare.com/api/resources/d1/)
- [Cloudflare Vectorize API](https://developers.cloudflare.com/api/resources/vectorize/)
- [Wrangler `auth token` command](https://developers.cloudflare.com/workers/wrangler/commands/general/)

## Commit

The requested commit completed successfully:

```text
b371390dcbdb4350217ca4db4f3e780a2a454837 feat: add account-safe Cloudflare resource identity
```

## Concerns

- No live authenticated Cloudflare call was made; provider compatibility is
  covered by deterministic injected transport tests only.
- The Worker create/read/delete surface is documented by Cloudflare under its
  Workers Beta API, so live compatibility remains an external follow-up.

## Fix round 1

### Findings addressed

- C1: Worker provider IDs are now restricted to durable 32-character
  hexadecimal IDs. Exact Worker reads require the returned durable `id` to
  equal the requested ID, so a mismatch or name-shaped ID fails before any
  delete request.
- I1: A documented successful DELETE envelope with `success: true`, empty
  `errors`/`messages`, and no `result` is accepted. Malformed envelopes and
  envelopes containing errors remain failures.
- I2: One abort controller and bounded deadline now cover token acquisition,
  fetch, and `response.json()` parsing. The token supplier receives the same
  abort signal, and stalled-token/stalled-body regressions verify timeout
  classification and secret-free errors.
- I3: The `cloudflareApi` and `apiClient` injection escape hatches were
  removed. The provider always verifies the expected account before creating
  the fixed-origin client; only `tokenProvider` and `fetchImpl` remain as test
  seams.
- M1: Unused `getWorker`, `getD1`, and `getVectorize` aliases were removed.

### Files changed

- `provisioning/cloudflare-api.js`
- `provisioning/wrangler-provider.js`
- `test/cloudflare-api.test.js`
- `test/wrangler-provider.test.js`
- This report

### TDD and verification

The new regression tests were first run red:

```text
npm test -- test/cloudflare-api.test.js test/wrangler-provider.test.js
Result: 8 new failures and 31 existing focused tests passed, covering the
expected missing DELETE envelope handling, timeout bounds, Worker identity,
delete gate, and injection-removal behavior.
```

After the minimal implementation:

```text
npm test -- test/cloudflare-api.test.js test/wrangler-provider.test.js
Result: 2 files passed, 39 tests passed.

npm test
Result: 26 files passed, 310 tests passed.

npm run typecheck
Result: exit 0.

node --check provisioning/cloudflare-api.js
node --check provisioning/wrangler-provider.js
Result: exit 0 for both changed provisioning files.

git diff --check
Result: exit 0 with no whitespace errors.
```

### Concerns

- No live provider call or mutation was performed. Cloudflare response
  compatibility remains covered by deterministic injected transport tests.
- The worktree was checked out at the requested HEAD, but its actual branch
  name was `phase5e/meridian-hardening` rather than the `phase5/meridian-hardening`
  name stated in the task. No branch ref was renamed during this fix round.

## Fix round 2

### Finding addressed

- I2: The Cloudflare API deadline already aborts token acquisition, but the
  default `readWranglerToken` → `invoke` → `createProcessRunner` path dropped
  that signal. A hanging `wrangler auth token --json` child could therefore
  outlive the returned `provider_timeout`. `AbortSignal` is now propagated
  through those layers and passed to Node’s supported child-process `spawn`
  cancellation mechanism, which terminates the child and lets the runner
  settle. Safe environment filtering, secret redaction, and all existing
  noninteractive command arguments remain unchanged.

### Files changed

- `provisioning/wrangler-provider.js`
- `test/wrangler-provider.test.js`
- This report

### TDD and verification

The new regressions were first run red:

```text
npm test -- test/wrangler-provider.test.js
Result: 2 new failures and 31 existing tests passed. The default token child
and direct runner remained unsettled because cancellation was not forwarded.
```

After the minimal implementation:

```text
npm test -- test/cloudflare-api.test.js test/wrangler-provider.test.js
Result: 2 files passed, 41 tests passed.

npm test
Result: 26 files passed, 312 tests passed.

npm run typecheck
Result: exit 0.

node --check provisioning/wrangler-provider.js
Result: exit 0.

git diff --check
Result: exit 0 with no whitespace errors.
```

No live Wrangler, Cloudflare, or other provider call was made. The remaining
concern is that live Wrangler profile/keychain behavior remains unexercised;
the cancellation contract is covered through the deterministic process-runner
seam and the default token-provider path.

## Fix round 3

### Finding addressed

- I1: `cloudflare-api.js` previously accepted any successful `DELETE` envelope
  without a `result`, so documented-but-malformed missing-result responses from
  D1 and Vectorize were treated as successful destructive operations. The
  response contract is now endpoint-aware: only Worker DELETE opts into the
  documented no-`result` envelope, while D1 and Vectorize DELETE retain the
  result-required contract. Non-success, error, and malformed envelopes remain
  fail-closed.

### Files changed

- `provisioning/cloudflare-api.js`
- `test/cloudflare-api.test.js`
- This report

### TDD and verification

The two endpoint-specific regressions were first run red:

```text
npm test -- test/cloudflare-api.test.js
Result: exit 1. The suite had 8 passing and 2 failing tests. Both new tests
failed because the missing-result D1 and Vectorize DELETE promises resolved
undefined instead of rejecting with provider_response_invalid.
```

After the minimal endpoint-aware implementation:

```text
npm test -- test/cloudflare-api.test.js
Result: 1 file passed, 10 tests passed. The existing successful missing-result
Worker DELETE test remained green.

npm test -- test/cloudflare-api.test.js test/wrangler-provider.test.js
Result: 2 files passed, 43 tests passed.

npm test
Result: 26 files passed, 314 tests passed.

npm run typecheck
Result: exit 0.

node --check provisioning/cloudflare-api.js
Result: exit 0.

git diff --check
Result: exit 0 with no whitespace errors.
```

No live Wrangler, Cloudflare, or other provider call was made. The remaining
concern is that live response compatibility is still unexercised; the Worker,
D1, and Vectorize envelope distinctions are covered by deterministic injected
transport tests only.
