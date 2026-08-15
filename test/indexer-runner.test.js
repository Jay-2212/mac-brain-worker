import { mkdir, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFileStateStore, createMemoryStateStore, derivedSourceId, runOnce } from '../src/indexer/runner.js';

const roots = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(text = 'one two three') {
  const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
  roots.push(root);
  await writeFile(join(root, 'notes.md'), text);
  return root;
}

function fakeClient({ delay = 0, failAt = null, deleteFail = false, deleteResponse = 'ok' } = {}) {
  const calls = [];
  const client = {
    calls,
    async begin(payload) { calls.push(['begin', payload]); if (failAt === 'begin') throw new Error('remote body secret'); },
    async ingest(payload) { calls.push(['ingest', payload]); if (delay) await new Promise((resolve) => setTimeout(resolve, delay)); if (failAt === 'ingest') throw new Error('provider body secret'); },
    async commit(payload) { calls.push(['commit', payload]); if (failAt === 'commit') throw new Error('provider body secret'); },
    async cancel(payload) { calls.push(['cancel', payload]); },
    async deleteSource(payload) {
      calls.push(['deleteSource', payload]);
      if (deleteFail) {
        const error = new Error('provider body secret');
        error.code = 'remote_failed';
        throw error;
      }
      return deleteResponse === 'missing' ? undefined : { ok: true };
    },
  };
  return client;
}

