# Meridian

[![License: MIT](https://img.shields.io/badge/License-MIT-purple.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)

Meridian is a self-hosted personal retrieval-augmented generation (RAG)
backend. It connects a local Mac indexer to Cloudflare Workers, D1, Vectorize,
Workers AI, and a Telegram bot so one authorized user can search an indexed
file collection from an agent or Telegram.

- Project explanation: [jaybharti.me/meridian](https://jaybharti.me/meridian/)
- Companion local integration: [Mac Orchestrator](https://github.com/Jay-2212/mac-orchestrator)

The repository describes the current implementation behind Jay's own
deployment. It is published as a self-hosting reference, not as a managed
service. A new deployment needs its own Cloudflare resources, secrets, Telegram
bot, and local indexer configuration.

## Status

The Worker, schema, Cloudflare bindings, Telegram webhook path, and durable
query workflow are implemented. The repository has a pinned `package.json`
(Vitest + Wrangler), a unit test suite, `node --check` syntax validation, and
a GitHub Actions CI workflow that runs all three plus a `wrangler deploy
--dry-run` on every push. Beyond that, validation still ultimately depends on
testing against the deployer's own Cloudflare resources — CI never touches a
real Cloudflare account.

## Architecture

```text
Local Mac indexer ──Bearer token──> Worker /ingest ──┬──> D1 document chunks
                                                    └──> Vectorize embeddings

Telegram /webhook ──authorized user──> Workflow ──> vector + SQL search
                                      └──────────> Workers AI ──> Telegram reply
```

`src/index.js` defines the `BrainQueryWorkflow` durable-execution class and
re-exports the fetch handler from `src/handlers.js`, which holds all route
logic, validation, and helpers (split this way so `handlers.js` can be unit
tested under plain Node without a `cloudflare:workers` runtime). It exposes
authenticated ingestion, deletion, vector search, diagnostics, and log
routes; the Telegram webhook handles text queries, images, and simple text
documents. Text queries start `BrainQueryWorkflow`, which can perform up to
seven step/retry-bounded search and reasoning steps before sending a
response.

## Implemented capabilities

- Ingests pre-chunked text and 768-dimensional vectors from the local Mac
  indexer into D1 and Vectorize, with vector-dimension and batch-size
  validation before anything reaches Vectorize.
- Deletes all chunks for a path before re-ingestion, keeping D1 and
  Vectorize consistent.
- Combines Vectorize similarity search with D1 lookups for returned text and
  paths.
- Provides keyword/path lookup, diagnostics, and Telegram message logs to the
  authenticated local integration, with secret values redacted from any
  stored/returned error text.
- Uses Workers AI `@cf/baai/bge-base-en-v1.5` for embeddings.
- Uses Workers AI `@cf/zai-org/glm-4.7-flash` for the agentic query workflow.
- Accepts Telegram images for OCR through
  `@cf/meta/llama-3.2-11b-vision-instruct` and accepts text-like document uploads.
- Directs complex PDF, Word, Excel, and PowerPoint files to the local Mac
  indexer because this Worker does not parse those formats itself.
- Stores execution state in Cloudflare Workflows and records Telegram message
  status in D1.

## Data model and privacy

The D1 schema stores document chunk text, the originating absolute local path,
and modification time. It also stores Telegram chat/message identifiers and
workflow status in `message_logs`. Vectorize stores the corresponding 768-value
embeddings.

This is an authenticated personal system, not an end-to-end-private service.
The data path includes the deployer's Mac, Cloudflare D1, Vectorize, Workers AI,
Telegram, and any provider policies that apply to those services. Raw document
text and local paths should be treated as sensitive. Do not index material you
are not permitted to send to those providers. The repository does not make a
retention, residency, or zero-logging guarantee for external services.

See [SECURITY.md](SECURITY.md) for the full threat model, secret rotation
guidance, Telegram webhook hardening, and a precise account of what's stored
and for how long.

The current authorization model is intentionally single-user:

- `/ingest`, `/delete-file`, `/search`, `/search-vector`, `/diagnostics`, and
  `/logs` require `Authorization: Bearer <INGEST_TOKEN>`, compared in
  constant time; an unset or blank token never authorizes.
- `/webhook` compares the Telegram sender with `AUTHORIZED_USER_ID`.
  Unauthorized senders get a bare `200 OK` — no identifying information,
  including their own user ID, is echoed back.
- An optional `TELEGRAM_WEBHOOK_SECRET` validates Telegram's
  `X-Telegram-Bot-Api-Secret-Token` header when configured (see
  SECURITY.md); it's skipped when unset, so existing deployments keep
  working without it.
- There are no accounts, OAuth flows, roles, tenant isolation, or per-document
  access policies.

## Requirements

For a separate deployment you need:

- A Cloudflare account with Workers, D1, Vectorize, Workers AI, and Workflows
  available on the account/plan.
- A Telegram bot and its bot token.
- A unique authorized Telegram user ID.
- A strong ingestion bearer token.
- A local indexer that can produce the payload expected by `/ingest`; the
  current companion is the indexer in Mac Orchestrator.
- Node.js (`^20`, `^22`, or `>=24` — matching Vitest's supported range) and
  `npx` for Wrangler.

Cloudflare and Telegram usage can incur quotas or charges. Check the current
provider pricing, data-processing terms, and limits before deploying.

## Configure your own instance

The checked-in `wrangler.toml` contains deployment-specific binding metadata
for Jay's running instance — treat it as configuration to review, not as a
turnkey template, and don't copy its resource IDs into a new deployment.
Start from [`wrangler.toml.example`](wrangler.toml.example) instead, which
has the same bindings with placeholder values and setup comments.

1. Create your own D1 database, Vectorize index (768 dimensions, cosine
   metric), Worker, and Workflow resources, and fill their names/IDs into
   your copy of `wrangler.toml.example`.
2. Apply the schema:

   ```bash
   npx wrangler d1 execute <your-d1-database-name> --local --file=./schema.sql
   npx wrangler d1 execute <your-d1-database-name> --remote --file=./schema.sql
   ```

   (`schema.sql` is idempotent — `CREATE TABLE`/`CREATE INDEX IF NOT
   EXISTS` throughout — so re-running it is safe.)
3. Create a local `.dev.vars` file for development from the template. It is
   ignored by Git:

   ```bash
   cp .dev.vars.example .dev.vars
   # then fill in real values — see .dev.vars.example for what each one is
   ```
4. Store production secrets with Wrangler rather than committing them:

   ```bash
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put INGEST_TOKEN
   npx wrangler secret put AUTHORIZED_USER_ID
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET   # optional, recommended — see SECURITY.md
   ```
5. Deploy the Worker:

   ```bash
   npx wrangler deploy
   ```
6. Register your Telegram bot's webhook with the deployed `/webhook` URL
   (and, if you set `TELEGRAM_WEBHOOK_SECRET`, pass `secret_token` to
   `setWebhook` — see SECURITY.md for the exact call) and configure the
   companion local indexer to use that URL and the same `INGEST_TOKEN`. Do
   not put the token in a checked-in config file.

If you're upgrading an **existing** deployment created before the indexes in
`migrations/0001_add_indexes.sql` were added, run that file instead of
re-running the full schema:

```bash
npx wrangler d1 execute <your-db-name> --remote --file=./migrations/0001_add_indexes.sql
```

## Local development

```bash
npm install
npx wrangler dev
```

The Worker expects the local `.dev.vars` values above. Use a local D1
database while iterating and a separately configured remote database for
deployment.

## Testing & verification

```bash
npm install       # installs pinned dev dependencies from package-lock.json
npm test          # unit tests (Vitest) against mocked D1/Vectorize/AI/Workflow bindings
npm run typecheck # node --check syntax validation of src/*.js and scripts/*.mjs
npm run dry-run   # wrangler deploy --dry-run — validates bundling/config, deploys nothing
git diff --check  # whitespace-error check
```

Tests run against `src/handlers.js` (HTTP routes) and `src/index.js`
(`BrainQueryWorkflow`, loaded via a `cloudflare:workers` test stub) with
hand-rolled mock bindings — no Cloudflare account, network access, or real
Worker runtime required. See `test/mocks.js` for what's mocked,
`test/contracts.test.js` for the spec-mapped operational-verification
checklist (unauthenticated access, malformed auth, generic error responses,
secret redaction, pre-provider-call validation, webhook identifier leakage,
and example-config hygiene), and `CONTRIBUTING.md` for expectations on new
tests.

**What CI proves** (`.github/workflows/ci.yml`, on every push, no Cloudflare
account access): the pinned dependency tree installs from the lockfile,
`src/*.js` and `scripts/*.mjs` parse, all unit tests pass, the Worker still
bundles under `wrangler deploy --dry-run`, and a tracked-file scan finds
neither the historical leaked-token pattern nor a Telegram-bot-token-shaped
string anywhere except `SECURITY.md`'s deliberate historical mention, nor a
UUID-shaped Cloudflare resource ID anywhere except `wrangler.toml`'s expected
real D1 database ID (both scans also skip the workflow file itself, to avoid
matching its own pattern text; the UUID scan also skips the generated
`worker-configuration.d.ts`).

**What the local mocks prove**: that `src/handlers.js` and
`BrainQueryWorkflow` satisfy the exact D1/Vectorize/Workers AI/Workflow call
shapes encoded in `test/mocks.js` — auth fails closed, size/vector/batch
limits reject bad input before those calls happen, D1 is written before
Vectorize, Telegram file ingestion is idempotent, and errors are redacted.
They do **not** prove that a real D1 database, Vectorize index, or Workers AI
model behaves identically to the mock, that account quotas or plan limits
are sufficient, or that the actual bundled Worker runs correctly under
`workerd`.

**What a human operator must verify against a real deployment** (no
substitute in this repository for any of these):

1. Apply `schema.sql` (and `migrations/0001_add_indexes.sql` for upgrades) to
   a real D1 database, and set all four secrets with `wrangler secret put`.
2. `npx wrangler deploy`, then optionally run the read-only live smoke check
   against that deployment:
   ```bash
   MERIDIAN_LIVE_BASE_URL=https://<your-worker>.workers.dev \
   MERIDIAN_LIVE_INGEST_TOKEN=<your INGEST_TOKEN> \
   npm run smoke:live
   ```
   `scripts/live-smoke.mjs` requires both variables explicitly (never reads
   checked-in values, never prints them or the base URL), defaults to doing
   nothing if they're unset, and only performs read-only checks — it never
   ingests, deletes, sends a Telegram message, or writes to D1/Vectorize.
   See the comments at the top of that file for exactly what each check does
   and does not prove (in particular, its `/webhook` probe only proves the
   endpoint is reachable and doesn't error, not that the webhook secret or
   sender-authorization checks are correctly configured).
3. Register the real Telegram webhook (see SECURITY.md for the
   `secret_token` call) and send one real message end-to-end to confirm the
   agent pipeline, Workers AI models, and Telegram replies actually work.
4. Exercise ingestion, deletion, search, and complex-file fallback against
   that real deployment before sending real documents.
5. If this deployment's history ever matched the pattern described in
   SECURITY.md's "Known historical exposure" section, rotate `INGEST_TOKEN`
   using the procedure documented there. That rotation is an operator action
   against a live Cloudflare account — nothing in this repository can verify
   whether it has been done for any given deployment.

## Limitations and operational notes

- This code is designed around one authorized user and one personal index.
- Absolute Mac paths are stored as metadata and are not portable between
  machines.
- Complex office/PDF parsing remains a local-indexer responsibility.
- The Telegram webhook and the `/ingest` routes are public network endpoints;
  their security depends on correct secrets and deployment configuration.
- Cloudflare, Telegram, Workers AI, and Vectorize availability and pricing can
  change independently of this repository.
- The agent prompt contains personal-deployment wording and should be reviewed
  before adapting it for a different audience.

## Contributing

Issues and pull requests are welcome for reproducible bugs, provider/API
compatibility updates, safer defaults, and self-hosting documentation. See
[CONTRIBUTING.md](CONTRIBUTING.md) for setup, the pre-PR checklist, and
expectations for security-sensitive changes. Redact tokens, database IDs,
Telegram IDs, local paths, and document text from reports and issues.

## License

The existing [MIT License](LICENSE) is preserved. It applies to the original
source and documentation in this repository. Cloudflare, Telegram, model, and
other third-party services remain subject to their own terms and policies —
this project doesn't redistribute their code, only calls their APIs at
runtime.
