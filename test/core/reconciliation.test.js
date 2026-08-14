import { describe, expect, it } from 'vitest';
import { createCoreMockEnv } from './core-mocks.js';
import { createCoreStore } from '../../src/core/storage.js';
import {
  assertCompleteGeneration,
  validateBeginInput,
  validateCommitInput,
  validateIngestInput,
} from '../../src/core/reconciliation.js';

const SOURCE = {
  source_id: 'source-123',
  relative_path: 'notes/brief.md',
  display_name: 'brief.md',
  modified_at: '2026-08-14T00:00:00.000Z',
  content_hash: 'content-hash-1',
};

function beginInput(generation, expected_chunks = 2) {
  return { ...SOURCE, generation, expected_chunks };
}

function readyChunks() {
  return [
    { ordinal: 0, text: 'first chunk', vector_state: 'ready' },
    { ordinal: 1, text: 'second chunk', vector_state: 'ready' },
  ];
}

describe('Core reconciliation validation', () => {
  it('normalizes begin, ingest, and commit inputs', () => {
    expect(validateBeginInput(beginInput('generation-a'))).toMatchObject({
      sourceId: 'source-123',
      relativePath: 'notes/brief.md',
      generation: 'generation-a',
      expectedChunks: 2,
    });
    expect(validateIngestInput({ source_id: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'first' }] })).toEqual({
      sourceId: 'source-123',
      generation: 'generation-a',
      chunks: [{ ordinal: 0, text: 'first', vectorState: 'pending' }],
    });
    expect(validateCommitInput({ source_id: 'source-123', generation: 'generation-a' })).toEqual({
      sourceId: 'source-123',
      generation: 'generation-a',
    });
  });

  it('rejects absolute-path identities before storage', () => {
    expect(() => validateBeginInput({ ...beginInput('generation-a'), relative_path: '/Users/jay/private.md' })).toThrow(/relative path/i);
    expect(() => validateIngestInput({ source_id: '/Users/jay/private', generation: 'generation-a', chunks: [] })).toThrow(/source/i);
  });

  it('accepts bounded path-free modified timestamps and content hashes', () => {
    expect(validateBeginInput({
      ...beginInput('generation-a'),
      modified_at: '2026-08-14T00:00:00.000Z',
      content_hash: 'content-hash-1',
    })).toMatchObject({
      modifiedAt: '2026-08-14T00:00:00.000Z',
      contentHash: 'content-hash-1',
    });
  });

  it.each([
    '/Users/jay/private.md',
    '/tmp/private.md',
    'file:///Users/jay/private.md',
    'file://localhost/Users/jay/private.md',
    'file:/Users/jay/private.md',
    'file:Users/jay/private.md',
    'C:\\Users\\jay\\private.md',
    'notes\\private.md',
    '.',
    '..',
    '../private.md',
    'notes/../private.md',
    '%2E%2E%2Fprivate.md',
    '%66ile%3A%2F%2Fprivate.md',
    'https:relative/private.md',
    'custom-scheme:relative/private.md',
    'notes//private.md',
    'notes/\u0000private.md',
    'metadata\u0085value',
    'metadata value',
    'metadata\u00E9value',
    '~/private.md',
  ])('rejects path-like metadata value %s for modified_at and content_hash', (unsafeValue) => {
    expect(() => validateBeginInput({ ...beginInput('generation-a'), modified_at: unsafeValue })).toThrow(/modified_at/i);
    expect(() => validateBeginInput({ ...beginInput('generation-a'), content_hash: unsafeValue })).toThrow(/content_hash/i);
  });

  it('rejects overlong metadata before storage is touched', async () => {
    const { env, state } = createCoreMockEnv();
    const store = createCoreStore(env);
    const tooLong = 'a'.repeat(257);

    await expect(store.beginVersion({ ...beginInput('generation-a'), modified_at: tooLong })).rejects.toThrow(/modified_at/i);
    await expect(store.beginVersion({ ...beginInput('generation-a'), content_hash: tooLong })).rejects.toThrow(/content_hash/i);
    expect(state.calls).toEqual([]);
  });

  it('requires contiguous ordinals and ready vector state for completion', () => {
    expect(assertCompleteGeneration({ expected_chunks: 2, chunks: [
      { ordinal: 0, vector_state: 'ready' },
      { ordinal: 1, vector_state: 'ready' },
    ] })).toBe(true);
    expect(() => assertCompleteGeneration({ expected_chunks: 2, chunks: [{ ordinal: 0, vector_state: 'ready' }] })).toThrow(/complete/i);
    expect(() => assertCompleteGeneration({ expected_chunks: 2, chunks: [
      { ordinal: 0, vector_state: 'ready' },
      { ordinal: 1, vector_state: 'failed' },
    ] })).toThrow(/vector/i);
  });
});

