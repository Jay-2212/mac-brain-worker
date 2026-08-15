# Phase 5E Meridian Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Harden the exact Meridian Phase 5 integrated candidate into a safe, consumer-friendly Core/indexer/provisioning release candidate.

**Architecture:** Extend the existing Wrangler provider and transaction ledger with a thin account-scoped Cloudflare API transport for exact Worker/D1/Vectorize identity. Extend the existing indexer runner with explicit scan completeness and state-v2 reconciliation, then expose all user actions through the existing one-shot executable and Core routes. Keep Core independent from Telegram/Workflow and keep all secret/path handling local and bounded.

**Tech Stack:** Node.js ESM, Vitest 4, Wrangler 4.120.0, Cloudflare Workers/D1/Vectorize/Workers AI, JSON stdin/stdout control protocol.

## Global Constraints

- Start from exact `af349c0aabb6ca338d7d9e33b53d95ae4c7045ac`; final branch is `phase5e/meridian-hardening` targeting `main`.
- Do not merge, tag, release, push directly to `main`, or enable auto-merge.
- Core owns only Core/provisioning/indexer/protocol/index state; no Telegram or Workflow binding may enter the Core artifact.
- Never log, persist, commit, or pass as an unrelated process argument any Cloudflare token, Core token, provider raw body, document content, vector, or absolute local root.
- Worker creation and verification precede D1/Vectorize mutation; ambiguous ownership fails closed.
- Rollback/deletion uses exact recorded provider identity and fresh ownership proof; never delete by matching name alone.
- A local absence can trigger remote deletion only after a complete, trustworthy, uncancelled scan of the relevant explicit selection.
- Rebuild preserves the last active remote generation until replacement commit.
- Live acceptance, if possible, uses randomized synthetic staging resources only and exact cleanup.

---

### Task 1: Account-safe Cloudflare transport and provider identity

**Files:**
- Create: `provisioning/cloudflare-api.js`
- Modify: `provisioning/wrangler-provider.js`
- Test: `test/cloudflare-api.test.js`
- Test: `test/wrangler-provider.test.js`

**Interfaces:**
- Consumes: existing `createProcessRunner`, `createWranglerProvider`, account identity, and injected `fetchImpl`/token supplier.
- Produces: `createCloudflareApiClient({ accountId, tokenProvider, fetchImpl, fetchTimeoutMs })`, `provider.reserveWorker`, `provider.inspectWorkerByProviderId`, `provider.deleteWorkerByProviderId`, `provider.inspectD1ByProviderId`, `provider.deleteD1ByProviderId`, `provider.inspectVectorizeByProviderId`, and `provider.deleteVectorizeByProviderId`.

- [ ] **Step 1: Write failing transport tests** for fixed-origin requests, account path binding, redirect rejection, timeout classification, status/body redaction, JSON validation, and ephemeral token use.
- [ ] **Step 2: Run the focused transport tests** with `npm test -- test/cloudflare-api.test.js`; verify they fail because the transport and methods do not exist.
- [ ] **Step 3: Implement the minimal fixed-origin JSON transport** with `Authorization` supplied only in memory, bounded timeout, no raw response body in thrown errors, and exact account/provider paths.
- [ ] **Step 4: Add failing provider tests** for Worker create/read identity, ambiguous create, exact Worker/D1/Vectorize deletion, and immutable Vectorize attributes.
- [ ] **Step 5: Run the focused provider tests** and verify the missing methods fail for the intended reasons.
- [ ] **Step 6: Wire the existing Wrangler provider** to obtain a short-lived token from the authenticated Wrangler session through the injected runner, and implement the exact-ID provider methods without changing the existing noninteractive resource commands.
- [ ] **Step 7: Run focused provider tests and typecheck**; confirm no test output contains token or response body data.
- [ ] **Step 8: Commit** with `git add provisioning test && git commit -m "feat: add account-safe Cloudflare resource identity"`.

### Task 2: Transaction ledger, create/resume, and exact rollback

**Files:**
- Modify: `provisioning/ledger.js`
- Modify: `provisioning/provisioner.js`
- Modify: `test/provisioner.test.js`
- Modify: `test/provisioning-ledger.test.js`
- Modify: `test/wrangler-provider.test.js`

**Interfaces:**
- Consumes: Task 1 exact provider identity methods and current `provision`/`rollback` contracts.
- Produces: durable ledger records for Worker IDs and exact resource IDs; safe create, resume, and rollback behavior.

