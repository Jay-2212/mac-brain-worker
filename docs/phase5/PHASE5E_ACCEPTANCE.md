# Meridian Phase 5E Acceptance Evidence

This document records the nonsecret acceptance evidence for the Meridian Core
hardening candidate. The implementation candidate reviewed before this
evidence-only document commit was:

- Integrated Phase 5E base: `af349c0aabb6ca338d7d9e33b53d95ae4c7045ac`
- Reviewed implementation candidate: `38ea0b35dc5e4ed67ebb0725ee867c4f0696a61f`
- Branch: `phase5e/meridian-hardening`
- Draft PR: `Jay-2212/meridian#6`, targeting `main`

The final frozen SHA is the exact branch head after this evidence document is
committed, pushed, reviewed, and covered by exact-head hosted CI. It is not
inferred from a commit message or a local-only test result.

## Final deterministic gates

The following gates pass on the reviewed implementation candidate and are
repeated for the final evidence-document head:

| Gate | Evidence |
| --- | --- |
| Install | `npm ci` passes in hosted CI. |
| Tests | 27 Vitest files, 406 tests pass locally; hosted CI runs the full suite. |
| Syntax/typecheck | `npm run typecheck` passes. |
| Core contract | `node scripts/core-contract-check.mjs`: 6 passed, 0 failures. |
| Core dry-run | Wrangler dry-run recognizes only D1, Vectorize, and Workers AI bindings; no deploy or account mutation occurs. |
| Minimized Core dry-run | The generated Core-only artifact produces a normal Wrangler dry-run with no Telegram or Workflow bindings. |
| Hygiene | Secret, personal-resource, non-Core binding, artifact-boundary, and whitespace checks pass. |
| Dependency audit | `nanoid` is `3.3.18`; `npm audit --json` and `npm audit --omit=dev --json` report zero vulnerabilities. |

## Audit classification

The previous high advisory was `GHSA-2v37-7h3g-55p8` for `nanoid <3.3.18`.
It was reached only through the development chain:

`vitest -> vite -> postcss -> nanoid`

The lockfile now resolves `nanoid@3.3.18`. There are no runtime package
dependencies, and the minimized Core artifact contains no `nanoid`, Vitest, or
Wrangler code.

## Independent review and repairs

A durable GPT-5.6 Luna reviewer inspected the actual base-to-head diff and
returned file/line/reproduction-backed reports. The review covered Cloudflare
ownership and rollback, stale deletion reconciliation, uncertainty and
cancellation, probe cleanup, privacy leakage, Core boundaries, audit exposure,
and unnecessary architecture expansion.

The substantiated findings were repaired and rechecked:

- Symlink and unsupported special entries mark discovery incomplete and
  uncertain, so hidden descendants cannot trigger stale-source deletion.
- Probe cleanup state is persisted before synthetic Core mutation. Primary
  probe work, initial cleanup, and persisted-cleanup retries use bounded
  timeout/abort paths. Failed local removal leaves an opaque idempotent retry
  record.
- Core source deletion does not acknowledge completion while Vectorize cleanup
  rows remain queued.
- The compatible development-only `nanoid` update is applied without a
  dependency modernization wave.

## Provider and boundary evidence

The implementation statically uses account-scoped Cloudflare APIs, exact
provider identities, ownership-ledger checks, and fail-closed rollback paths.
No delete-by-name or implicit infrastructure teardown is part of the Core
document-deletion contract. The Core artifact contains D1, Vectorize, and
Workers AI only; Telegram, Workflow, and Phase 6 orchestration remain outside
this Meridian Core candidate.

No live staging mutation is claimed by this evidence document. Hosted CI and
Wrangler dry-runs are validation evidence, not proof of a live deployment or
provider-side resource lifecycle. Any future live acceptance must use a
randomized, account-pinned, exact-ownership ledger and must retain only
nonsecret statuses and provider IDs.

## Consumer handoff

The canonical consumer contract is
[`INDEXER_CONTROL_PROTOCOL.md`](./INDEXER_CONTROL_PROTOCOL.md). It defines the
versioned `preview`, `index`, `rebuild`, `probe`, `delete-source`, and confirmed
`delete-all` actions, stable classifications, bounded local preview, semantic
probe cleanup, and privacy rules.

This Phase 5E handoff is draft-PR-only: no merge, tag, release, auto-merge, or
Phase 6 action is authorized by this document.
