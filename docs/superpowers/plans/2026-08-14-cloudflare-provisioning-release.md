# Cloudflare Provisioning and Release Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an ownership-safe, deterministic Phase 5B Cloudflare provisioner and immutable candidate verification path without changing the Phase-5A Core API or schema.

**Architecture:** A narrow release manifest feeds a transaction orchestrator. An injected provider interface owns Cloudflare operations; the real adapter invokes the pinned Wrangler binary through a named OAuth profile, while tests use a failure-injecting fake. A nonsecret ledger is persisted atomically after each state transition, and rollback is authorized only by exact provider IDs and transaction-owned records.

**Tech Stack:** Node.js ESM, Node built-in `crypto`, `fs`, `child_process`, and `path`, pinned Wrangler 4.120.0, Vitest 4.1.10, existing JavaScript Worker repository.

## Global Constraints

- Use the exact authoritative base `449b35509e28b08478ae2eaf4a5d312294c9e954` and branch `phase5b/cloudflare-provisioning-release`.
- Do not edit Phase-5A Core source, API, schema, source identity, reconciliation, or deployment split.
- Never delete a pre-existing resource merely because its name matches; require exact recorded provider IDs and transaction ownership.
- Never persist or log Cloudflare credentials, Core bearer values, raw provider bodies, or absolute local source paths.
- Do not provision or require Telegram, Workflow, bot, webhook, authorized-user, or Workflow-binding resources.
- Do not create a stable tag, stable release, merge to `main`, or claim production readiness.
- Use TDD: every production behavior starts with a failing focused test and is followed by a fresh passing run.
- Use deterministic fake-provider tests for mutation failures; no live Cloudflare mutation occurs on this independent branch.

---

### Task 1: Release manifest and candidate verification

**Files:**
- Create: `provisioning/contract.js`
- Create: `test/provisioning-contract.test.js`

**Interfaces:**
- `validateReleaseManifest(input) -> normalizedManifest`
- `canonicalJson(value) -> string`
- `sha256Text(value) -> 'sha256:<64 lowercase hex>'`
- `createCandidate({ manifest, transactionId, accountId, resources, configDigest, deployment }) -> candidate`
- `verifyCandidate(candidate, expected) -> { ok: true, candidateDigest }`

- [ ] **Step 1: Write failing manifest tests** for required release/API/schema/profile/AI/compatibility/digest fields, relative paths, legal resource prefixes, and rejection of Telegram/Workflow names or bindings.
- [ ] **Step 2: Run `npm test -- test/provisioning-contract.test.js`** and confirm failure is caused by missing manifest/candidate exports.
- [ ] **Step 3: Implement strict normalization and canonical hashing** with no dependencies. Sort object keys for digests, reject absolute paths and forbidden modules, require Vectorize dimensions to equal the declared AI vector dimensions, and keep account/resource IDs out of the reusable input manifest.
- [ ] **Step 4: Add failing candidate tamper tests**, then implement candidate construction and verification over canonical JSON excluding only the candidate digest field; require the exact deployed Worker name/version binding.
- [ ] **Step 5: Run the focused test file and the existing 53-test suite.**
- [ ] **Step 6: Commit** `feat: add versioned Meridian release contract`.

### Task 2: Nonsecret transaction ledger and one-shot secret handoff

**Files:**
- Create: `provisioning/ledger.js`
- Create: `provisioning/secrets.js`
- Create: `test/provisioning-ledger.test.js`

**Interfaces:**
- `createLedger({ transactionId, manifest, account, inventory, now }) -> ledger`
- `recordMutation(ledger, mutation) -> ledger`
- `persistLedger(path, ledger, sensitiveValues) -> void`
- `loadLedger(path) -> ledger`
- `rollbackRecord(ledger, patch) -> ledger`
- `withGeneratedBearerSecret(consumer, options) -> Promise<result>`
- `writeEphemeralSecretsFile({ name, value }) -> { secretFilePath, cleanup }`

