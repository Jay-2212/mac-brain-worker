import { CoreError } from './errors.js';
import { deriveVectorId } from './identity.js';
import { CORE_SCHEMA_VERSION, assertSchemaCompatibility } from './schema.js';
import {
  assertCompleteGeneration,
  validateBeginInput,
  validateCommitInput,
  validateIngestInput,
} from './reconciliation.js';

function query(db, sql, ...args) {
  return db.prepare(sql).bind(...args);
}

function fail(code, message, status = 409) {
  throw new CoreError(code, message, status);
}

async function hashText(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function rowToChunk(row) {
  return {
    sourceId: row.source_id,
    generation: row.generation,
    ordinal: row.ordinal,
    text: row.chunk_text,
    textHash: row.text_hash,
    vectorId: row.vector_id,
    vectorState: row.vector_state,
    vectorError: row.vector_error ?? null,
  };
}

export function createCoreStore(env) {
  const db = env?.DB;
  if (!db || typeof db.prepare !== 'function') throw new TypeError('Core store requires a D1 binding.');

  async function readMigrationState() {
    const migrations = (await query(db,
      'SELECT version, name, applied_at FROM core_schema_migrations ORDER BY version',
    ).all()).results ?? [];
    const runtimeRows = (await query(db,
      'SELECT key, value, updated_at FROM core_runtime_state ORDER BY key',
    ).all()).results ?? [];
    const current = migrations.at(-1);
    assertSchemaCompatibility(migrations);
    return {
      schemaVersion: current?.version ?? null,
      migrations,
      runtime: Object.fromEntries(runtimeRows.map((row) => [row.key, row.value])),
      requiredSchemaVersion: CORE_SCHEMA_VERSION,
    };
  }

  async function beginVersion(input) {
    const value = validateBeginInput(input);
    const existing = await query(db,
      'SELECT source_id, generation, expected_chunks, state FROM document_versions WHERE source_id = ? AND generation = ?',
      value.sourceId, value.generation,
    ).first();
    if (existing && existing.expected_chunks !== value.expectedChunks) {
      fail('VERSION_CONFLICT', 'Generation metadata conflicts with an existing version.');
    }
    await query(db,
      `INSERT INTO sources (source_id)
       VALUES (?)
       ON CONFLICT(source_id) DO NOTHING`,
      value.sourceId,
    ).run();
    await query(db,
      `INSERT INTO document_versions
        (source_id, generation, relative_path, display_name, modified_at, content_hash, expected_chunks)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, generation) DO NOTHING`,
      value.sourceId,
      value.generation,
      value.relativePath,
      value.displayName ?? null,
      value.modifiedAt,
      value.contentHash,
      value.expectedChunks,
    ).run();
    return { sourceId: value.sourceId, generation: value.generation, expectedChunks: value.expectedChunks, state: existing?.state ?? 'staging' };
  }

  async function appendChunks(input) {
    const value = validateIngestInput(input);
    const version = await query(db,
      'SELECT source_id, generation, relative_path, display_name, modified_at, content_hash, expected_chunks, state FROM document_versions WHERE source_id = ? AND generation = ?',
      value.sourceId, value.generation,
    ).first();
    if (!version) fail('VERSION_NOT_FOUND', 'Generation was not found.', 404);
    if (version.state !== 'staging' && version.state !== 'active') fail('VERSION_NOT_STAGING', 'Generation is not staging.');

    let inserted = 0;
    let repeated = 0;
    const vectorIds = [];
    for (const chunk of value.chunks) {
      const existing = await query(db,
        'SELECT chunk_text, text_hash, vector_id, vector_state FROM document_chunks WHERE source_id = ? AND generation = ? AND ordinal = ?',
        value.sourceId, value.generation, chunk.ordinal,
      ).first();
      const textHash = await hashText(chunk.text);
      if (existing) {
        if (existing.text_hash !== textHash) fail('CHUNK_CONFLICT', 'Chunk text changed for an existing ordinal.');
        repeated += 1;
        vectorIds.push(existing.vector_id);
        if (
          existing.vector_state !== chunk.vectorState
          && (chunk.vectorState === 'ready' || (existing.vector_state === 'pending' && chunk.vectorState === 'failed'))
        ) {
          await query(db,
            'UPDATE document_chunks SET vector_state = ?, vector_error = ? WHERE source_id = ? AND generation = ? AND ordinal = ?',
            chunk.vectorState, chunk.vectorError, value.sourceId, value.generation, chunk.ordinal,
          ).run();
        }
        continue;
      }
      if (version.state === 'active') fail('VERSION_NOT_STAGING', 'Active generation cannot accept new chunks.');
      const vectorId = await deriveVectorId(value.sourceId, value.generation, chunk.ordinal);
      await query(db,
        `INSERT INTO document_chunks
          (source_id, generation, ordinal, chunk_text, text_hash, vector_id, vector_state, vector_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        value.sourceId,
        value.generation,
        chunk.ordinal,
        chunk.text,
        textHash,
        vectorId,
        chunk.vectorState,
        chunk.vectorError,
      ).run();
      inserted += 1;
      vectorIds.push(vectorId);
    }
    return { sourceId: value.sourceId, generation: value.generation, inserted, repeated, vectorIds };
  }

  async function getVersionProgress(sourceId, generation) {
    const value = validateCommitInput({ sourceId, generation });
    const version = await query(db,
      'SELECT source_id, generation, relative_path, display_name, modified_at, content_hash, expected_chunks, state FROM document_versions WHERE source_id = ? AND generation = ?',
      value.sourceId, value.generation,
    ).first();
    if (!version) fail('VERSION_NOT_FOUND', 'Generation was not found.', 404);
    const rows = (await query(db,
      'SELECT source_id, generation, ordinal, chunk_text, text_hash, vector_id, vector_state, vector_error FROM document_chunks WHERE source_id = ? AND generation = ? ORDER BY ordinal',
      value.sourceId, value.generation,
    ).all()).results ?? [];
    return {
      sourceId: value.sourceId,
      generation: value.generation,
      relativePath: version.relative_path,
      displayName: version.display_name,
      modifiedAt: version.modified_at,
      contentHash: version.content_hash,
      expectedChunks: version.expected_chunks,
      state: version.state,
      chunks: rows.map(rowToChunk),
    };
  }

  async function commitVersion(input) {
    const value = validateCommitInput(input);
    const progress = await getVersionProgress(value.sourceId, value.generation);
    if (progress.state === 'active') {
      assertCompleteGeneration(progress);
      return { sourceId: value.sourceId, generation: value.generation, previousGeneration: null, state: 'active' };
    }
    if (progress.state !== 'staging') fail('VERSION_NOT_STAGING', 'Generation is not staging.');
    assertCompleteGeneration(progress);
    const source = await query(db,
      'SELECT source_id, active_generation, status FROM sources WHERE source_id = ?',
      value.sourceId,
    ).first();
    if (!source) fail('SOURCE_NOT_FOUND', 'Source was not found.', 404);
    const oldGeneration = source.active_generation;
    const oldChunks = oldGeneration && oldGeneration !== value.generation
      ? (await query(db,
        'SELECT source_id, generation, ordinal, vector_id FROM document_chunks WHERE source_id = ? AND generation = ? ORDER BY ordinal',
        value.sourceId, oldGeneration,
      ).all()).results ?? []
      : [];

    const statements = [
      query(db,
        'UPDATE DOCUMENT_VERSIONS SET state = ?, committed_at = CURRENT_TIMESTAMP WHERE source_id = ? AND generation = ?',
        'active', value.sourceId, value.generation,
      ),
    ];
    if (oldGeneration && oldGeneration !== value.generation) {
      statements.unshift(query(db,
        'UPDATE DOCUMENT_VERSIONS SET state = ? WHERE source_id = ? AND generation = ?',
        'superseded', value.sourceId, oldGeneration,
      ));
      for (const chunk of oldChunks) {
        statements.push(query(db,
          'INSERT INTO VECTOR_CLEANUP (vector_id, source_id, generation, ordinal) VALUES (?, ?, ?, ?) ON CONFLICT(vector_id) DO NOTHING',
          chunk.vector_id, chunk.source_id, chunk.generation, chunk.ordinal,
        ));
      }
    }
    statements.push(query(db,
      `UPDATE SOURCES SET
         active_generation = ?,
         relative_path = ?,
         display_name = ?,
         modified_at = ?,
         content_hash = ?,
         status = ?,
         updated_at = CURRENT_TIMESTAMP
       WHERE source_id = ?`,
      value.generation,
      progress.relativePath,
      progress.displayName,
      progress.modifiedAt,
      progress.contentHash,
      'active',
      value.sourceId,
    ));
    await db.batch(statements);
    return { sourceId: value.sourceId, generation: value.generation, previousGeneration: oldGeneration ?? null, state: 'active' };
  }

  async function cancelVersion(input) {
    const value = validateCommitInput(input);
    const progress = await getVersionProgress(value.sourceId, value.generation);
    if (progress.state === 'active') fail('VERSION_ACTIVE', 'Active generation cannot be cancelled.');
    await query(db,
      'UPDATE DOCUMENT_VERSIONS SET state = ?, cancelled_at = CURRENT_TIMESTAMP WHERE source_id = ? AND generation = ?',
      'cancelled', value.sourceId, value.generation,
    ).run();
    for (const chunk of progress.chunks) {
      await query(db,
        'INSERT INTO VECTOR_CLEANUP (vector_id, source_id, generation, ordinal) VALUES (?, ?, ?, ?) ON CONFLICT(vector_id) DO NOTHING',
        chunk.vectorId, chunk.sourceId, chunk.generation, chunk.ordinal,
      ).run();
    }
    return { sourceId: value.sourceId, generation: value.generation, state: 'cancelled' };
  }

  async function listActiveMatches(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return [];
    if (ids.some((id) => typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id))) fail('VALIDATION_ERROR', 'Invalid vector ID.', 400);
    const placeholders = ids.map(() => '?').join(', ');
    return (await query(db,
      `SELECT c.source_id, c.generation, c.ordinal, c.vector_id, c.chunk_text,
              s.relative_path, s.display_name
       FROM document_chunks c
       JOIN sources s ON s.source_id = c.source_id
       WHERE c.vector_id IN (${placeholders})
         AND s.active_generation = c.generation
         AND s.status = 'active'`,
      ...ids,
    ).all()).results ?? [];
  }

  async function deleteSource(sourceId) {
    const value = validateCommitInput({ sourceId, generation: 'delete-generation' });
    const source = await query(db,
      'SELECT source_id, active_generation, status FROM sources WHERE source_id = ?',
      value.sourceId,
    ).first();
    if (!source) return { sourceId: value.sourceId, state: 'deleted', queued: 0 };
    const chunks = (await query(db,
      'SELECT source_id, generation, ordinal, vector_id FROM document_chunks WHERE source_id = ? ORDER BY generation, ordinal',
      value.sourceId,
    ).all()).results ?? [];
    for (const chunk of chunks) {
      await query(db,
        'INSERT INTO VECTOR_CLEANUP (vector_id, source_id, generation, ordinal) VALUES (?, ?, ?, ?) ON CONFLICT(vector_id) DO NOTHING',
        chunk.vector_id, chunk.source_id, chunk.generation, chunk.ordinal,
      ).run();
    }
    await query(db,
      'UPDATE SOURCES SET status = ?, active_generation = NULL, updated_at = CURRENT_TIMESTAMP WHERE source_id = ?',
      'deleted', value.sourceId,
    ).run();
    return { sourceId: value.sourceId, state: 'deleted', queued: chunks.length };
  }

  async function preparePurge() {
    const chunks = (await query(db,
      'SELECT source_id, generation, ordinal, vector_id FROM document_chunks ORDER BY source_id, generation, ordinal',
    ).all()).results ?? [];
    for (const chunk of chunks) {
      await query(db,
        'INSERT INTO VECTOR_CLEANUP (vector_id, source_id, generation, ordinal) VALUES (?, ?, ?, ?) ON CONFLICT(vector_id) DO NOTHING',
        chunk.vector_id, chunk.source_id, chunk.generation, chunk.ordinal,
      ).run();
    }
    const cleanup = (await query(db,
      'SELECT vector_id, state FROM vector_cleanup ORDER BY created_at',
    ).all()).results ?? [];
    return { vectorIds: cleanup.map((row) => row.vector_id), state: 'cleanup_required' };
  }

  async function purgeAll(input) {
    if (input?.remoteCleanupConfirmed !== true) {
      fail('PURGE_PRECONDITION', 'Remote vector cleanup is required before purge.');
    }
    const chunks = (await query(db,
      'SELECT vector_id FROM document_chunks ORDER BY vector_id',
    ).all()).results ?? [];
    const cleanup = (await query(db,
      'SELECT vector_id, state FROM vector_cleanup ORDER BY created_at',
    ).all()).results ?? [];
    const cleanupById = new Map(cleanup.map((row) => [row.vector_id, row.state]));
    const pending = cleanup.some((row) => row.state !== 'purged')
      || chunks.some((row) => cleanupById.get(row.vector_id) !== 'purged');
    if (pending) fail('PURGE_CLEANUP_REQUIRED', 'Remote vector cleanup is incomplete.');
    await query(db, 'DELETE FROM DOCUMENT_CHUNKS').run();
    await query(db, 'DELETE FROM DOCUMENT_VERSIONS').run();
    await query(db, 'DELETE FROM VECTOR_CLEANUP').run();
    await query(db, 'DELETE FROM SOURCES').run();
    return { purged: true };
  }

  async function listCleanupBatch(limit) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) fail('VALIDATION_ERROR', 'Invalid cleanup limit.', 400);
    return (await query(db,
      'SELECT vector_id, source_id, generation, ordinal, state, attempts, last_error FROM vector_cleanup WHERE state IN (\'queued\', \'retry\') ORDER BY created_at LIMIT ?',
      limit,
    ).all()).results ?? [];
  }

  async function getCleanupCounts() {
    const row = await query(db,
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN state IN ('queued', 'retry') THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN state = 'purged' THEN 1 ELSE 0 END) AS purged
       FROM vector_cleanup`,
    ).first();
    return {
      total: Number(row?.total ?? 0),
      pending: Number(row?.pending ?? 0),
      purged: Number(row?.purged ?? 0),
    };
  }

  async function recordCleanupResult(input) {
    if (!input || typeof input.vectorId !== 'string' || !/^[0-9a-f]{64}$/.test(input.vectorId)) fail('VALIDATION_ERROR', 'Invalid vector ID.', 400);
    const state = input.ok === true ? 'purged' : 'retry';
    const error = input.ok === true ? null : 'Vector cleanup failed.';
    await query(db,
      'UPDATE VECTOR_CLEANUP SET state = ?, last_error = ?, attempts = attempts + 1 WHERE vector_id = ?',
      state, error, input.vectorId,
    ).run();
    return { vectorId: input.vectorId, state };
  }

  return {
    readMigrationState,
    beginVersion,
    appendChunks,
    getVersionProgress,
    commitVersion,
    cancelVersion,
    listActiveMatches,
    deleteSource,
    purgeAll,
    preparePurge,
    listCleanupBatch,
    getCleanupCounts,
    recordCleanupResult,
  };
}