- [ ] **Step 1: Add failing tests** for clean creation, name collision, ambiguous create, account change, crash/resume at each mutation boundary, exact-ID deletion, pre-existing protection, failed rollback, interrupted rollback, retries, and idempotency.
- [ ] **Step 2: Run the provisioning test subset** and verify each new test fails against the current name-only/unsupported reservation behavior.
- [ ] **Step 3: Update ledger normalization and integrity validation** to retain only bounded nonsecret provider identities and mutation classifications, including Worker durable ID.
- [ ] **Step 4: Update provisioning order** to reserve and verify the Worker before D1/Vectorize, record each successful create before the next mutation, and fail closed on ambiguous outcomes.
- [ ] **Step 5: Update rollback** to fresh-read exact provider IDs, delete only a matching transaction-owned resource, record interrupted/failed cleanup without guessing, and treat exact absence idempotently.
- [ ] **Step 6: Run the focused provisioning tests** and then `npm test -- test/provisioner.test.js test/provisioning-ledger.test.js test/wrangler-provider.test.js`.
- [ ] **Step 7: Commit** with `git add provisioning test && git commit -m "fix: make provisioning ownership and rollback exact"`.

### Task 3: Complete-scan indexer state and deleted-file reconciliation

**Files:**
- Modify: `src/indexer/files.js`
- Modify: `src/indexer/runner.js`
- Modify: `src/indexer/protocol.js`
- Modify: `src/indexer/client.js`
- Modify: `test/indexer-files.test.js`
- Modify: `test/indexer-runner.test.js`
- Modify: `test/indexer-client.test.js`

**Interfaces:**
- Consumes: existing `discoverFiles`, `readIndexableFile`, `runOnce`, `createCoreClient`, and `derivedSourceId`.
- Produces: scan metadata with completeness/uncertainty, state version 2 with scope identity, and safe idempotent remote deletion/retry.

- [ ] **Step 1: Add failing discovery tests** for permission-denied traversal, transient discovery/read errors, selected-root disappearance, observed unsupported files, and complete traversal metadata.
- [ ] **Step 2: Run the focused discovery tests** and verify they fail because discovery currently returns no completeness signal.
- [ ] **Step 3: Add failing runner tests** for genuine deletion after a complete scan, no deletion for uncertainty/cancellation, remote-delete failure and retry, selection expansion/contraction, root identity change, and last-known-good rebuild.
- [ ] **Step 4: Run the focused runner tests** and confirm the current runner neither tracks scope/completeness nor deletes missing sources.
- [ ] **Step 5: Implement discovery metadata and state-v2 validation/migration**; retain legacy state without using it for destructive reconciliation.
- [ ] **Step 6: Implement conservative reconciliation** scoped by scope identity and explicit selection, removing local state only after Core delete acknowledgement and leaving retryable state on any failure.
- [ ] **Step 7: Extend protocol counts/events and client response handling** with bounded deletion/reconciliation classifications and the existing Core delete route.
- [ ] **Step 8: Run all indexer tests and typecheck**; inspect emitted events for path/token/content leakage.
- [ ] **Step 9: Commit** with `git add src/indexer test && git commit -m "fix: reconcile deleted files only after complete scans"`.

### Task 4: Versioned control contract, preview, probe, and data deletion

**Files:**
- Modify: `scripts/indexer.mjs`
- Modify: `src/indexer/client.js`
- Modify: `src/indexer/protocol.js`
- Modify: `src/core/worker.js`
- Modify: `src/core/services.js`
- Create: `docs/phase5/INDEXER_CONTROL_PROTOCOL.md`
- Create: `test/indexer-control.test.js`
- Modify: `test/core/worker.test.js`
- Modify: `test/core/handoff-contract.test.js`

**Interfaces:**
- Consumes: Task 3 state/client/control primitives and existing Core `/version`, `/diagnostics`, `/api/v1/search`, `/api/v1/sources/delete`, `/api/v1/cleanup`, and `/api/v1/purge` seams.
- Produces: control protocol version `1.0.0` with actions `preview`, `index`, `rebuild`, `probe`, `delete-source`, and confirmed `delete-all`.

- [ ] **Step 1: Add failing control tests** for explicit action/version validation, preview with zero network calls, bounded preview counts, index/rebuild delegation, safe output, and old-input compatibility.
- [ ] **Step 2: Add failing probe/delete tests** for real version/diagnostics/search/cleanup, cleanup failure classification, per-scope deletion, explicit delete-all confirmation, local-state persistence, and infrastructure non-deletion.
- [ ] **Step 3: Add failing Core route tests** for explicit purge confirmation and idempotent data deletion without Telegram/Workflow bindings.
- [ ] **Step 4: Run the focused control/Core tests** and verify the missing action/route behavior fails correctly.
- [ ] **Step 5: Implement the single executable control dispatcher** using the existing client and runner; keep synthetic probe text and secrets out of logs, outputs, and state.
- [ ] **Step 6: Implement preview and the real semantic probe** with bounded result classifications and guaranteed cleanup attempts.
- [ ] **Step 7: Add the confirmed delete-all protocol request and Core route** while preserving exact source deletion and remote vector cleanup semantics.
- [ ] **Step 8: Document the frozen contract** with JSON request/result shapes, exit codes, privacy rules, and deterministic classifications.
- [ ] **Step 9: Run focused tests, full tests, and typecheck**; inspect the minimized Core artifact boundary.
- [ ] **Step 10: Commit** with `git add scripts src docs test && git commit -m "feat: freeze Meridian Phase 5 control contract"`.

