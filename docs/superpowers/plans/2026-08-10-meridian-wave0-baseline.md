# Meridian Wave-0 Baseline Reconciliation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Establish an evidence-backed Meridian baseline from the tested repository commit, the authenticated Meridian Cloudflare account, and safe live verification without touching the website account or performing destructive cleanup.

**Architecture:** Treat the checked-in Worker configuration and repository tests as the expected source of truth, then compare them with a read-only Wrangler inventory. Account identity is a hard gate: no deployment, migration, secret write, or resource repair is allowed until the authenticated account is positively identified as the Meridian account. If reconciliation is justified after that gate, use only non-destructive operations against already-identified Meridian resources and verify the deployed version against the tested commit.

**Tech Stack:** Git/GitHub, Node.js/npm, Vitest, Wrangler, Cloudflare Workers, D1, Vectorize, Workers AI, Workflows, and the repository's `scripts/live-smoke.mjs` probe.

## Global Constraints

- Do not work directly on `main`; use `wave0/meridian-baseline`.
- Expected investigated baseline is `f2424c96cf07aafe12290ae33b09c86d1dd5c13c` unless `origin/main` has advanced and the newer head is inspected and selected.
- Do not mutate Cloudflare until authenticated account identity is positively confirmed as the Meridian account.
- Never touch the owner's website account, delete resources/data, rotate secrets, overwrite unknown resources, retire deployments, or rewrite account-wide settings.
- Never print or commit secret values; inventory secret names only.
- Run `npm ci`, `npm test`, `npm run typecheck`, and `npm run dry-run`; do not reconcile live state if an authoritative local check fails.
- Do not redesign Meridian product architecture or begin Phase 5.
- Before completion, run the full verification suite, inspect `git diff`, and run `git diff --check`.

---

### Task 1: Establish the repository and branch baseline

**Files:**
- Inspect: `package.json`, `package-lock.json`, `wrangler.toml`, `wrangler.toml.example`, `schema.sql`, `migrations/0001_add_indexes.sql`, `src/index.js`, `src/handlers.js`, `test/`, `scripts/live-smoke.mjs`, `README.md`, `SECURITY.md`, `instructions.md`, `.github/workflows/`
- Preserve: the pre-existing user edit in `wrangler.toml`

**Interfaces:**
- Consumes: local Git checkout and `origin` remote.
- Produces: dedicated branch `wave0/meridian-baseline`, selected repository commit, and an inventory of repository deployment expectations.

- [x] Confirm the checkout is on `wave0/meridian-baseline` and record `git status --short --branch` without discarding the existing `wrangler.toml` edit.
- [x] Run `git fetch origin` and record `origin/main`, the expected commit, newer commits, tags, and the complete relevant file inventory.
- [x] Read the listed configuration, source, migrations, tests, smoke script, security/deployment docs, and GitHub Actions to derive the expected Worker, bindings, endpoints, secrets, and migration state.

### Task 2: Run the complete offline baseline

**Files:**
- Inspect: `package.json`, `package-lock.json`, `test/`, `src/`, `scripts/live-smoke.mjs`
- Modify only if a genuine Wave-0 reproducibility defect is demonstrated: the narrowest affected source/test/documentation file

**Interfaces:**
- Consumes: selected repository commit and installed dependencies.
- Produces: exact exit codes and output summaries for `npm ci`, `npm test`, `npm run typecheck`, and `npm run dry-run`.

- [x] Run `npm ci` and record the exact result.
- [x] Run `npm test` and record the exact result and test count.
- [x] Run `npm run typecheck` and record the exact result.
- [x] Run `npm run dry-run` and record the exact result, including the generated deployment configuration summary without secrets.
- [ ] If an authoritative check fails, stop live reconciliation, use systematic debugging, and either make a narrow verified fix or report `BLOCKED — REPOSITORY BASELINE FAILURE`.

### Task 3: Verify Cloudflare identity and inventory read-only

