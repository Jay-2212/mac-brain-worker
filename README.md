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
query workflow are implemented. The repository has no automated test suite or
Node package manifest; validation currently consists of JavaScript syntax
checks, Wrangler validation/deployment checks, and testing against the deployer's
own Cloudflare resources.

## Architecture

```text
Local Mac indexer ──Bearer token──> Worker /ingest ──┬──> D1 document chunks
                                                    └──> Vectorize embeddings

Telegram /webhook ──authorized user──> Workflow ──> vector + SQL search
                                      └──────────> Workers AI ──> Telegram reply
```

The Worker in `src/index.js` is the only application source file. It exposes
authenticated ingestion, deletion, vector search, diagnostics, and log routes;
the Telegram webhook handles text queries, images, and simple text documents.
Text queries start `BrainQueryWorkflow`, which can perform up to seven
step/retry-bounded search and reasoning steps before sending a response.

## Implemented capabilities

- Ingests pre-chunked text and 768-dimensional vectors from the local Mac
  indexer into D1 and Vectorize.
- Deletes all chunks for a path before re-ingestion.
- Combines Vectorize similarity search with D1 lookups for returned text and
  paths.
- Provides keyword/path lookup, diagnostics, and Telegram message logs to the
  authenticated local integration.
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

The current authorization model is intentionally single-user:

- `/ingest`, `/delete-file`, `/search`, `/search-vector`, `/diagnostics`, and
  `/logs` require `Authorization: Bearer <INGEST_TOKEN>`.
- `/webhook` compares the Telegram sender with `AUTHORIZED_USER_ID`.
- There are no accounts, OAuth flows, roles, tenant isolation, or per-document
  access policies.

Unauthorized Telegram messages receive a response containing the sender's
Telegram user ID. Review that behavior before using the Worker with a public
bot or changing the webhook policy.

## Requirements

For a separate deployment you need:

- A Cloudflare account with Workers, D1, Vectorize, Workers AI, and Workflows
  available on the account/plan.
- A Telegram bot and its bot token.
- A unique authorized Telegram user ID.
- A strong ingestion bearer token.
- A local indexer that can produce the payload expected by `/ingest`; the
  current companion is the indexer in Mac Orchestrator.
- Node.js and `npx` for Wrangler. The repository does not pin Wrangler in a
  `package.json`.

Cloudflare and Telegram usage can incur quotas or charges. Check the current
provider pricing, data-processing terms, and limits before deploying.

## Configure your own instance

1. Create your own D1 database, Vectorize index, Worker, and Workflow resources.
2. Replace the deployment-specific bindings in `wrangler.toml` with your own
   resource names and IDs. Do not copy another user's database or index
   identifiers into a new deployment.
3. Apply the schema:

   ```bash
   npx wrangler d1 execute <your-d1-database-name> --local --file=./schema.sql
   npx wrangler d1 execute <your-d1-database-name> --remote --file=./schema.sql
   ```

4. Create a local `.dev.vars` file for development. It is ignored by Git:

   ```env
   TELEGRAM_BOT_TOKEN=replace-with-your-bot-token
   INGEST_TOKEN=replace-with-a-long-random-token
   AUTHORIZED_USER_ID=replace-with-your-telegram-user-id
   ```

5. Store production secrets with Wrangler rather than committing them:

   ```bash
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put INGEST_TOKEN
   npx wrangler secret put AUTHORIZED_USER_ID
   ```

6. Deploy the Worker:

   ```bash
   npx wrangler deploy
   ```

7. Register your Telegram bot's webhook with the deployed `/webhook` URL and
   configure the companion local indexer to use that URL and the same
   `INGEST_TOKEN`. Do not put the token in a checked-in config file.

The checked-in `wrangler.toml` contains deployment-specific binding metadata for
Jay's running instance. Treat it as configuration to review, not as a turnkey
template. No credentials belong in that file.

## Local development

```bash
npx wrangler dev
```

The Worker expects the local `.dev.vars` values above. Use a local D1 database
while iterating and a separately configured remote database for deployment.

## Verification

The repository currently has no `npm test` or `npm run dev` script. Useful
checks are:

```bash
node --check src/index.js
npx wrangler deploy --dry-run
git diff --check
```

Exercise ingestion, deletion, search, diagnostics, the Telegram authorization
path, and complex-file fallback against a test deployment before sending real
documents. A successful syntax or dry-run check does not prove that Cloudflare
bindings, secrets, Telegram webhooks, or provider quotas are configured
correctly.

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
compatibility updates, safer defaults, and self-hosting documentation. Redact
tokens, database IDs, Telegram IDs, local paths, and document text from reports.

## License

The existing [MIT License](LICENSE) is preserved. It applies to the original
source and documentation in this repository. Cloudflare, Telegram, model, and
other third-party services remain subject to their own terms and policies.
