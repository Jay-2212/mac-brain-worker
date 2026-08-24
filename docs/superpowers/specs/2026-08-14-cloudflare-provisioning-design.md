# Phase 5B Cloudflare Provisioning Design

Status: approved by the Phase 5B task specification; implementation is limited to the independent provisioning/release stream.

## Decision record

### Selected mechanism

Use the repository-pinned Wrangler helper (`wrangler@4.120.0`) as a subprocess through the named `meridian` OAuth profile. The profile is selected outside the repository and remains Wrangler's concern; the provisioner never reads, writes, prints, or persists a Cloudflare API token. The CLI requires an explicit expected account ID, the profile identity is checked against it, and the generated bootstrap/candidate configs carry that same `account_id` before any mutation.

Wrangler is the smallest maintainable mechanism for this repository because it already owns the supported D1, Vectorize, Workers AI, secret, migration, and Workers version operations. The adapter is injected behind a narrow interface, so deterministic tests do not need Cloudflare access and a future provider implementation can be substituted without changing transaction semantics. Current Wrangler has no create-only Worker-name reservation command. Cloudflare's current API reference documents a beta `POST /accounts/{account_id}/workers/workers` Create Worker endpoint, but the pinned Wrangler binary does not expose it and this branch deliberately does not read raw OAuth/API tokens. Therefore the pinned adapter intentionally exposes no `reserveWorker` hook, and a live `--provision` call fails closed before D1/Vectorize mutation until a provider implementation supplies an account-scoped atomic reservation plus upload contract.

The deployment path uses `wrangler versions upload --secrets-file <ephemeral-private-file>` followed by `wrangler versions deploy <version>@100`, which keeps secret attachment, upload, and promotion tied to the exact immutable version identifier. Version IDs are accepted only in the provider's UUID form; the post-deploy view is issued against the exact Worker name and must return the requested version ID, and any Worker name included in the response must match. Current Wrangler documents `secret put` as an immediate version creation and deployment, so Phase 5B does not use it. The provisioner does not create a stable tag, stable release, or public production claim.

Official references checked on 2026-08-14:

