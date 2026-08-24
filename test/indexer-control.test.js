import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { dispatchControl } from '../scripts/indexer.mjs';
import {
  CONTROL_ACTIONS,
  CONTROL_PROTOCOL_VERSION,
  CONTROL_PURGE_CONFIRMATION,
  createControlRequest,
} from '../src/indexer/protocol.js';
import { createMemoryStateStore } from '../src/indexer/runner.js';

const ROOT = '/selected/root';
const HASH = `sha256:${'a'.repeat(64)}`;
const GENERATION = `g-${'b'.repeat(64)}`;

function source(scopeId = 'scope-001') {
  return { sourceId: scopeId, rootPath: ROOT, paths: ['notes'] };
}

function stateStore(records = {}) {
  return createMemoryStateStore({
    version: 2,
    sources: Object.fromEntries(Object.entries(records).map(([sourceId, scopeId]) => [sourceId, {
      relative_path: `${sourceId}.md`,
      content_hash: HASH,
      generation: GENERATION,
      status: 'active',
      scope_id: scopeId,
      scope_identity: 'scope-identity',
      root_identity: 'root-identity',
    }])),
  });
}

describe('Meridian control protocol', () => {
  it('redacts invalid request details at the executable boundary', () => {
    const result = spawnSync(process.execPath, ['scripts/indexer.mjs'], {
      input: JSON.stringify({ control_version: '/private/token', action: 'unknown' }),
      encoding: 'utf8',
    });
    expect(result.status).toBe(64);
    expect(result.stdout).not.toContain('/private/token');
    expect(result.stdout).toMatch(/"type":"error"/);
  });

  it('freezes the supported action set and rejects ambiguous or unknown requests', () => {
    expect(CONTROL_PROTOCOL_VERSION).toBe('1.0.0');
    expect(CONTROL_ACTIONS).toEqual(['preview', 'index', 'rebuild', 'probe', 'delete-source', 'delete-all']);
    expect(createControlRequest({ baseUrl: 'https://core.example.test', sources: [source()] })).toMatchObject({
      control_version: '1.0.0', action: 'index', legacy: true,
    });
    expect(() => createControlRequest({ action: 'index' })).toThrow(/control version/i);
    expect(() => createControlRequest({ control_version: '1.0.0' })).toThrow(/action/i);
    expect(() => createControlRequest({ control_version: '9.0.0', action: 'index' })).toThrow(/version/i);
    expect(() => createControlRequest({ control_version: '1.0.0', action: 'unknown' })).toThrow(/action/i);
    expect(() => createControlRequest({ control_version: '1.0.0', action: 'index', extra: true })).toThrow(/unknown/i);
    expect(() => createControlRequest({ control_version: '1.0.0', action: 'delete-all', confirmation: true })).toThrow(/confirmation/i);
  });

  it('previews explicit local selections without constructing a Core client', async () => {
    const createClient = vi.fn(() => { throw new Error('network must not be used'); });
    let budget;
    const result = await dispatchControl({
      control_version: '1.0.0', action: 'preview', sources: [source()],
    }, {
      createClient,
      discoverFiles: async (input) => { budget = input; return Object.assign([
        { kind: 'file', absolutePath: `${ROOT}/notes/brief.md`, relativePath: 'notes/brief.md' },
        { kind: 'skip', relativePath: 'notes/archive.bin', skip: { code: 'unsupported' } },
      ], { scan: { complete: true, uncertain: false, truncated: true } }); },
      readIndexableFile: async (input, options) => { expect(options.maxBytes).toBeLessThanOrEqual(50 * 1024 * 1024); return { kind: 'file', content: 'local-only text' }; },
    });
    expect(result).toMatchObject({ action: 'preview', status: 'uncertain', counts: { discovered: 2, supported: 1, skipped: 1, bytes: 15, truncated: true }, scan: { complete: false, uncertain: true, truncated: true }, exit_code: 2 });
    expect(budget.maxEntries).toBe(1_000);
    expect(result).not.toHaveProperty('rootPath');
    expect(JSON.stringify(result)).not.toMatch(/selected\/root|local-only|vectors|token/i);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('delegates index and rebuild to the Task 3 runner and gives rebuild a private token', async () => {
    const calls = [];
    const runner = vi.fn(async (options) => {
      calls.push(options);
      return { status: 'completed', counts: { committed: 1 } };
    });
    const client = {};
    const index = await dispatchControl({ control_version: '1.0.0', action: 'index', sources: [source()] }, { runner, client });
    const rebuild = await dispatchControl({ control_version: '1.0.0', action: 'rebuild', sources: [source()], statePath: '/selected/state.json' }, {
      runner, client, createRebuildToken: () => 'private-rebuild-token', stateStore: createMemoryStateStore(),
    });
    expect(index).toMatchObject({ action: 'index', status: 'completed', counts: { committed: 1 } });
    expect(rebuild).toMatchObject({ action: 'rebuild', status: 'completed' });
    expect(calls[0].sources[0]).not.toHaveProperty('rebuild');
    expect(calls[1].sources[0]).toMatchObject({ rebuild: true, rebuildToken: 'private-rebuild-token' });
  });

  it('runs a real-path semantic probe and always attempts cleanup without exposing probe data', async () => {
    const calls = [];
    const client = {
      async version() { calls.push('version'); return { api_version: '1.0.0' }; },
      async diagnostics() { calls.push('diagnostics'); return { components: { d1: { ok: true }, migrations: { ok: true }, vectorize: { ok: true }, ai: { ok: true } } }; },
      async begin(input) { calls.push(['begin', input]); },
      async ingest(input) { calls.push(['ingest', input]); },
      async commit(input) { calls.push(['commit', input]); },
      async search() { calls.push('search'); return { results: [{ sourceId: calls.find((call) => Array.isArray(call) && call[0] === 'begin')[1].source_id }] }; },
      async deleteSource(input) { calls.push(['deleteSource', input]); return { ok: true }; },
    };
    const result = await dispatchControl({ control_version: '1.0.0', action: 'probe', baseUrl: 'https://core.example.test' }, { client, probeId: 'deterministic' });
    expect(result).toMatchObject({ action: 'probe', status: 'passed', readiness: { version: 'ok', diagnostics: 'ok', ingest: 'ok', search: 'ok', cleanup: 'ok' } });
    expect(JSON.stringify(result)).not.toMatch(/Meridian semantic|probe-|token|vector/i);
    expect(calls.at(-1)[0]).toBe('deleteSource');
  });

  it('does not start a synthetic source when cleanup state cannot be persisted', async () => {
    const calls = { version: 0, begin: 0, deleteSource: 0 };
    const result = await dispatchControl({ control_version: '1.0.0', action: 'probe' }, {
      stateStore: {
        async read() { return { version: 2, sources: {} }; },
        async write() { throw new Error('state unavailable'); },
      },
      client: {
        async version() { calls.version += 1; return { api_version: '1.0.0' }; },
        async diagnostics() { return { ok: true }; },
        async begin() { calls.begin += 1; },
        async ingest() {},
        async commit() {},
        async search() { return { results: [] }; },
        async deleteSource() { calls.deleteSource += 1; return { ok: false }; },
      },
    });
    expect(result).toMatchObject({ status: 'failed', code: 'state_persist_failed', exit_code: 2 });
    expect(calls).toEqual({ version: 0, begin: 0, deleteSource: 0 });
  });

  it('bounds a stalled semantic probe and still attempts cleanup', async () => {
    const deleteSource = vi.fn(async () => ({ ok: true }));
    const result = await Promise.race([
      dispatchControl({ control_version: '1.0.0', action: 'probe' }, {
        client: {
          version: async () => new Promise(() => {}),
          deleteSource,
        },
        probeTimeoutMs: 20,
        probeCleanupTimeoutMs: 20,
      }),
      new Promise((resolve) => setTimeout(() => resolve({ status: 'timed_out' }), 100)),
    ]);
    expect(result).toMatchObject({ status: 'failed', code: 'probe_timeout', readiness: { cleanup: 'ok' } });
    expect(deleteSource).toHaveBeenCalledTimes(1);
  });

  it('classifies a cleanup failure as recoverable', async () => {
    const client = {
      version: async () => ({ api_version: '1.0.0' }),
      diagnostics: async () => ({ ok: true }),
      begin: async () => {}, ingest: async () => {}, commit: async () => {},
      search: async () => ({ results: [{ sourceId: 'probe-cleanup-failure' }] }),
      deleteSource: async () => ({ ok: false }),
    };
    const result = await dispatchControl({ control_version: '1.0.0', action: 'probe' }, { client, probeId: 'cleanup-failure' });
    expect(result).toMatchObject({ status: 'cleanup_required', code: 'cleanup_required', exit_code: 2 });
  });

  it('rejects a malformed version body before probing', async () => {
    const diagnostics = vi.fn();
    const result = await dispatchControl({ control_version: '1.0.0', action: 'probe' }, {
      client: {
        version: async () => ({}),
        diagnostics,
        deleteSource: async () => ({ ok: true }),
      },
      probeId: 'bad-version',
    });
    expect(result).toMatchObject({ status: 'failed', code: 'version_mismatch' });
    expect(diagnostics).not.toHaveBeenCalled();
  });

  it('persists failed probe cleanup and retries the opaque source before a new probe', async () => {
    const store = createMemoryStateStore();
    let cleanupAttempts = 0;
    let activeSourceId;
    const client = {
      version: async () => ({ api_version: '1.0.0' }),
      diagnostics: async () => ({ ok: true }),
      begin: async ({ source_id: sourceId }) => { activeSourceId = sourceId; }, ingest: async () => {}, commit: async () => {},
      search: async () => ({ results: [{ sourceId: activeSourceId }] }),
      deleteSource: async () => {
        cleanupAttempts += 1;
        return cleanupAttempts === 1 ? { ok: false } : { ok: true };
      },
    };
    const first = await dispatchControl({ control_version: '1.0.0', action: 'probe', statePath: '/selected/state.json' }, { client, stateStore: store, probeId: 'persisted-cleanup' });
    expect(first).toMatchObject({ status: 'cleanup_required', cleanup_source_id: 'probe-persisted-cleanup' });
    expect((await store.read()).sources['probe-persisted-cleanup']).toBeDefined();
    const second = await dispatchControl({ control_version: '1.0.0', action: 'probe', statePath: '/selected/state.json' }, { client, stateStore: store, probeId: 'persisted-cleanup-2' });
    expect(second.status).toBe('passed');
    expect(cleanupAttempts).toBe(3);
    expect((await store.read()).sources['probe-persisted-cleanup']).toBeUndefined();
  });

  it('bounds a retry of a persisted probe cleanup record', async () => {
    const store = createMemoryStateStore({
      version: 2,
      sources: {
        'probe-pending': {
          relative_path: 'meridian-probe-cleanup',
          content_hash: HASH,
          generation: GENERATION,
          status: 'active',
          scope_id: 'probe-cleanup-v1',
          scope_identity: 'probe-cleanup-v1',
          root_identity: 'probe-cleanup-v1',
        },
      },
    });
    const result = await Promise.race([
      dispatchControl({ control_version: '1.0.0', action: 'probe' }, {
        stateStore: store,
        client: { deleteSource: async () => new Promise(() => {}) },
        probeCleanupTimeoutMs: 20,
      }),
      new Promise((resolve) => setTimeout(() => resolve({ status: 'timed_out' }), 100)),
    ]);
    expect(result).toMatchObject({
      status: 'cleanup_required',
      code: 'cleanup_required',
      cleanup_source_id: 'probe-pending',
      exit_code: 2,
    });
  });

  it('deletes only one configured scope and persists acknowledged removals', async () => {
    const store = stateStore({ 'remote-a': 'scope-a', 'remote-b': 'scope-b' });
    const deleted = [];
    const result = await dispatchControl({ control_version: '1.0.0', action: 'delete-source', scopeId: 'scope-a' }, {
      stateStore: store,
      client: { deleteSource: async ({ sourceId }) => { deleted.push(sourceId); return { ok: true }; } },
    });
    expect(result).toMatchObject({ status: 'completed', counts: { matched: 1, deleted: 1, failed: 0 } });
    expect(deleted).toEqual(['remote-a']);
    expect((await store.read()).sources).toEqual(expect.objectContaining({ 'remote-b': expect.any(Object) }));
    expect((await store.read()).sources).not.toHaveProperty('remote-a');
  });

  it('does not consume a pending probe-cleanup record through ordinary scope deletion', async () => {
    const store = createMemoryStateStore({
      version: 2,
      sources: {
        'probe-pending': {
          relative_path: 'meridian-probe-cleanup',
          content_hash: HASH,
          generation: GENERATION,
          status: 'active',
          scope_id: 'probe-cleanup-v1',
          scope_identity: 'probe-cleanup-v1',
          root_identity: 'probe-cleanup-v1',
        },
      },
    });
    const deleteSource = vi.fn(async () => ({ ok: true }));
    const result = await dispatchControl({ control_version: '1.0.0', action: 'delete-source', scopeId: 'probe-cleanup-v1' }, {
      stateStore: store,
      client: { deleteSource },
    });
    expect(result).toMatchObject({ status: 'completed', counts: { matched: 0, deleted: 0, failed: 0 } });
    expect(deleteSource).not.toHaveBeenCalled();
    expect((await store.read()).sources['probe-pending']).toBeDefined();
  });

  it('requires explicit delete-all confirmation and clears local state only after Core purge', async () => {
    const store = stateStore({ 'remote-a': 'scope-a' });
    await expect(dispatchControl({ control_version: '1.0.0', action: 'delete-all' }, { stateStore: store, client: { purge: vi.fn() } })).rejects.toMatchObject({ code: 'confirmation_required' });
    const purge = vi.fn(async (input) => {
      expect(input).toEqual({ confirmation: CONTROL_PURGE_CONFIRMATION });
      return { purged: true };
    });
    const result = await dispatchControl({ control_version: '1.0.0', action: 'delete-all', confirmation: CONTROL_PURGE_CONFIRMATION }, { stateStore: store, client: { purge } });
    expect(result).toMatchObject({ status: 'completed', purged: true });
    expect((await store.read()).sources).toEqual({});
    expect(purge).toHaveBeenCalledTimes(1);
  });
});
