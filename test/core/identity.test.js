import { describe, expect, it } from 'vitest';
import {
  deriveVectorId,
  validateChunkOrdinal,
  validateGeneration,
  validateSourceIdentity,
} from '../../src/core/identity.js';
import { CoreError } from '../../src/core/errors.js';

describe('privacy-safe source identity', () => {
  it('accepts an opaque source ID and canonical relative path', () => {
    expect(validateSourceIdentity({
      sourceId: 'source-123',
      relativePath: 'notes/2026/brief.md',
      displayName: 'brief.md',
    })).toEqual({
      sourceId: 'source-123',
      relativePath: 'notes/2026/brief.md',
      displayName: 'brief.md',
    });
  });

  it.each([
    '/Users/jay/Documents/brief.md',
    '/tmp/brief.md',
    'file:///Users/jay/Documents/brief.md',
    'file://localhost/Users/jay/Documents/brief.md',
    'file:/Users/jay/Documents/brief.md',
    'file:Users/jay/Documents/brief.md',
    'https:relative/brief.md',
    'custom-scheme:relative/brief.md',
    'C:\\Users\\jay\\brief.md',
    'notes\\brief.md',
    '../brief.md',
    'notes/../brief.md',
    'notes/brief\u0000.md',
  ])('rejects unsafe relative path %s', (relativePath) => {
    expect(() => validateSourceIdentity({ sourceId: 'source-123', relativePath })).toThrow(CoreError);
  });

  it.each(['/Users/jay/Documents', 'file:///Users/jay/Documents', 'source/123', 'source\\123', ''])
    ('rejects path-like or blank source ID %s', (sourceId) => {
      expect(() => validateSourceIdentity({ sourceId, relativePath: 'brief.md' })).toThrow(CoreError);
    });

  it('rejects malformed identity input and unsafe display names', () => {
    expect(() => validateSourceIdentity(null)).toThrow(CoreError);
    expect(() => validateSourceIdentity({ sourceId: 'source-123', relativePath: 'brief.md', displayName: '../brief.md' })).toThrow(CoreError);
  });
});

describe('generation and chunk ordinal validation', () => {
  it('accepts bounded opaque generations and non-negative safe ordinals', () => {
    expect(validateGeneration('generation-2026-08-14')).toBe('generation-2026-08-14');
    expect(validateChunkOrdinal(0)).toBe(0);
    expect(validateChunkOrdinal(42)).toBe(42);
  });

  it.each(['', '../generation', 'generation/1', 'generation\\1', 'generation\u0000'])
    ('rejects unsafe generation %s', (generation) => {
      expect(() => validateGeneration(generation)).toThrow(CoreError);
    });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '0', null, true])
    ('rejects invalid chunk ordinal %s', (ordinal) => {
      expect(() => validateChunkOrdinal(ordinal)).toThrow(CoreError);
    });
});

describe('path-free vector identity', () => {
  it('derives a deterministic SHA-256 vector ID without embedding path text', async () => {
    const sourceId = 'source-123';
    const generation = 'generation-2026-08-14';
    const vectorId = await deriveVectorId(sourceId, generation, 7);

    expect(vectorId).toMatch(/^[0-9a-f]{64}$/);
    expect(vectorId).toBe(await deriveVectorId(sourceId, generation, 7));
    expect(vectorId).not.toContain('/Users/jay/Documents');
    expect(vectorId).not.toContain('notes/brief.md');
    expect(vectorId).not.toContain(sourceId);
  });
});
