# Meridian Core Contract / Generalization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a standalone, privacy-safe Meridian Core Worker and versioned contract that downstream indexing can consume without Telegram, Workflows, personal Cloudflare resources, or absolute local paths.

**Architecture:** A Core-only Worker entrypoint under `src/core/worker.js` owns v1 routes and imports only Core modules. Staged D1 generations plus generation-scoped Vectorize IDs keep old active data intact until a complete replacement is committed; stale vectors are filtered by the active-generation join and retried through a cleanup queue. Historical Telegram code remains outside the Core build path for Phase 6 continuity.

**Tech Stack:** Cloudflare Workers, D1/SQLite SQL, Vectorize, Workers AI, Wrangler 4.120.0, Node ESM, Vitest 4.1.10, generated Wrangler bindings.

## Global Constraints

- The authoritative base is `449b35509e28b08478ae2eaf4a5d312294c9e954`; work only on `phase5a/core-contract-generalization` in the isolated worktree.
- Core is optional and must not be required for Local Pattern Search, normal Mac file operations, UI automation, OCR, shell, clipboard, remote connector, or Telegram Send.
- The Core path must not import `WorkflowEntrypoint`, bind `BRAIN_WORKFLOW`, require Telegram secrets, or use `message_logs`.
- API version is `1.0.0`; public versioned data routes use `/api/v1/...`; Core schema version is `2`.
- Core authentication uses a high-entropy `MERIDIAN_CORE_TOKEN` bearer secret and constant-time comparison; missing/blank credentials fail closed.
- Absolute Unix/macOS paths, Windows drive paths, file URLs, traversal, backslashes, null bytes, document contents in diagnostics, vectors in diagnostics, secrets, and raw provider bodies must never cross the Core contract or logs.
- Core owns embedding generation with `@cf/baai/bge-base-en-v1.5`, 768 dimensions, cosine Vectorize metric.
- Ingest retries are idempotent; a repeated ordinal with changed text is rejected; inactive/staging generations are never searchable; old active data survives failed replacement.
- D1 and Vectorize are separate systems. Only the D1 active-generation pointer update is transactional; provider cleanup is queued and retryable.
- Fresh install and Wave-0 upgrade paths must be deterministic, ledgered, and explicit about `rebuild_required` when old absolute-path rows cannot be safely inferred.
- Do not modify Mac Orchestrator, provision Cloudflare resources, merge, tag, publish a release, or implement Phase 6.
- Every implementation/review subagent must explicitly use `gpt-5.6-luna`; include the delegated autonomy rule and inspect all returned changes independently.

---

### Task 1: Core contract primitives, identity, authentication, and manifest

**Files:**
- Create: `src/core/contract.js`
- Create: `src/core/errors.js`
- Create: `src/core/auth.js`
- Create: `src/core/identity.js`
- Create: `src/core/manifest.js`
- Create: `compatibility/meridian-core.json`
- Create: `test/core/contract.test.js`
- Create: `test/core/identity.test.js`
- Create: `test/core/manifest.test.js`

**Interfaces:**
- `src/core/contract.js` exports `API_VERSION`, `RELEASE_VERSION`, `SCHEMA_VERSION`, `CORE_PROFILE`, `EMBEDDING_MODEL`, `VECTOR_DIMENSION`, `VECTOR_METRIC`, `MAX_INGEST_BATCH_SIZE`, `MAX_CHUNK_TEXT_LENGTH`, `MAX_SOURCE_ID_LENGTH`, `MAX_RELATIVE_PATH_LENGTH`, `MAX_GENERATION_LENGTH`, `MAX_QUERY_LENGTH`, and `MAX_TOP_K`.
- `src/core/errors.js` exports `CoreError`, `errorResponse(error)`, `classifyProviderError(provider, operation, error)`, and `safeLogProviderFailure(provider, operation, error)`; no function returns or logs raw provider text.
- `src/core/auth.js` exports `isCoreAuthorized(request, env)` and `requireCoreAuth(request, env)` using `MERIDIAN_CORE_TOKEN` and a length-independent byte comparison.
- `src/core/identity.js` exports `validateSourceIdentity(input)`, `validateGeneration(generation)`, `validateChunkOrdinal(ordinal)`, and async `deriveVectorId(sourceId, generation, ordinal)`; vector IDs are SHA-256-derived and path-free.
- `src/core/manifest.js` exports `CORE_MANIFEST` and `getVersionResponse()`; its values must equal the checked-in JSON manifest.

