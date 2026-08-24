# Meridian Phase 5 Integration Design

## Goal and boundary

Integrate the exact Phase 5A Core candidate with the exact Phase 5B provisioning
range and add Meridian's canonical optional one-shot indexer. Meridian owns the
versioned indexer protocol, local discovery/parsing, remote Core calls, staged
replacement, progress reporting, and retry-safe state updates. Mac Orchestrator
owns installation, configuration, scheduling, lifecycle, and process isolation.

The integrated artifact remains Core-only for deployment. The historical
Telegram and Workflow path stays available for later work but is not imported,
bound, hashed, or provisioned by the Core release artifact.

## Authoritative contract

The indexer consumes the Phase 5A contract as a protocol boundary:

- API `1.0.0`, schema `2`, profile `core` plus provisioning module
  `semantic-search`.
- Worker entrypoint `src/core/worker.js`.
- Schema `schema.sql`; ordered migrations under `migrations/`.
- Core bearer secret name `MERIDIAN_CORE_TOKEN`.
- Workers AI model `@cf/baai/bge-base-en-v1.5`, 768 dimensions, cosine metric.
- Protected routes `/api/v1/sources/reconcile`, `/api/v1/ingest`,
  `/api/v1/search`, `/api/v1/sources/delete`, `/api/v1/cleanup`, and explicit
  `/api/v1/purge`.

`src/core/manifest.js` and `compatibility/meridian-core.json` expose the
immutable compatibility values. `provisioning/core-release-manifest.js`
derives the B manifest from those values and the Core deployment contract,
rather than maintaining a second legacy configuration contract.

## Indexer architecture

The indexer is split into four small modules:

1. `src/indexer/protocol.js` defines immutable protocol version `1.0.0`,
   snake-case Core request payloads, route mapping, and privacy-safe progress
   event validation.
2. `src/indexer/files.js` discovers only explicitly supplied local roots and
   relative selections, reads supported text files, chunks deterministically,
   and classifies unsupported, encrypted, oversized, and permission-denied
   inputs without exposing absolute paths.
3. `src/indexer/client.js` sends authenticated Core requests and converts all
   non-success responses into generic retryable errors without reading or
   logging provider bodies.
4. `src/indexer/runner.js` serializes one run per process, skips unchanged
   content before any Core/model call, performs begin → ordered ingest → commit,
   cancels failed/cancelled generations, and updates local state only after a
   successful commit.

The caller supplies `{ sourceId, rootPath, paths }`; `rootPath` is local-only.
Every wire payload and progress event contains only opaque `source_id`, safe
relative path, safe metadata, generation, counts, and classified status. No
default home-directory scanning exists.

## Replacement and retry behavior

Content hashes and deterministic chunking yield a stable generation for a
normal retry. A rebuild may request a new generation salt. The previous local
state and remote active generation remain untouched until the new generation
commits. A failed ingest/commit performs a best-effort cancel and leaves the
previous active generation searchable. A successful commit is followed by an
atomic local state-store write; a failed state write is reported as a retryable
handoff error rather than silently claiming success.

Cancellation is checked before each file, batch, and remote operation. A
cancelled run emits a classified event, cancels the staging generation when it
exists, and never replaces the last-known-good state. Concurrent `runOnce`
calls fail closed with a non-overlap error.

## Provisioning artifact boundary

Provisioning accepts a generated manifest only when its source digest covers
the exact Core artifact and its manifest paths resolve inside that artifact.
The generated manifest uses the A entrypoint, schema, migration directory,
secret, compatibility, model, vector dimensions, metric, and binding names.
The artifact digest continues to reject dot-env/private-key/generated paths,
symlinks, traversal, Windows separators, and legacy Telegram/Workflow markers.

## Verification design

Deterministic tests cover protocol shape and redaction, explicit path mapping,
skip classifications, cancellation, retry/rebuild generations, no-overlap,
no-change/no-model behavior, last-known-good preservation, Core route
compatibility, generated provisioning manifests, candidate config realpaths,
artifact digest coverage, and the existing A/B suites. The final checks also
run the Core checker, default and candidate dry-runs, typecheck, full tests,
diff whitespace, and tracked-file secret/resource scans.