### Task 5: Audit classification, hygiene gates, and acceptance evidence

**Files:**
- Modify: `package-lock.json` only if the compatible transitive fix is applied
- Modify: `package.json` only if a direct override is required and justified
- Create: `docs/phase5/PHASE5E_ACCEPTANCE.md`
- Modify: `.github/workflows/ci.yml` only for focused deterministic gates required by the hardening contract
- Test: existing full suite and scripts

**Interfaces:**
- Consumes: Tasks 1–4 and current exact candidate scripts.
- Produces: precise npm audit classification, nonsecret acceptance checklist, and reproducible local gates.

- [ ] **Step 1: Capture current audit evidence** with `npm ls nanoid --all`, `npm explain nanoid`, `npm audit --json`, and minimized-artifact dependency inspection.
- [ ] **Step 2: If `nanoid` remains dev-only and the compatible `3.3.18` transitive update is safe, update only the lockfile resolution**; otherwise document the exact residual risk without modernization.
- [ ] **Step 3: Add failing hygiene tests** for token/error/provider-body/root/content/vector redaction and Core-only artifact imports.
- [ ] **Step 4: Implement only the focused gates and acceptance evidence document**; do not add unrelated dependency or CI changes.
- [ ] **Step 5: Run `npm ci`, full `npm test`, `npm run typecheck`, Core and minimized dry-runs, contract check, hygiene scan, and `git diff --check`.
- [ ] **Step 6: Commit** with `git add docs package-lock.json package.json .github test && git commit -m "docs: record Phase 5E acceptance evidence"`.

### Task 6: Fresh Meridian adversarial review and bounded repair

**Files:**
- Review: full branch diff from `af349c0aabb6ca338d7d9e33b53d95ae4c7045ac`
- Modify: only files covered by a substantiated reviewer finding
- Test: the affected focused suite plus the complete required gates

**Interfaces:**
- Consumes: complete Task 1–5 branch, acceptance document, and current Cloudflare contract evidence.
- Produces: a clean fresh Luna review or an explicit bounded repair/re-review record.

- [ ] **Step 1: Run the fresh adversarial reviewer** against the whole branch, attacking provider ownership/rollback, stale deletion, uncertainty, rebuild/cancel, probe cleanup, privacy, Core boundaries, and unnecessary architecture.
- [ ] **Step 2: Record every Critical/Important finding** with file/line/reproduction evidence; minor observations go into the acceptance document.
- [ ] **Step 3: Dispatch at most one narrowly scoped repair wave** for substantiated findings, using tests first and a scoped fresh re-review.
- [ ] **Step 4: Re-run all required gates and inspect the final diff** for Phase-6 Telegram scope.
- [ ] **Step 5: Commit any reviewed repair** with a focused message.

### Task 7: Live synthetic acceptance, exact-head CI, and freeze handoff

**Files:**
- Modify: `docs/phase5/PHASE5E_ACCEPTANCE.md` with nonsecret evidence only
- Create: local protected staging ledger outside the repository if live acceptance is available

**Interfaces:**
- Consumes: reviewed candidate, authenticated Wrangler session, and current Cloudflare account capability/inventory.
- Produces: exact final SHA, exact-head hosted CI evidence, live staging result/limitation, cleanup proof, and a frozen Mac handoff.

- [ ] **Step 1: Inspect account identity and inventory** before any live mutation; prove randomized staging names are absent and that no paid capability is required.
- [ ] **Step 2: If all safety conditions hold, run the synthetic provision → migrate → deploy → health/version/diagnostics → auth-negative → ingest/search → delete-source → purge → exact teardown journey** and retain only nonsecret IDs/statuses.
- [ ] **Step 3: If account capability blocks a step, record the exact nonsecret provider limitation and classify it as code defect or external limitation; do not fabricate success.
- [ ] **Step 4: Push `phase5e/meridian-hardening`, open a new draft PR targeting `main`, and wait for exact-head hosted CI.
- [ ] **Step 5: Fix any CI failure through a reviewed focused change and re-run exact-head CI.
- [ ] **Step 6: Freeze `MERIDIAN_PHASE5E_SHA` and write the concise consumer handoff containing the control contract and exact evidence.

