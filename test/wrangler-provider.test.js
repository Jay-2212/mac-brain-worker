import { describe, expect, it } from 'vitest';
import {
  materializeResourceNames,
  renderCandidateConfig,
  writeCandidateConfig,
} from '../provisioning/config.js';
import {
  ProviderCommandError,
  createWranglerProvider,
  parseD1List,
  parseVectorizeList,
} from '../provisioning/wrangler-provider.js';

const MANIFEST = {
  kind: 'meridian-release-manifest',
  manifestVersion: 1,
  releaseVersion: '5.0.0-candidate.1',
  apiVersion: 'core.v1',
  schemaVersion: 'core.v1',
  profile: { name: 'core', modules: ['core', 'semantic-search'] },
  workersAI: { model: '@cf/baai/bge-base-en-v1.5', vectorDimensions: 768 },
  compatibility: { macOrchestrator: { min: '5.0.0', max: '5.x' }, migrations: { min: 0, max: 1 } },
  worker: {
    namePrefix: 'meridian-core',
    entrypoint: 'src/index.js',
    compatibilityDate: '2026-08-01',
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
    expect(config.d1_databases).toEqual([expect.objectContaining({ database_id: 'd1-id-001', binding: 'DB' })]);
    expect(config.vectorize).toEqual([expect.objectContaining({ index_name: resources.vectorize.name, binding: 'VECTOR_INDEX' })]);
    expect(config.ai).toEqual({ binding: 'AI' });
    expect(config.workflows).toBeUndefined();
    expect(config.secrets).toEqual({ required: ['MERIDIAN_CORE_TOKEN'] });
    expect(rendered.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(rendered.text).not.toMatch(/telegram|workflow/i);
  });

  it('writes candidate config only to an ephemeral private directory', async () => {
    const artifact = await writeCandidateConfig({ text: '{"name":"candidate"}\n', directory: process.cwd() });
    expect(artifact.path).toMatch(/wrangler\.jsonc$/);
    expect((await import('node:fs/promises')).readFile(artifact.path, 'utf8')).resolves.toBe('{"name":"candidate"}\n');
    await artifact.cleanup();
    expect((await import('node:fs/promises')).access(artifact.path)).rejects.toThrow();
  });
});

describe('Wrangler provider adapter', () => {
  function makeRunner() {
    const calls = [];
    const runner = async (args, options = {}) => {
      calls.push({ args, options });
      if (args[0] === 'whoami') return { code: 0, stdout: JSON.stringify({ loggedIn: true, email: 'redacted@example.test', accounts: [{ id: ACCOUNT_ID, name: 'test', type: 'standard' }] }) };
      if (args[0] === 'd1' && args[1] === 'create') return { code: 0, stdout: `Successfully created DB '${args[2]}'\n${'b'.repeat(8)}-1234-5678-9abc-${'c'.repeat(12)}` };
      if (args[0] === 'vectorize' && args[1] === 'create') return { code: 0, stdout: JSON.stringify({ name: args[2], dimensions: 768, metric: 'cosine' }) };
      if (args[0] === 'd1' && args[1] === 'list') return { code: 0, stdout: '│ uuid │ name │\n│ d1-old │ unrelated-db │' };
      if (args[0] === 'vectorize' && args[1] === 'list') return { code: 0, stdout: '│ name │ dimensions │ metric │\n│ old-index │ 768 │ cosine │' };
      if (args[0] === 'ai' && args[1] === 'models' && args[2] === 'list') return { code: 0, stdout: 'bge-base-en-v1.5' };
      if (args[0] === 'versions' && args[1] === 'upload') return { code: 0, stdout: `Version ID: ${'d'.repeat(8)}-1234-5678-9abc-${'e'.repeat(12)}` };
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

  it('uses the bound auth directory for whoami because whoami does not accept --profile', async () => {
    const { calls, runner } = makeRunner();
    const provider = createWranglerProvider({ runner, profile: 'meridian', authDirectory: '/Users/jay/Documents/meridian' });
    await provider.identify();

    const whoami = calls.find(({ args }) => args[0] === 'whoami');
    expect(whoami.args).toEqual(expect.arrayContaining(['whoami', '--json', '--cwd', '/Users/jay/Documents/meridian']));
    expect(whoami.args).not.toContain('--profile');
  });

  it('transfers a secret through stdin and never places it in command arguments', async () => {
    const { calls, runner } = makeRunner();
    const provider = createWranglerProvider({ runner, profile: 'meridian' });
    const secret = 'secret-value-that-must-not-leak';

    await provider.putSecret({ workerName: 'meridian-core-tx-001', name: 'MERIDIAN_CORE_TOKEN', value: secret });

    const call = calls.find(({ args }) => args[0] === 'secret');
    expect(call.args).not.toContain(secret);
    expect(call.options.input).toBe(`${secret}\n`);
    expect(call.options.capture).toBe(false);
  });

  it('uploads and deploys a version without stable tags', async () => {
    const { calls, runner } = makeRunner();
    const provider = createWranglerProvider({ runner, profile: 'meridian' });
    const uploaded = await provider.uploadCandidate({ workerName: 'meridian-core-tx-001', message: 'candidate:sha256:abc' });
    await provider.deployCandidate({ workerName: 'meridian-core-tx-001', versionId: uploaded.versionId, message: 'candidate promotion' });

    const upload = calls.find(({ args }) => args[0] === 'versions' && args[1] === 'upload');
    const deploy = calls.find(({ args }) => args[0] === 'versions' && args[1] === 'deploy');
    expect(upload.args).not.toContain('--tag');
    expect(deploy.args).toEqual(expect.arrayContaining([`${uploaded.versionId}@100%`, '--yes', '--profile', 'meridian']));
  });

  it('never exposes a raw provider error body', async () => {
    const runner = async () => ({ code: 1, stdout: 'document contents', stderr: 'provider body contains document contents' });
    const provider = createWranglerProvider({ runner, profile: 'meridian' });

    await expect(provider.inventory()).rejects.toMatchObject({ name: 'ProviderCommandError' });
    await expect(provider.inventory()).rejects.not.toThrow(/document contents/);
    expect(ProviderCommandError).toBeTypeOf('function');
  });
});

describe('Wrangler output parsers', () => {
  it('parses inventory table rows without retaining raw output', () => {
    expect(parseD1List('│ uuid │ name │\n│ id-1 │ db-1 │')).toEqual([{ providerId: 'id-1', name: 'db-1' }]);
    expect(parseVectorizeList('│ name │ dimensions │ metric │\n│ idx-1 │ 768 │ cosine │')).toEqual([{ providerId: 'idx-1', name: 'idx-1', dimensions: 768, metric: 'cosine' }]);
  });
});
