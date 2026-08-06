// Minimal in-memory mocks for D1, Vectorize, and Workers AI bindings, scoped
// to exactly the query shapes src/handlers.js issues. Not a general SQL
// engine — pattern-matches on the fixed statements the app uses.

export function createMockEnv(overrides = {}) {
  const documents = new Map(); // id -> { id, text, path, modified }
  const messageLogs = new Map(); // id -> row
  const vectors = new Map(); // id -> { id, values }
  const workflowInstances = [];

  const DB = {
    prepare(sql) {
      return {
        _sql: sql,
        _args: [],
        bind(...args) {
          this._args = args;
          return this;
        },
        async all() {
          const s = this._sql;
          const args = this._args;
          if (s.includes('SELECT id FROM documents WHERE path')) {
            const rows = [...documents.values()].filter((d) => d.path === args[0]).map((d) => ({ id: d.id }));
            return { results: rows };
          }
          if (s.includes('SELECT id, text, path FROM documents WHERE id IN')) {
            const rows = args.map((id) => documents.get(id)).filter(Boolean).map((d) => ({ id: d.id, text: d.text, path: d.path }));
            return { results: rows };
          }
          if (s.includes('SELECT id, text, path, modified FROM documents WHERE id IN')) {
            const rows = args.map((id) => documents.get(id)).filter(Boolean);
            return { results: rows };
          }
          if (s.includes('SELECT path, COUNT(*) as count, MIN(modified) as modified FROM documents WHERE path LIKE')) {
            const term = args[0].replace(/%/g, '');
            const byPath = new Map();
            for (const d of documents.values()) {
              if (d.path.includes(term)) {
                const cur = byPath.get(d.path) || { path: d.path, count: 0, modified: d.modified };
                cur.count += 1;
                cur.modified = Math.min(cur.modified, d.modified);
                byPath.set(d.path, cur);
              }
            }
            return { results: [...byPath.values()] };
          }
          if (s.includes('SELECT id, path, text, modified FROM documents WHERE text LIKE')) {
            const term = args[0].replace(/%/g, '');
            const rows = [...documents.values()].filter((d) => d.text.includes(term));
            return { results: rows };
          }
          if (s.includes('SELECT id, text FROM documents WHERE path = ? AND text LIKE')) {
            const [path, likeTerm] = args;
            const term = likeTerm.replace(/%/g, '');
            const rows = [...documents.values()].filter((d) => d.path === path && d.text.includes(term)).map((d) => ({ id: d.id, text: d.text }));
            return { results: rows };
          }
          if (s.includes('SELECT id, text FROM documents WHERE path = ?')) {
            const rows = [...documents.values()].filter((d) => d.path === args[0]).map((d) => ({ id: d.id, text: d.text }));
            return { results: rows };
          }
          if (s.includes('SELECT id, chat_id, message_id, timestamp, status, error FROM message_logs')) {
            const limit = args[0];
            const rows = [...messageLogs.values()].sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1)).slice(0, limit);
            return { results: rows };
          }
          throw new Error(`mock DB: unhandled SELECT: ${s}`);
        },
        async first() {
          if (this._sql.includes('SELECT COUNT(*) as count FROM documents')) {
            return { count: documents.size };
          }
          throw new Error(`mock DB: unhandled first(): ${this._sql}`);
        },
        async run() {
          const s = this._sql;
          const args = this._args;
          if (s.includes('DELETE FROM documents WHERE path')) {
            for (const [id, d] of documents) if (d.path === args[0]) documents.delete(id);
            return { success: true };
          }
          if (s.includes('INSERT INTO documents')) {
            const [id, text, path, modified] = args;
            documents.set(id, { id, text, path, modified });
            return { success: true };
          }
          if (s.includes('INSERT INTO message_logs')) {
            const [id, chat_id, message_id, timestamp, status, error] = args;
            messageLogs.set(id, { id, chat_id, message_id, timestamp, status, error });
            return { success: true };
          }
          throw new Error(`mock DB: unhandled run(): ${s}`);
        },
      };
    },
    async batch(stmts) {
      const results = [];
      for (const stmt of stmts) results.push(await stmt.run());
      return results;
    },
  };

  const VECTOR_INDEX = {
    async upsert(items) {
      for (const item of items) vectors.set(item.id, item);
      return { count: items.length };
    },
    async deleteByIds(ids) {
      for (const id of ids) vectors.delete(id);
      return { count: ids.length };
    },
    async query(vector, { topK }) {
      const matches = [...vectors.keys()].slice(0, topK).map((id, i) => ({ id, score: 1 - i * 0.01 }));
      return { matches };
    },
    async describe() {
      return { vectorCount: vectors.size };
    },
  };

  const AI = {
    async run(model, params) {
      if (model === '@cf/baai/bge-base-en-v1.5') {
        return { data: [new Array(768).fill(0.001)] };
      }
      if (model === '@cf/zai-org/glm-4.7-flash') {
        return { response: JSON.stringify({ thought: 'test', action: 'respond', params: { answer: 'mock answer' } }) };
      }
      return { response: 'mock' };
    },
  };

  const BRAIN_WORKFLOW = {
    async create({ params }) {
      const instance = { id: `wf-${workflowInstances.length + 1}`, params };
      workflowInstances.push(instance);
      return instance;
    },
  };

  return {
    env: {
      INGEST_TOKEN: 'test-token-12345',
      TELEGRAM_BOT_TOKEN: 'test-bot-token',
      AUTHORIZED_USER_ID: '111222333',
      DB,
      VECTOR_INDEX,
      AI,
      BRAIN_WORKFLOW,
      ...overrides,
    },
    documents,
    messageLogs,
    vectors,
    workflowInstances,
  };
}

export function makeCtx() {
  const waited = [];
  return { waitUntil: (p) => waited.push(p), _waited: waited };
}
