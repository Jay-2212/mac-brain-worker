export function createCoreMockEnv(options = {}) {
  const state = {
    sources: new Map(options.sources ?? []),
    versions: new Map(options.versions ?? []),
    chunks: new Map(options.chunks ?? []),
    migrations: [...(options.migrations ?? [])],
    runtime: new Map(options.runtime ?? []),
    cleanup: new Map(options.cleanup ?? []),
    calls: [],
    batchFailureAt: options.batchFailureAt ?? null,
    appendFailure: options.appendFailure ?? false,
    allFailure: options.allFailure ?? false,
    firstFailure: options.firstFailure ?? false,
  };

  function key(sourceId, generation) {
    return `${sourceId}\u0000${generation}`;
  }

  function chunkKey(sourceId, generation, ordinal) {
    return `${sourceId}\u0000${generation}\u0000${ordinal}`;
  }

  function idsFromInClause(args) {
    return args.filter((value) => typeof value === 'string');
  }

  function statement(sql, args) {
    const normalized = sql.replace(/\s+/g, ' ').trim().toUpperCase();
    return {
      _sql: sql,
      _args: args,
      async first() {
        state.calls.push({ method: 'first', sql, args });
        if (state.firstFailure) throw new Error('simulated D1 first failure with raw body');
        if (normalized.includes('FROM CORE_RUNTIME_STATE')) {
          const row = state.runtime.get(args[0]);
          return row ? { key: args[0], value: row } : null;
        }
        if (normalized.includes('FROM CORE_SCHEMA_MIGRATIONS')) {
          return state.migrations.find((row) => row.version === args[0]) ?? null;
        }
        if (normalized.includes('FROM SOURCES')) {
          return state.sources.get(args[0]) ?? null;
        }
        if (normalized.includes('FROM DOCUMENT_VERSIONS')) {
          return state.versions.get(key(args[0], args[1])) ?? null;
        }
        if (normalized.includes('FROM DOCUMENT_CHUNKS') && !normalized.includes('FROM DOCUMENT_CHUNKS C')) {
          return state.chunks.get(chunkKey(args[0], args[1], args[2])) ?? null;
        }
        if (normalized.includes('FROM VECTOR_CLEANUP') && normalized.includes('COUNT(*)')) {
          const rows = [...state.cleanup.values()];
          return {
            total: rows.length,
            pending: rows.filter((row) => row.state === 'queued' || row.state === 'retry').length,
            purged: rows.filter((row) => row.state === 'purged').length,
          };
        }
        throw new Error(`mock D1: unhandled first query: ${sql}`);
      },
      async all() {
        state.calls.push({ method: 'all', sql, args });
        if (state.allFailure) throw new Error('simulated D1 read failure with raw body');
        if (normalized.includes('FROM CORE_SCHEMA_MIGRATIONS')) {
          return { results: [...state.migrations].sort((a, b) => a.version - b.version) };
        }
        if (normalized.includes('FROM CORE_RUNTIME_STATE')) {
          return { results: [...state.runtime].map(([key, value]) => ({ key, value })) };
        }
        if (normalized.includes('FROM DOCUMENT_CHUNKS') && !normalized.includes('FROM DOCUMENT_CHUNKS C')) {
          const rows = [...state.chunks.values()]
            .filter((row) => args.length === 0
              || (args.length === 1 && row.source_id === args[0])
              || (row.source_id === args[0] && row.generation === args[1]))
            .sort((a, b) => a.ordinal - b.ordinal);
          return { results: rows };
        }
        if (normalized.includes('FROM VECTOR_CLEANUP')) {
          const limit = args[0];
          const rows = [...state.cleanup.values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
          if (!normalized.includes("STATE IN ('QUEUED', 'RETRY')")) return { results: rows };
          return {
            results: rows
              .filter((row) => row.state === 'queued' || row.state === 'retry')
              .slice(0, limit),
          };
        }
        if (normalized.includes('FROM DOCUMENT_CHUNKS C')) {
          const ids = idsFromInClause(args);
          return {
            results: [...state.chunks.values()]
              .filter((row) => ids.includes(row.vector_id))
              .filter((row) => {
                const source = state.sources.get(row.source_id);
                return source?.active_generation === row.generation && source.status === 'active';
              })
              .map((row) => ({
                source_id: row.source_id,
                generation: row.generation,
                ordinal: row.ordinal,
                vector_id: row.vector_id,
                relative_path: state.sources.get(row.source_id).relative_path,
                display_name: state.sources.get(row.source_id).display_name,
                chunk_text: row.chunk_text,
              })),
          };
        }
        throw new Error(`mock D1: unhandled all query: ${sql}`);
      },
      async run() {
        state.calls.push({ method: 'run', sql, args });
        if (normalized.startsWith('INSERT INTO SOURCES')) {
          const [sourceId, relativePath, displayName, modifiedAt, contentHash] = args;
          const existing = state.sources.get(sourceId);
          state.sources.set(sourceId, {
            ...(existing ?? { active_generation: null, status: 'active', relative_path: null, display_name: null, modified_at: null, content_hash: null }),
            source_id: sourceId,
            relative_path: existing?.relative_path ?? relativePath,
            display_name: existing?.display_name ?? displayName,
            modified_at: existing?.modified_at ?? modifiedAt,
            content_hash: existing?.content_hash ?? contentHash,
          });
          return { success: true };
        }
        if (normalized.startsWith('INSERT INTO DOCUMENT_VERSIONS')) {
          const [sourceId, generation, relativePath, displayName, modifiedAt, contentHash, expectedChunks] = args;
          const existing = state.versions.get(key(sourceId, generation));
          state.versions.set(key(sourceId, generation), {
            ...(existing ?? { state: 'staging', committed_at: null, cancelled_at: null }),
            source_id: sourceId,
            generation,
            relative_path: relativePath,
            display_name: displayName,
            modified_at: modifiedAt,
            content_hash: contentHash,
            expected_chunks: expectedChunks,
          });
          return { success: true };
        }
        if (normalized.startsWith('INSERT INTO DOCUMENT_CHUNKS')) {
          if (state.appendFailure) throw new Error('simulated D1 append failure with raw body');
          const [sourceId, generation, ordinal, chunkText, textHash, vectorId, vectorState, vectorError] = args;
          state.chunks.set(chunkKey(sourceId, generation, ordinal), {
            source_id: sourceId,
            generation,
            ordinal,
            chunk_text: chunkText,
            text_hash: textHash,
            vector_id: vectorId,
            vector_state: vectorState,
            vector_error: vectorError ?? null,
          });
          return { success: true };
        }
        if (normalized.startsWith('UPDATE DOCUMENT_CHUNKS SET VECTOR_STATE')) {
          const [vectorState, vectorError, sourceId, generation, ordinal] = args;
          const row = state.chunks.get(chunkKey(sourceId, generation, ordinal));
          if (row) Object.assign(row, { vector_state: vectorState, vector_error: vectorError ?? null });
          return { success: true };
        }
        if (normalized.startsWith('UPDATE SOURCES SET ACTIVE_GENERATION')) {
          const [generation, relativePath, displayName, modifiedAt, contentHash, _status, sourceId] = args;
          const row = state.sources.get(sourceId);
          if (row) Object.assign(row, {
            active_generation: generation,
            relative_path: relativePath,
            display_name: displayName,
            modified_at: modifiedAt,
            content_hash: contentHash,
            status: 'active',
          });
          return { success: true };
        }
        if (normalized.startsWith('UPDATE SOURCES SET STATUS')) {
          const [status, sourceId] = args;
          const row = state.sources.get(sourceId);
          if (row) Object.assign(row, { status, active_generation: null });
          return { success: true };
        }
        if (normalized.startsWith('UPDATE DOCUMENT_VERSIONS SET STATE')) {
          const [versionState, sourceId, generation] = args;
          const row = state.versions.get(key(sourceId, generation));
          if (row) Object.assign(row, {
            state: versionState,
            committed_at: versionState === 'active' ? 'mock-committed-at' : row.committed_at,
            cancelled_at: versionState === 'cancelled' ? 'mock-cancelled-at' : row.cancelled_at,
          });
          return { success: true };
        }
        if (normalized.startsWith('INSERT INTO VECTOR_CLEANUP')) {
          const [vectorId, sourceId, generation, ordinal] = args;
          const existing = state.cleanup.get(vectorId);
          state.cleanup.set(vectorId, {
            ...(existing ?? { state: 'queued', attempts: 0, created_at: `cleanup-${state.cleanup.size}` }),
            vector_id: vectorId,
            source_id: sourceId,
            generation,
            ordinal,
          });
          return { success: true };
        }
        if (normalized.startsWith('UPDATE VECTOR_CLEANUP SET STATE')) {
          const [cleanupState, error, vectorId] = args;
          const row = state.cleanup.get(vectorId);
          if (row) Object.assign(row, { state: cleanupState, last_error: error ?? null, attempts: row.attempts + 1 });
          return { success: true };
        }
        if (normalized.startsWith('DELETE FROM SOURCES')) {
          state.sources.clear();
          return { success: true };
        }
        if (normalized.startsWith('DELETE FROM DOCUMENT_VERSIONS')) {
          state.versions.clear();
          return { success: true };
        }
        if (normalized.startsWith('DELETE FROM DOCUMENT_CHUNKS')) {
          state.chunks.clear();
          return { success: true };
        }
        if (normalized.startsWith('DELETE FROM VECTOR_CLEANUP')) {
          state.cleanup.clear();
          return { success: true };
        }
        throw new Error(`mock D1: unhandled run query: ${sql}`);
      },
    };
  }

  const DB = {
    prepare(sql) {
      return {
        bind(...args) {
          return statement(sql, args);
        },
        ...statement(sql, []),
      };
    },
    async batch(statements) {
      state.calls.push({ method: 'batch', statements: statements.length });
      const snapshot = structuredClone({
        sources: [...state.sources],
        versions: [...state.versions],
        chunks: [...state.chunks],
        cleanup: [...state.cleanup],
      });
      try {
        const results = [];
        for (const [index, item] of statements.entries()) {
          if (state.batchFailureAt === index) throw new Error('simulated D1 batch failure');
          results.push(await item.run());
        }
        return results;
      } catch (error) {
        state.sources = new Map(snapshot.sources);
        state.versions = new Map(snapshot.versions);
        state.chunks = new Map(snapshot.chunks);
        state.cleanup = new Map(snapshot.cleanup);
        throw error;
      }
    },
  };

  return { env: { DB }, state, key, chunkKey };
}
