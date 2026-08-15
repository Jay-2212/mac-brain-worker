import {
  EMBEDDING_MODEL,
  MAX_CHUNK_TEXT_LENGTH,
  MAX_QUERY_LENGTH,
  MAX_TOP_K,
  VECTOR_DIMENSION,
} from './contract.js';
import { classifyProviderError, CoreError, safeLogProviderFailure } from './errors.js';
import { deriveVectorId, validateGeneration, validateSourceIdentity } from './identity.js';
import { validateIngestInput } from './reconciliation.js';

function providerFailure(provider, operation, error) {
  safeLogProviderFailure(provider, operation, error);
  return classifyProviderError(provider, operation, error);
}

async function callD1(operation, callback) {
  try {
    return await callback();
  } catch (error) {
    if (error instanceof CoreError) throw error;
    throw providerFailure('D1', operation, error);
  }
}

async function callProvider(provider, operation, callback) {
  try {
    return await callback();
  } catch (error) {
    throw providerFailure(provider, operation, error);
  }
}

function embeddingValues(result) {
  const candidate = result?.data ?? result?.embedding ?? result?.result?.data;
  const values = Array.isArray(candidate?.[0]) ? candidate[0] : candidate;
  if (values.length !== VECTOR_DIMENSION || values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
    throw new Error('Invalid embedding response.');
  }
  return values;
}

function validateText(value, label, maxLength) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength || value.includes('\u0000')) {
    throw new CoreError('VALIDATION_ERROR', `Invalid ${label}.`, 400);
  }
  return value;
}

function validateSearchQuery(value) {
  const query = validateText(value, 'query', MAX_QUERY_LENGTH);
  if (
    query.includes('\\')
    || query.startsWith('/')
    || /^[A-Za-z]:[\\/]/.test(query)
    || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(query)
    || query.split('/').some((segment) => segment === '.' || segment === '..')
    || /(?:^|\s)\/(?:Users|tmp|private|var|etc)(?:\/|\s|$)/i.test(query)
  ) {
    throw new CoreError('VALIDATION_ERROR', 'Invalid query.', 400);
  }
  return query;
}

export async function embedText(ai, text) {
  const value = validateText(text, 'text', MAX_CHUNK_TEXT_LENGTH);
  if (!ai || typeof ai.run !== 'function') throw new CoreError('PROVIDER_ERROR', 'Provider operation failed.', 502);
  const result = await callProvider('Workers AI', 'embed', () => ai.run(EMBEDDING_MODEL, { text: [value] }));
  try {
    return embeddingValues(result);
  } catch (error) {
    throw providerFailure('Workers AI', 'embed', error);
  }
}

export async function embedQuery(ai, query) {
  const value = validateSearchQuery(query);
  if (!ai || typeof ai.run !== 'function') throw new CoreError('PROVIDER_ERROR', 'Provider operation failed.', 502);
  const result = await callProvider('Workers AI', 'embed', () => ai.run(EMBEDDING_MODEL, { text: [value] }));
  try {
    return embeddingValues(result);
  } catch (error) {
    throw providerFailure('Workers AI', 'embed', error);
  }
}

async function recordVectorOutcome(store, vectorId, ok) {
  await callD1('cleanup', () => store.recordCleanupResult({ vectorId, ok }));
  return { vectorId, ok };
}

async function deleteVector(store, vectorize, vectorId) {
  try {
    await callProvider('Vectorize', 'delete', () => vectorize.deleteByIds([vectorId]));
  } catch (error) {
    await recordVectorOutcome(store, vectorId, false);
    return { vectorId, ok: false, error };
  }
  await recordVectorOutcome(store, vectorId, true);
  return { vectorId, ok: true };
}

async function drainCleanup(store, vectorize, limit = 1000) {
  const rows = await callD1('query', () => store.listCleanupBatch(limit));
  const outcomes = [];
  for (const row of rows) outcomes.push(await deleteVector(store, vectorize, row.vector_id));
  return outcomes;
}

async function hasPendingCleanup(store) {
  const rows = await callD1('query', () => store.listCleanupBatch(1));
  return rows.length > 0;
}

function throwIfCleanupFailed(outcomes) {
  if (outcomes.some((outcome) => outcome.ok !== true)) {
    throw new CoreError('PROVIDER_ERROR', 'Provider operation failed.', 502);
  }
}

