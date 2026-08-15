# Phase 5E Meridian Hardening Design

> This is the design for the bounded Meridian hardening wave from the exact
> Phase 5 integrated candidate `af349c0aabb6ca338d7d9e33b53d95ae4c7045ac`.

## Goal

Turn the integrated Phase 5 Meridian candidate into a consumer-safe, publicly
reusable Core candidate without adding Telegram or Workflow scope. The result
must provision only resources proven to belong to the current transaction,
reconcile genuinely deleted local files only after a trustworthy complete scan,
and expose one versioned control surface for Mac Orchestrator.

## Boundaries and invariants

- Meridian remains the owner of Core HTTP, schema/migrations, embedding,
  Vectorize/D1 data, provisioning, the optional one-shot indexer, local index
  state, and the control contract.
- Core remains independent of Telegram and Workflow bindings.
- Absolute local roots remain local-only. Remote requests, Core rows, progress,
  errors, ledgers, and support evidence contain only opaque IDs and safe
  relative metadata.
- The transaction ledger remains append-only in spirit and records only
  nonsecret account/resource identity, mutation state, and safe classifications.
- A provider create response is usable only when the account, requested name,
  durable provider ID, and immutable attributes are validated. An ambiguous
  create never becomes an adopted resource.
- Rollback may delete only a resource whose exact provider identity and current
  ownership are proven from the ledger plus a fresh exact-ID provider read.
- File absence is destructive evidence only when the relevant explicit scan
  scope is complete, no uncertainty occurred, and cancellation has not begun.
- Rebuilds stage a new generation and keep the last active generation until the
  Core commit succeeds.
- The control executable emits bounded, versioned classifications; it never
  emits document text, vectors, tokens, provider bodies, or absolute roots.

## Provider design

The existing Wrangler provider remains the provisioning adapter. It gains a
small account-scoped JSON transport for the current Cloudflare APIs, using the
user's authenticated Wrangler session as the source of a short-lived bearer
credential in memory only. The transport uses a fixed Cloudflare API origin,
`redirect: 'error'`, bounded timeouts, nonsecret error codes, and no raw body in
exceptions. Tests inject the token supplier and `fetch` implementation; the
production path never accepts a token on a command line or writes it to disk.

The account is selected by the existing `whoami`/profile binding and is checked
again by the JSON transport. The supported resource operations are:

| Resource | Create / inventory | Exact cleanup identity |
| --- | --- | --- |
| Worker | `POST /accounts/{account_id}/workers/workers` and exact-ID read; the response must contain the requested name and durable `id` | `DELETE /accounts/{account_id}/workers/workers/{worker_id}` |
| D1 | Existing Wrangler create/list path, with UUID parsing; exact API read/delete by UUID | `DELETE /accounts/{account_id}/d1/database/{database_id}` |
| Vectorize | Existing create/list path, with exact name plus dimensions/metric validation | `DELETE /accounts/{account_id}/vectorize/v2/indexes/{index_name}` where the index name is the recorded provider identity |

The Worker reservation is performed before D1 or Vectorize mutation. A
successful create is immediately followed by an exact-ID read that verifies
the same account-scoped object and requested name. The ledger records the
durable Worker ID, not only its human name. A transport timeout or malformed
response leaves the mutation as started and fails closed; it does not list by
name and guess. D1 and Vectorize cleanup uses the ledger's exact identity and
re-reads that identity before deletion. A missing exact resource is treated as
already absent; an identity/name/attribute mismatch blocks cleanup.

The provisioning order is therefore:

1. Bind and verify account identity and capabilities.
2. Inventory exact names and reject pre-existing collisions.
3. Reserve and verify the Worker durable ID.
4. Create and record D1 UUID.
5. Create and record Vectorize name/attributes.
6. Render and verify the account-pinned candidate configuration.
7. Apply schema/migrations, stage the secret through the existing protected
   sink, upload/deploy the candidate, and verify the version.

## Complete-scan reconciliation

Indexer state becomes version 2. Each indexed entry records its opaque
`scope_id`, safe relative path, content hash, generation, and active status.
Legacy v1 entries are retained as non-reconcilable legacy state until an
explicit reindex or delete action handles them; they are never inferred to
belong to a new scope.

Discovery returns entries plus a completeness result. Permission denial,
transient discovery/read errors, a missing selected root, symlink ambiguity,
and cancellation mark the relevant scope uncertain. Existing files that are
unsupported, oversized, encrypted, or invalid UTF-8 remain observed and are
not treated as absent. A scan is complete only when every selected path was
traversed/read sufficiently to establish absence.

After a complete source scan, the runner considers only prior entries with the
same scope identity whose relative paths lie under the current explicit
selection. Entries observed in the scan are retained. Entries absent from that
complete scope are deleted remotely through the existing Core delete-source
endpoint; local state is removed only after the remote acknowledgement. A
failed remote delete or local-state write leaves enough state for a later
idempotent retry. Selection contraction never deletes entries outside the new
selection, and changing the local root for a reused scope ID is uncertain and
does not alias old state.

## Versioned control contract

`scripts/indexer.mjs` remains the single Meridian-owned executable. It accepts a
versioned JSON request from stdin and emits JSON lines with stable action,
status, counts, and error classifications. The supported actions are:

- `preview`: explicit local selections only; no Core calls; bounded file/type/
  byte counts; no content or roots.
- `index`: one normal one-shot run.
- `rebuild`: one explicit staged replacement run with a unique private rebuild
  token.
- `probe`: real authenticated `/version`, `/diagnostics`, ingest, semantic
  search, and delete-source flow using a reserved ephemeral source/document.
  The probe is successful only if the expected opaque source is returned by
  search and cleanup is acknowledged. Cleanup failure is a distinct retryable
  result.
- `delete-source`: delete all indexed document sources belonging to one
  configured local scope using local state and the Core delete-source route.
- `delete-all`: require an explicit confirmation value, invoke the existing
  Core purge route, and clear local state only after Core confirms complete
  D1/Vectorize cleanup. It never tears down Cloudflare infrastructure.

The executable keeps the existing stdin/index behavior as a compatibility
alias where safe, but the documented Phase 5 contract requires
`control_version: "1.0.0"` and an explicit action. The protocol includes a
bounded readiness result and a recoverable cleanup-required classification.

## Verification design

Tests are added before each production change. Provider tests cover account
binding, exact API request paths, parsing, collisions, ambiguous creates,
retries, deletion identities, pre-existing protection, rollback interruption,
and secret/error redaction. Indexer tests cover complete deletion, permission
and transient uncertainty, cancellation, remote-delete failure/retry, scope
expansion/contraction, root identity changes, and last-known-good rebuilds.
Control tests cover preview non-mutation, probe success/failure/cleanup,
source/all deletion confirmations, state persistence, bounded output, and
absence of content/path/token/provider data.

The final evidence set includes the full test suite, typecheck, dry-runs,
contract and hygiene checks, current npm audit output, a fresh Luna adversarial
review, and—if the authenticated account and free-plan capabilities permit—a
synthetic live staging provision/index/probe/delete/teardown journey. Live
resource names are randomized and exact ownership is recorded without secrets.

