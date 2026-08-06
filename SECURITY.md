# Security Policy

Meridian is a **self-hosted, single-user** personal RAG backend. It is not a
multi-tenant service, does not implement OAuth or general account management,
and is not designed, tested, or intended to serve untrusted third-party
traffic. Anyone deploying it is responsible for their own Cloudflare account
security, secret management, and Telegram bot configuration.

## Threat model

- **One authorized operator.** All write/query endpoints are gated behind a
  single shared bearer token (`INGEST_TOKEN`). The Telegram webhook is gated
  behind a single authorized Telegram user ID (`AUTHORIZED_USER_ID`).
- **Trusted local indexer.** The Mac indexer, MCP server, and any scripts
  that call `/ingest`, `/delete-file`, `/search`, `/search-vector`,
  `/diagnostics`, `/logs` are assumed to run on hardware you control and hold
  the bearer token. There is no per-caller identity beyond that shared token.
- **Untrusted internet-facing surface.** `/webhook` is the only endpoint
  reachable without the bearer token (Telegram must be able to POST to it).
  It is hardened to reject/ignore anything that isn't a message from
  `AUTHORIZED_USER_ID`, without revealing identifying information to the
  sender or leaking whether the check passed for a different reason.
- **Not defended against:** a compromised Cloudflare account, a compromised
  Telegram bot token, or a compromised local machine holding the ingest
  token. If any of those are compromised, rotate the relevant credential
  immediately (see below) — the app-level checks assume those credentials
  themselves are secret.

## Reporting a vulnerability

This is a personal-use project with a single maintainer. If you find a
security issue, please open a GitHub issue on
[Jay-2212/meridian](https://github.com/Jay-2212/meridian) or, for anything
sensitive, contact the maintainer directly rather than filing details
publicly. There is no bug bounty; this is a best-effort personal project.

## Secrets

- `INGEST_TOKEN`, `TELEGRAM_BOT_TOKEN`, `AUTHORIZED_USER_ID`, and the
  optional `TELEGRAM_WEBHOOK_SECRET` must be set with
  `npx wrangler secret put <NAME>` in production. They are never read from
  `wrangler.toml` `[vars]` and must never be committed to git.
- Local development uses `.dev.vars` (gitignored). Copy
  `.dev.vars.example` and fill in real values there — never in the example
  file itself.
- Authentication uses a constant-time comparison for the bearer token and,
  when configured, the Telegram secret token, to avoid timing side-channels
  distinguishing "wrong token" from "right length, wrong bytes."
- An unset `INGEST_TOKEN` never authorizes requests (a misconfigured/blank
  secret fails closed, not open).

### ⚠️ Known historical exposure — rotate `INGEST_TOKEN`

Earlier commits in this repository's history included a `scratch/` directory
of unrelated local debugging scripts that hardcoded a bearer token value
(`mac-brain-secret-key-123`) and the worker's `.workers.dev` URL. That
directory has been removed from tracking, but **it remains in git history**
on the public GitHub repo, and rewriting published history was out of scope
for this pass (see the project README/commit for details).

If you are the operator of a Meridian deployment that ever had a token
matching or derived from that value — or any token that was ever committed,
pasted, or exposed anywhere — rotate it now:

```bash
npx wrangler secret put INGEST_TOKEN
```

Then update every client that authenticates with the old token (local
indexer config, MCP server config, scripts). Treat any previously-committed
token as permanently compromised regardless of whether it's still "working" —
don't verify it live, just rotate it.

## Telegram webhook hardening

Telegram lets you set a secret token that it echoes back on every webhook
request as `X-Telegram-Bot-Api-Secret-Token`. Meridian validates this header
whenever `TELEGRAM_WEBHOOK_SECRET` is configured, and skips the check
entirely when it isn't — so enabling it is optional and backward compatible
with existing deployments that haven't set it up yet.

To enable it:

```bash
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET   # pick a long random string

curl "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  -d "url=https://<your-worker>.workers.dev/webhook" \
  -d "secret_token=<same random string>"
```

Without this, `/webhook` is reachable by anyone who guesses or discovers
your worker's URL — the `AUTHORIZED_USER_ID` check still prevents them from
querying your data or getting any response beyond a bare `200 OK`, but the
secret token adds a layer that rejects non-Telegram traffic before your
worker does any JSON parsing or D1/AI work.

## Data retention

Meridian stores, in your own D1 database:

- **`documents`**: chunked text content, file paths (as reported by your
  indexer — typically absolute local paths), and modification timestamps for
  everything you've ingested from your Mac or sent via Telegram.
- **`message_logs`**: Telegram chat ID, message ID, a timestamp, a status,
  and (on failure) a short, secret-redacted error string. Message *text* is
  not stored in `message_logs` — only in `documents` if it was
  ingested as content.
- **Vectorize**: 768-dimension embeddings of the same chunks, with no
  raw text (Vectorize is not queried for content, only for nearest-neighbor
  IDs which are then resolved against D1).

There is no automatic expiry or retention limit. Use `/delete-file` to
remove a specific file's chunks from both D1 and Vectorize, or manage the D1
database and Vectorize index directly with `wrangler` for bulk cleanup.

## What this project does *not* claim

- No uptime or availability guarantee — it runs on your own Cloudflare
  account under Cloudflare's terms and free-tier limits.
- No formal privacy audit or compliance certification.
- Not evaluated for, and not intended for, multi-user or public-facing use.
