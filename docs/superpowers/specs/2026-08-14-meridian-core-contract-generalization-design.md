# Meridian Core Contract / Generalization

> Phase 5A design and agent handoff. This document is the concise source-of-truth map; executable route, schema, migration, and reconciliation tests are authoritative for details.

## Goal and boundary

Meridian Core is an optional, self-hosted semantic index for user-selected Mac files. Its default Worker deployment owns only D1, Vectorize, Workers AI, ingestion, semantic search, source reconciliation, deletion, diagnostics, and compatibility reporting. It does not require Telegram, Telegram user configuration, Telegram message logs, or Cloudflare Workflows.

The historical Telegram implementation remains available under its existing source and tests for Phase 6 continuity, but the Core entrypoint, Wrangler dry-run, Core tests, and Core configuration do not import or bind it.

## Selected architecture

Core is a self-contained module family under `src/core/`, with `src/core/worker.js` as the default Wrangler entrypoint. Authentication, privacy validation, contract errors, provider classification, storage/reconciliation, and HTTP routing have separate narrow responsibilities. The legacy `src/index.js` and `src/handlers.js` are not dependencies of this path.

The executable source-of-truth map is `src/core/worker.js` for routes, `src/core/manifest.js` and `compatibility/meridian-core.json` for compatibility values, `src/core/schema.js` plus `schema.sql` and `migrations/0001_core_foundation.sql` plus `migrations/0002_core_indexes.sql` for schema state, and `wrangler.toml` plus `package.json` for the default deployment commands. Contract evidence is under `test/core/`; the read-only handoff validator is `scripts/core-contract-check.mjs`.

Core owns embedding generation using `@cf/baai/bge-base-en-v1.5`. The indexer sends source metadata and chunk text, not absolute paths and not provider-specific vectors. Core therefore controls the model/vector-dimension contract and avoids a second embedding implementation in the Mac client.

Replacement uses a staged generation model:

1. `begin` creates a staging version for an opaque source and deterministic generation.
2. `ingest` appends ordered chunks and upserts generation-scoped Vectorize IDs. Repeating the same chunk is idempotent; changing the text for an existing ordinal is rejected.
3. `commit` verifies every expected ordinal and successful vector state, then switches the D1 active-generation pointer in one D1 transaction. The previous active generation remains searchable until this point.
4. Failed or cancelled staging is never searchable. Old vectors are ignored by active-generation joins and are queued for retryable cleanup; D1 and Vectorize are never described as one atomic transaction.

## Versioned external contract

The public contract is API `1.0.0`, exposed at `/api/v1/...`. All protected requests use `Authorization: Bearer <MERIDIAN_CORE_TOKEN>`.

| Endpoint | Auth | Contract |
| --- | --- | --- |
| `GET /health` | No | Minimal `{status, service}` liveness response; no provider/content data. |
| `GET /version` | No | Compatibility manifest: API/release/schema versions, `core` profile/modules, embedding model, 768 dimensions, cosine metric, Mac Orchestrator protocol range, migration compatibility, and optional immutable source/artifact digest fields. |
| `GET /diagnostics` | Yes | Safe D1, Vectorize, Workers AI, cleanup, and migration state/counts. Provider failures are classified codes only. |
| `POST /api/v1/sources/reconcile` | Yes | `{operation: begin\|commit\|cancel, source_id, generation, ...}`. `begin` records metadata; `commit` activates a complete generation; `cancel` preserves the old active generation. |
| `POST /api/v1/ingest` | Yes | `{source_id, generation, chunks:[{ordinal,text}]}`. Bounded batches, staged D1 rows, Core-owned embeddings, idempotent retries, and structured progress response. |
| `POST /api/v1/search` | Yes | `{query, top_k}`; Workers AI embeds the query and returns only safe source metadata, snippets, and scores. |
| `POST /api/v1/sources/delete` | Yes | `{source_id}`; idempotent tombstone/deactivation plus retryable Vectorize cleanup. |
| `POST /api/v1/purge` | Yes | Explicit confirmation required; deletes all Core data only after Vectorize deletion succeeds, so a failed retry does not silently destroy the D1 record of remaining data. |
| `POST /api/v1/cleanup` | Yes | Bounded retry of queued stale-vector deletions. |

Errors are always machine-readable as `{error:{code,message}}`. Validation, auth, schema incompatibility, and provider failures have stable codes. Raw provider bodies, stack traces, request bodies, document text, vectors, bearer tokens, and absolute paths are never returned or logged.

## Privacy-safe identity

`source_id` is an opaque, path-free identifier validated as a bounded safe token. `relative_path` is canonical slash-separated relative metadata: it rejects Unix/macOS absolute paths, `file://` URLs, Windows drive paths, backslashes, traversal segments, null bytes, and other ambiguous forms. The Mac retains the selected absolute folder locally and never sends it to Core.

D1 stores `source_id`, `relative_path`, optional safe display name, modified/content metadata, generation, and chunk text. Vector IDs are SHA-256-derived from source/generation/ordinal identity and never contain path text. Logs contain operation/classification/count data only.

## Schema and migrations

Fresh install uses `schema.sql`, which creates only Core-owned tables: sources, document versions/chunks, migration ledger/runtime state, and vector-cleanup queue. There is no `message_logs` dependency. The checked-in ordered migrations are `migrations/0001_core_foundation.sql` and `migrations/0002_core_indexes.sql`; the ledger records both and the Core requires schema version 2 for data operations.

The Wave-0 upgrade path runs those migrations against the existing database without dropping or rewriting historical `documents` or `message_logs`. Because old rows contain absolute paths and lack opaque source IDs, the upgrade records `rebuild_required` with an explicit privacy reason. Core will not guess identities or read those rows. A future operator/indexer rebuild is the only supported way to import that data into Core.

## Compatibility manifest

`compatibility/meridian-core.json` is the checked-in machine-readable contract foundation. `src/core/manifest.js` exposes the same values to `/version`; tests assert the two remain aligned. Release/provisioning machinery may populate the optional immutable source/artifact digest fields for a specific candidate without changing the API or schema contract.

## Downstream indexer assumptions

The canonical Meridian one-shot indexer is documented in
[`docs/phase5/INDEXER_PROTOCOL.md`](../../phase5/INDEXER_PROTOCOL.md) and is
implemented under `src/indexer/`. Mac Orchestrator owns installation,
configuration, scheduling, and lifecycle; it must not duplicate the indexer or
add its dependencies to the base runtime. The indexer keeps absolute
source-folder state local and sends only `source_id`, canonical `relative_path`,
safe metadata, deterministic `generation`, expected chunk count, and ordered
chunk text. Stable source IDs are derived from the opaque source scope and
relative path, so changing a selection from one file to several does not
orphan or duplicate the first file's generation. Remote commit followed by
local state-write failure returns an explicit reconciliation-required result;
deterministic retry reuses the same generation. It must not log or transmit the
absolute selected folder path.

## Validation commands

From the repository root:

```bash
npm ci
npm test
npm run typecheck
npm run dry-run
node scripts/core-contract-check.mjs
git diff --check
```

The Core-specific contract, privacy, deployment-boundary, migration, diagnostics-redaction, idempotency, and replacement-failure evidence lives under `test/core/`. The dry-run must list only D1, Vectorize, AI, and the Core bearer secret; it must not list a Workflow binding or require Telegram configuration.
