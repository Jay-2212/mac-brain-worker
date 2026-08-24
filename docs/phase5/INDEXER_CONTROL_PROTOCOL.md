# Meridian Indexer Control Protocol v1.0.0

`scripts/indexer.mjs` is the Meridian-owned, one-shot control executable. It
reads one JSON object from stdin and writes bounded JSON lines to stdout. Mac
Orchestrator owns installation, configuration, scheduling, and lifecycle; it
does not reinterpret these actions.

## Request

Every new request has an explicit `control_version: "1.0.0"` and one action:

```json
{
  "control_version": "1.0.0",
  "action": "index",
  "baseUrl": "https://core.example.test",
  "statePath": "/private/local/state.json",
  "sources": [
    { "sourceId": "opaque-scope-001", "rootPath": "/private/selected", "paths": ["notes"] }
  ]
}
```

`rootPath` and `statePath` are local inputs. They are never emitted, sent to
Core, or written to progress state. A legacy request with no `control_version`
and no `action` is treated as `action: "index"`; supplying only one of those
fields, an unknown field, an unknown action, or an unsupported version is an
error.

Supported actions:

| Action | Required behavior |
| --- | --- |
| `preview` | Scan only the explicit local selections. It makes no Core/network call and returns bounded discovered/supported/skipped/byte counts. |
| `index` | Delegate one normal run to the Meridian Task 3 runner. |
| `rebuild` | Delegate one staged replacement run with a private rebuild token. The runner preserves the last-known-good generation until commit. |
| `probe` | Call Core `/version` and `/diagnostics`, ingest one reserved ephemeral source/document, verify semantic `/api/v1/search`, then call exact `/api/v1/sources/delete`. |
| `delete-source` | Require an explicit `scopeId` (or `sourceId` alias) and delete only active local-state entries belonging to that scope, persisting each removal after Core acknowledgement. |
| `delete-all` | Require `confirmation: "PURGE_CORE_DATA"`, call Core `/api/v1/purge`, and clear local index state only after the purge succeeds. |

`delete-all` deletes indexed D1/document and Vectorize data through Core. It
never provisions, deletes, or otherwise mutates Workers, D1 databases, or
Vectorize indexes as infrastructure.

## Result and exit codes

The final result is a single bounded object. Index/rebuild may precede it with
the existing `protocol_version: "1.0.0"` progress events.

```json
{
  "control_version": "1.0.0",
  "action": "preview",
  "status": "ready",
  "counts": { "discovered": 4, "supported": 3, "skipped": 1, "bytes": 1200, "truncated": false },
  "skipped": { "unsupported": 1 },
  "scan": { "complete": true, "uncertain": false, "truncated": false },
  "exit_code": 0
}
```

Exit codes are stable: `0` success, `1` non-recoverable action failure, `2`
partial/uncertain work or cleanup required, and `64` invalid JSON or control
request. Probe cleanup failure is always `status: "cleanup_required"`,
`code: "cleanup_required"`, and exit `2` so a later retry is possible.
The opaque probe-cleanup record is persisted before any synthetic Core mutation;
if that persistence fails, the probe stops without creating a synthetic source.
The readiness path has a bounded primary deadline and a separate bounded cleanup
attempt. A failed local removal of an acknowledged cleanup record leaves that
record in state for an idempotent retry.

## Privacy and safety rules

- Output contains only action/status/count/classification/readiness fields.
- Absolute roots, local state paths, document text, synthetic probe text,
  vectors, bearer tokens, provider response bodies, and raw error messages are
  never emitted, persisted, or logged.
- Preview is local-only and requires explicit selections; it has bounded work
  and bounded counters.
- Probe cleanup is attempted after the probe path, including when an earlier
  readiness or search step fails.
- Source deletion uses the exact opaque source IDs retained in local state and
  does not infer another scope.
- Core requires the exact `PURGE_CORE_DATA` confirmation on its data purge
  route and performs ordered remote-vector cleanup before D1 purge. Provider
  failures remain generic and idempotent retries are supported.
- Source deletion returns a recoverable provider failure while any cleanup
  queue remains, so local callers do not discard retry knowledge before all
  Vectorize rows are drained.