- [ ] **Step 1: Write failing tests** for exact constants, machine-readable errors, auth-negative cases, path/file-URL rejection, source/generation/ordinal validation, vector-ID path non-inclusion, and manifest/API/schema/model alignment.
- [ ] **Step 2: Run the focused tests** with `npm test -- test/core/contract.test.js test/core/identity.test.js test/core/manifest.test.js`; confirm they fail because the Core modules do not exist.
- [ ] **Step 3: Implement the minimal primitives** with no Cloudflare runtime import and no dependency on legacy handlers.
- [ ] **Step 4: Re-run the focused tests** and confirm all pass without logging or returning secrets/path input.
- [ ] **Step 5: Run `node --check` on the new modules and commit** with `feat: add Meridian Core contract primitives`.

### Task 2: Core schema, migrations, and staged-generation storage

**Files:**
- Modify: `schema.sql`
- Create: `migrations/0001_core_foundation.sql`
- Create: `migrations/0002_core_indexes.sql`
- Create: `src/core/schema.js`
- Create: `src/core/storage.js`
- Create: `src/core/reconciliation.js`
- Create: `test/core/migrations.test.js`
- Create: `test/core/reconciliation.test.js`
- Create or modify: `test/core/core-mocks.js`

**Interfaces:**
- `src/core/schema.js` exports `CORE_SCHEMA_VERSION`, ordered `CORE_MIGRATIONS`, `FRESH_SCHEMA_TABLES`, and `assertSchemaCompatibility(row)`.
- `src/core/storage.js` exports `createCoreStore(env)` with `readMigrationState()`, `beginVersion(input)`, `appendChunks(input)`, `getVersionProgress(sourceId, generation)`, `commitVersion(input)`, `cancelVersion(input)`, `listActiveMatches(ids)`, `deleteSource(sourceId)`, `purgeAll()`, and `listCleanupBatch(limit)`/`recordCleanupResult(...)`.
- `src/core/reconciliation.js` exports `validateBeginInput`, `validateIngestInput`, `validateCommitInput`, and `assertCompleteGeneration(progress)`.
- Tables are Core-owned `sources`, `document_versions`, `document_chunks`, `core_schema_migrations`, `core_runtime_state`, and `vector_cleanup`; SQL contains no Core dependency on `message_logs`.

- [ ] **Step 1: Write failing migration tests** that require deterministic contiguous migrations, fresh schema version 2, Core-only tables, a ledger/runtime row, and an upgrade script that preserves Wave-0 tables while recording `rebuild_required` with the absolute-path identity reason.
- [ ] **Step 2: Write failing reconciliation tests** for begin/append/commit/cancel, repeated identical chunks, changed-text ordinal rejection, incomplete commit rejection, active-generation preservation after a simulated Vectorize failure, and queued stale-vector cleanup.
- [ ] **Step 3: Run the focused migration/reconciliation tests** and confirm failure for missing schema/store behavior.
- [ ] **Step 4: Implement schema and storage** with parameterized SQL, D1 batch/transaction use only for the pointer switch, generation-scoped hashed vector IDs, and explicit cleanup state. Keep legacy tables untouched on upgrade.
- [ ] **Step 5: Re-run focused tests**, then run `npm test -- test/core/migrations.test.js test/core/reconciliation.test.js`; commit with `feat: add staged Core schema and reconciliation storage`.

### Task 3: Core Worker routes, providers, and security behavior

**Files:**
- Create: `src/core/worker.js`
- Create: `src/core/services.js`
- Create: `test/core/worker.test.js`
- Create: `test/core/security.test.js`
- Modify: `test/core/core-mocks.js`

**Interfaces:**
- `src/core/services.js` exports `embedText(ai, text)`, `embedQuery(ai, query)`, `ingestChunks(store, ai, vectorize, input)`, `searchActive(store, ai, vectorize, input)`, `deleteSourceData(store, vectorize, sourceId)`, `purgeCoreData(store, vectorize)`, and `retryCleanup(store, vectorize, limit)`.
- `src/core/worker.js` exports the default Worker `{fetch}` and named `ROUTES`/`handleRequest` only as needed by tests. It must not import `cloudflare:workers`, `src/index.js`, or `src/handlers.js`.

