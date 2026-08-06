# 🧠 Meridian

[![License: MIT](https://img.shields.io/badge/License-MIT-purple.svg)](https://opensource.org/licenses/MIT)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)

An advanced **Retrieval-Augmented Generation (RAG) Personal Second Brain** backend, deployed as a Cloudflare Worker using Cloudflare Workflows, D1 Relational Databases, and Vectorize Spaces. It connects your personal Mac files to a secure, private Telegram chatbot, and shares its index with [mac-orchestrator](https://github.com/Jay-2212/mac-orchestrator), whose local indexer writes into the same backend and whose `vector_search` tool reads back out of it.

Site: [jaybharti.me/meridian](https://jaybharti.me/meridian)

Internally, the Cloudflare resources (worker name, D1 database `mac-brain-db`, Vectorize index `mac-brain-index`) keep their original names since they're bound to a running deployment. Only the public name changed.

---

## 🚀 Key Features

*   **⚡ Cloudflare Workflows**: Durable, step-based execution engine that overcomes the standard 30-second serverless timeout limit. Offers per-step retries and stateful LLM reasoning loops.
*   **🤖 Multi-Turn Agentic Search**: Employs up to 7 iterative reasoning steps using `@cf/zai-org/glm-4.7-flash` to query database tables, scan text records, and inspect files before delivering the final answer.
*   **📂 Mixed Relational & Vector Search**: Combines traditional relational querying (`D1 SQL`) with dense vector search similarity using a 768-dimensional space (`Vectorize`).
*   **📷 Image & OCR Support**: Handles documents, text files, and images sent via Telegram. Performs OCR parsing using `@cf/meta/llama-3.2-11b-vision-instruct`.
*   **🔒 Authenticated**: Ingestion/retrieval endpoints require a bearer token, and the Telegram bot only responds to a single authorized user ID. See [SECURITY.md](SECURITY.md) for the full threat model, what is and isn't defended against, and data retention details — this is a self-hosted single-user tool, not an audited or certified privacy product.

---

## 🛠️ Architecture Overview

```
                      +-----------------------------+
                      |       Telegram Bot Chat     |
                      +--------------+--------------+
                                     |
                                     v
                        +------------+------------+
                        |  Cloudflare Worker       |
                        |  (Webhook Handler)       |
                        +--+---------------------+-+
                            |                     |
                    File Ingestion          Text Query
                    (ctx.waitUntil)         (Workflow)
                            |                     |
                            v                     v
                    +-------+-------+   +---------+---------+
                    | Direct D1 +   |   | BrainQueryWorkflow |
                    | Vectorize     |   | (Durable Execution)|
                    | Insert        |   | Up to 7 agent steps|
                    +---------------+   | with auto-retries  |
                                        +---------+---------+
                                                  |
                                        +---------+---------+
                                        | D1: documents      |
                                        | Vectorize:         |
                                        |  mac-brain-index   |
                                        | Workers AI (LLM)   |
                                        +--------------------+
```

---

## ⚙️ Configuration & Secrets

> [!IMPORTANT]
> **Keep your secrets safe!** Never hardcode actual production credentials in `wrangler.toml` or commit them to Git.

The application relies on three primary environment variables:

1.  `TELEGRAM_BOT_TOKEN`: The API token for your Telegram Bot.
2.  `INGEST_TOKEN`: A secure bearer token used to authorize files uploaded from your local Mac indexer.
3.  `AUTHORIZED_USER_ID`: The Telegram chat ID of the authorized owner (prevents others from querying your files).

### Setting Up Secrets (Locally & Production)

#### Local Development (`.dev.vars`)
Copy `.dev.vars.example` to `.dev.vars` (excluded by `.gitignore`) at the root of the project and fill in real values:
```env
TELEGRAM_BOT_TOKEN="your_telegram_bot_token"
INGEST_TOKEN="your_custom_secure_bearer_token"
AUTHORIZED_USER_ID="your_telegram_numeric_id"
TELEGRAM_WEBHOOK_SECRET="optional_random_string_for_telegram_secret_token_validation"
```

#### Production (Cloudflare Dashboard)
Deploy secrets securely to Cloudflare:
```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put INGEST_TOKEN
npx wrangler secret put AUTHORIZED_USER_ID
```

---

## 📦 Database Schemas

### D1 Relational Schema
```sql
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,               -- UUID hash of chunk
  text TEXT,                         -- Raw chunk text
  path TEXT,                         -- Absolute file path
  modified REAL                      -- File modification time
);

CREATE TABLE IF NOT EXISTS message_logs (
  id TEXT PRIMARY KEY,               -- Unique key (chat_id-message_id)
  chat_id INTEGER,                   -- Telegram Chat ID
  message_id INTEGER,                -- Telegram Message ID
  timestamp TEXT,                    -- ISO 8601 Timestamp of execution
  status TEXT,                       -- 'RUNNING', 'SUCCESS', 'FAILED'
  error TEXT                         -- Error description if FAILED
);

CREATE INDEX IF NOT EXISTS idx_documents_path ON documents(path);
CREATE INDEX IF NOT EXISTS idx_message_logs_timestamp ON message_logs(timestamp);
```

`schema.sql` is idempotent (`IF NOT EXISTS` everywhere) and safe to re-run.
If you're upgrading an existing deployment that predates the indexes, run
`migrations/0001_add_indexes.sql` instead of the full schema — see
[Database Migrations](#database-migrations) below.

### Vectorize Space Config
*   **Index Name:** `mac-brain-index`
*   **Dimensions:** `768` (BGE-base-en model dimensions)
*   **Metric:** `Cosine similarity`

---

## 🧪 Development & Testing

```bash
npm install                 # installs pinned dev dependencies from package-lock.json
npm test                    # unit tests (Vitest) against mocked D1/Vectorize/AI bindings
npm run typecheck           # node --check syntax validation of src/*.js
npm run dry-run             # wrangler deploy --dry-run — validates bundling/config, deploys nothing
npm run dev                 # wrangler dev, local server using .dev.vars
```

Tests run against `src/handlers.js` (HTTP routes) and `src/index.js`
(`BrainQueryWorkflow`, loaded via a `cloudflare:workers` test stub) with
hand-rolled mock bindings — no Cloudflare account, network access, or real
Worker runtime required. See `test/mocks.js` for what's mocked and
`CONTRIBUTING.md` for expectations on new tests. CI
(`.github/workflows/ci.yml`) runs typecheck, tests, and the dry-run on every
push.

## 🚀 Commands

### Local Development
```bash
npm run dev
```

### Database Migrations

To initialize a fresh D1 database:
```bash
npx wrangler d1 execute <your-db-name> --local --file=./schema.sql   # Local DB
npx wrangler d1 execute <your-db-name> --remote --file=./schema.sql  # Production DB
```

To upgrade an **existing** database created before the `documents(path)` /
`message_logs(timestamp)` indexes were added, run the incremental migration
instead of re-running the full schema:
```bash
npx wrangler d1 execute <your-db-name> --remote --file=./migrations/0001_add_indexes.sql
```
This only adds indexes (`CREATE INDEX IF NOT EXISTS`) — it does not touch
existing rows and is safe to run multiple times.

### Project Deployment
```bash
npx wrangler deploy
```

---

## 🧑‍💻 Self-Hosting

The `wrangler.toml` committed in this repo is the maintainer's live
deployment config — it points at already-provisioned Cloudflare resources
and is **not** a reusable template. To self-host your own instance, start
from [`wrangler.toml.example`](wrangler.toml.example), which documents the
setup order (create your own D1 database, Vectorize index, and secrets) with
placeholder resource identifiers instead of someone else's.

---

## 📄 License
This project is licensed under the MIT License. See [LICENSE](LICENSE) for details. It bundles/depends on third-party services (Cloudflare Workers AI models, Telegram Bot API) under their own respective terms — this project doesn't redistribute their code, only calls their APIs at runtime.