describe('staged Core generations', () => {
  it('begins, appends, and commits a complete generation', async () => {
    const { env, state, key } = createCoreMockEnv();
    const store = createCoreStore(env);

    await store.beginVersion(beginInput('generation-a'));
    const append = await store.appendChunks({ ...validateIngestInput({
      source_id: 'source-123', generation: 'generation-a', chunks: readyChunks(),
    }) });
    expect(append.inserted).toBe(2);
    expect((await store.getVersionProgress('source-123', 'generation-a')).chunks).toHaveLength(2);
    expect(state.calls.filter((call) => call.method === 'batch')).toHaveLength(0);
    await store.commitVersion(validateCommitInput({ source_id: 'source-123', generation: 'generation-a' }));
    expect(state.calls.filter((call) => call.method === 'batch')).toHaveLength(1);
    expect(state.sources.get('source-123').active_generation).toBe('generation-a');
    expect(state.versions.get(key('source-123', 'generation-a')).state).toBe('active');
    expect(state.versions.get(key('source-123', 'generation-a')).committed_at).toBe('mock-committed-at');
  });

  it('replays an already active generation safely after a remote commit acknowledgement is lost', async () => {
    const { env } = createCoreMockEnv();
    const store = createCoreStore(env);
    const input = beginInput('generation-replay');
    await store.beginVersion(input);
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-replay', chunks: readyChunks() });
    await store.commitVersion({ source_id: 'source-123', generation: 'generation-replay' });

    await expect(store.appendChunks({ source_id: 'source-123', generation: 'generation-replay', chunks: readyChunks() })).resolves.toMatchObject({ repeated: 2, inserted: 0 });
    await expect(store.commitVersion({ source_id: 'source-123', generation: 'generation-replay' })).resolves.toMatchObject({ state: 'active', generation: 'generation-replay' });
  });

  it('treats a repeated identical chunk as idempotent', async () => {
    const { env } = createCoreMockEnv();
    const store = createCoreStore(env);
    await store.beginVersion(beginInput('generation-a', 1));
    const input = { source_id: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'same', vector_state: 'ready' }] };
    expect((await store.appendChunks(input)).inserted).toBe(1);
    expect((await store.appendChunks(input)).repeated).toBe(1);
  });

  it('rejects changed text for an existing ordinal', async () => {
    const { env } = createCoreMockEnv();
    const store = createCoreStore(env);
    await store.beginVersion(beginInput('generation-a', 1));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'original', vector_state: 'ready' }] });
    await expect(store.appendChunks({ source_id: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'changed', vector_state: 'ready' }] })).rejects.toThrow(/changed/i);
  });

  it('rejects an incomplete commit and keeps the generation staging', async () => {
    const { env, state, key } = createCoreMockEnv();
    const store = createCoreStore(env);
    await store.beginVersion(beginInput('generation-a'));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'only chunk', vector_state: 'ready' }] });
    await expect(store.commitVersion({ source_id: 'source-123', generation: 'generation-a' })).rejects.toThrow(/complete/i);
    expect(state.sources.get('source-123').active_generation).toBe(null);
    expect(state.versions.get(key('source-123', 'generation-a')).state).toBe('staging');
  });

  it('cannot reactivate a cancelled generation', async () => {
    const { env, state, key } = createCoreMockEnv();
    const store = createCoreStore(env);
    await store.beginVersion(beginInput('generation-a', 1));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'cancelled', vector_state: 'ready' }] });
    await store.cancelVersion({ source_id: 'source-123', generation: 'generation-a' });

    await expect(store.commitVersion({ source_id: 'source-123', generation: 'generation-a' })).rejects.toThrow(/staging/i);
    expect(state.sources.get('source-123').active_generation).toBe(null);
    expect(state.versions.get(key('source-123', 'generation-a')).state).toBe('cancelled');
  });

  it('preserves the active generation when Vectorize reports a failed replacement', async () => {
    const { env, state, key } = createCoreMockEnv();
    const store = createCoreStore(env);
    await store.beginVersion(beginInput('generation-a', 1));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'old', vector_state: 'ready' }] });
    await store.commitVersion({ source_id: 'source-123', generation: 'generation-a' });
    await store.beginVersion(beginInput('generation-b', 1));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-b', chunks: [{ ordinal: 0, text: 'new', vector_state: 'failed', vector_error: 'PROVIDER_ERROR' }] });

    await expect(store.commitVersion({ source_id: 'source-123', generation: 'generation-b' })).rejects.toThrow(/vector/i);
    expect(state.sources.get('source-123').active_generation).toBe('generation-a');
    expect(state.sources.get('source-123').relative_path).toBe('notes/brief.md');
    expect(state.versions.get(key('source-123', 'generation-b')).state).toBe('staging');
  });

  it('rejects raw provider/path text instead of persisting it as vector error state', async () => {
    const { env, state } = createCoreMockEnv();
    const store = createCoreStore(env);
    await store.beginVersion(beginInput('generation-a', 1));
    const raw = 'provider body contains secret-token and /Users/jay/private.md';

    await expect(store.appendChunks({
      source_id: 'source-123',
      generation: 'generation-a',
      chunks: [{ ordinal: 0, text: 'chunk', vector_state: 'failed', vector_error: raw }],
    })).rejects.toThrow(/vector error/i);
    expect(state.chunks.size).toBe(0);
    expect(JSON.stringify(state)).not.toContain('private.md');
    expect(JSON.stringify(state)).not.toContain('secret-token');
  });

  it('cancels staging without changing the active generation and queues its vectors', async () => {
    const { env, state, key } = createCoreMockEnv();
    const store = createCoreStore(env);
    await store.beginVersion(beginInput('generation-a', 1));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'active', vector_state: 'ready' }] });
    await store.commitVersion({ source_id: 'source-123', generation: 'generation-a' });
    await store.beginVersion(beginInput('generation-b', 1));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-b', chunks: [{ ordinal: 0, text: 'cancelled', vector_state: 'pending' }] });

    await store.cancelVersion({ source_id: 'source-123', generation: 'generation-b' });
    expect(state.sources.get('source-123').active_generation).toBe('generation-a');
    expect(state.versions.get(key('source-123', 'generation-b')).state).toBe('cancelled');
    expect(state.versions.get(key('source-123', 'generation-b')).cancelled_at).toBe('mock-cancelled-at');
    expect(await store.listCleanupBatch(10)).toHaveLength(1);
  });

  it('queues stale vectors after replacement and records cleanup outcomes', async () => {
    const { env } = createCoreMockEnv();
    const store = createCoreStore(env);
    await store.beginVersion(beginInput('generation-a', 1));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'old', vector_state: 'ready' }] });
    await store.commitVersion({ source_id: 'source-123', generation: 'generation-a' });
    await store.beginVersion(beginInput('generation-b', 1));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-b', chunks: [{ ordinal: 0, text: 'new', vector_state: 'ready' }] });
    await store.commitVersion({ source_id: 'source-123', generation: 'generation-b' });

    const queued = await store.listCleanupBatch(10);
    expect(queued).toHaveLength(1);
    expect(queued[0].source_id).toBe('source-123');
    await store.recordCleanupResult({ vectorId: queued[0].vector_id, ok: false, error: 'PROVIDER_ERROR' });
    expect((await store.listCleanupBatch(10))[0].state).toBe('retry');
    await store.recordCleanupResult({ vectorId: queued[0].vector_id, ok: true });
    expect(await store.listCleanupBatch(10)).toEqual([]);
  });

  it('filters vector matches to the current active generation', async () => {
    const { env } = createCoreMockEnv();
    const store = createCoreStore(env);
    await store.beginVersion(beginInput('generation-a', 1));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'old', vector_state: 'ready' }] });
    await store.commitVersion({ source_id: 'source-123', generation: 'generation-a' });
    const oldId = (await store.getVersionProgress('source-123', 'generation-a')).chunks[0].vectorId;
    await store.beginVersion(beginInput('generation-b', 1));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-b', chunks: [{ ordinal: 0, text: 'new', vector_state: 'ready' }] });
    await store.commitVersion({ source_id: 'source-123', generation: 'generation-b' });
    const newId = (await store.getVersionProgress('source-123', 'generation-b')).chunks[0].vectorId;

    const matches = await store.listActiveMatches([oldId, newId]);
    expect(matches).toHaveLength(1);
    expect(matches[0].vector_id).toBe(newId);
  });

  it('keeps replacement metadata staged until commit', async () => {
    const { env, state, key } = createCoreMockEnv();
    const store = createCoreStore(env);
    await store.beginVersion(beginInput('generation-a', 1));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'old', vector_state: 'ready' }] });
    await store.commitVersion({ source_id: 'source-123', generation: 'generation-a' });
    const oldMetadata = { ...state.sources.get('source-123') };

    await store.beginVersion({ ...beginInput('generation-b', 1), relative_path: 'notes/new.md', display_name: 'new.md', content_hash: 'new-hash' });
    expect(state.sources.get('source-123')).toMatchObject({
      relative_path: oldMetadata.relative_path,
      display_name: oldMetadata.display_name,
      content_hash: oldMetadata.content_hash,
      active_generation: 'generation-a',
    });
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-b', chunks: [{ ordinal: 0, text: 'new', vector_state: 'failed', vector_error: 'PROVIDER_ERROR' }] });
    await expect(store.commitVersion({ source_id: 'source-123', generation: 'generation-b' })).rejects.toThrow(/vector/i);
    await store.cancelVersion({ source_id: 'source-123', generation: 'generation-b' });
    expect(state.sources.get('source-123')).toMatchObject({
      relative_path: oldMetadata.relative_path,
      display_name: oldMetadata.display_name,
      content_hash: oldMetadata.content_hash,
      active_generation: 'generation-a',
    });
    expect(state.versions.get(key('source-123', 'generation-b'))).toMatchObject({
      relative_path: 'notes/new.md',
      display_name: 'new.md',
      content_hash: 'new-hash',
    });
  });

  it('deletes a source idempotently, clears its active pointer, and excludes deleted matches', async () => {
    const { env, state } = createCoreMockEnv();
    const store = createCoreStore(env);
    await store.beginVersion(beginInput('generation-a', 1));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'old', vector_state: 'ready' }] });
    await store.commitVersion({ source_id: 'source-123', generation: 'generation-a' });
    const vectorId = (await store.getVersionProgress('source-123', 'generation-a')).chunks[0].vectorId;

    await store.deleteSource('source-123');
    const secondDelete = await store.deleteSource('source-123');
    expect(secondDelete.state).toBe('deleted');
    expect(state.sources.get('source-123').active_generation).toBe(null);
    expect(state.calls.find((call) => typeof call.sql === 'string' && /UPDATE SOURCES SET status/i.test(call.sql))?.sql).toMatch(/active_generation\s*=\s*NULL/i);
    expect(await store.listActiveMatches([vectorId])).toEqual([]);
    expect(await store.listCleanupBatch(10)).toHaveLength(1);
  });

  it('requires remote cleanup completion before purging and preserves retry knowledge', async () => {
    const { env, state } = createCoreMockEnv();
    const store = createCoreStore(env);
    await store.beginVersion(beginInput('generation-a', 1));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'old', vector_state: 'ready' }] });
    await store.commitVersion({ source_id: 'source-123', generation: 'generation-a' });

    const prepared = await store.preparePurge();
    expect(prepared.vectorIds).toHaveLength(1);
    const [vectorId] = prepared.vectorIds;
    await store.recordCleanupResult({ vectorId, ok: false, error: 'provider body secret-token /Users/jay/private.md' });
    await expect(store.purgeAll({ remoteCleanupConfirmed: true })).rejects.toThrow(/cleanup/i);
    expect(state.sources.has('source-123')).toBe(true);
    expect((await store.listCleanupBatch(10))[0]).toMatchObject({ vector_id: vectorId, state: 'retry' });
    expect(JSON.stringify(state)).not.toContain('secret-token');
    expect(JSON.stringify(state)).not.toContain('private.md');

    await store.recordCleanupResult({ vectorId, ok: true });
    await expect(store.purgeAll({ remoteCleanupConfirmed: true })).resolves.toEqual({ purged: true });
    expect(state.sources.size).toBe(0);
    expect(state.chunks.size).toBe(0);
    expect(state.cleanup.size).toBe(0);
  });

  it('rolls back the pointer switch when the D1 batch fails', async () => {
    const { env, state, key } = createCoreMockEnv();
    const store = createCoreStore(env);
    await store.beginVersion(beginInput('generation-a', 1));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-a', chunks: [{ ordinal: 0, text: 'old', vector_state: 'ready' }] });
    await store.commitVersion({ source_id: 'source-123', generation: 'generation-a' });
    await store.beginVersion(beginInput('generation-b', 1));
    await store.appendChunks({ source_id: 'source-123', generation: 'generation-b', chunks: [{ ordinal: 0, text: 'new', vector_state: 'ready' }] });
    state.batchFailureAt = 1;

    await expect(store.commitVersion({ source_id: 'source-123', generation: 'generation-b' })).rejects.toThrow(/batch failure/i);
    expect(state.sources.get('source-123').active_generation).toBe('generation-a');
    expect(state.versions.get(key('source-123', 'generation-a')).state).toBe('active');
    expect(state.versions.get(key('source-123', 'generation-b')).state).toBe('staging');
  });
});
