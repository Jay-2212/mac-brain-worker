# Meridian Phase 5E Task 2 Report

## Outcome

Task 2 is implemented and verified on branch `phase5e/meridian-hardening` at
the requested starting HEAD `104f7aac57472bfca9f84dbfbb2c8e2ffc3f4e06`.
The worktree already contained a substantial uncommitted Task 2 implementation
with the main state-machine behavior in place. I audited and preserved that
behavior, then added only targeted hardening for demonstrable gaps. No live
Wrangler, Cloudflare, or other provider call was made.

## Implemented behavior

### Ledger identity and classifications

- Provider IDs are bounded to nonsecret, allowlisted identities.
- Transaction-owned Worker resources, successful Worker-create mutations,
  candidate Worker resources, and Worker rollback actions require a durable
  32-character hexadecimal Worker ID; a name-shaped ID cannot be substituted,
  even when `kind` metadata is omitted.
- Successful create mutations require a resource and provider ID.
- Account profile and account ID are bounded and revalidated on every signed
  ledger update. Account IDs are stored and compared case-insensitively.
- Resource mutation records retain bounded classifications such as
  `create_intent`, `create_succeeded`, `ambiguous`, `delete_intent`,
  `delete_succeeded`, and cleanup failure classifications.

### Create and resume

- The provider must expose atomic Worker reservation; the Task 1
  `reserveWorker` contract performs the exact Worker read verification before
  D1 or Vectorize mutation.
- A successful create is recorded, integrity-signed, and persisted before the
  next resource mutation begins.
- Recorded resources resume only after fresh exact provider-ID reads confirm
  name and immutable Vectorize attributes.
- Timeout, network/command, malformed/invalid identity, interruption, and
  explicitly ambiguous create outcomes are marked unresolved and fail closed;
  resume never adopts a same-name resource or retries an ambiguous create.
- Account/profile changes are rejected before resumed resource mutation.

### Rollback

- Rollback uses the ledger provider ID, a fresh exact read, and a matching
  name/attribute proof before any delete call.
- Deletes use exact provider-ID provider methods and perform a fresh exact
  post-delete read.
- Pre-existing resources, ownership mismatches, missing exact-read/delete
  capability, and unproven create ownership block destructive cleanup.
- Failed or interrupted cleanup is recorded with a retryable failed state and
  bounded action/mutation classifications; no ambiguous outcome is guessed.
- Exact provider-ID absence is idempotent. An available inventory read still
  protects against a same-name/different-ID pre-existing resource, but
  inventory is not required when the exact identity is already absent.
- Successful and already-absent actions are skipped on subsequent rollback,
  while failed cleanup retries only the unresolved work.

## TDD evidence

The focused provisioning/ledger suite initially passed the existing partial
implementation at `90/90`. New regression tests were then run red:

- Three intended failures covered name-shaped Worker IDs, an identity-invalid
  create exception, and exact absence with no inventory fallback.
- A second red cycle covered missing successful-create resources, unbounded
  account identity, and same-account hexadecimal casing on resume.

After the minimal ledger/provisioner changes, the focused ledger/provisioner
tests passed at `62/62`; the complete requested subset passed at `95/95`.

## Verification

Fresh commands from the final implementation:

```text
npm test -- test/provisioner.test.js test/provisioning-ledger.test.js test/wrangler-provider.test.js
3 files passed, 95 tests passed

npm test
26 files passed, 330 tests passed

npm run typecheck
exit 0

node --check provisioning/ledger.js provisioning/provisioner.js
exit 0

git diff --check
exit 0
```

All tests use local fakes, temporary files, or deterministic provider seams;
no live provider state was read or mutated.