- [ ] **Step 1: Write failing tests** for ledger shape, atomic persistence, mode `0600`, secret-key/value rejection, and no absolute path/raw provider body persistence.
- [ ] **Step 2: Run the focused tests** and confirm the expected missing-module failure.
- [ ] **Step 3: Implement ledger transitions** for pre-existing resources, create intents, created resources, mutations, migrations, candidate/deployment, validation, failure, and rollback. Persist a new file through a sibling temporary file and rename; never include secret values.
- [ ] **Step 4: Write failing one-shot secret tests** for cryptographic length, exactly-once transfer, byte-buffer cleanup, and absence from result/ledger material.
- [ ] **Step 5: Implement the secret helper** using Node `randomBytes`, an injected consumer, and no output side effects.
- [ ] **Step 6: Run focused and existing tests, then commit** `feat: add nonsecret transaction ledger and secret boundary`.

### Task 3: Candidate Wrangler config and redacting provider adapter

**Files:**
- Create: `provisioning/config.js`
- Create: `provisioning/wrangler-provider.js`
- Create: `test/wrangler-provider.test.js`

**Interfaces:**
- `materializeResourceNames(manifest, transactionId) -> { worker, d1, vectorize }`
- `renderBootstrapConfig({ manifest, accountId, workerName }) -> { text, config }` (account-pinned config before resource creation)
- `renderCandidateConfig({ manifest, accountId, resources }) -> { text, digest }` (the ephemeral config is written as a child of the selected source root)
- `createWranglerProvider({ binary, cwd, profile, runner, expectedAccountId }) -> provider`
- `provider.identify()`, `provider.inspectCapabilities()`, `provider.inventory(names)`
- `provider.reserveWorker({ workerName, transactionId, configPath })` (must be an atomic create/reservation; current Wrangler adapter intentionally omits it)
- `provider.createD1(name, binding)`, `provider.createVectorize(name, dimensions, metric)`
- `secretSink({ name, value }) -> { secretFilePath, cleanup }` (the value is transferred once and never persisted)
- `provider.applyMigrations({ dbName, schemaPath, migrationsDir, configPath })`
- `provider.uploadCandidate({ configPath, workerName, secretFilePath, message })`
- `provider.deployCandidate({ workerName, versionId, message })`
- `provider.inspectCandidate({ workerName, versionId })`
- Optional atomic cleanup hooks: `provider.deleteD1ByProviderId(...)`, `provider.deleteVectorizeByProviderId(...)`; the pinned Wrangler adapter intentionally provides neither because its CLI delete commands accept names only.

The provisioner verifies the bootstrap config before early provider calls, cross-checks resumed candidate resources including immutable Vectorize attributes, accepts only UUID-form Worker versions, requires the provider to attest the exact requested migration set as applied, and fails closed on uncertain migrations unless the provider attests durable retry safety.

- [ ] **Step 1: Write failing config/provider tests** for exact binding identifiers, account pinning, absence of Workflow/Telegram entries, unique-name materialization, ephemeral secrets-file transfer, noninteractive create/delete/migration flags, immutable upload/deploy commands, and safe errors without provider raw bodies.
- [ ] **Step 2: Run the focused tests** and confirm they fail before implementation.
- [ ] **Step 3: Implement config rendering** as ephemeral JSON/JSONC-compatible Wrangler config containing only the Core contract's Worker, D1, Vectorize, AI, secret name, schema, and migration information. Do not edit `wrangler.toml`.
- [ ] **Step 4: Implement the subprocess runner** without a shell. Capture output only when parsing a known structured result; discard provider stderr and throw stable operation/exit-code errors. Send secrets through stdin, never args.
- [ ] **Step 5: Implement current Wrangler command mapping** using `d1 create --update-config=false`, `vectorize create --json --update-config=false`, `d1 execute --remote`, `d1 migrations apply --remote`, `versions upload`, and `versions deploy <id>@100 --yes`.
- [ ] **Step 6: Run focused, existing, syntax, and exact-config dry-run checks; commit** `feat: add ownership-scoped Wrangler provider adapter`.

### Task 4: Transaction orchestrator and rollback engine

