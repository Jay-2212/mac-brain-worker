# Mac Second Brain - RAG File Database Blueprint & Instructions

This document is the consolidated system blueprint, runbook, and guide for the **Mac Second Brain** file indexer pipeline. It details the high-level architecture, ingestion pipelines, database schemas, prompt engineering, logging pipelines, and operational runbooks.

---

## 1. High-Level System Architecture

The project maintains a file-indexing RAG database (backed by a Cloudflare D1 relational schema and a Cloudflare Vectorize space) connected to a Telegram chatbot interface. All heavy query processing runs through **Cloudflare Workflows** for durable, unlimited-time execution.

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

### Key Architecture Decision: Cloudflare Workflows

The previous architecture used `ctx.waitUntil()` to background the AI agent loop, but this had a **hard 30-second wall-clock limit**. Complex queries with multiple search steps and LLM reasoning would silently fail.

The new architecture uses **Cloudflare Workflows** (`WorkflowEntrypoint`), which provides:
- **Unlimited execution time** — no wall-clock cap on the total workflow duration.
- **Per-step retries** — if a single LLM call or DB query fails, only that step retries (not the entire pipeline).
- **Durable state** — each `step.do()` persists its result. If the engine hibernates and wakes up, previous steps don't re-execute.
- **Free plan compatible** — works on the Workers Free plan (up to 1,024 steps per instance).

---

## 2. Ingestion Pipeline

### File Ingestion (Offline Embedding, Directory Exclusions, and Vectorized Streaming)
1. **Local Python Indexer (`indexer.py`):** Located at `~/Documents/mac-orchestrator/indexer.py`, this script crawls directories (`Documents`, `Downloads`, `Desktop`, and `OneDrive`).
2. **Noise Mitigation (Directory Exclusions):** To prevent polluting the index, specific folders (e.g. `node_modules`, `.git`, `RSS Feed`, `Aeon-Reading`, `VARC`, `asptor`, etc.) are skipped entirely via `IGNORE_DIRS` in `indexer.py`.
3. **Offline Embedding Generation:** If files are added or modified, the script chunks them locally and runs the `BAAI/bge-base-en-v1.5` model (768 dimensions) offline on the Mac to protect Cloudflare Workers AI free limits.
4. **Vectorized Streaming:** Chunks are processed and encoded locally in sub-batches of 50 to keep the memory footprint low and avoid Mac CPU spikes when ingesting large files.
5. **Log Cleanliness:** The indexer sets `HF_HUB_DISABLE_PROGRESS_BARS` and `TOKENIZERS_PARALLELISM` environment variables to suppress HuggingFace downloading/tqdm progress bars and warnings, keeping console logs clean.
6. **Worker Upload:** The indexer POSTs pre-computed vectors and text chunks to `/ingest` immediately as each sub-batch of 50 is generated, with a 100ms cooling period to avoid D1 database locks.

### Telegram File Uploads
Files and images sent directly to the Telegram bot are processed in the fetch handler using `ctx.waitUntil()` (lightweight enough to stay within 30 seconds):
- **Images**: OCR via `@cf/meta/llama-3.2-11b-vision-instruct`
- **Text files** (`.md`, `.csv`, `.txt`): Decoded and stored directly
- **Unsupported formats** (PDF, Word, Excel): User is prompted to save to iCloud/OneDrive for the Python indexer to pick up

---

## 3. Database Schema Definitions

### Cloudflare D1 Relational Schema
```sql
-- File Indexer Documents
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,               -- UUID hash of chunk
  text TEXT,                         -- Raw chunk text
  path TEXT,                         -- Absolute file path
  modified REAL                      -- File modification time
);

-- Webhook Execution Log Tracker
CREATE TABLE IF NOT EXISTS message_logs (
  id TEXT PRIMARY KEY,               -- Unique key (chat_id-message_id)
  chat_id INTEGER,                   -- Telegram Chat ID
  message_id INTEGER,                -- Telegram Message ID
  timestamp TEXT,                    -- ISO 8601 Timestamp of execution
  status TEXT,                       -- 'RUNNING', 'SUCCESS', 'FAILED'
  error TEXT                         -- Error description if FAILED
);
```

### Cloudflare Vectorize Schema
* **Index name:** `mac-brain-index`
* **Dimensions:** 768
* **Metric:** Cosine similarity

---

## 4. Query Processing Pipeline (Workflow-Based)

When the Telegram webhook receives a text message, the following pipeline executes:

### 4.1 Fetch Handler (Instant Response)
1. The webhook validates the user via `AUTHORIZED_USER_ID`.
2. Sends an initial "🔍 Thinking..." status message to Telegram.
3. Logs the message as `RUNNING` in D1.
4. **Creates a `BrainQueryWorkflow` instance** with the chat ID, message text, and status message ID as payload.
5. Returns `200 OK` to Telegram immediately. The heavy processing now runs durably in the background.

### 4.2 BrainQueryWorkflow (Durable Agent Loop)
The workflow runs through these durable steps:

**Step 1 — Date Context Computation:**
Calculates timezone-aware dates (today, yesterday, last Monday–Sunday) for accurate relative date querying.

**Step 2 — Pre-Search Vector Lookup:**
Runs an initial semantic search (top 5) against the Vectorize index. Updates the Telegram status to "🔍 Searching your files...". Results are injected into the agent's system prompt as fast-track context.

**Steps 3-N — Iterative Agent Loop (up to 7 iterations):**
Each iteration consists of two durable sub-steps:
- **Agent Reasoning**: Calls `@cf/zai-org/glm-4.7-flash` with the full conversation history and search context. The LLM decides which action to take next.
- **Action Execution**: Executes the chosen search action (vector search, file path search, keyword search, fetch file content, or search within file).

The agent updates the Telegram status message at each step with what it's doing (e.g., "🔍 Step 2: Searching semantically for 'hospice salary'...").

**Final Step — Answer Delivery:**
The final answer is sent to Telegram by editing the original status message. If the response exceeds 4096 characters, it's split on newline boundaries.

### 4.3 Agent Search Actions
The agent has access to 5 search tools plus a respond action:

| Action | Description | When to Use |
|:---|:---|:---|
| `vectorSearch(query)` | Semantic embedding search (top 12) | Finding relevant files by topic/concept |
| `filePathSearch(term)` | SQL wildcard search on file paths | Finding documents by name ("viva", "hospice") |
| `keywordSearch(term)` | SQL wildcard search inside text | Finding specific terms in content |
| `fetchFileContent(path)` | Read full file content (up to 50,000 characters) | Reading entire documents for complete context |
| `searchFileContent(path, term)` | Search within a specific file for keyword | Pinpointing data in large spreadsheets/CSVs |
| `respond(answer)` | Deliver final answer | When the agent has enough data |

### 4.4 Agent Philosophy: "Rich Assistant" Mode
The agent is designed to prioritize **accuracy over speed**:
- It will dig deep into files to find exact values, not just snippets.
- It uses up to 7 search iterations to find precise answers.
- It reads full file content when snippets are insufficient.
- It tries multiple search keywords for spreadsheets/CSVs.
- It never guesses or extrapolates — it finds the actual data.

### 4.5 Fallback Synthesis
If the agent loop exhausts all 7 iterations without calling `respond`, or if the LLM produces invalid JSON, a fallback synthesis step runs. This performs a standard vector search and uses the LLM to compile the best possible answer from the available context.

---

## 5. Cloudflare Workflow Configuration

### Wrangler Binding
```toml
[[workflows]]
name = "brain-query-workflow"
binding = "BRAIN_WORKFLOW"
class_name = "BrainQueryWorkflow"
```

### Step Retry Configuration
Each step type has tailored retry settings:
- **LLM Reasoning Steps**: 2 retries, 3s delay, exponential backoff, 120s timeout
- **Search Action Steps**: 2 retries, 3s delay, exponential backoff, 60s timeout
- **Status Update Steps**: 1 retry, 1s delay, 10s timeout
- **Final Answer Step**: 3 retries, 2s delay, exponential backoff, 30s timeout

### Compatibility Date
The `compatibility_date` in `wrangler.toml` is set to `2025-05-26` to ensure access to the latest Workflows API features.

---

## 6. System Health & Diagnostics

The Cloudflare Worker exposes the following endpoints for maintenance (secured via `Authorization: Bearer <INGEST_TOKEN>`):
* `GET /diagnostics`: Returns a JSON summary of database counts, timestamp, and Vectorize count descriptors.
* `POST /search-vector`: Allows developers to query Vectorize by passing raw pre-computed vector floats, bypassing CLI yargs parsing limitations on negative floats.
* `GET /logs?limit=N`: Returns a JSON array of the last N executed Telegram webhook messages, including their status (`RUNNING`, `SUCCESS`, or `FAILED`) and details of any errors encountered.

---

## 7. Managing the Local File Indexer Daemon (DEACTIVATED)

