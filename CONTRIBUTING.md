# Contributing

Meridian is a personal, self-hosted single-user project, not a managed
service or a general platform. Contributions are welcome, but keep that
scope in mind: this is not the place for multi-tenant auth, OAuth, admin
dashboards, or turning it into a hosted SaaS.

## Setup

```bash
npm install
cp .dev.vars.example .dev.vars   # fill in your own test values
npm run typecheck
npm test
```

`npm test` runs the unit test suite (Vitest) against `src/handlers.js` using
mocked D1, Vectorize, and Workers AI bindings — no real Cloudflare account or
network access is required or used.

## Before opening a PR

- `npm run typecheck` — syntax validation (`node --check`) of `src/*.js`.
- `npm test` — unit tests must pass.
- `npm run dry-run` — `wrangler deploy --dry-run`, confirms the Worker still
  bundles and the config is well-formed. This does **not** deploy anything.
- Update `instructions.md` if you change routes, bindings, schema, or
  workflow step behavior — it's the maintainer's single source of truth for
  how the system is wired together (see the guidance at the bottom of that
  file).
- If you touch `schema.sql`, add a corresponding file under `migrations/`
  for existing deployments rather than editing history in place, and note
  the migration in your PR description.

## Security-sensitive changes

Anything touching authentication (`isAuthorized`, the Telegram
`AUTHORIZED_USER_ID` check, the optional `TELEGRAM_WEBHOOK_SECRET`
validation), input validation limits, or error responses should:

- Preserve the "fail closed" behavior — an unset or misconfigured secret
  must never authorize a request.
- Never add a response path that echoes back tokens, stack traces, raw
  provider errors, absolute local paths, or Telegram user IDs to an
  unauthenticated caller.
- Come with a test in `test/handlers.test.js` covering the failure path,
  not just the happy path.

See `SECURITY.md` for the threat model this project is designed against.

## Style

- No dependencies beyond what's already in `package.json` unless there's a
  concrete reason — this is meant to stay a small, auditable single-file(ish)
  Worker.
- Match the existing code style (no build step, no TypeScript, no comments
  beyond explaining non-obvious *why*).
