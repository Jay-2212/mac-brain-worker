import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { chunkText, discoverFiles, readIndexableFile } from './files.js';
import {
  createBeginRequest,
  createProgressEvent,
  validateSourceId,
} from './protocol.js';

const STATE_VERSION = 1;
let runInProgress = false;

export class IndexerRunError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'IndexerRunError';
    this.code = code;
  }
}

function clone(value) {
  return structuredClone(value);
}

export function createMemoryStateStore(initial = {}) {
  let value = validatePersistedState({ version: STATE_VERSION, sources: {}, ...initial });
  return {
    async read() {
      return clone(value);
    },
    async write(next) {
      value = validatePersistedState(next);
    },
  };
}

function validatePersistedState(input) {
  if (!input || input.version !== STATE_VERSION || !input.sources || typeof input.sources !== 'object' || Array.isArray(input.sources)) throw new IndexerRunError('state_invalid');
  const state = { version: STATE_VERSION, sources: {} };
  for (const [sourceId, value] of Object.entries(input.sources)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IndexerRunError('state_invalid');
    const allowed = new Set(['relative_path', 'content_hash', 'generation', 'status']);
    if (Object.keys(value).some((key) => !allowed.has(key)) || value.status !== 'active') throw new IndexerRunError('state_invalid');
    validateSourceId(sourceId);
    if (typeof value.relative_path !== 'string' || value.relative_path.startsWith('/') || value.relative_path.includes('\\') || value.relative_path.includes('..')) throw new IndexerRunError('state_invalid');
    if (typeof value.content_hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value.content_hash)) throw new IndexerRunError('state_invalid');
    if (typeof value.generation !== 'string' || !/^g-[0-9a-f]{64}$/.test(value.generation)) throw new IndexerRunError('state_invalid');
    state.sources[sourceId] = { ...value };
  }
  return state;
}