> [!WARNING]
> **Daemon Deactivated**
> To prevent excessive memory/CPU consumption, the local file indexer daemon has been **completely stopped and disabled**. The Launch Agent configuration has been renamed to `com.jay.macorchestrator.indexer.plist.bak` to prevent macOS from loading it.

* **Status check:** No python processes or background scheduler runs are currently active.
* **To check if any manual run of the indexer is active:**
  ```bash
  ps aux | grep indexer.py
  ```
* **To permanently re-enable and load the 6-hour scheduler:**
  1. Restore the plist filename:
     ```bash
     mv ~/Library/LaunchAgents/com.jay.macorchestrator.indexer.plist.bak ~/Library/LaunchAgents/com.jay.macorchestrator.indexer.plist
     ```
  2. Load the agent into launchctl:
     ```bash
     launchctl load ~/Library/LaunchAgents/com.jay.macorchestrator.indexer.plist
     ```
* **To manually run a single scan/index:**
  ```bash
  ~/Documents/mac-orchestrator/.venv/bin/python ~/Documents/mac-orchestrator/indexer.py
  ```


---

## 8. Managing Workflow Instances

You can inspect and manage running Workflow instances using the Wrangler CLI:

* **List workflow instances:**
  ```bash
  npx wrangler workflows instances list brain-query-workflow
  ```
* **Check a specific instance status:**
  ```bash
  npx wrangler workflows instances describe brain-query-workflow <instance-id>
  ```
* **Terminate a stuck instance:**
  ```bash
  npx wrangler workflows instances terminate brain-query-workflow <instance-id>
  ```

---

## 9. Guidelines for AI Maintenance Agents

If you are an AI assistant working on this repository, please follow these guidelines:

> [!WARNING]
> **Keep Documentation Updated**
> Whenever you modify files, configuration bindings, database schemas, API routes, or script behaviors, you **MUST** update `instructions.md` to keep this single-source-of-truth blueprint aligned.
> 
> **If you are making any changes, please come back and update the instructions so that other agents know what changes were made.** This is important.

> [!IMPORTANT]
> **Maintain 768 Vector Dimensions**
> Cloudflare Vectorize index (`mac-brain-index`) is strictly built for 768-dimension embeddings. Do not switch models or embed sizes (e.g. to 384 or 1536) without re-creating the Cloudflare index first.

> [!IMPORTANT]
> **Cloudflare Workflows State Rules**
> When modifying the `BrainQueryWorkflow` class, follow these critical rules:
> - All state must come from `step.do()` return values. Do NOT use mutable variables outside steps.
> - Steps must be idempotent (safe to re-execute if the engine retries).
> - All side effects (DB writes, API calls, Telegram messages) must be inside `step.do()`.
> - Do NOT reuse database connections or streams across steps.

* **Lazy Model Loading:** The local `indexer.py` script checks if there are new or modified files *before* loading the heavy 400MB `SentenceTransformer` model into RAM. If 0 changes are found, it exits instantly. Preserve this lazy-loading mechanism.
* **Security Header Validation:** All write/search endpoints (`/ingest`, `/search`) must validate the `Authorization: Bearer ${env.INGEST_TOKEN}` header. Never bypass this security check.
* **MCP Server Authorization:** The local MCP server (`automac_mcp.py`)'s `vector_search` tool queries the Cloudflare Worker `/search` endpoint and must authenticate with the same `INGEST_TOKEN` passed in the `Authorization: Bearer <token>` header (loaded from the environment or `~/.config/mac-orchestrator/config.json`).

---

## 10. Reproducibility & Security Hardening Pass (2026-08-06)

This section records a maintenance pass that made the repo testable and
closed several security gaps. Read this before touching `src/`.

**Module split.** `src/index.js` previously held both the `fetch` handler
and the `BrainQueryWorkflow` class. It now only holds the Workflow class
(which needs the `cloudflare:workers` runtime import) plus
`export { default } from './handlers.js'`. All route logic, validation,
auth, and helper functions moved to `src/handlers.js`, which has **no**
`cloudflare:` imports so it can be unit tested under plain Node/Vitest
without `@cloudflare/vitest-pool-workers` or workerd. If you add a new
route or helper, put it in `handlers.js` unless it specifically needs
`WorkflowEntrypoint`.

**Auth.** `isAuthorized()` in `handlers.js` now: (1) fails closed if
`INGEST_TOKEN` is unset — the old `authHeader !== \`Bearer ${env.INGEST_TOKEN}\`` check
would authenticate the literal string `Bearer undefined` if the secret was
missing; (2) does a constant-time comparison; (3) rejects an empty bearer
token. Use `isAuthorized(request, env)` for any new authenticated route,
don't reimplement the header check inline.

