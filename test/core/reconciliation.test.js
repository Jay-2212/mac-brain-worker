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
    expect(state.versions.get(key('source-123', 'generation-b')).state).toBe('staging');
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
});