**Files:**
- Inspect: `wrangler.toml`, `wrangler.toml.example`, `README.md`, `SECURITY.md`, `src/index.js`, `src/handlers.js`, `scripts/live-smoke.mjs`
- Do not write Cloudflare resources, secrets, deployments, migrations, or account settings in this task.

**Interfaces:**
- Consumes: authenticated Wrangler context and repository deployment identifiers.
- Produces: positively verified account identity, read-only Worker/version/resource inventory, and an expected-vs-observed table.

- [x] Run `npx wrangler whoami` and capture account names/IDs or the precise absence of verifiable identity; do not expose tokens.
- [x] Confirm the account ID against the configured `account_id` only as corroborating evidence, never as identity proof by itself.
- [x] Inventory `mac-brain-worker`, its versions/deployment metadata, the configured D1 database, `mac-brain-index`, `brain-query-workflow`, Workers AI availability, secret names, and routes/domains using read-only commands.
- [x] Classify each item as current, configuration drift, stale deployment, missing, wrong account/context, unverifiable, missing secret name, or schema/migration drift.
- [x] Account identity was positively verified as Meridian; the wrong-account stop condition did not apply.

### Task 4: Reconcile only justified non-destructive Meridian state

**Files:**
- Modify only when required by observed Wave-0 drift: `wrangler.toml`, migration/deployment documentation, or a narrowly defective verification script

**Interfaces:**
- Consumes: passing offline baseline, verified Meridian account, and expected-vs-observed inventory.
- Produces: a tested deployment/resource state with a written record of every live mutation.

- [x] Decide whether reconciliation is necessary; the Worker deploy and secret repair were held because the required `INGEST_TOKEN` value and live URL are not available from a legitimate configured source.
- [ ] Deploy only the tested current Meridian commit to the already-identified `mac-brain-worker` after the required secret source is supplied.
- [x] Apply only checked-in migrations to the clearly identified `mac-brain-db`; `0001_add_indexes.sql` was applied remotely and no data was deleted or rewritten.
- [x] Repair only unambiguous bindings/configuration or create a missing Meridian-specific resource when its purpose and identity are proven; no resource creation or binding repair was necessary.
- [ ] Restore secret names only when secure values are already legitimately available; no secret mutation or rotation was attempted.

### Task 5: Perform real staging verification

**Files:**
- Inspect: `scripts/live-smoke.mjs`, `src/index.js`, `src/handlers.js`
- Modify only if the smoke script gives objectively false success or cannot verify an existing baseline contract.

**Interfaces:**
- Consumes: reconciled live URL, repository-provided environment variables, and non-secret diagnostics credentials.
- Produces: exact live probe results and a bounded statement of what the smoke test does and does not prove.

- [ ] Verify the Worker is reachable and invalid/missing authentication fails closed.
- [ ] Verify authenticated read-only diagnostics/search behavior, D1 reachability, Vectorize reachability, Workers AI path where safely supported, Workflow binding presence, required secret-name presence, and deployment version/timestamp correspondence.
- [x] Run `npm run smoke:live` without credentials to confirm the opt-in guard; it exited 0 after explicitly skipping live probes because the URL and token environment variables were absent.
- [ ] State explicitly that read-only smoke does not prove ingestion, deletion, or Telegram delivery unless the implementation actually exercises those paths.

### Task 6: Final evidence and baseline handoff

**Files:**
- Inspect: full `git diff`, `git diff --check`, `git status`, branch and commit history
- Include in the branch only verified narrow corrections and the plan/report artifact required by the workflow.

**Interfaces:**
- Consumes: offline and live evidence from Tasks 1–5.
- Produces: clean reproducible branch state, exact baseline commit, tag decision, and the requested final report.

- [ ] Perform the self-review for account safety, wrong-account classification, source/deployment correspondence, secret exposure, smoke-test scope, Phase-5 drift, and destructive operations.
- [ ] Run the complete final verification commands again after any repository correction.
- [ ] Inspect the complete diff and run `git diff --check`.
- [ ] Commit only necessary repository corrections; if no explicit tag convention exists, report the exact commit to tag and do not invent public semver meaning.
