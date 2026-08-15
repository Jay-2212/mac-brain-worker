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

## Fix round 3

The three remaining adversarial gaps are addressed on the requested worktree.
No live Wrangler, Cloudflare, or other provider call was made.

### Fixes

1. Fresh requests validate a supplied `transactionId` with
   `validateTransactionId` before ledger loading or provider work. Explicit
   signed-ledger validation and valid transaction mismatch handling remain
   unchanged.
2. Rollback completion now requires the exact transaction-owned
   `ledger.created` resource, including Vectorize immutable attributes, valid
   create provenance, and a matching successful `delete_succeeded` or
   exact-absence `delete_absent` mutation. Unbound completion markers prevent
   terminal shortcuts, force exact cleanup when ownership is valid, and end
   fail-closed rather than returning `rolled_back`.
3. Resume collision preflight rejects any recorded resource that overlaps the
   immutable `preExisting` snapshot by name or provider ID before exact
   provider-ID reads or later resource mutation.

### Regression coverage

- Fresh invalid transaction IDs assert zero provider calls.
- Resume overlap is covered for both pre-existing name and provider-ID
  matches, with zero exact Vectorize reads or creates.
- Forged `deleted`/`already_absent` completion-shaped markers are exercised
  for both `rolled_back` and `blocked` terminal states and must inspect/delete
  the exact owned resource before failing closed.

### Verification

```text
npm test -- test/provisioner.test.js test/provisioning-ledger.test.js test/wrangler-provider.test.js
3 files passed, 121 tests passed

npm test
26 files passed, 356 tests passed

npm run typecheck
exit 0

node --check provisioning/ledger.js && node --check provisioning/provisioner.js
exit 0

git diff --check
exit 0
```

All tests use local fakes, temporary files, or deterministic provider seams;
no live provider state was read or mutated.

## Fix round 1

The adversarial review findings are addressed on commit
`35bcc89097f09ec2dc1cf31f00f84b30da5a81d0`.

### Fixes

1. `isAmbiguousCreateError` now treats `provider_unavailable` and every
   provider error with `retryable: true`—including retryable
   `provider_http_error`—as unresolved create intent. Worker, D1, and
   Vectorize create/resume tests confirm that the ledger records
   `blocked`/`ambiguous` and resume makes no second create call.
2. Rollback now treats a fresh exact provider-ID inspection returning absence
   as `already_absent` without consulting `provider.inventory`. Exact-present
   identity mismatches and durable pre-existing-resource protection remain
   blocking safeguards.
3. `updateLedger` rejects changes to the transaction ID, account profile, or
   account ID, preventing a signed ledger from being rebound to another
   provider context.
4. Ledger validation now requires every successful create mutation to have a
   preceding durable create intent and to exactly match a transaction-owned,
   provider-ID-bearing `ledger.created[kind]` record. Invalid signed state is
   rejected before resume can issue a new create.

### Files

- `provisioning/provisioner.js`
- `provisioning/ledger.js`
- `test/provisioner.test.js`
- `test/provisioning-ledger.test.js`

Task 1 provider interfaces were preserved; `test/wrangler-provider.test.js`
was not changed. No live Wrangler or Cloudflare call was made.

### Verification

```text
npm test -- test/provisioner.test.js test/provisioning-ledger.test.js test/wrangler-provider.test.js
3 files passed, 106 tests passed

npm test
26 files passed, 341 tests passed

npm run typecheck
exit 0

node --check provisioning/ledger.js provisioning/provisioner.js
exit 0

git diff --check
exit 0
```

### Concerns

Live provider behavior and account-specific retry/absence responses remain
unverified because this round intentionally used local fakes only. The
classification relies on Task 1 preserving the provider error `retryable`
flag; non-retryable provider HTTP errors remain ordinary provider failures.

## Fix round 2

The fresh re-review findings are addressed with a bounded ledger/provisioner
repair. No live Wrangler, Cloudflare, or other provider call was made.

### Fixes

1. Ledger create provenance is now closed in both directions. Every non-null
   `created[kind]` record requires an exactly matching successful create
   mutation and `createdByTransaction: true`; every successful create requires
   a preceding same-kind intent whose expected name and immutable Vectorize
   attributes match the success resource. The normal ownership and success
   records are persisted in one signed ledger transition.
2. Resume and collision checks explicitly require durable successful-create
   provenance before exact provider-ID reads or reuse, so an exact provider
   resource cannot be adopted from orphan signed state.
3. Ledger shape validation now validates `transactionId` and the complete
   release manifest before resume/provider work, validates bounded ISO
   timestamps, and caps mutation/rollback history at safe limits.
4. `updateLedger` rejects rebinding of the manifest and pre-existing snapshot
   in addition to transaction/account context while preserving ordinary state
   updates. Regression fixtures now use valid intent/success provenance for
   rollback behavior or assert ledger validation rejection for orphan state.

### Files

- `provisioning/ledger.js`
- `provisioning/provisioner.js`
- `test/provisioner.test.js`
- `test/provisioning-ledger.test.js`

Task 1 provider interfaces and existing retryable-create, exact-absence,
account-immutability, and rollback behavior were preserved. No live provider
state was read or mutated.

### Verification

```text
npm test -- test/provisioner.test.js test/provisioning-ledger.test.js test/wrangler-provider.test.js
3 files passed, 116 tests passed

npm test
26 files passed, 351 tests passed

npm run typecheck
exit 0

node --check provisioning/ledger.js && node --check provisioning/provisioner.js
exit 0

git diff --check
exit 0
```

