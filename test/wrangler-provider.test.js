import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  materializeResourceNames,
  renderBootstrapConfig,
  renderCandidateConfig,
  writeCandidateConfig,
} from '../provisioning/config.js';
import {
  ProviderCommandError,
  createProcessRunner,
  createWranglerProvider,
  parseD1List,
  parseVectorizeList,
} from '../provisioning/wrangler-provider.js';
import { TEST_VERSION_ID } from './worker-version-ids.js';

const MANIFEST = {
  kind: 'meridian-release-manifest',
  manifestVersion: 1,
  releaseVersion: '5A.1.0',
  apiVersion: '1.0.0',
  schemaVersion: 2,
  profile: { name: 'core', modules: ['core', 'semantic-search'] },
  workersAI: { model: '@cf/baai/bge-base-en-v1.5', vectorDimensions: 768 },
  compatibility: { macOrchestrator: { min: '1.0.0', max: '1.x' }, migrations: { min: 2, max: 2 } },
  worker: {
    namePrefix: 'meridian-core',
    entrypoint: 'src/core/worker.js',
    compatibilityDate: '2026-08-14',
    bindings: { d1: 'DB', vectorize: 'VECTOR_INDEX', ai: 'AI' },
    credentialSecretName: 'MERIDIAN_CORE_TOKEN',
  },
  resources: {
    d1: { namePrefix: 'meridian-d1' },
    vectorize: { namePrefix: 'meridian-index', dimensions: 768, metric: 'cosine' },
  },
  migrations: { schemaPath: 'schema.sql', directory: 'migrations' },
  artifact: { sourceDigest: `sha256:${'a'.repeat(64)}` },
};

const ACCOUNT_ID = 'a'.repeat(32);
const WORKER_ID = 'b'.repeat(32);
const OTHER_WORKER_ID = 'c'.repeat(32);
const D1_ID = ['12345678', '1234', '4234', '8234', '123456789abc'].join('-');

async function observePromise(promise, timeoutMs = 100) {
  return Promise.race([
    promise.then((value) => ({ settled: true, value }), (error) => ({ settled: true, error })),
    new Promise((resolve) => setTimeout(() => resolve({ settled: false }), timeoutMs)),
  ]);
}

function cloudflareResponse(result, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return { errors: [], messages: [], result, success: true };
    },
  };
}

