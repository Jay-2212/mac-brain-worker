import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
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

function fakeClient({ delay = 0, failAt = null } = {}) {
  const calls = [];
  const client = {
    calls,
    async begin(payload) { calls.push(['begin', payload]); if (failAt === 'begin') throw new Error('remote body secret'); },
    async ingest(payload) { calls.push(['ingest', payload]); if (delay) await new Promise((resolve) => setTimeout(resolve, delay)); if (failAt === 'ingest') throw new Error('provider body secret'); },
    async commit(payload) { calls.push(['commit', payload]); if (failAt === 'commit') throw new Error('provider body secret'); },
    async cancel(payload) { calls.push(['cancel', payload]); },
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
});