## Fix round 4

The two remaining rollback-state findings from `task-2-rereview-3.md` are
closed on the requested worktree. No live Wrangler, Cloudflare, or other
provider call was made.

### Fixes

1. Terminal rollback completion now rejects a transaction-owned resource when
   it overlaps the immutable `preExisting` snapshot by name or provider ID.
   Valid terminal rollback and exact-absence proofs remain accepted, while a
   contradictory `rolled_back` state falls through to the pre-existing guard
   and is recorded as blocked without inspection or deletion.
2. Successful `delete-*` mutations now require a kind-matching durable
   resource with name and provider ID in the ledger schema. The successful
   delete matcher also returns false for absent, non-object, array, or
   canonicalization-invalid resources, forcing exact cleanup or failing closed
   instead of throwing from `canonicalJson(undefined)`.

### Regression coverage

- Terminal `rolled_back` completion is rejected for both pre-existing name and
  provider-ID overlap forms.
- A successful delete marker without a resource is rejected by ledger mutation
  validation and by rollback integrity handling before provider work.

### Verification

```text
npm test -- test/provisioner.test.js test/provisioning-ledger.test.js test/wrangler-provider.test.js
3 files passed, 124 tests passed

npm test
26 files passed, 359 tests passed

npm run typecheck
exit 0

node --check provisioning/ledger.js && node --check provisioning/provisioner.js
exit 0

git diff --check
exit 0
```

## Fix round 5

The three remaining important findings from `task-2-rereview-4.md` are
addressed in the requested worktree. No Wrangler, Cloudflare, network, or
other live provider call was made.

### Fixes

1. Fresh provisioning now calls `validateTransactionId` whenever no explicit
   ledger is supplied, including when `transactionId` is undefined. The
   validation occurs before ledger loading, artifact/provider work, or any
   `identify`, capability, or inventory call. Direct valid-ledger resume and
   explicit transaction mismatch handling remain unchanged.
2. Rollback terminal shortcuts now fail closed when any resource kind has a
   pending or ambiguous create intent without durable ownership. The normal
   rollback loop records `ownership_unproven` and transitions to `blocked`
   instead of returning a forged `rolled_back` or `blocked` state.
3. Rollback completion proof now requires the matching successful delete or
   exact-absence mutation to follow the latest matching successful create.
   `delete_succeeded` additionally requires a matching post-create
   `delete_intent`; exact `delete_absent` remains valid without a started
   delete intent. Non-object or missing mutation resources remain non-matches,
   forcing exact cleanup or a fail-closed result.

### Regression coverage

- A fresh request without `transactionId` asserts zero ledger-load and
  provider calls.
- Terminal `rolled_back` and `blocked` ledgers with an unresolved D1 create
  intent must record `ownership_unproven` and remain blocked.
- A signed ledger with successful D1 delete evidence before its matching
   create must perform fresh exact inspection/deletion and record a new
   post-create successful delete before completing.

### Verification

```text
npm test -- test/provisioner.test.js test/provisioning-ledger.test.js test/wrangler-provider.test.js
3 files passed, 128 tests passed

npm test
26 files passed, 363 tests passed

npm run typecheck
exit 0

node --check provisioning/ledger.js && node --check provisioning/provisioner.js
exit 0

git diff --check
exit 0
```

## Fix round 6

The three remaining rollback-state findings from `task-2-rereview-5.md` are
addressed on the requested worktree. No Wrangler, Cloudflare, network, or
other live provider call was made.

### Fixes

1. Terminal rollback now treats the latest pending or ambiguous create intent
   as unresolved for every resource kind, even when an older durable resource
   and delete completion proof exist. The rollback loop checks that state
   before skipping a completed kind and records bounded
   `ownership_unproven`/`blocked` evidence.
2. Durable transaction-owned resources and successful create/delete mutation
   resources now require complete provider identity. Worker records require a
   name, transaction ownership, and a 32-hex provider ID; D1 records require a
   name, provider ID, and transaction ownership; Vectorize records additionally
   require dimensions and one of the immutable `cosine`, `euclidean`, or
   `dot-product` metrics. Partial pre-existing and in-flight intent records
   remain permitted. Malformed provider matches now fail closed on kind as
   well as identity.
3. Terminal delete evidence now evaluates the latest matching delete mutation
   after the matching successful create. Later intents, failures, blocked, or
   ambiguous outcomes invalidate earlier success; a later successful delete or
   exact `delete_absent` result can establish completion, and the intentional
   no-started-intent exact-absence path remains valid.

### Regression coverage

- Worker, D1, and Vectorize ledgers with an older valid completion followed by
  a pending create intent remain blocked and make no exact cleanup call.
- Incomplete Vectorize ownership is rejected as invalid ledger state before
  rollback can record exact absence or call the provider.
- A later matching D1 delete intent forces fresh exact inspection and cleanup
  instead of trusting the earlier delete success.

### Verification

```text
Focused: npm test -- test/provisioner.test.js test/provisioning-ledger.test.js test/wrangler-provider.test.js
3 files passed, 133 tests passed

Full: npm test
26 files passed, 368 tests passed

npm run typecheck
exit 0

node --check provisioning/ledger.js provisioning/provisioner.js
exit 0

git diff --check
exit 0
```