describe('candidate Wrangler config', () => {
  it('materializes distinct legal names from one transaction ID', () => {
    const resources = materializeResourceNames(MANIFEST, 'TX/Phase5B/001');

    expect(resources.worker.name).toBe('meridian-core-tx-phase5b-001');
    expect(resources.d1.name).toBe('meridian-d1-tx-phase5b-001');
    expect(resources.vectorize.name).toBe('meridian-index-tx-phase5b-001');
    expect(Object.values(resources).every(({ name }) => /^[a-z][a-z0-9-]{0,62}$/.test(name))).toBe(true);
  });

  it('renders only Core bindings and pins the verified account', () => {
    const resources = {
      worker: { name: 'meridian-core-tx-001', providerId: 'meridian-core-tx-001' },
      d1: { name: 'meridian-d1-tx-001', providerId: 'd1-id-001' },
      vectorize: { name: 'meridian-index-tx-001', providerId: 'meridian-index-tx-001' },
    };
    const rendered = renderCandidateConfig({ manifest: MANIFEST, accountId: ACCOUNT_ID, resources });
    const config = JSON.parse(rendered.text);

    expect(config.account_id).toBe(ACCOUNT_ID);
    expect(config.name).toBe(resources.worker.name);
    expect(config.main).toBe('../src/core/worker.js');
    expect(config.d1_databases[0].migrations_dir).toBe('../migrations');
    expect(config.d1_databases).toEqual([expect.objectContaining({ database_id: 'd1-id-001', binding: 'DB' })]);
    expect(config.vectorize).toEqual([expect.objectContaining({ index_name: resources.vectorize.name, binding: 'VECTOR_INDEX' })]);
    expect(config.ai).toEqual({ binding: 'AI' });
    expect(config.workflows).toBeUndefined();
    expect(config.secrets).toEqual({ required: ['MERIDIAN_CORE_TOKEN'] });
    expect(rendered.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(rendered.text).not.toMatch(/telegram|workflow/i);
  });

  it('renders an account-pinned bootstrap config before provider resources exist', () => {
    const rendered = renderBootstrapConfig({ manifest: MANIFEST, accountId: ACCOUNT_ID, workerName: 'meridian-core-tx-001' });
    const config = JSON.parse(rendered.text);

    expect(config).toEqual({
      name: 'meridian-core-tx-001',
      main: '../src/core/worker.js',
      compatibility_date: '2026-08-14',
      account_id: ACCOUNT_ID,
    });
  });

  it('writes candidate config only to an ephemeral private directory', async () => {
    const artifact = await writeCandidateConfig({ text: '{"name":"candidate"}\n', directory: process.cwd() });
    expect(artifact.path).toMatch(/wrangler\.jsonc$/);
    const { access, readFile } = await import('node:fs/promises');
    await expect(readFile(artifact.path, 'utf8')).resolves.toBe('{"name":"candidate"}\n');
    await artifact.cleanup();
    await expect(access(artifact.path)).rejects.toThrow();
  });
});

describe('Wrangler provider adapter', () => {
  function makeRunner() {
    const calls = [];
    const runner = async (args, options = {}) => {
      calls.push({ args, options });
      if (args[0] === 'auth' && args[1] === 'list') return { code: 0, stdout: '│ Profile │ Bound Directories │\n│ meridian │ /Users/jay/Documents/meridian │' };
      if (args[0] === 'whoami') return { code: 0, stdout: JSON.stringify({ loggedIn: true, email: 'redacted@example.test', accounts: [{ id: ACCOUNT_ID, name: 'test', type: 'standard' }] }) };
      if (args[0] === 'd1' && args[1] === 'create') return { code: 0, stdout: `Successfully created DB '${args[2]}'\n${'b'.repeat(8)}-1234-5678-9abc-${'c'.repeat(12)}` };
      if (args[0] === 'vectorize' && args[1] === 'create') return { code: 0, stdout: JSON.stringify({ name: args[2], dimensions: 768, metric: 'cosine' }) };
      if (args[0] === 'd1' && args[1] === 'list') return { code: 0, stdout: '│ uuid │ name │\n│ d1-old │ unrelated-db │' };
      if (args[0] === 'vectorize' && args[1] === 'list') return { code: 0, stdout: '│ name │ dimensions │ metric │\n│ old-index │ 768 │ cosine │' };
      if (args[0] === 'ai' && args[1] === 'models' && args[2] === 'list') return { code: 0, stdout: 'bge-base-en-v1.5' };
      if (args[0] === 'versions' && args[1] === 'upload') return { code: 0, stdout: `Worker Version ID: ${'d'.repeat(8)}-1234-5678-9abc-${'e'.repeat(12)}` };
      if (args[0] === 'versions' && args[1] === 'view') return { code: 0, stdout: JSON.stringify({ id: args[2], name: 'meridian-core-tx-001' }) };
      return { code: 0, stdout: 'ok' };
    };
    return { calls, runner };
  }

  it('uses noninteractive ownership-safe resource commands and parses identifiers', async () => {
    const { calls, runner } = makeRunner();
    const provider = createWranglerProvider({ runner, profile: 'meridian' });

    const d1 = await provider.createD1({ name: 'meridian-d1-tx-001', binding: 'DB' });
    const vectorize = await provider.createVectorize({ name: 'meridian-index-tx-001', dimensions: 768, metric: 'cosine', binding: 'VECTOR_INDEX' });

    expect(d1).toMatchObject({ name: 'meridian-d1-tx-001', providerId: expect.any(String) });
    expect(vectorize).toMatchObject({ name: 'meridian-index-tx-001', providerId: 'meridian-index-tx-001', dimensions: 768, metric: 'cosine' });
    const d1Call = calls.find(({ args }) => args[0] === 'd1' && args[1] === 'create');
    const vectorizeCall = calls.find(({ args }) => args[0] === 'vectorize' && args[1] === 'create');
    expect(d1Call.args).toEqual(expect.arrayContaining(['--update-config=false', '--use-remote=false', '--profile', 'meridian']));
    expect(vectorizeCall.args).toEqual(expect.arrayContaining(['--json', '--update-config=false', '--use-remote=false', '--profile', 'meridian']));
  });

  it('creates a Worker through the account API and verifies its durable provider ID', async () => {
    const { calls, runner } = makeRunner();
    const apiCalls = [];
    const provider = createWranglerProvider({
      runner,
      profile: 'meridian',
      authDirectory: '/Users/jay/Documents/meridian',
      expectedAccountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchImpl: async (url, init) => {
        apiCalls.push({ url: String(url), init });
        return apiCalls.length === 1
          ? cloudflareResponse({ id: WORKER_ID, name: 'meridian-core-tx-001' })
          : cloudflareResponse({ id: WORKER_ID, name: 'meridian-core-tx-001' });
      },
    });

    await expect(provider.reserveWorker({ workerName: 'meridian-core-tx-001', transactionId: 'tx-001' })).resolves.toEqual({
      kind: 'worker',
      name: 'meridian-core-tx-001',
      providerId: WORKER_ID,
    });
    expect(apiCalls.map(({ url }) => url)).toEqual([
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/workers`,
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/workers/${WORKER_ID}`,
    ]);
    expect(apiCalls[0].init.method).toBe('POST');
    expect(apiCalls[0].init.body).toBe(JSON.stringify({ name: 'meridian-core-tx-001' }));
    expect(apiCalls[1].init.method).toBe('GET');
    expect(calls.some(({ args }) => args[0] === 'd1' && args[1] === 'create')).toBe(false);
  });

  it('does not adopt an ambiguous Worker create response', async () => {
    const { runner } = makeRunner();
    const apiCalls = [];
    const provider = createWranglerProvider({
      runner,
      profile: 'meridian',
      authDirectory: '/Users/jay/Documents/meridian',
      expectedAccountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchImpl: async (url, init) => {
        apiCalls.push({ url: String(url), init });
        return cloudflareResponse({ name: 'meridian-core-tx-001' });
      },
    });

    await expect(provider.reserveWorker({ workerName: 'meridian-core-tx-001' })).rejects.toMatchObject({ name: 'ProviderCommandError' });
    expect(apiCalls).toHaveLength(1);
  });

  it('rejects a Worker create response whose provider ID is the Worker name', async () => {
    const { runner } = makeRunner();
    const apiCalls = [];
    const provider = createWranglerProvider({
      runner,
      profile: 'meridian',
      authDirectory: '/Users/jay/Documents/meridian',
      expectedAccountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchImpl: async (url, init) => {
        apiCalls.push({ url: String(url), init });
        return cloudflareResponse({ id: 'meridian-core-tx-001', name: 'meridian-core-tx-001' });
      },
    });

    await expect(provider.reserveWorker({ workerName: 'meridian-core-tx-001' })).rejects.toMatchObject({ name: 'ProviderCommandError' });
    expect(apiCalls).toHaveLength(1);
  });

  it('rejects a name-shaped Worker provider ID before an exact read', async () => {
    const { runner } = makeRunner();
    const apiCalls = [];
    const provider = createWranglerProvider({
      runner,
      profile: 'meridian',
      authDirectory: '/Users/jay/Documents/meridian',
      expectedAccountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchImpl: async (url, init) => {
        apiCalls.push({ url: String(url), init });
        return cloudflareResponse({ id: 'meridian-core-tx-001', name: 'meridian-core-tx-001' });
      },
    });

    await expect(provider.inspectWorkerByProviderId({ name: 'meridian-core-tx-001', providerId: 'meridian-core-tx-001' })).rejects.toMatchObject({ name: 'ProviderCommandError' });
    expect(apiCalls).toHaveLength(0);
  });

  it('rejects a Worker exact read when the durable response ID differs from the requested ID', async () => {
    const { runner } = makeRunner();
    const apiCalls = [];
    const provider = createWranglerProvider({
      runner,
      profile: 'meridian',
      authDirectory: '/Users/jay/Documents/meridian',
      expectedAccountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchImpl: async (url, init) => {
        apiCalls.push({ url: String(url), init });
        return cloudflareResponse({ id: OTHER_WORKER_ID, name: 'meridian-core-tx-001' });
      },
    });

    await expect(provider.inspectWorkerByProviderId({ name: 'meridian-core-tx-001', providerId: WORKER_ID })).rejects.toMatchObject({ name: 'ProviderCommandError' });
    expect(apiCalls.map(({ init }) => init.method)).toEqual(['GET']);
  });

  it('does not delete a Worker when the exact read returns a different durable ID', async () => {
    const { runner } = makeRunner();
    const apiCalls = [];
    const provider = createWranglerProvider({
      runner,
      profile: 'meridian',
      authDirectory: '/Users/jay/Documents/meridian',
      expectedAccountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchImpl: async (url, init) => {
        apiCalls.push({ url: String(url), init });
        return cloudflareResponse({ id: OTHER_WORKER_ID, name: 'meridian-core-tx-001' });
      },
    });

    await expect(provider.deleteWorkerByProviderId({ name: 'meridian-core-tx-001', providerId: WORKER_ID })).rejects.toMatchObject({ name: 'ProviderCommandError' });
    expect(apiCalls.map(({ init }) => init.method)).toEqual(['GET']);
  });

  it('re-reads exact identities before deleting Worker, D1, and Vectorize resources', async () => {
    const { runner } = makeRunner();
    const apiCalls = [];
    const provider = createWranglerProvider({
      runner,
      profile: 'meridian',
      authDirectory: '/Users/jay/Documents/meridian',
      expectedAccountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchImpl: async (url, init) => {
        apiCalls.push({ url: String(url), init });
        if (init.method === 'GET' && String(url).includes('/workers/')) return cloudflareResponse({ id: WORKER_ID, name: 'meridian-core-tx-001' });
        if (init.method === 'GET' && String(url).includes('/d1/')) return cloudflareResponse({ uuid: D1_ID, name: 'meridian-d1-tx-001' });
        if (init.method === 'GET' && String(url).includes('/vectorize/')) return cloudflareResponse({ name: 'meridian-index-tx-001', config: { dimensions: 768, metric: 'cosine' } });
        return cloudflareResponse({});
      },
    });

    await provider.deleteWorkerByProviderId({ name: 'meridian-core-tx-001', providerId: WORKER_ID });
    await provider.deleteD1ByProviderId({ name: 'meridian-d1-tx-001', providerId: D1_ID });
    await provider.deleteVectorizeByProviderId({ name: 'meridian-index-tx-001', providerId: 'meridian-index-tx-001', dimensions: 768, metric: 'cosine' });

    expect(apiCalls.map(({ url, init }) => `${init.method} ${url}`)).toEqual([
      `GET https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/workers/${WORKER_ID}`,
      `DELETE https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/workers/${WORKER_ID}`,
      `GET https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/d1/database/${D1_ID}`,
      `DELETE https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/d1/database/${D1_ID}`,
      `GET https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/vectorize/v2/indexes/meridian-index-tx-001`,
      `DELETE https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/vectorize/v2/indexes/meridian-index-tx-001`,
    ]);
  });

  it('blocks Vectorize deletion when immutable attributes drift', async () => {
    const { runner } = makeRunner();
    const apiCalls = [];
    const provider = createWranglerProvider({
      runner,
      profile: 'meridian',
      authDirectory: '/Users/jay/Documents/meridian',
      expectedAccountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchImpl: async (url, init) => {
        apiCalls.push({ url: String(url), init });
        return cloudflareResponse({ name: 'meridian-index-tx-001', config: { dimensions: 384, metric: 'cosine' } });
      },
    });

    await expect(provider.deleteVectorizeByProviderId({
      name: 'meridian-index-tx-001',
      providerId: 'meridian-index-tx-001',
      dimensions: 768,
      metric: 'cosine',
    })).rejects.toMatchObject({ name: 'ProviderCommandError' });
    expect(apiCalls).toHaveLength(1);
  });

  it('gets a short-lived Wrangler credential through the runner without putting it in arguments', async () => {
    const { runner: baseRunner } = makeRunner();
    const runnerCalls = [];
    const credential = randomUUID();
    const apiHeaders = [];
    const runner = async (args, options) => {
      runnerCalls.push({ args, options });
      if (args[0] === 'auth' && args[1] === 'token') return { code: 0, stdout: JSON.stringify({ type: 'oauth', token: credential }) };
      return baseRunner(args, options);
    };
    const provider = createWranglerProvider({
      runner,
      profile: 'meridian',
      authDirectory: '/Users/jay/Documents/meridian',
      expectedAccountId: ACCOUNT_ID,
      fetchImpl: async (_url, init) => {
        apiHeaders.push(init.headers.authorization);
        return cloudflareResponse({ id: WORKER_ID, name: 'meridian-core-tx-001' });
      },
    });

    await provider.reserveWorker({ workerName: 'meridian-core-tx-001' });

    const tokenCall = runnerCalls.find(({ args }) => args[0] === 'auth' && args[1] === 'token');
    expect(tokenCall.args).toEqual(expect.arrayContaining(['auth', 'token', '--json', '--profile', 'meridian']));
    expect(tokenCall.args).not.toContain(credential);
    expect(apiHeaders).toEqual([`Bearer ${credential}`, `Bearer ${credential}`]);
  });

  it('cancels the default Wrangler token runner when the API deadline fires', async () => {
    let tokenChild;
    let resolveTokenSettled;
    const tokenSettled = new Promise((resolve) => {
      resolveTokenSettled = resolve;
    });
    const spawn = (_binary, args, options) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { end() {} };
      child.killed = false;
      child.kill = () => {
        if (child.killed) return false;
        child.killed = true;
        queueMicrotask(() => {
          child.emit('error', Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
          child.emit('close', null);
          if (child === tokenChild) resolveTokenSettled();
        });
        return true;
      };
      if (args[0] === 'auth' && args[1] === 'token') {
        tokenChild = child;
        options.signal?.addEventListener('abort', () => child.kill(), { once: true });
      } else {
        queueMicrotask(() => {
          if (args[0] === 'auth' && args[1] === 'list') {
            child.stdout.emit('data', '│ Profile │ Bound Directories │\n│ meridian │ /Users/jay/Documents/meridian │');
          } else if (args[0] === 'whoami') {
            child.stdout.emit('data', JSON.stringify({ loggedIn: true, accounts: [{ id: ACCOUNT_ID, name: 'test' }] }));
          }
          child.emit('close', 0);
        });
      }
      return child;
    };
    const provider = createWranglerProvider({
      runner: createProcessRunner({ spawn }),
      profile: 'meridian',
      authDirectory: '/Users/jay/Documents/meridian',
      expectedAccountId: ACCOUNT_ID,
      fetchTimeoutMs: 5,
      fetchImpl: async () => {
        throw new Error('fetch should not run before token acquisition');
      },
    });

    await expect(provider.inspectWorkerByProviderId({ name: 'meridian-core-tx-001', providerId: WORKER_ID }))
      .rejects.toMatchObject({ code: 'provider_timeout' });
    expect(tokenChild).toBeDefined();
    expect((await observePromise(tokenSettled)).settled).toBe(true);
    expect(tokenChild.killed).toBe(true);
  });

  it('terminates and settles a process runner child when its AbortSignal aborts', async () => {
    let child;
    const controller = new AbortController();
    const runner = createProcessRunner({
      spawn: (_binary, _args, options) => {
        child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = { end() {} };
        child.killed = false;
        child.kill = () => {
          child.killed = true;
          queueMicrotask(() => {
            child.emit('error', Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
            child.emit('close', null);
          });
          return true;
        };
        options.signal?.addEventListener('abort', () => child.kill(), { once: true });
        return child;
      },
    });

    const pending = runner(['auth', 'token', '--json'], { signal: controller.signal });
    controller.abort();
    const result = await observePromise(pending);

    expect(result.settled).toBe(true);
    expect(result.error).toMatchObject({ name: 'AbortError', code: 'ABORT_ERR' });
    expect(child.killed).toBe(true);
  });

  it('does not use an injected API client to bypass account binding', async () => {
    const { runner } = makeRunner();
    const apiCalls = [];
    const injectedApi = {
      async inspectWorker() {
        throw new Error('injected client used');
      },
    };
    const provider = createWranglerProvider({
      runner,
      profile: 'meridian',
      authDirectory: '/Users/jay/Documents/meridian',
      expectedAccountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchImpl: async (url, init) => {
        apiCalls.push({ url: String(url), init });
        return cloudflareResponse({ id: WORKER_ID, name: 'meridian-core-tx-001' });
      },
      cloudflareApi: injectedApi,
      apiClient: injectedApi,
    });

    await expect(provider.inspectWorkerByProviderId({ name: 'meridian-core-tx-001', providerId: WORKER_ID })).resolves.toEqual({
      kind: 'worker',
      name: 'meridian-core-tx-001',
      providerId: WORKER_ID,
    });
    expect(apiCalls.map(({ init }) => init.method)).toEqual(['GET']);
  });

  it('uses the bound auth directory for whoami because whoami does not accept --profile', async () => {
    const { calls, runner } = makeRunner();
    const provider = createWranglerProvider({ runner, profile: 'meridian', authDirectory: '/Users/jay/Documents/meridian', expectedAccountId: ACCOUNT_ID });
    await provider.identify();

    const whoami = calls.find(({ args }) => args[0] === 'whoami');
    expect(whoami.args).toEqual(expect.arrayContaining(['whoami', '--json', '--cwd', '/Users/jay/Documents/meridian']));
    expect(whoami.args).not.toContain('--profile');
    expect(calls.some(({ args }) => args[0] === 'auth' && args[1] === 'list')).toBe(true);
  });

  it('fails closed when the OAuth profile resolves to an unexpected account', async () => {
    const { runner } = makeRunner();
    const provider = createWranglerProvider({ runner, profile: 'meridian', expectedAccountId: 'b'.repeat(32) });

    await expect(provider.identify()).rejects.toMatchObject({ name: 'ProviderCommandError' });
  });

  it('scrubs token-bearing environment variables before launching Wrangler', async () => {
    let childOptions;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end() {} };
    const runner = createProcessRunner({
      binary: 'wrangler',
      env: {
        PATH: '/usr/bin',
        HOME: '/Users/jay',
        LANG: 'C',
        MERIDIAN_CORE_TOKEN: 'core-secret',
        TELEGRAM_BOT_TOKEN: 'telegram-secret',
        INGEST_TOKEN: 'ingest-secret',
        CLOUDFLARE_API_TOKEN: 'cloudflare-secret',
        UNRELATED_VALUE: 'not-needed-by-wrangler',
      },
      spawn: (_binary, _args, options) => {
        childOptions = options;
        queueMicrotask(() => child.emit('close', 0));
        return child;
      },
    });

    await runner(['whoami']);
    expect(childOptions.env).toMatchObject({ PATH: '/usr/bin', HOME: '/Users/jay', LANG: 'C' });
    expect(childOptions.env).not.toHaveProperty('MERIDIAN_CORE_TOKEN');
    expect(childOptions.env).not.toHaveProperty('TELEGRAM_BOT_TOKEN');
    expect(childOptions.env).not.toHaveProperty('INGEST_TOKEN');
    expect(childOptions.env).not.toHaveProperty('CLOUDFLARE_API_TOKEN');
    expect(childOptions.env).not.toHaveProperty('UNRELATED_VALUE');
  });

  it('attaches a staged secret to the immutable upload without creating an extra deployment', async () => {
    const { calls, runner } = makeRunner();
    const provider = createWranglerProvider({ runner, profile: 'meridian' });
    const secretFilePath = '/private/ephemeral-secrets.json';

    await provider.uploadCandidate({ workerName: 'meridian-core-tx-001', secretFilePath, message: 'candidate upload' });

    const call = calls.find(({ args }) => args[0] === 'versions' && args[1] === 'upload');
    expect(call.args).toEqual(expect.arrayContaining(['--secrets-file', secretFilePath]));
    expect(calls.some(({ args }) => args[0] === 'secret')).toBe(false);
  });

  it('preserves a custom migration directory descriptor', async () => {
    const { calls, runner } = makeRunner();
    const provider = createWranglerProvider({ runner, profile: 'meridian' });

    const result = await provider.applyMigrations({
      databaseName: 'meridian-d1-tx-001',
      schemaPath: 'schema/custom.sql',
      migrationsDir: 'custom/migrations',
      configPath: 'candidate.jsonc',
    });

    expect(result).toEqual({ state: 'applied', applied: ['schema/custom.sql', 'custom/migrations'] });
    expect(calls.some(({ args }) => args[0] === 'd1' && args[1] === 'execute' && args.includes('schema/custom.sql'))).toBe(true);
    expect(calls.some(({ args }) => args[0] === 'd1' && args[1] === 'migrations' && args.includes('meridian-d1-tx-001'))).toBe(true);
  });

  it('uploads and deploys a version without stable tags', async () => {
    const { calls, runner } = makeRunner();
    const provider = createWranglerProvider({ runner, profile: 'meridian' });
    const uploaded = await provider.uploadCandidate({ workerName: 'meridian-core-tx-001', message: 'candidate:sha256:abc' });
    await provider.deployCandidate({ workerName: 'meridian-core-tx-001', versionId: uploaded.versionId, configPath: 'candidate.jsonc', message: 'candidate promotion' });

    const upload = calls.find(({ args }) => args[0] === 'versions' && args[1] === 'upload');
    const deploy = calls.find(({ args }) => args[0] === 'versions' && args[1] === 'deploy');
    expect(upload.args).not.toContain('--tag');
    expect(deploy.args).toEqual(expect.arrayContaining([`${uploaded.versionId}@100%`, '--yes', '--config', 'candidate.jsonc', '--profile', 'meridian']));
  });

  it('pins the candidate config on version inspection', async () => {
    const { calls, runner } = makeRunner();
    const provider = createWranglerProvider({ runner, profile: 'meridian' });
    await provider.inspectCandidate({ workerName: 'meridian-core-tx-001', versionId: TEST_VERSION_ID, configPath: 'candidate.jsonc' });

    const view = calls.find(({ args }) => args[0] === 'versions' && args[1] === 'view');
    expect(view.args).toEqual(expect.arrayContaining(['--config', 'candidate.jsonc', '--profile', 'meridian']));
  });

  it('does not expose an automatic name-based delete command', async () => {
    const { runner } = makeRunner();
    const provider = createWranglerProvider({ runner, profile: 'meridian' });

    expect(provider.deleteD1).toBeUndefined();
    expect(provider.deleteVectorize).toBeUndefined();
    expect(provider.deleteWorker).toBeUndefined();
    expect(provider.reserveWorker).toBeTypeOf('function');
  });

  it('rejects a Vectorize create response whose immutable attributes drift', async () => {
    const runner = async (args) => {
      if (args[0] === 'vectorize' && args[1] === 'create') return { code: 0, stdout: JSON.stringify({ name: args[2], dimensions: 384, metric: 'cosine' }) };
      return { code: 0, stdout: 'ok' };
    };
    const provider = createWranglerProvider({ runner, profile: 'meridian' });

    await expect(provider.createVectorize({ name: 'index', dimensions: 768, metric: 'cosine', binding: 'VECTOR_INDEX' })).rejects.toMatchObject({ name: 'ProviderCommandError' });
  });

  it('rejects Vectorize responses that omit identity or immutable attributes', async () => {
    const responses = [
      { dimensions: 768, metric: 'cosine' },
      { name: 'different-index', dimensions: 768, metric: 'cosine' },
    ];
    for (const response of responses) {
      const runner = async (args) => args[0] === 'vectorize' && args[1] === 'create'
        ? { code: 0, stdout: JSON.stringify(response) }
        : { code: 0, stdout: 'ok' };
      const provider = createWranglerProvider({ runner, profile: 'meridian' });
      await expect(provider.createVectorize({ name: 'index', dimensions: 768, metric: 'cosine', binding: 'VECTOR_INDEX' })).rejects.toMatchObject({ name: 'ProviderCommandError' });
    }
  });

  it('rejects a version inspection response without the requested immutable version ID', async () => {
    const runner = async (args) => args[0] === 'versions' && args[1] === 'view'
      ? { code: 0, stdout: JSON.stringify({ name: 'meridian-core-tx-001' }) }
      : { code: 0, stdout: 'ok' };
    const provider = createWranglerProvider({ runner, profile: 'meridian' });

    await expect(provider.inspectCandidate({ workerName: 'meridian-core-tx-001', versionId: TEST_VERSION_ID })).rejects.toMatchObject({ name: 'ProviderCommandError' });
  });

  it('rejects malformed Worker version identifiers before deployment', async () => {
    const provider = createWranglerProvider({ runner: async () => ({ code: 0, stdout: 'ok' }), profile: 'meridian' });

    await expect(provider.deployCandidate({ workerName: 'meridian-core-tx-001', versionId: 'version-001' })).rejects.toMatchObject({ name: 'ProviderCommandError' });
    await expect(provider.inspectCandidate({ workerName: 'meridian-core-tx-001', versionId: 'version-001' })).rejects.toMatchObject({ name: 'ProviderCommandError' });
  });

  it('never exposes a raw provider error body', async () => {
    const runner = async () => ({ code: 1, stdout: 'document contents', stderr: 'provider body contains document contents' });
    const provider = createWranglerProvider({ runner, profile: 'meridian' });

    await expect(provider.inventory()).rejects.toMatchObject({ name: 'ProviderCommandError' });
    await expect(provider.inventory()).rejects.not.toThrow(/document contents/);
    expect(ProviderCommandError).toBeTypeOf('function');
  });

  it('fails closed when a successful inventory command returns an unrecognized response', async () => {
    const runner = async (args) => (
      (args[0] === 'd1' && args[1] === 'list') || (args[0] === 'vectorize' && args[1] === 'list')
        ? { code: 0, stdout: 'ok' }
        : { code: 0, stdout: 'ok' }
    );
    const provider = createWranglerProvider({ runner, profile: 'meridian' });

    await expect(provider.inventory()).rejects.toMatchObject({ code: 'provider_response_invalid' });
  });
});

describe('Wrangler output parsers', () => {
  it('parses inventory table rows without retaining raw output', () => {
    expect(parseD1List('│ uuid │ name │\n│ id-1 │ db-1 │')).toEqual([{ providerId: 'id-1', name: 'db-1' }]);
    expect(parseVectorizeList('│ name │ dimensions │ metric │\n│ idx-1 │ 768 │ cosine │')).toEqual([{ providerId: 'idx-1', name: 'idx-1', dimensions: 768, metric: 'cosine' }]);
  });

  it('rejects unrecognized or malformed inventory tables instead of returning empty state', () => {
    expect(() => parseD1List('ok')).toThrow(/response parsing|provider/i);
    expect(() => parseD1List('│ uuid │ name │\n│ only-one-cell │')).toThrow(/response parsing|provider/i);
    expect(() => parseVectorizeList('│ name │ dimensions │ metric │\n│ idx-1 │ not-a-number │ cosine │')).toThrow(/response parsing|provider/i);
    expect(() => parseVectorizeList('│ name │ dimensions │ metric │\n│ idx-1 │ 768foo │ cosine │')).toThrow(/response parsing|provider/i);
  });
});