**Files:**
- Create: `provisioning/provisioner.js`
- Create: `test/provisioner.test.js`

**Interfaces:**
- `provision({ manifest, transactionId, provider, ledgerStore, secretSink, validationRunner, clock }) -> Promise<{ ledger, candidate }>`
- `rollback({ ledger, provider, ledgerStore }) -> Promise<ledger>`
- `resume({ ledger, ...same options }) -> Promise<{ ledger, candidate }>` through the same `provision` entry point.

- [ ] **Step 1: Write failing clean-flow tests** for capability inspection, pre-existing snapshot, D1 then Vectorize creation, one-shot secret sink, ordered migrations, immutable deployment, validation recording, and nonsecret result.
- [ ] **Step 2: Run the focused tests** and confirm the missing orchestrator behavior.
- [ ] **Step 3: Implement the happy path** with a persisted ledger transition after every external mutation, a resource-bound config before upload, and a final candidate bound to the exact deployed Worker version after inspection.
- [ ] **Step 4: Write failure-injection tests** for D1, Vectorize, secret, migration, and deployment failures; add collision and interrupted-create tests.
- [ ] **Step 5: Implement fail-closed collision/retry semantics**. A recorded resource resumes by exact ID; an unrecorded exact-name resource after an interrupted create is uncertain and blocks rather than being adopted or deleted.
- [ ] **Step 6: Write rollback tests** for pre-existing resources, similar names, owned resources, repeated rollback, and partial rollback failure.
- [ ] **Step 7: Implement exact-ID ownership checks and idempotent rollback**; preserve Worker deletion as an explicit opt-in operation rather than deleting a deployment by name.
- [ ] **Step 8: Run focused and full tests, then commit** `feat: add transactional Cloudflare provisioning orchestration`.

### Task 5: Provisioning CLI and documentation

**Files:**
- Create: `scripts/provision.mjs`
- Create: `docs/phase5b/PROVISIONING_RUNBOOK.md`
- Modify: `package.json` only if a script alias is needed
- Create: `test/provision-cli.test.js` if CLI behavior needs process-level coverage

- [ ] **Step 1: Write failing CLI tests** for `--help`, read-only `--inspect`, mutation opt-in, rollback opt-in, safe errors, and no credential output.
- [ ] **Step 2: Implement CLI parsing** with no new dependency. Require an explicit `--allow-live-mutation` for provision/rollback; make inspect read-only; accept manifest, profile, transaction, state, and source-root paths.
- [ ] **Step 3: Document** the manifest contract, state location, OAuth-profile setup, read-only inspection, explicit mutation gate, rollback guarantees, live-evidence boundary, no Telegram/Workflow scope, and exact commands used for local verification.
- [ ] **Step 4: Run all tests, `npm run typecheck`, `node --check scripts/provision.mjs`, `npm run dry-run`, and CLI help/inspect checks; commit** `feat: document and expose Phase 5B provisioning workflow`.

### Task 6: Independent review, final verification, and handoff

**Files:**
- Modify only files required by verified review findings.

- [ ] **Step 1: Run the full verification matrix** and record fresh exit codes, test counts, exact branch SHA, and the fact that no live mutation occurred.
- [ ] **Step 2: Spawn a fresh GPT-5.6 Luna reviewer** with high reasoning to attack deletion ownership, names, token persistence/logging, provider raw-body leaks, rollback/retry, abstraction size, dependencies, and forbidden coupling.
- [ ] **Step 3: Inspect the reviewer’s actual diff/findings**, write a failing regression test for each substantive issue, fix it, and rerun the full matrix.
- [ ] **Step 4: Commit the reviewed result**, push `phase5b/cloudflare-provisioning-release`, open a draft PR to `main`, and wait for CI on the exact final head.
- [ ] **Step 5: Record the exact B SHA, PR, CI, manual/provider gaps, and the current Phase-5A readiness state.**
- [ ] **Step 6: Only after exact A readiness and independent Core inspection, create the Meridian Integration durable thread with the exact A/B SHAs and contracts; remain responsible for inspecting and correcting that child and for reporting the recursively required downstream state.**