- [ ] **Step 1: Write failing route tests** for `/health`, `/version`, auth-negative protected routes, begin/ingest/commit, search result shape, idempotent delete, explicit purge confirmation, cleanup retry, diagnostics component shape, and generic provider-error classification.
- [ ] **Step 2: Write failing privacy/security tests** proving absolute Unix paths, `/Users/...`, `/tmp/...`, `file:///...`, `file://localhost/...`, Windows drive paths, backslash paths, traversal, and null bytes are rejected before D1/AI/Vectorize calls; prove response/log bodies omit token, content, vector, raw provider body, and path.
- [ ] **Step 3: Run the focused Worker/security tests** and confirm failure because the Core Worker does not exist.
- [ ] **Step 4: Implement the Worker and services** with narrow route dispatch, bounded JSON parsing, safe errors, Core bearer auth, AI embedding, active-generation SQL joins, staged writes, explicit commit, and non-secret diagnostics probes for D1/Vectorize/AI/migrations.
- [ ] **Step 5: Re-run focused tests**, then run all Core tests; commit with `feat: implement Meridian Core v1 Worker`.

### Task 4: Default Core deployment boundary, generated bindings, and CI checks

**Files:**
- Modify: `wrangler.toml`
- Modify: `wrangler.toml.example`
- Modify: `.dev.vars.example`
- Modify: `package.json`
- Modify: `worker-configuration.d.ts` via `npx wrangler types`
- Modify: `.github/workflows/ci.yml`
- Modify: `README.md`
- Create: `test/core/deployment.test.js`

**Interfaces:**
- The default `wrangler.toml` uses `main = "src/core/worker.js"`, generic `meridian-core` resource names/placeholders, D1/Vectorize/AI bindings, and no `[[workflows]]`, `BRAIN_WORKFLOW`, Telegram secret, or historical account-specific D1 UUID.
- `npm run dry-run` is the Core dry-run; `npm run typecheck` syntax-checks every Core module and the legacy test-only path without making legacy code a deployment dependency.
- Deployment tests read the config and dry-run output to prove only Core bindings are present and the Core bundle has no Workflow/Telegram configuration requirement.

- [ ] **Step 1: Write failing deployment tests** for the Core entrypoint, no Workflow/Telegram bindings, no personal resource IDs, Core token naming, example-config hygiene, and package scripts.
- [ ] **Step 2: Run the focused deployment tests** and confirm the existing config fails because it points to `src/index.js` and includes Workflow/personal bindings.
- [ ] **Step 3: Update configuration, scripts, generated types, CI scans, and README** so the default path is Core while legacy Telegram behavior is explicitly historical/Phase 6.
- [ ] **Step 4: Run `npm run dry-run`** and confirm its binding table contains only D1, Vectorize, AI, and no Workflow; run the focused deployment tests.
- [ ] **Step 5: Run `npm run typecheck`, `npm test`, and the tracked-file hygiene checks**; commit with `chore: make Meridian Core the default deployment`.

### Task 5: Contract integration, documentation validation, and handoff evidence

**Files:**
- Modify: `docs/superpowers/specs/2026-08-14-meridian-core-contract-generalization-design.md` only if executable behavior requires a precise correction
- Create: `test/core/handoff-contract.test.js`
- Create: `scripts/core-contract-check.mjs`

**Interfaces:**
- `scripts/core-contract-check.mjs` performs read-only checks for Core route/version/manifest/config alignment and prints safe pass/fail classifications without printing secrets, source paths, document text, vectors, or provider bodies.
- The handoff contract test checks that the single Phase 5A document points to actual source-of-truth files and exact validation commands.

- [ ] **Step 1: Write failing handoff/check-script tests** for API/schema/manifest alignment, documented route existence, exact validation command presence, and no second Phase 5 Core handoff document.
- [ ] **Step 2: Run the focused tests** and confirm the check script is absent or fails against incomplete integration.
- [ ] **Step 3: Implement the read-only checker and narrow documentation corrections**, preserving the single-document boundary.
- [ ] **Step 4: Run the checker, `git diff --check`, and the complete test suite**; commit with `test: codify Meridian Core handoff contracts`.

## Final verification and review gates

After Task 5, run fresh commands from the exact candidate head:

```bash
npm ci
npm test
npm run typecheck
npm run dry-run
node scripts/core-contract-check.mjs
git diff --check
```

Then dispatch a fresh, non-authoring GPT-5.6 Luna reviewer with the complete branch diff and this adversarial checklist: hidden Workflow/Telegram coupling; duplicated/god architecture; privacy leaks; raw provider errors; schema/migration safety; staged replacement and cleanup failure behavior; auth timing/negative cases; compatibility manifest; dead compatibility code; and whether a future agent can understand the Core area without loading the Telegram workflow. Fix every substantive finding, rerun the complete commands, push `phase5a/core-contract-generalization`, open a draft PR to `main`, and wait for hosted CI on the exact final SHA. Add `READY_FOR_PHASE5_INTEGRATION: yes` to the draft PR body only after the exact-head hosted CI is green.