**Validation.** `handlers.js` exports `LIMITS` (batch size, chunk text
length, vector dimension, topK, logs limit, webhook body size, etc.) and
`isValidVector()` / `parseJsonBody()` / `clampInt()` helpers. `/ingest` and
`/search-vector` now reject vectors that aren't exactly 768 finite numbers
*before* calling Vectorize. `/logs?limit=` and `/search-vector` `topK` are
clamped instead of trusted directly (a non-numeric `limit` used to produce
`LIMIT NaN`).

**Error responses.** Routes no longer return `e.message` / raw provider
errors to the client. `console.error` still gets full detail server-side;
HTTP responses get a generic `{ "error": "..." }`. `ValidationError` (in
`handlers.js`) is the one exception — its messages are hand-written and
safe to expose.

**D1/Vectorize ordering.** `/ingest` now writes D1 *before* Vectorize
(previously the reverse). A D1 write is idempotent
(`ON CONFLICT DO UPDATE`); doing it first means a failure never leaves a
Vectorize entry with no corresponding D1 row (which would previously
surface in `topK` results and resolve to nothing).

**Telegram file ingestion idempotency.** `handleFileIngestion` now derives
the document id as `tg-${chatId}-${messageId}` (was `tg-${Date.now()}`), so
a redelivered Telegram update upserts the same row instead of creating a
duplicate document on retry.

**Telegram security.** Unauthorized senders get a bare `200 OK` — the old
code replied `"Unauthorized access. Your userId is ${userId}."`, which is
exactly the kind of identifying-info leak the threat model rules out. The
full webhook payload is no longer logged (was `console.log(JSON.stringify(payload))`,
which put raw message text into Cloudflare's logs). An optional
`TELEGRAM_WEBHOOK_SECRET` env var, when set, is validated against Telegram's
`X-Telegram-Bot-Api-Secret-Token` header; unset, it's skipped, so this is
backward compatible with the existing deployment until someone opts in via
`setWebhook`'s `secret_token` param (see `SECURITY.md`).

**Workflow prompt bound.** Agent-loop `history` is now passed through
`capHistory()` after every append, capping total history to
`LIMITS.MAX_HISTORY_CHARS` by dropping the oldest entries — previously
history could grow unboundedly across up to 7 iterations with no cap on
total size (only a 12,000-char-per-entry cap existed, which is now 6,000
via `LIMITS.MAX_ACTION_RESULT_CHARS`).

**Schema.** `migrations/0001_add_indexes.sql` adds
`idx_documents_path` and `idx_message_logs_timestamp` — both existing query
patterns (`WHERE path = ?`, `ORDER BY timestamp DESC LIMIT ?`) had no
supporting index. `schema.sql` includes them too so fresh installs get them
without a migration step. Existing deployments (including the maintainer's)
must run the migration once.

**Known leftover risk — leaked token in git history.** Earlier commits
included a `scratch/` directory of unrelated local scripts hardcoding a
bearer token value and the worker's URL. It's been removed from tracking
(`git rm --cached` + `.gitignore`), but it's still in git history on the
public repo — history was not rewritten (would require a force-push, out of
scope for an autonomous pass). **The `INGEST_TOKEN` must be rotated** via
`wrangler secret put INGEST_TOKEN`; see `SECURITY.md` for details. This is
the single most important follow-up.

**Testing.** `test/handlers.test.js` covers auth failure paths, malformed
JSON, method/route validation, vector-dimension rejection, D1-before-Vectorize
ordering, ingest idempotency, delete-file consistency, topK/limit clamping,
secret redaction, and Telegram authorization/secret-token behavior, all
against hand-rolled mock bindings in `test/mocks.js`.

`test/workflow.test.js` covers `BrainQueryWorkflow` by aliasing
`cloudflare:workers` to a two-line stub (`test/stubs/cloudflare-workers.js`,
wired up in `vitest.config.js`) so `src/index.js` loads under plain Node, and
by passing a fake `step.do` that invokes its callback inline. This verifies
control flow and side effects (the loop terminates immediately on `respond`,
never exceeds `MAX_STEPS=7` reasoning iterations, and failures log `FAILED`
with a redacted message rather than leaking `err.message` to Telegram or D1)
— it does **not** exercise Cloudflare's actual step-persistence/retry engine
(hibernation, at-least-once re-execution of a step, real backoff timing). If
that becomes a concern, `@cloudflare/vitest-pool-workers` is the tool for it;
this stub-based approach was chosen to stay fast and dependency-light for a
single-user project.
