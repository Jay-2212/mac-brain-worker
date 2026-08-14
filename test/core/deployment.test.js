import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const D1_PLACEHOLDER = 'REPLACE_WITH_YOUR_D1_DATABASE_ID';
const HISTORICAL_RESOURCE_NAME = ['mac', 'brain'].join('-');
const read = (file) => readFileSync(resolve(ROOT, file), 'utf8');
const config = () => read('wrangler.toml');
const exampleConfig = () => read('wrangler.toml.example');
const coreFiles = () => [
  'src/core/auth.js',
  'src/core/contract.js',
  'src/core/errors.js',
  'src/core/identity.js',
  'src/core/manifest.js',
  'src/core/reconciliation.js',
  'src/core/schema.js',
  'src/core/services.js',
  'src/core/storage.js',
  'src/core/worker.js',
].map(read).join('\n');

function dryRunOutput() {
  return execFileSync('npm', ['run', 'dry-run'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('Core deployment boundary', () => {
  it('uses the Core entrypoint and only Core service bindings', () => {
    const text = config();
    expect(text).toContain('main = "src/core/worker.js"');
    expect(text).toContain('name = "meridian-core"');
    expect(text).toContain('binding = "DB"');
    expect(text).toContain('binding = "VECTOR_INDEX"');
    expect(text).toContain('binding = "AI"');
    expect(text).toContain('MERIDIAN_CORE_TOKEN');
    expect(text).toContain(`database_id = "${D1_PLACEHOLDER}"`);
    expect(text).not.toMatch(/\[\[workflows\]\]|BRAIN_WORKFLOW|TELEGRAM_[A-Z_]+|AUTHORIZED_USER_ID/);
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(text).not.toContain(HISTORICAL_RESOURCE_NAME);
  });

  it('keeps the self-hosting example generic and Core-only', () => {
    const text = exampleConfig();
    expect(text).toContain('main = "src/core/worker.js"');
    expect(text).toContain('name = "meridian-core"');
    expect(text).toContain('MERIDIAN_CORE_TOKEN');
    expect(text).toContain(`database_id = "${D1_PLACEHOLDER}"`);
    expect(text).not.toMatch(/\[\[workflows\]\]|BRAIN_WORKFLOW|TELEGRAM_[A-Z_]+|AUTHORIZED_USER_ID/);
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(text).not.toContain(HISTORICAL_RESOURCE_NAME);
  });

  it('uses only the Core local secret placeholder', () => {
    const text = read('.dev.vars.example');
    expect(text).toMatch(/^MERIDIAN_CORE_TOKEN=/m);
    expect(text).not.toMatch(/INGEST_TOKEN|TELEGRAM_|AUTHORIZED_USER_ID|BRAIN_WORKFLOW/);
  });

  it('keeps package scripts explicit about Core typechecking and dry-run', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.description).toMatch(/optional.*semantic index/i);
    expect(pkg.scripts['dry-run']).toContain('wrangler deploy --dry-run');
    expect(pkg.scripts.typecheck).toContain('src/core/*.js');
    expect(pkg.scripts.typecheck).toContain('src/index.js');
    expect(pkg.scripts.typecheck).toContain('src/handlers.js');
    expect(pkg.scripts.typecheck).toContain('scripts/*.mjs');
    expect(pkg.scripts.test).toBe('vitest run');
  });

  it('bundles the Core path without Workflow or Telegram coupling', () => {
    const text = coreFiles();
    expect(text).not.toMatch(/cloudflare:workers|WorkflowEntrypoint|BRAIN_WORKFLOW|TELEGRAM_|AUTHORIZED_USER_ID|message_logs/);
    expect(text).not.toMatch(/(?:^|['"`])(?:\/Users\/|\/private\/|file:\/\/)/m);
  });

  it('dry-runs the Core Worker with D1, Vectorize, AI, and no Workflow binding', () => {
    const output = dryRunOutput();
    expect(output).toContain('env.DB');
    expect(output).toContain('env.VECTOR_INDEX');
    expect(output).toContain('env.AI');
    expect(output).not.toContain('BRAIN_WORKFLOW');
    expect(output).not.toContain('Workflow');
    expect(output).not.toContain('mac-brain');
  });
});
