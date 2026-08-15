import { describe, expect, it } from 'vitest';
import {
  CORE_ENDPOINTS,
  INDEXER_PROTOCOL_VERSION,
  createBeginRequest,
  createCancelRequest,
  createCommitRequest,
  createControlRequest,
  createIngestRequest,
  createProgressEvent,
  validateProgressEvent,
} from '../src/indexer/protocol.js';

describe('Meridian indexer protocol', () => {
  it('is immutable and maps to the Core v1 route contract', () => {
    expect(INDEXER_PROTOCOL_VERSION).toBe('1.0.0');
    expect(CORE_ENDPOINTS).toEqual({
      version: '/version',
      diagnostics: '/diagnostics',
      reconcile: '/api/v1/sources/reconcile',
      ingest: '/api/v1/ingest',
      search: '/api/v1/search',
      deleteSource: '/api/v1/sources/delete',
      purge: '/api/v1/purge',
      cleanup: '/api/v1/cleanup',
    });
    expect(Object.isFrozen(CORE_ENDPOINTS)).toBe(true);
  });

  it('creates path-free snake-case reconciliation and ingest payloads', () => {
    expect(createBeginRequest({
      sourceId: 'scope-001',
      generation: 'g-001',
      relativePath: 'notes/brief.md',
      displayName: 'brief.md',
      modifiedAt: '1700000000000',
      contentHash: 'sha256:abc',
      expectedChunks: 2,
    })).toEqual({
      action: 'begin',
      source_id: 'scope-001',
      generation: 'g-001',
      relative_path: 'notes/brief.md',
      display_name: 'brief.md',
      modified_at: '1700000000000',
      content_hash: 'sha256:abc',
      expected_chunks: 2,
    });
    expect(createIngestRequest({
      sourceId: 'scope-001',
      generation: 'g-001',
      chunks: [{ ordinal: 0, text: 'safe text' }],
    })).toEqual({
      source_id: 'scope-001',
      generation: 'g-001',
      chunks: [{ ordinal: 0, text: 'safe text' }],
    });
    expect(createCommitRequest({ sourceId: 'scope-001', generation: 'g-001' })).toEqual({
      action: 'commit', source_id: 'scope-001', generation: 'g-001',
    });
    expect(createCancelRequest({ sourceId: 'scope-001', generation: 'g-001' })).toEqual({
      action: 'cancel', source_id: 'scope-001', generation: 'g-001',
    });
    expect(JSON.stringify(createBeginRequest({
      sourceId: 'scope-001', generation: 'g-001', relativePath: 'notes/brief.md', expectedChunks: 0,
    }))).not.toMatch(/\/Users\/|file:|\\\\/i);
  });

  it('validates bounded progress without content or local paths', () => {
    const event = createProgressEvent({
      type: 'file_skipped',
      sourceId: 'scope-001',
      relativePath: 'archive/old.txt',
      code: 'unsupported',
    });
    expect(event).toEqual({
      protocol_version: '1.0.0',
      type: 'file_skipped',
      source_id: 'scope-001',
      relative_path: 'archive/old.txt',
      code: 'unsupported',
    });
    expect(validateProgressEvent(event)).toEqual(event);
    expect(() => createProgressEvent({ type: 'file_skipped', sourceId: 'scope-001', relativePath: '/Users/jay/a.txt', code: 'unsupported' })).toThrow(/relative|path/i);
    expect(() => validateProgressEvent({ ...event, absolute_path: '/tmp/leak' })).toThrow(/unknown|path/i);
    expect(() => validateProgressEvent({
      protocol_version: '1.0.0', type: 'run_finished', status: 'completed',
      counts: { discovered: 0, unchanged: 0, committed: 0, skipped: 0, failed: 0, cancelled: 0, reconciliation_required: 0, extra: 'raw body' },
    })).toThrow(/count/i);
    expect(() => validateProgressEvent({
      protocol_version: '1.0.0', type: 'run_finished', status: 'completed',
      counts: { discovered: 0, unchanged: 0, committed: 0, skipped: 0, failed: 0, cancelled: 0, reconciliation_required: { raw: 'body' } },
    })).toThrow(/count/i);
    expect(() => validateProgressEvent({ protocol_version: '1.0.0', type: 'run_finished', status: 'completed', counts: { discovered: 1, unchanged: 0, committed: 0, skipped: 0, failed: 0, cancelled: 0, reconciliation_required: 0 } })).not.toThrow();
    expect(() => validateProgressEvent({ protocol_version: '1.0.0', type: 'run_finished', status: 'completed', counts: { discovered: 1, unchanged: 0, committed: 0, skipped: 0, failed: 0, cancelled: 0, reconciliation_required: 2 } })).toThrow(/count/i);
    expect(() => validateProgressEvent({ protocol_version: '1.0.0', type: 'run_started' , nested: { raw: 'content' } })).toThrow(/unknown/i);
    expect(() => createProgressEvent({ type: 'chunk_uploaded', sourceId: 'scope-001', relativePath: 'notes.md', generation: 'g-001', uploadedChunks: 2, totalChunks: 1 })).toThrow(/chunk/i);
  });

  it('validates nested control sources, aliases, and bounded limits', () => {
    expect(() => createControlRequest({ control_version: '1.0.0', action: 'index', sources: [{ sourceId: 'scope-001', rootPath: '/selected', paths: ['notes'], extra: true }] })).toThrow(/unknown/i);
    expect(() => createControlRequest({ control_version: '1.0.0', action: 'index', sources: [{ sourceId: 'scope-001', source_id: 'scope-002', rootPath: '/selected', paths: ['notes'] }] })).toThrow(/conflict/i);
    expect(() => createControlRequest({ control_version: '1.0.0', action: 'delete-source', scopeId: 'scope-a', sourceId: 'scope-b' })).toThrow(/conflict/i);
    expect(() => createControlRequest({ control_version: '1.0.0', action: 'preview', maxBytes: 50 * 1024 * 1024 + 1 })).toThrow(/max bytes/i);
  });

  it('marks control validation failures with the invalid-request exit code', () => {
    expect(() => createControlRequest(null)).toThrow(expect.objectContaining({ exitCode: 64 }));
    expect(() => createControlRequest({ control_version: '/private/token', action: 'unknown' })).toThrow(expect.objectContaining({ exitCode: 64 }));
  });
});