export async function ingestChunks(store, ai, vectorize, input) {
  const value = validateIngestInput(input);
  if (!vectorize || typeof vectorize.upsert !== 'function') {
    throw new CoreError('PROVIDER_ERROR', 'Provider operation failed.', 502);
  }

  const pendingChunks = value.chunks.map((chunk) => ({
    ordinal: chunk.ordinal,
    text: chunk.text,
    vectorState: 'pending',
  }));
  await callD1('upsert', () => store.appendChunks({
    sourceId: value.sourceId,
    generation: value.generation,
    chunks: pendingChunks,
  }));

  const results = [];
  for (const chunk of value.chunks) {
    const vectorId = await deriveVectorId(value.sourceId, value.generation, chunk.ordinal);
    let vector;
    try {
      vector = await embedText(ai, chunk.text);
    } catch (error) {
      await callD1('upsert', () => store.appendChunks({
        sourceId: value.sourceId,
        generation: value.generation,
        chunks: value.chunks.map((stagedChunk) => ({
          ordinal: stagedChunk.ordinal,
          text: stagedChunk.text,
          vectorState: 'failed',
          vectorError: 'PROVIDER_ERROR',
        })),
      }));
      throw error;
    }
    try {
      await callProvider('Vectorize', 'upsert', () => vectorize.upsert([{
        id: vectorId,
        values: vector,
        metadata: {
          sourceId: value.sourceId,
          generation: value.generation,
          ordinal: chunk.ordinal,
        },
      }]));
    } catch (error) {
      await callD1('upsert', () => store.appendChunks({
        sourceId: value.sourceId,
        generation: value.generation,
        chunks: value.chunks.map((stagedChunk) => ({
          ordinal: stagedChunk.ordinal,
          text: stagedChunk.text,
          vectorState: 'failed',
          vectorError: 'PROVIDER_ERROR',
        })),
      }));
      throw error;
    }
    const appended = await callD1('upsert', () => store.appendChunks({
        sourceId: value.sourceId,
        generation: value.generation,
        chunks: [{ ordinal: chunk.ordinal, text: chunk.text, vectorState: 'ready' }],
      }));
    results.push({ ordinal: chunk.ordinal, vectorId, ...appended });
  }
  return { sourceId: value.sourceId, generation: value.generation, chunks: results };
}

export async function searchActive(store, ai, vectorize, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new CoreError('VALIDATION_ERROR', 'Invalid search input.', 400);
  }
  const query = validateSearchQuery(input.query ?? input.q);
  const topK = input.topK ?? input.top_k ?? 10;
  if (!Number.isSafeInteger(topK) || topK < 1 || topK > MAX_TOP_K) {
    throw new CoreError('VALIDATION_ERROR', 'Invalid topK.', 400);
  }
  if (!vectorize || typeof vectorize.query !== 'function') {
    throw new CoreError('PROVIDER_ERROR', 'Provider operation failed.', 502);
  }
  const vector = await embedQuery(ai, query);
  const response = await callProvider('Vectorize', 'query', () => vectorize.query(vector, {
    topK,
    returnMetadata: 'none',
  }));
  const matches = Array.isArray(response?.matches) ? response.matches : [];
  const safeMatches = matches
    .filter((match) => typeof match?.id === 'string' && /^[0-9a-f]{64}$/.test(match.id))
    .map((match) => ({ id: match.id, score: typeof match.score === 'number' && Number.isFinite(match.score) ? match.score : null }));
  const rows = await callD1('query', () => store.listActiveMatches(safeMatches.map((match) => match.id)));
  const rowsById = new Map(rows.map((row) => [row.vector_id, row]));
  const MAX_SNIPPET_LENGTH = 1000;
  return {
    results: safeMatches
      .map((match) => {
        const row = rowsById.get(match.id);
        if (!row) return null;
        return {
          id: row.vector_id,
          score: match.score,
          sourceId: row.source_id,
          generation: row.generation,
          ordinal: row.ordinal,
          relativePath: row.relative_path,
          displayName: row.display_name,
          snippet: row.chunk_text.slice(0, MAX_SNIPPET_LENGTH),
        };
      })
      .filter(Boolean),
  };
}

export async function deleteSourceData(store, vectorize, sourceId) {
  const identity = validateSourceIdentity({ sourceId, relativePath: 'source' });
  const deleted = await callD1('upsert', () => store.deleteSource(identity.sourceId));
  const outcomes = await drainCleanup(store, vectorize, 1000);
  throwIfCleanupFailed(outcomes);
  if (outcomes.length >= 1000 && await hasPendingCleanup(store)) {
    throw new CoreError('PROVIDER_ERROR', 'Provider operation failed.', 502);
  }
  return { ...deleted, cleaned: outcomes.length };
}

export async function purgeCoreData(store, vectorize) {
  const prepared = await callD1('cleanup', () => store.preparePurge());
  const outcomes = [];
  for (const vectorId of prepared.vectorIds) outcomes.push(await deleteVector(store, vectorize, vectorId));
  if (outcomes.every((outcome) => outcome.ok === true)) {
    return callD1('cleanup', () => store.purgeAll({ remoteCleanupConfirmed: true }));
  }
  throw new CoreError('PROVIDER_ERROR', 'Provider operation failed.', 502);
}

export async function retryCleanup(store, vectorize, limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new CoreError('VALIDATION_ERROR', 'Invalid cleanup limit.', 400);
  }
  const outcomes = await drainCleanup(store, vectorize, limit);
  throwIfCleanupFailed(outcomes);
  return {
    processed: outcomes.length,
    purged: outcomes.filter((outcome) => outcome.ok).length,
    remaining: outcomes.filter((outcome) => !outcome.ok).length,
  };
}

export { validateSearchQuery };
