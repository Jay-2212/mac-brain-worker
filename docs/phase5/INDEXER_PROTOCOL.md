# Meridian Indexer Protocol v1.0.0

This document is the consumer-facing protocol for Meridian's optional one-shot
indexer. Mac Orchestrator owns installation, configuration, scheduling, and
lifecycle. Meridian owns the indexer protocol, local discovery/parsing, Core
requests, progress events, and staged replacement behavior. The indexer has no
dependency on Mac Orchestrator's base runtime.

## Core compatibility

The protocol targets the Meridian Core contract in
[`compatibility/meridian-core.json`](../../compatibility/meridian-core.json):

- API `1.0.0`, schema `2`, model `@cf/baai/bge-base-en-v1.5`, 768 dimensions,
  cosine metric.
- Core entrypoint `src/core/worker.js`, `schema.sql`, `migrations/`, and
  `MERIDIAN_CORE_TOKEN`.
- Core routes `/api/v1/sources/reconcile`, `/api/v1/ingest`,
  `/api/v1/search`, `/api/v1/sources/delete`, and `/api/v1/cleanup`.

The bearer token is supplied to the client at invocation time and is never
written to progress events, state, logs, payloads other than the HTTP header,
or support artifacts.

## Invocation and privacy boundary

An invocation must provide explicit source descriptors:

```js
{
  sourceId: 'opaque-scope-001',
  rootPath: '<selected-root>',  // local-only; never serialized or logged
  paths: ['notes']              // relative selections required; no defaults
}
```

`rootPath` stays inside the local process. Wire requests contain only an
opaque `source_id`, canonical slash-separated `relative_path`, safe metadata,
deterministic `generation`, expected chunk count, and ordered chunk text.
Absolute paths, file URLs, Windows separators, traversal, vectors, provider
responses, and raw error bodies never cross the boundary. No invocation scans
Documents, Downloads, Desktop, or another home directory unless the caller
explicitly supplies that selection.

## Replacement flow

For each changed file the runner performs:

1. `POST /api/v1/sources/reconcile` with `action: begin` and the source
   metadata.
2. One or more bounded `POST /api/v1/ingest` calls with ordered chunks.
3. `POST /api/v1/sources/reconcile` with `action: commit` only after all
   chunks are accepted.

The generation is deterministic for normal retries. A rebuild can supply an
explicit rebuild token to select a new generation. Failures and cancellation
best-effort `cancel` the staging generation and never update local state until
commit succeeds, so the previous active generation remains the last-known-good
state. The runner rejects overlapping runs. Unchanged content is detected
before any Core request, so it does not load or invoke an embedding model.

## Progress events

Events use `protocol_version: "1.0.0"` and contain only bounded fields:

- `run_started`, `run_finished`
- `file_started`, `file_unchanged`, `file_skipped`
- `source_started`, `chunk_uploaded`, `source_committed`, `source_failed`,
  `source_cancelled`

Skipped files are explicit and classified as `unsupported`, `encrypted`,
`oversized`, `permission_denied`, `symlink_unsupported`, or `invalid_utf8`.
Failure events contain only a stable classification such as `remote_failed` or
`index_failed`; they do not contain provider text, document content, or local
paths.