describe('Meridian one-shot indexer runner', () => {
  it('does no Core/model work when the explicit file is unchanged', async () => {
    const root = await fixture();
    const first = fakeClient();
    const state = createMemoryStateStore();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes.md'] }], client: first, stateStore: state });
    const second = fakeClient();
    const result = await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes.md'] }], client: second, stateStore: state });
    expect(result.counts.unchanged).toBe(1);
    expect(second.calls).toEqual([]);
  });

  it('uses begin, bounded ingest, and commit, then records only the committed generation', async () => {
    const root = await fixture('abcdefghij');
    const client = fakeClient();
    const state = createMemoryStateStore();
    const events = [];
    const result = await runOnce({
      sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes.md'] }],
      client, stateStore: state, chunkSize: 3, batchSize: 2, emit: (event) => events.push(event),
    });
    expect(client.calls.map(([name]) => name)).toEqual(['begin', 'ingest', 'ingest', 'commit']);
    expect(client.calls[0][1]).toMatchObject({ action: 'begin', relative_path: 'notes.md', expected_chunks: 4 });
    expect(client.calls[1][1].chunks).toHaveLength(2);
    expect(result.counts.committed).toBe(1);
    expect((await state.read()).sources[derivedSourceId('scope-001', 'notes.md')]).toMatchObject({ relative_path: 'notes.md', status: 'active' });
    expect(JSON.stringify(events)).not.toMatch(/\/Users\/|abcdefghij/);
  });

  it('cancels a failed replacement and preserves the previous local state', async () => {
    const root = await fixture('old');
    const state = createMemoryStateStore({ sources: { [derivedSourceId('scope-001', 'notes.md')]: { relative_path: 'notes.md', content_hash: `sha256:${'a'.repeat(64)}`, generation: `g-${'b'.repeat(64)}`, status: 'active' } } });
    const client = fakeClient({ failAt: 'ingest' });
    const result = await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes.md'] }], client, stateStore: state });
    expect(result.counts.failed).toBe(1);
    expect(client.calls.map(([name]) => name)).toEqual(['begin', 'ingest', 'cancel']);
    expect((await state.read()).sources[derivedSourceId('scope-001', 'notes.md')]).toMatchObject({ generation: `g-${'b'.repeat(64)}`, status: 'active' });
  });

  it('uses a new rebuild generation and fails closed on overlapping runs', async () => {
    const root = await fixture('new');
    let release;
    const client = fakeClient();
    client.ingest = async (payload) => { client.calls.push(['ingest', payload]); await new Promise((resolve) => { release = resolve; }); };
    const first = runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes.md'] }], client, stateStore: createMemoryStateStore() });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(runOnce({ sources: [{ sourceId: 'scope-002', rootPath: root, paths: ['notes.md'] }], client, stateStore: createMemoryStateStore() })).rejects.toMatchObject({ code: 'run_in_progress' });
    release();
    await first;
  });

  it('keeps the same source ID when one explicit selection expands to multiple files', async () => {
    const root = await fixture('same');
    await writeFile(join(root, 'other.md'), 'other');
    const state = createMemoryStateStore();
    const first = fakeClient();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes.md'] }], client: first, stateStore: state });
    const second = fakeClient();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes.md', 'other.md'] }], client: second, stateStore: state });
    expect(second.calls.filter(([name]) => name === 'begin').map(([, payload]) => payload.source_id)).toEqual([derivedSourceId('scope-001', 'other.md')]);
    expect((await state.read()).sources[derivedSourceId('scope-001', 'notes.md')]).toMatchObject({ status: 'active' });
  });

  it('returns reconciliation-required after remote commit when the local state write fails', async () => {
    const root = await fixture('state write');
    const client = fakeClient();
    const stateStore = {
      async read() { return { version: 1, sources: {} }; },
      async write() { throw new Error('disk failure'); },
    };
    const result = await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes.md'] }], client, stateStore });
    expect(result.status).toBe('reconciliation_required');
    expect(result.counts.reconciliation_required).toBe(1);
    expect(client.calls.map(([name]) => name)).toEqual(['begin', 'ingest', 'commit']);
  });

  it('fails fast after local reconciliation loss so later commits cannot overwrite stale state', async () => {
    const root = await fixture('first');
    await writeFile(join(root, 'other.md'), 'second');
    const client = fakeClient();
    const stateStore = { async read() { return { version: 1, sources: {} }; }, async write() { throw new Error('disk failure'); } };
    const result = await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes.md', 'other.md'] }], client, stateStore });
    expect(result.status).toBe('reconciliation_required');
    expect(client.calls.filter(([name]) => name === 'commit')).toHaveLength(1);
  });

  it('commits an empty file without an ingest call and supports an explicit rebuild', async () => {
    const root = await fixture('');
    const state = createMemoryStateStore();
    const first = fakeClient();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes.md'] }], client: first, stateStore: state });
    expect(first.calls.map(([name]) => name)).toEqual(['begin', 'commit']);
    const second = fakeClient();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes.md'], rebuild: true, rebuildToken: 'manual-001' }], client: second, stateStore: state });
    expect(second.calls.map(([name]) => name)).toEqual(['begin', 'commit']);
    expect(second.calls[0][1].generation).not.toBe(first.calls[0][1].generation);
  });

  it('cancels a run between batches without replacing the active state', async () => {
    const root = await fixture('abcdefghij');
    const controller = new AbortController();
    const state = createMemoryStateStore();
    const client = fakeClient();
    client.ingest = async (payload) => { client.calls.push(['ingest', payload]); controller.abort(); };
    const result = await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes.md'] }], client, stateStore: state, chunkSize: 3, batchSize: 1, signal: controller.signal });
    expect(result.status).toBe('cancelled');
    expect(client.calls.map(([name]) => name)).toEqual(['begin', 'ingest', 'cancel']);
  });

  it('emits a terminal progress result when cancelled before discovery', async () => {
    const root = await fixture('cancelled');
    const controller = new AbortController();
    controller.abort();
    const events = [];
    const result = await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes.md'] }], client: fakeClient(), signal: controller.signal, emit: (event) => events.push(event) });
    expect(result.status).toBe('cancelled');
    expect(events.at(-1)).toMatchObject({ type: 'run_finished', status: 'cancelled' });
  });

  it('persists only path-free state atomically with private permissions', async () => {
    const root = await fixture('persisted');
    const statePath = join(root, 'state', 'index.json');
    const state = createFileStateStore(statePath);
    await state.write({ version: 1, sources: {
      [derivedSourceId('scope-001', 'notes.md')]: {
        relative_path: 'notes.md',
        content_hash: `sha256:${'a'.repeat(64)}`,
        generation: `g-${'b'.repeat(64)}`,
        status: 'active',
      },
    } });
    expect((await state.read()).version).toBe(1);
    expect((await stat(statePath)).mode & 0o777).toBe(0o600);
    const persisted = await readFile(statePath, 'utf8');
    expect(persisted).not.toContain(root);
    expect(persisted).not.toMatch(/token|\/Users\/|\/tmp\//i);
  });

  it('deletes a genuinely disappeared file only after a complete directory scan', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    await mkdir(join(root, 'notes'), { recursive: true });
    await writeFile(join(root, 'notes/deleted.md'), 'will disappear');
    const state = createMemoryStateStore();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }], client: fakeClient(), stateStore: state });
    await rm(join(root, 'notes/deleted.md'));

    const client = fakeClient();
    const result = await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }], client, stateStore: state });
    expect(result.counts.deleted).toBe(1);
    expect(client.calls).toEqual([['deleteSource', { sourceId: derivedSourceId('scope-001', 'notes/deleted.md') }]]);
    expect((await state.read()).sources[derivedSourceId('scope-001', 'notes/deleted.md')]).toBeUndefined();
  });

  it('does not reconcile a file hidden by an uncertain parent traversal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    await mkdir(join(root, 'notes'), { recursive: true });
    await writeFile(join(root, 'notes/hidden.md'), 'must remain');
    const state = createMemoryStateStore();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }], client: fakeClient(), stateStore: state });

    const denied = new Error('permission denied');
    denied.code = 'EACCES';
    const client = fakeClient();
    const result = await runOnce({
      sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }],
      client,
      stateStore: state,
      fileSystem: {
        lstat: async (path) => ({
          dev: 1,
          ino: path === root ? 2 : 3,
          isDirectory: () => path === join(root, 'notes'),
          isFile: () => false,
          isSymbolicLink: () => false,
        }),
        readdir: async () => { throw denied; },
      },
    });
    expect(result.counts.deleted).toBe(0);
    expect(result.counts.reconciliation_skipped).toBe(1);
    expect(client.calls).toEqual([]);
    expect((await state.read()).sources[derivedSourceId('scope-001', 'notes/hidden.md')]).toBeDefined();
  });

  it('does not reconcile descendants hidden by a symlink replacement', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    const external = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root, external);
    await mkdir(join(root, 'notes', 'sub'), { recursive: true });
    await writeFile(join(root, 'notes', 'sub', 'hidden.md'), 'must remain');
    const state = createMemoryStateStore();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }], client: fakeClient(), stateStore: state });

    await rm(join(root, 'notes', 'sub'), { recursive: true, force: true });
    await symlink(external, join(root, 'notes', 'sub'));
    const client = fakeClient();
    const result = await runOnce({
      sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }],
      client,
      stateStore: state,
    });

    expect(result.counts.deleted).toBe(0);
    expect(result.counts.reconciliation_skipped).toBe(1);
    expect(client.calls).toEqual([]);
    expect((await state.read()).sources[derivedSourceId('scope-001', 'notes/sub/hidden.md')]).toBeDefined();
  });

  it('retains deletion state after a remote failure and retries idempotently', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    await mkdir(join(root, 'notes'), { recursive: true });
    await writeFile(join(root, 'notes/retry.md'), 'retry');
    const state = createMemoryStateStore();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }], client: fakeClient(), stateStore: state });
    await rm(join(root, 'notes/retry.md'));

    const failed = await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }], client: fakeClient({ deleteFail: true }), stateStore: state });
    expect(failed.status).toBe('reconciliation_required');
    expect((await state.read()).sources[derivedSourceId('scope-001', 'notes/retry.md')]).toBeDefined();

    const retriedClient = fakeClient();
    const retried = await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }], client: retriedClient, stateStore: state });
    expect(retried.counts.deleted).toBe(1);
    expect(retriedClient.calls).toHaveLength(1);
    expect((await state.read()).sources[derivedSourceId('scope-001', 'notes/retry.md')]).toBeUndefined();
  });

  it('does not reconcile after cancellation or outside a contracted selection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    await mkdir(join(root, 'notes'), { recursive: true });
    await writeFile(join(root, 'notes/kept.md'), 'kept');
    await writeFile(join(root, 'notes/contracted.md'), 'contracted');
    const state = createMemoryStateStore();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }], client: fakeClient(), stateStore: state });
    await rm(join(root, 'notes/contracted.md'));

    const controller = new AbortController();
    controller.abort();
    const cancelledClient = fakeClient();
    const cancelled = await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }], client: cancelledClient, stateStore: state, signal: controller.signal });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelledClient.calls).toEqual([]);

    const contractedClient = fakeClient();
    const contracted = await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes/kept.md'] }], client: contractedClient, stateStore: state });
    expect(contracted.counts.deleted).toBe(0);
    expect(contractedClient.calls).toEqual([]);
    expect((await state.read()).sources[derivedSourceId('scope-001', 'notes/contracted.md')]).toBeDefined();
  });

  it('does not alias a new root with the previous scope identity', async () => {
    const firstRoot = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    const secondRoot = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(firstRoot, secondRoot);
    await mkdir(join(firstRoot, 'notes'), { recursive: true });
    await mkdir(join(secondRoot, 'notes'), { recursive: true });
    await writeFile(join(firstRoot, 'notes/same.md'), 'old root');
    await writeFile(join(secondRoot, 'notes/same.md'), 'new root');
    const state = createMemoryStateStore();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: firstRoot, paths: ['notes'] }], client: fakeClient(), stateStore: state });

    const client = fakeClient();
    const result = await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: secondRoot, paths: ['notes'] }], client, stateStore: state });
    expect(result.counts.committed).toBe(1);
    expect(client.calls[0][0]).toBe('begin');
    expect(client.calls.some(([name]) => name === 'deleteSource')).toBe(false);
  });

  it('does not reconcile when root identity cannot be verified', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    await mkdir(join(root, 'notes'), { recursive: true });
    await writeFile(join(root, 'notes/unverified.md'), 'unverified');
    const state = createMemoryStateStore();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }], client: fakeClient(), stateStore: state });
    await rm(join(root, 'notes/unverified.md'));

    let lstatCalls = 0;
    const transient = new Error('identity lookup interrupted');
    transient.code = 'EIO';
    const client = fakeClient();
    const result = await runOnce({
      sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }],
      client,
      stateStore: state,
      fileSystem: {
        lstat: async (path) => {
          if (lstatCalls++ === 0) throw transient;
          return {
            dev: 1,
            ino: 2,
            isDirectory: () => path === join(root, 'notes'),
            isFile: () => false,
            isSymbolicLink: () => false,
          };
        },
        readdir: async () => [],
      },
    });
    expect(result.counts.deleted).toBe(0);
    expect(result.counts.reconciliation_skipped).toBe(1);
    expect(client.calls).toEqual([]);
    expect((await state.read()).sources[derivedSourceId('scope-001', 'notes/unverified.md')]).toBeDefined();
  });

  it('retains local state when a delete lacks positive Core acknowledgement', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    await mkdir(join(root, 'notes'), { recursive: true });
    await writeFile(join(root, 'notes/unacknowledged.md'), 'unacknowledged');
    const state = createMemoryStateStore();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }], client: fakeClient(), stateStore: state });
    await rm(join(root, 'notes/unacknowledged.md'));

    const result = await runOnce({
      sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }],
      client: fakeClient({ deleteResponse: 'missing' }),
      stateStore: state,
    });
    expect(result.status).toBe('reconciliation_required');
    expect(result.counts.delete_failed).toBe(1);
    expect((await state.read()).sources[derivedSourceId('scope-001', 'notes/unacknowledged.md')]).toBeDefined();
  });

  it('emits a bounded result when an explicitly selected file disappears', async () => {
    const root = await fixture('selected file');
    const state = createMemoryStateStore();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes.md'] }], client: fakeClient(), stateStore: state });
    await rm(join(root, 'notes.md'));

    const events = [];
    const result = await runOnce({
      sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes.md'] }],
      client: fakeClient(),
      stateStore: state,
      emit: (event) => events.push(event),
    });
    expect(result.status).toBe('completed');
    expect(result.counts.reconciliation_skipped).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: 'run_finished', status: 'completed' });
    expect((await state.read()).sources[derivedSourceId('scope-001', 'notes.md')]).toBeDefined();
  });

  it('does not reconcile when root identity metadata is incomplete', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    await mkdir(join(root, 'notes'), { recursive: true });
    await writeFile(join(root, 'notes/incomplete.md'), 'incomplete');
    const state = createMemoryStateStore();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }], client: fakeClient(), stateStore: state });
    await rm(join(root, 'notes/incomplete.md'));

    let lstatCalls = 0;
    const client = fakeClient();
    const result = await runOnce({
      sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }],
      client,
      stateStore: state,
      fileSystem: {
        lstat: async (path) => {
          lstatCalls += 1;
          return {
            ...(lstatCalls === 1 ? {} : { dev: 1, ino: 2 }),
            isDirectory: () => path === join(root, 'notes'),
            isFile: () => false,
            isSymbolicLink: () => false,
          };
        },
        readdir: async () => [],
      },
    });
    expect(result.counts.deleted).toBe(0);
    expect(result.counts.reconciliation_skipped).toBe(1);
    expect(client.calls).toEqual([]);
    expect((await state.read()).sources[derivedSourceId('scope-001', 'notes/incomplete.md')]).toBeDefined();
  });

  it('does not reconcile across a root symlink target replacement', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    const firstTarget = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    const secondTarget = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(parent, firstTarget, secondTarget);
    const linkedRoot = join(parent, 'selected-root');
    await mkdir(join(firstTarget, 'notes'), { recursive: true });
    await mkdir(join(secondTarget, 'notes'), { recursive: true });
    await writeFile(join(firstTarget, 'notes/old.md'), 'old target');
    await symlink(firstTarget, linkedRoot);
    const state = createMemoryStateStore();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: linkedRoot, paths: ['notes'] }], client: fakeClient(), stateStore: state });

    await unlink(linkedRoot);
    await symlink(secondTarget, linkedRoot);
    const client = fakeClient();
    const result = await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: linkedRoot, paths: ['notes'] }], client, stateStore: state });
    expect(result.counts.deleted).toBe(0);
    expect(client.calls.some(([name]) => name === 'deleteSource')).toBe(false);
    expect((await state.read()).sources[derivedSourceId('scope-001', 'notes/old.md')]).toBeDefined();
  });

  it('cancels safely when an in-flight remote delete resolves after abort', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    await mkdir(join(root, 'notes'), { recursive: true });
    await writeFile(join(root, 'notes/inflight.md'), 'in flight');
    const state = createMemoryStateStore();
    await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }], client: fakeClient(), stateStore: state });
    await rm(join(root, 'notes/inflight.md'));

    const controller = new AbortController();
    const client = fakeClient();
    client.deleteSource = async (payload) => {
      client.calls.push(['deleteSource', payload]);
      await new Promise((resolve) => setTimeout(() => {
        controller.abort();
        resolve();
      }, 5));
      return { ok: true };
    };
    const result = await runOnce({ sources: [{ sourceId: 'scope-001', rootPath: root, paths: ['notes'] }], client, stateStore: state, signal: controller.signal });
    expect(result.status).toBe('cancelled');
    expect(client.calls).toHaveLength(1);
    expect((await state.read()).sources[derivedSourceId('scope-001', 'notes/inflight.md')]).toBeDefined();
  });
});