export function createFileStateStore(statePath) {
  if (typeof statePath !== 'string' || !isAbsolute(statePath)) throw new IndexerRunError('state_path_required');
  return {
    async read() {
      let text;
      try {
        text = await readFile(statePath, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') return { version: STATE_VERSION, sources: {} };
        throw new IndexerRunError('state_unavailable');
      }
      try {
        return validatePersistedState(JSON.parse(text));
      } catch (error) {
        if (error instanceof IndexerRunError) throw error;
        throw new IndexerRunError('state_invalid');
      }
    },
    async write(next) {
      const normalized = validatePersistedState(next);
      const directory = dirname(statePath);
      await mkdir(directory, { recursive: true });
      const temporaryDirectory = await mkdtemp(join(directory, '.meridian-indexer-state-'));
      const temporaryPath = join(temporaryDirectory, 'state.json');
      try {
        await writeFile(temporaryPath, `${JSON.stringify(normalized)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await chmod(temporaryPath, 0o600);
        await rename(temporaryPath, statePath);
      } catch {
        throw new IndexerRunError('state_persist_failed');
      } finally {
        await rm(temporaryDirectory, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

function generationFor(sourceId, relativePath, contentHash, rebuildToken = '') {
  const input = `${sourceId}\u0000${relativePath}\u0000${contentHash}\u0000${rebuildToken}`;
  return `g-${createHash('sha256').update(input, 'utf8').digest('hex')}`;
}

function derivedSourceId(scopeId, relativePath) {
  return `s-${createHash('sha256').update(`${scopeId}\u0000${relativePath}`, 'utf8').digest('hex').slice(0, 48)}`;
}

function countShape() {
  return { discovered: 0, unchanged: 0, committed: 0, skipped: 0, failed: 0, cancelled: 0, reconciliation_required: 0 };
}

function safeFailureCode(error) {
  return ['remote_failed', 'remote_unavailable', 'core_token_missing', 'remote_url_invalid'].includes(error?.code) ? 'remote_failed' : 'index_failed';
}

function cancelled(signal) {
  return Boolean(signal?.aborted);
}

function ensureNotCancelled(signal) {
  if (cancelled(signal)) throw new IndexerRunError('cancelled');
}

function emit(emitFn, input) {
  emitFn(createProgressEvent(input));
}

function validateSource(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new IndexerRunError('source_invalid');
  validateSourceId(source.sourceId ?? source.source_id);
  if (typeof source.rootPath !== 'string' || !isAbsolute(source.rootPath)) throw new IndexerRunError('root_path_required');
  if (!Array.isArray(source.paths) || source.paths.length === 0) throw new IndexerRunError('explicit_selection_required');
  return source;
}

function stateKey(sourceId) {
  return sourceId;
}

export async function runOnce({
  sources,
  client,
  stateStore = createMemoryStateStore(),
  emit: emitFn = () => {},
  signal,
  fileSystem,
  maxBytes,
  chunkSize = 50_000,
  batchSize = 100,
} = {}) {
  if (runInProgress) throw new IndexerRunError('run_in_progress', 'An indexer run is already in progress.');
  if (!Array.isArray(sources) || sources.length === 0) throw new IndexerRunError('sources_required');
  for (const source of sources) validateSource(source);
  if (!client || typeof client.begin !== 'function' || typeof client.ingest !== 'function' || typeof client.commit !== 'function' || typeof client.cancel !== 'function') throw new IndexerRunError('client_invalid');
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 200) throw new IndexerRunError('batch_size_invalid');

  runInProgress = true;
  const counts = countShape();
  let state;
  try {
    try {
      state = await stateStore.read();
    } catch {
      throw new IndexerRunError('state_unavailable');
    }
    if (!state || state.version !== STATE_VERSION || !state.sources || typeof state.sources !== 'object') throw new IndexerRunError('state_invalid');
    emit(emitFn, { type: 'run_started' });
    const finish = (status) => {
      const result = { status, counts: clone(counts) };
      emit(emitFn, { type: 'run_finished', status, counts: result.counts });
      return result;
    };

    for (const source of sources) {
      if (cancelled(signal)) return finish('cancelled');
      const scopeId = source.sourceId ?? source.source_id;
      const entries = await discoverFiles({ rootPath: source.rootPath, paths: source.paths, fsImpl: fileSystem });
      for (const entry of entries) {
        if (cancelled(signal)) return finish('cancelled');
        counts.discovered += 1;
        if (entry.kind === 'skip') {
          counts.skipped += 1;
          emit(emitFn, { type: 'file_skipped', sourceId: derivedSourceId(scopeId, entry.relativePath), relativePath: entry.relativePath, code: entry.skip.code });
          continue;
        }
        let file;
        try {
          file = await readIndexableFile(entry, { maxBytes, fsImpl: fileSystem, rootPath: source.rootPath });
        } catch {
          counts.skipped += 1;
          emit(emitFn, { type: 'file_skipped', sourceId: derivedSourceId(scopeId, entry.relativePath), relativePath: entry.relativePath, code: 'unavailable' });
          continue;
        }
        if (file.kind === 'skip') {
          counts.skipped += 1;
          emit(emitFn, { type: 'file_skipped', sourceId: derivedSourceId(scopeId, file.relativePath), relativePath: file.relativePath, code: file.skip.code });
          continue;
        }
        const sourceId = derivedSourceId(scopeId, file.relativePath);
        const previous = state.sources[stateKey(sourceId)];
        emit(emitFn, { type: 'file_started', sourceId, relativePath: file.relativePath });
        if (!source.rebuild && previous?.status === 'active' && previous.relative_path === file.relativePath && previous.content_hash === file.contentHash) {
          counts.unchanged += 1;
          emit(emitFn, { type: 'file_unchanged', sourceId, relativePath: file.relativePath });
          continue;
        }

        const rebuildToken = source.rebuild ? (source.rebuildToken ?? 'rebuild') : '';
        const generation = generationFor(sourceId, file.relativePath, file.contentHash, rebuildToken);
        const chunks = chunkText(file.content, chunkSize);
        let began = false;
        let committed = false;
        try {
          ensureNotCancelled(signal);
          await client.begin(createBeginRequest({
            sourceId,
            generation,
            relativePath: file.relativePath,
            displayName: file.relativePath.split('/').at(-1),
            modifiedAt: file.modifiedAt,
            contentHash: file.contentHash,
            expectedChunks: chunks.length,
          }));
          began = true;
          emit(emitFn, { type: 'source_started', sourceId, relativePath: file.relativePath, generation, expectedChunks: chunks.length });
          for (let offset = 0; offset < chunks.length; offset += batchSize) {
            ensureNotCancelled(signal);
            const batch = chunks.slice(offset, offset + batchSize).map((text, index) => ({ ordinal: offset + index, text }));
            await client.ingest({ sourceId, generation, chunks: batch });
            emit(emitFn, {
              type: 'chunk_uploaded',
              sourceId,
              relativePath: file.relativePath,
              generation,
              uploadedChunks: Math.min(offset + batch.length, chunks.length),
              totalChunks: chunks.length,
            });
          }
          ensureNotCancelled(signal);
          await client.commit({ sourceId, generation });
          committed = true;
          const nextState = clone(state);
          nextState.sources[stateKey(sourceId)] = {
            relative_path: file.relativePath,
            content_hash: file.contentHash,
            generation,
            status: 'active',
          };
          try {
            await stateStore.write(nextState);
          } catch {
            counts.reconciliation_required += 1;
            emit(emitFn, { type: 'source_failed', sourceId, relativePath: file.relativePath, generation, code: 'state_reconciliation_required' });
            return finish('reconciliation_required');
          }
          state = nextState;
          counts.committed += 1;
          emit(emitFn, { type: 'source_committed', sourceId, relativePath: file.relativePath, generation });
        } catch (error) {
          if (began && !committed) await client.cancel({ sourceId, generation }).catch(() => {});
          if (error?.code === 'cancelled' || cancelled(signal)) {
            counts.cancelled += 1;
            emit(emitFn, { type: 'source_cancelled', sourceId, relativePath: file.relativePath, generation });
            return finish('cancelled');
          }
          counts.failed += 1;
          emit(emitFn, { type: 'source_failed', sourceId, relativePath: file.relativePath, generation, code: safeFailureCode(error) });
        }
      }
    }
    const status = counts.reconciliation_required > 0
      ? 'reconciliation_required'
      : counts.failed > 0 ? 'partial_failure' : 'completed';
    return finish(status);
  } finally {
    runInProgress = false;
  }
}

export { derivedSourceId, generationFor };