- [Wrangler authentication profiles](https://developers.cloudflare.com/workers/wrangler/profiles/)
- [Wrangler general commands and authentication](https://developers.cloudflare.com/workers/wrangler/commands/general/)
- [D1 configuration and database identifiers](https://developers.cloudflare.com/workers/wrangler/configuration/)
- [Vectorize limits](https://developers.cloudflare.com/vectorize/platform/limits/)
- [Workers AI pricing and free allocation](https://developers.cloudflare.com/workers-ai/platform/pricing/)
- [Workers version/deployment separation](https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/)
- [Workers secrets and upload-secrets-file](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Cloudflare API beta Create Worker](https://developers.cloudflare.com/api/resources/workers/subresources/beta/subresources/workers/methods/create)

### Current read-only evidence

The authenticated Meridian context is a named OAuth profile bound only to the Meridian directory. The adapter verifies that the requested profile is bound to the supplied auth directory before reading identity, and later mutations retain the profile plus candidate config/account boundary. Read-only Wrangler checks succeeded for account identity, Workers permissions, D1 inventory, Vectorize inventory, Worker versions/deployments, secret-name inventory, and the Workers AI catalog. Successful D1/Vectorize commands with unrecognized table output or invalid immutable fields are response-invalid, never an empty inventory. The account contains pre-existing historical resources named `mac-brain-db`, `mac-brain-index`, and the historical Worker secret names; those resources are never used as Phase-5 staging resources and are never deleted by this branch.

Workers AI catalog access confirmed the existing 768-dimensional BGE base model and the existing GLM model. The docs state that Workers AI is available on Free and Paid plans with a daily free allocation, while some models require a paid plan; the provisioner records capability evidence and does not guess account-specific quota or billing state. Vectorize creation remains account/plan constrained and is validated by the read-only inventory/operation result rather than by a hard-coded plan claim.

No live resource was created, mutated, deployed, migrated, or deleted by Phase 5B. Live staging remains a later acceptance action requiring explicit ownership, cost, and Core-contract confirmation.

## Contract boundary

The provisioner consumes a `meridian-release-manifest` and does not inspect Core internals. The manifest carries:

- `releaseVersion`, `apiVersion`, and `schemaVersion`;
- `profile.name` and `profile.modules`;
- Workers AI model and Vectorize dimensions/metric;
- supported Mac Orchestrator range and migration compatibility range;
- relative Worker entrypoint and binding names;
- a credential secret name supplied by the Core contract;
- schema/migration paths as relative local build inputs;
- a required SHA-256 source digest.

The manifest accepts only the explicit Core module set (`core` and `semantic-search`) and rejects Telegram and Workflow modules/bindings. The source/artifact digest also rejects forbidden Core-scope markers in file names or contents, so the existing Telegram/Workflow repository tree cannot be passed as a Phase 5B artifact by digest alone. It does not name or require a Telegram bot, webhook, authorized user, Workflow class, or Workflow binding. Phase 5A/integration may provide a different secret name, entrypoint, schema, and compatibility values without changing the transaction or provider APIs.

The materialized candidate adds transaction-specific resource names, exact provider IDs, the generated Wrangler config digest, the exact deployed Worker name/version binding, and a candidate digest. The final candidate is constructed only after immutable upload, exact-version deployment, and post-deploy identity inspection; it is verified from a canonical JSON representation against the current ledger resource IDs, immutable attributes, and deployment identity. Every provisioning caller must provide an explicit source/artifact root; the provisioner recomputes the deterministic `meridian-artifact-v1` tree digest before any mutation, while the CLI additionally exposes the digest command. Generated directories, dotenv/private-key files, Windows separators, traversal segments, and paths that escape the selected artifact root are rejected. Manifest-referenced entrypoint/schema/migration paths must be present in the digest, and manifest validation rejects paths that artifact collection would exclude. Before capability reads, inventory, or resource creation, the provisioner writes an ephemeral bootstrap config containing the verified account ID and candidate Worker identity and passes it to every early Wrangler command. After provider IDs exist, it writes a separate runtime config and reads it back, comparing it canonically with the account/resource-bound config that was hashed; realpath checks also require the resolved entrypoint and migration directory to equal the selected artifact root's manifest paths. Local absolute paths are used only transiently by the subprocess adapter; they are not written to the candidate, ledger, or provider-facing release metadata.

## Transaction and ownership model

Each ledger records:

```text
transactionId
startedAt / updatedAt
account context (profile and nonsecret account ID)
preExisting relevant resources
create intents and resources created by this transaction
mutations
materialized candidate and deployment version
requested/applied migrations
validation results
failure and rollback state
secret metadata only (name and lifecycle status, never a value)
tamper-evident integrity digest over all ledger fields except that digest
```

Migration completion is accepted only when the provider returns `state: "applied"` and the exact requested schema path plus migration directory descriptor. Validation checks persist through an allowlist containing only bounded `name`, `status`, and optional `code` fields; raw messages, details, errors, and provider bodies are rejected. A runner may mark the ledger `validated` only when it reports completion with at least one check and every persisted check is `passed`; otherwise the ledger remains `pending_acceptance`.

Resource creation is a two-phase ledger operation: persist a create intent before the provider call, then persist the returned provider ID and exact attributes before proceeding. If a process is interrupted after the provider call but before the result is recorded, retry fails closed when it sees an unproven exact-name resource; it does not claim ownership or delete it. A retry is allowed to resume resources whose provider IDs were durably recorded. Resume also requires byte-for-byte canonical equality of the normalized release manifest, not only matching release and source-digest fields.

Rollback verifies the ledger integrity digest, re-checks account context, re-inventories every resource, requires a matching succeeded create mutation, and requires the exact recorded provider ID plus immutable attributes. It also blocks any resource name present in the original pre-existing snapshot. An unresolved create intent or a recorded provider ID found under another name is an ownership failure, not evidence of absence, and blocks rollback. Automatic deletion requires the provider to expose an atomic provider-ID delete operation and a post-delete inventory proof; the pinned Wrangler commands accept names rather than IDs, so this adapter exposes no automatic delete method and rollback records `delete_unsupported` without mutating a resource. A future provider/API adapter may implement the exact-ID delete contract, after which the same post-delete absence check remains required. A no-op or unverified delete response records `delete_unverified` and blocks completion. It will only delete a resource whose ledger record says `createdByTransaction: true`. Pre-existing resources, same-name collisions, uncertain interrupted creates, and similar-name resources are preserved. Repeated rollback is a no-op for already absent owned resources and records the result. Worker cleanup is opt-in because uploaded Worker versions are immutable and deleting a Worker is a separate destructive action; the default rollback removes only transaction-owned D1 and Vectorize resources when an atomic provider is available.

## Secret boundary

The secret module generates 256 bits of randomness using Node's cryptographic random source, presents the resulting bearer value to exactly one injected trusted sink, and wipes the temporary byte buffer. The CLI sink writes a mode-0600 JSON secrets file in a private temporary directory; the provider passes that path only to `versions upload --secrets-file`, and the provisioner removes the directory in a `finally` boundary. The value is never a command argument, log message, ledger field, candidate field, snapshot, or error message. The provisioner records `staged` before migrations and `stored` only after the immutable version upload succeeds. An `in_progress` migration is uncertain after interruption and fails closed unless the injected provider explicitly attests durable retry safety; an ordinary pre-upload provider failure is therefore not silently replayed. An upload-started or secret-transfer-uncertain state also fails closed. The eventual Mac app can replace the sink with a Keychain/provider handoff without changing the candidate or ledger model.

## Flow

```text
manifest + source digest
        |
read-only account/capability check
        |
inventory + ledger pre-existing snapshot
        |
unique names -> atomic Worker reservation (provider hook required; pinned CLI blocks) -> D1 create intent/result -> Vectorize create intent/result
        |
materialize bindings/config + config digest
        |
one-shot Core secret sink -> ephemeral secrets file -> ordered schema/migrations
        |
upload immutable Worker version with secret -> deploy exact version
        |
diagnostics/version + auth-negative + injected safe validation
        |
final candidate bound to exact Worker version
        |
nonsecret ledger/result
```

Failures leave a resumable failed ledger. Explicit rollback is a separate operation with ownership checks. No phase provisions Telegram or Workflow resources. The pinned Wrangler adapter can inspect and dry-run but intentionally cannot pass the atomic Worker reservation gate for live provisioning.

## Verification strategy

The deterministic suite uses a fake provider with failure injection at every mutation boundary. It covers clean provisioning, unrelated resources, exact/similar collisions, D1/Vectorize/secret/migration/deployment failures, interrupted create intents, retry/resume, repeated rollback, ownership checks, atomic-delete absence, ledger tamper detection, candidate tampering, source-digest binding, locale-independent artifact ordering, secret redaction, environment scrubbing, and forbidden Telegram/Workflow coupling. The real Wrangler adapter is checked for command shape, noninteractive flags, auth-profile binding, config rendering, redacted provider errors, explicit absence of unsafe name-based deletion, and no secret argument/output. Existing Meridian tests, syntax checks, the candidate-config dry run, artifact digest command, and the official Wrangler dry run remain required gates.
