# Meridian Phase 5 Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Integrate the exact Phase 5A Core contract with Phase 5B provisioning and ship Meridian's canonical privacy-safe one-shot indexer protocol and runner.

**Architecture:** Core deployment values are exposed once through the A compatibility/deployment contract and consumed by a generated B release manifest. The indexer is dependency-free and split into protocol, local file handling, Core client, and serialized runner modules; Mac Orchestrator remains the lifecycle owner.

**Tech Stack:** Node.js ESM, Web Fetch API, Node `fs/promises` and crypto, Vitest, Wrangler `4.120.0`.

## Global Constraints

- Consume API `1.0.0`, schema `2`, `src/core/worker.js`, `schema.sql`, `migrations/`, `MERIDIAN_CORE_TOKEN`, `@cf/baai/bge-base-en-v1.5`, 768 dimensions, cosine.
- Keep Core standalone from `src/index.js`, `src/handlers.js`, Telegram, and Workflows.
- Accept only explicit local source inputs; never default-index home directories.
- Keep absolute paths local; wire payloads, remote IDs, logs, events, and state are path-free.
- Stage replacement and preserve the previous active generation on failure.
- Do not add indexer dependencies to Mac Orchestrator, mutate live Cloudflare resources, merge, tag, release, or publish.

### Task 1: Make the A deployment contract consumable by B

**Files:** `src/core/deployment.js`, `src/core/manifest.js`, `compatibility/meridian-core.json`, `provisioning/core-release-manifest.js`, provisioning tests, runbook/README.

- [ ] Add failing tests that assert the generated release manifest uses the exact A entrypoint, schema, migrations, secret, API/schema/model/vector values, binding names, and Core-only profile.
- [ ] Update the A manifest with safe relative deployment metadata and implement the B manifest generator from that source.
- [ ] Replace legacy provisioning fixtures/runbook examples and add candidate config/digest path assertions.
- [ ] Run the focused contract/artifact/provisioning tests.

### Task 2: Add the immutable indexer protocol and safe file layer

**Files:** `src/indexer/protocol.js`, `src/indexer/files.js`, `test/indexer-protocol.test.js`, `test/indexer-files.test.js`, `docs/phase5/INDEXER_PROTOCOL.md`.

- [ ] Write failing tests for exact wire payloads, route mapping, path/privacy rejection, deterministic discovery/chunking, and explicit skip records.
- [ ] Implement the protocol validators and local file discovery/reader with no external dependencies or default roots.
- [ ] Run the focused protocol/file tests and syntax checks.

### Task 3: Add the Core client and one-shot runner

**Files:** `src/indexer/client.js`, `src/indexer/runner.js`, `src/indexer/index.js`, `test/indexer-runner.test.js`, `package.json`.

- [ ] Write failing tests for no-change no-call behavior, begin/ingest/commit order, batching, cancellation, retry/rebuild, no-overlap, redacted remote errors, and last-known-good state.
- [ ] Implement generic Core client errors, serialized runs, deterministic generations, staged replacement, retry-safe state, and structured progress.
- [ ] Run focused runner tests and full typecheck.

### Task 4: Reconcile documentation and integration checks

**Files:** `README.md`, Core handoff design, `docs/phase5b/PROVISIONING_RUNBOOK.md`, `docs/phase5/INDEXER_PROTOCOL.md`, `test/integration-contract.test.js`.

- [ ] Add failing integration checks for one canonical route/protocol explanation, A/B manifest alignment, no legacy deployment contract, and Mac ownership boundaries.
- [ ] Update links and examples so README, Core handoff, provisioning runbook, and indexer protocol agree.
- [ ] Run the integration checks, Core checker, dry-runs, and hygiene scans.

### Task 5: Independent review, CI, and downstream handoff

- [ ] Dispatch fresh GPT-5.6 Luna reviewers for privacy/security, provisioning ownership, and protocol architecture.
- [ ] Fix substantive P0/P1/P2 findings and rerun the affected tests plus the full verification matrix.
- [ ] Commit, push `phase5/meridian-integrated`, open a draft PR, and wait for CI on the exact final head.
- [ ] Add `READY_FOR_MAC_CONSUMER: yes` only after exact-head CI is green, then create and supervise exactly one GPT-5.6 Luna Mac child.
