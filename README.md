# Meridian

[![License: MIT](https://img.shields.io/badge/License-MIT-purple.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)

Meridian is an optional, self-hosted semantic index for user-selected files.
The default public deployment is Meridian Core: a narrow Worker API backed by
D1, Vectorize, and Workers AI. Local Pattern Search, normal Mac file
operations, UI automation, OCR, shell, clipboard, remote connectors, and
Telegram Send do not require Meridian.

- Project explanation: [jaybharti.me/meridian](https://jaybharti.me/meridian/)
- Companion local integration: [Mac Orchestrator](https://github.com/Jay-2212/mac-orchestrator)

Meridian Core is a self-hosting reference, not a managed service. Each
deployment owns its Cloudflare resources and `MERIDIAN_CORE_TOKEN` secret.
The checked-in configuration intentionally contains only generic resource
names and no account-specific IDs.

## Core boundary

The default Worker entrypoint is `src/core/worker.js`. It imports only Core
modules and does not require Cloudflare Workflows, Telegram credentials,
Telegram webhook configuration, or Telegram message logs. The historical
Telegram webhook and `BrainQueryWorkflow` remain in the repository for later
Phase 6 work, but they are outside the Core build and deployment path.

## Optional one-shot indexer

Meridian ships the canonical optional indexer under [`src/indexer/`](src/indexer/).
Its immutable protocol is documented in
[`docs/phase5/INDEXER_PROTOCOL.md`](docs/phase5/INDEXER_PROTOCOL.md). The process
accepts explicit local source selections, keeps absolute roots local, sends only
opaque source IDs and relative paths to Core, emits structured progress, and
uses Core's begin → ingest → commit reconciliation flow. Mac Orchestrator owns
installation, configuration, scheduling, and lifecycle; it must not duplicate
the indexer or add its dependencies to the base runtime.

Invoke it as a one-shot process with JSON on stdin and `MERIDIAN_CORE_TOKEN`
supplied through the process environment:

```bash
MERIDIAN_CORE_TOKEN='<local-secret>' npm run indexer < invocation.json
```

The invocation must contain explicit `sources` with `sourceId`, a local-only
`rootPath`, and nonempty relative `paths`; there is no default scan of a home
directory. Persisted state is optional but should be an explicit local state
file for retry and unchanged-content detection. Progress and error output never
includes the token, absolute root, document text, vectors, or raw provider body.

Core owns the `@cf/baai/bge-base-en-v1.5` embedding contract: 768 dimensions
with cosine similarity. Its versioned API is `1.0.0`, and its schema version
is `2`. The machine-readable compatibility source is
[`compatibility/meridian-core.json`](compatibility/meridian-core.json), with
the implementation contract in
[`docs/superpowers/specs/2026-08-14-meridian-core-contract-generalization-design.md`](docs/superpowers/specs/2026-08-14-meridian-core-contract-generalization-design.md).

Public endpoints:

| Endpoint | Purpose | Auth |
| --- | --- | --- |
| `GET /health` | Minimal liveness response | No |
| `GET /version` | API, schema, release, model, and compatibility manifest | No |
| `GET /diagnostics` | Safe dependency and migration state | Core bearer token |
| `POST /api/v1/sources/reconcile` | Begin, commit, or cancel a generation | Core bearer token |
| `POST /api/v1/ingest` | Stage and embed ordered chunks | Core bearer token |
| `POST /api/v1/search` | Semantic search over active generations | Core bearer token |
| `POST /api/v1/sources/delete` | Idempotently delete one opaque source | Core bearer token |
| `POST /api/v1/purge` | Explicitly confirmed Core data purge | Core bearer token |
| `POST /api/v1/cleanup` | Retry stale Vectorize cleanup | Core bearer token |

## Source identity and replacement safety

The Mac owns the selected absolute folder path. It must never send that path
to Meridian. Core accepts an opaque `source_id`, a normalized relative path,
an optional safe display name, version metadata, and chunk content. Unix and
macOS absolute paths, file URLs, Windows paths, backslashes, traversal, and
null bytes are rejected before provider calls. Absolute paths are not logged,
stored in IDs, or returned by diagnostics.

Ingest is generation-based. D1 records a new generation and its chunks as
pending before provider calls. AI and Vectorize work completes before the
generation can become active. The prior active generation remains searchable
when replacement fails. D1 commits the active-generation pointer; Vectorize
cleanup is separate, queued, and retryable because D1 and Vectorize do not
share an atomic transaction. Repeated identical ingest is idempotent, and
delete is safe to retry.

## Configure a Core deployment

Wrangler’s default configuration is [`wrangler.toml`](wrangler.toml). The
generic template is [`wrangler.toml.example`](wrangler.toml.example). Create
resources in your own Cloudflare account and replace both the generic D1
`database_name` and `database_id`, as well as the Vectorize index name, before
a real deploy. The D1 database must use the Core schema and the Vectorize
index must be 768-dimensional with cosine metric.

```bash
npm ci
npx wrangler d1 create meridian-core-db
# Copy the returned D1 name and database_id into wrangler.toml.
npx wrangler vectorize create meridian-core-index --dimensions=768 --metric=cosine
npx wrangler d1 execute meridian-core-db --remote --file=./schema.sql
npx wrangler secret put MERIDIAN_CORE_TOKEN
npm run dry-run
npx wrangler deploy
```

For local development:

```bash
cp .dev.vars.example .dev.vars
# Fill only MERIDIAN_CORE_TOKEN with a high-entropy local value.
npx wrangler dev
```

The Core contract does not infer or migrate historical absolute-path
identities. The ordered migration path preserves old tables and explicitly
marks a rebuild as required when a safe opaque `source_id` cannot be inferred.
See [`schema.sql`](schema.sql), [`migrations/0001_core_foundation.sql`](migrations/0001_core_foundation.sql), and
[`src/core/schema.js`](src/core/schema.js) for executable schema sources.

## Preserved legacy Telegram path

The repository still contains historical Telegram webhook and Workflow code
so Phase 6 can decide how to evolve it. That path is not part of the default
Core deployment and is not a Core compatibility requirement. Do not add
Telegram secrets, `BRAIN_WORKFLOW`, `message_logs`, or personal identity
assumptions to Core configuration. The names remain intentionally distinct:
Meridian Semantic Search is Core; Meridian Telegram Assistant is Phase 6.

## Testing and verification

The complete offline validation path requires no Cloudflare account or live
resources:

```bash
npm ci
npm test
npm run typecheck
npm run dry-run
node scripts/provision.mjs --core-manifest --source-root <core-artifact-root>
git diff --check
```

`npm run typecheck` syntax-checks every Core module, the preserved legacy
Worker/test path, and scripts. `npm run dry-run` bundles only the Core
entrypoint and reports D1, Vectorize, and Workers AI bindings. CI runs these
checks plus tracked-file hygiene scans that reject known secret patterns,
personal Cloudflare UUIDs, historical resource names, and non-Core bindings
in checked-in deployment configuration.

Core tests use deterministic D1, Vectorize, and AI mocks. They cover contract
versions, authentication failures, path leakage rejection, safe provider
errors, staged replacement, idempotency, cleanup recovery, diagnostics
redaction, deployment configuration, and bundle independence. They do not
prove provider quotas, account permissions, real D1/Vectorize behavior, or a
live deployment.

Before using a real deployment, an operator must verify the account resources,
apply the schema and migrations, set the secret with Wrangler, exercise
ingest/search/delete/replacement failure behavior with non-sensitive test
data, and review current Cloudflare pricing and data-processing terms. No
live Cloudflare deployment is performed by this repository’s test commands.

See [SECURITY.md](SECURITY.md) for the broader historical threat model and
credential-rotation guidance. Never put tokens, document text, embeddings,
absolute local paths, database IDs, or Telegram identifiers in issues or
logs.

## Contributing

Issues and pull requests are welcome for reproducible bugs, provider/API
compatibility updates, safer defaults, and self-hosting documentation. Keep
Core and the preserved Phase 6 Telegram path separate, and add executable
tests when changing a contract.

## License

The existing [MIT License](LICENSE) applies to this source and documentation.
Cloudflare, Telegram, model, and other third-party services remain subject to
their own terms and policies.
