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
*   **🔒 Secure & Private**: Fully authenticated using bearer tokens for ingestion/retrieval endpoints, ensuring your personal files remain private.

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

#### Local Development (`.devvars`)
Create a file named `.devvars` (which is excluded by `.gitignore`) at the root of the project:
```env
TELEGRAM_BOT_TOKEN="your_telegram_bot_token"
INGEST_TOKEN="your_custom_secure_bearer_token"
AUTHORIZED_USER_ID="your_telegram_numeric_id"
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
```

### Vectorize Space Config
*   **Index Name:** `mac-brain-index`
*   **Dimensions:** `768` (BGE-base-en model dimensions)
*   **Metric:** `Cosine similarity`

---

## 🚀 Commands

### Local Development
```bash
npm run dev
```

### Database Migrations
To initialize the D1 database tables:
```bash
npx wrangler d1 execute mac-brain-db --local --file=./schema.sql # Local DB
npx wrangler d1 execute mac-brain-db --remote --file=./schema.sql # Production DB
```

### Project Deployment
```bash
npx wrangler deploy
```

---

## 📄 License
This project is licensed under the MIT License. See [LICENSE](LICENSE) for details.
