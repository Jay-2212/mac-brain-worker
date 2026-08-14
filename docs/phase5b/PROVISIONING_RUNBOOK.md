# Phase 5B Provisioning Runbook

This runbook describes the independent Cloudflare provisioning machinery. It is a staging/candidate workflow, not a production release procedure.

## Scope and safety

The provisioner consumes a `meridian-release-manifest` and creates transaction-specific D1, Vectorize, and Worker candidate resources. It does not edit `wrangler.toml`, inspect Core internals, provision Telegram, or provision Workflow resources. The release manifest must provide the actual Phase-5A Core secret name, entrypoint, schema, migrations, API/schema versions, compatibility range, model, and source digest.

The default CLI operation is read-only inspection. Provisioning and rollback require `--allow-live-mutation` on the same invocation. No live mutation was performed while building this branch.

## Authentication

Use a named Wrangler OAuth profile bound to the Meridian project directory. Supply that bound directory explicitly with `--auth-directory`; the adapter verifies the profile/directory binding before identity. The profile and the explicit `account_id` in the generated candidate config are the account boundary. Do not place `CLOUDFLARE_API_TOKEN`, API keys, or Core bearer values in this repository, a manifest, a ledger, a command argument, or a support artifact.

The repository pins Wrangler to `4.120.0`. Run commands through the project installation after `npm ci`; do not silently switch to a global or latest binary. The current Cloudflare API documents a beta Create Worker endpoint, but the pinned Wrangler adapter does not expose it and this branch does not read raw OAuth/API tokens. Consequently, the CLI intentionally stops with `worker_reservation_unsupported` before D1/Vectorize mutation until an account-scoped provider implements the atomic reservation hook.

## Read-only inspection

From the Meridian checkout:

```sh
npm ci
npm run provision -- --inspect --profile meridian --auth-directory <meridian-checkout> --account-id ACCOUNT_ID_32_HEX
```

Inspection checks the authenticated account context, Workers permission evidence, D1 and Vectorize list access, and the Workers AI model catalog. It inventories names and nonsecret provider identifiers. Account-specific quota and billing state remain explicit provider evidence; the tool does not infer them from a successful dry run.

Resources from earlier releases are pre-existing resources. They are not Phase-5 transaction resources and must never be selected for rollback.

Before provisioning, compute the digest from the exact source/artifact root that the manifest describes:

```sh
npm run provision -- --artifact-digest --source-root /path/to/core-artifact
```

The returned digest must be the manifest's `artifact.sourceDigest`. The digest excludes generated dependency/config directories and dotenv/private-key files so credentials cannot enter the release identity.

Generate the B manifest from the actual Phase-5A Core contract and minimized
Core artifact:

```sh
npm run provision -- --core-manifest --source-root <core-artifact-root>
```

## Manifest contract

The minimum shape is:

```json
{
  "kind": "meridian-release-manifest",
  "manifestVersion": 1,
  "releaseVersion": "5A.1.0",
  "apiVersion": "1.0.0",
  "schemaVersion": 2,
  "profile": { "name": "core", "modules": ["core", "semantic-search"] },
  "workersAI": { "model": "@cf/baai/bge-base-en-v1.5", "vectorDimensions": 768 },
  "compatibility": {
    "macOrchestrator": { "min": "1.0.0", "max": "1.x" },
    "migrations": { "min": 2, "max": 2 }
  },
  "worker": {
    "namePrefix": "meridian-core",
    "entrypoint": "src/core/worker.js",
    "compatibilityDate": "2026-08-14",
    "bindings": { "d1": "DB", "vectorize": "VECTOR_INDEX", "ai": "AI" },
    "credentialSecretName": "MERIDIAN_CORE_TOKEN"
  },
  "resources": {
    "d1": { "namePrefix": "meridian-core-db" },
    "vectorize": { "namePrefix": "meridian-core-index", "dimensions": 768, "metric": "cosine" }
  },
  "migrations": { "schemaPath": "schema.sql", "directory": "migrations" },
  "artifact": { "sourceDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
}
```

The digest in a real candidate must be computed from the exact minimized Core artifact. The generated manifest points to `src/core/worker.js`, `schema.sql`, `migrations/`, and `MERIDIAN_CORE_TOKEN`. Provisioning requires the source root and rejects digest drift before provider mutation. Manifest validation rejects absolute paths, Telegram/Workflow references, unknown fields, invalid binding identifiers, illegal names, and model/vector dimension drift.

## Candidate provisioning

Provisioning requires a stable transaction ID. Reuse the same ID to resume a recorded partial transaction; changing it intentionally creates a new ownership namespace.

```sh
npm run provision -- \
  --provision \
  --manifest path/to/core-release-manifest.json \
  --source-root path/to/core-artifact \
  --transaction tx-2026-08-14-candidate-001 \
  --profile meridian \
  --auth-directory <meridian-checkout> \
  --account-id ACCOUNT_ID_32_HEX \
  --allow-live-mutation
```

The CLI creates an ephemeral account-pinned bootstrap Wrangler config under the source root before capability reads, inventory, or D1/Vectorize creation, then creates a second resource-bound config after the provider IDs are known; both are removed in a `finally` block. The provisioner realpath-verifies each config file and requires its resolved Worker entrypoint, schema, and migration directory to match the selected artifact root exactly, so relative paths cannot upload code outside the hashed artifact. It also creates a private mode-0600 secrets file for the immutable upload and removes it after the transaction. The ledger is written to an explicit nonsecret state path. The pinned Wrangler adapter does not provide an atomic Worker reservation, so the live `--provision` path stops with `worker_reservation_unsupported` before creating D1 or Vectorize; a provider/API adapter implementing the reservation hook is required for controlled live staging.

The transaction order is:

1. identify the account and write an ephemeral account-pinned bootstrap config;
2. inspect product capabilities and snapshot current relevant resources through that config;
3. atomically reserve the unique Worker name through a provider hook, or fail closed before any resource mutation;
4. create uniquely named D1 and Vectorize resources with durable create intents/results through that config;
5. materialize, read back, and digest the Core-only resource-bound config with the exact provider IDs;
6. deliver the generated Core bearer once to the private ephemeral secrets-file sink;
7. apply schema and ordered migrations;
8. upload a Worker version with `--secrets-file`, then deploy that exact UUID-form version at 100%;
9. inspect the deployed version and require the exact version ID plus Worker name, construct the final candidate bound to that deployment, then run an injected validation suite when supplied;
10. persist only nonsecret candidate, deployment, validation, and ownership state; validation checks are limited to bounded name/status/code fields.

The independent branch can reach `candidate_deployed`/`pending_acceptance` without a Core-specific validation runner. It must not call that state production-ready. Migration completion is accepted only for an explicit `applied` provider result whose applied descriptors exactly match the requested schema path and migrations directory. A validation runner can produce `validated` only with at least one persisted check and all checks passed; empty or failed checks remain `pending_acceptance`. A failed pre-upload migration is retryable only when the injected provider explicitly exposes durable retry-safety evidence; an `in_progress` migration otherwise blocks automatic retry. An upload-started or uncertain secret state also blocks automatic retry. The integration/acceptance chain supplies auth-negative, synthetic ingest/search/delete, health, diagnostics, and semantic-query checks against the actual Phase-5A contract.

## Rollback

```sh
npm run provision -- \
  --rollback <transaction-ledger-path> \
  --profile meridian \
  --auth-directory <meridian-checkout> \
  --account-id ACCOUNT_ID_32_HEX \
  --allow-live-mutation
```

Rollback verifies the tamper-evident ledger and account context, re-inventories resources, requires a matching succeeded create mutation, and compares exact recorded provider IDs and immutable attributes before any cleanup decision. An unresolved Worker, D1, or Vectorize create intent, or an exact provider ID found under another name, records an ownership failure and blocks rollback rather than treating the resource as absent. Automatic cleanup additionally requires a provider method that deletes by exact provider ID atomically and a post-delete inventory proof that the exact resource is absent. The pinned Wrangler adapter does not expose that capability because its current D1/Vectorize delete commands accept names only; rollback therefore records `delete_unsupported` and performs no deletion with this adapter. A provider/API adapter with atomic ID deletion may be supplied later. A no-op or unverified delete response records `delete_unverified` and blocks completion. Pre-existing and uncertain resources are preserved. Re-running rollback is idempotent. A transaction-owned Worker is recorded as ownership-unproven and leaves rollback `blocked` because deleting a Worker/version is a separate destructive operator decision; the provisioner never claims rollback is complete while the Worker remains.

If ownership verification fails, rollback records `blocked` and performs no deletion for that resource. Do not resolve an ownership mismatch by deleting by name.

## Local verification

```sh
npm test
npm run typecheck
node --check scripts/provision.mjs
npm run provision -- --help
npm run provision -- --artifact-digest --source-root /path/to/core-artifact
npm run provision -- --core-manifest --source-root <core-artifact-root>
npm run dry-run
```

The candidate-config dry run should also be run against the ephemeral generated config and a synthetic secrets file before any live mutation. `npm run dry-run` validates the current checked-in Worker configuration only. The artifact digest command is locale-independent and rejects forbidden Telegram/Workflow markers, Windows separators, traversal segments, and paths outside the selected artifact root. Manifest-referenced entrypoint/schema/migration paths must be present in the digest and cannot use excluded dotenv, private-key, generated-config, or ignored-directory paths; compute the digest from the minimized Core-only artifact root, not this historical repository root. Neither dry run is live deployment, migration, semantic search, auth-negative, or account-quota evidence.
