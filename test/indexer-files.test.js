import { lstat, mkdir, opendir, rm, writeFile } from 'node:fs/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  chunkText,
  discoverFiles,
  readIndexableFile,
  scopeIdentityFor,
} from '../src/indexer/files.js';

const roots = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Meridian indexer local file layer', () => {
  it('requires explicit selections and discovers deterministic relative paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    await mkdir(join(root, 'notes'), { recursive: true });
    await writeFile(join(root, 'notes/b.md'), 'b');
    await writeFile(join(root, 'notes/a.md'), 'a');

    const files = await discoverFiles({ rootPath: root, paths: ['notes'] });
    expect(files.map((file) => file.relativePath)).toEqual(['notes/a.md', 'notes/b.md']);
    await expect(discoverFiles({ rootPath: root, paths: [] })).rejects.toThrow(/explicit|selection/i);
    await expect(discoverFiles({ rootPath: root, paths: ['../outside'] })).rejects.toThrow(/relative|path/i);
  });

  it('chunks deterministically and reports unsupported, oversized, encrypted, and permission skips', async () => {
    expect(chunkText('abcdefgh', 3)).toEqual(['abc', 'def', 'gh']);
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    await writeFile(join(root, 'ok.md'), 'safe');
    await writeFile(join(root, 'image.bin'), Buffer.from([0, 1, 2]));
    await writeFile(join(root, 'locked.md'), 'safe');
    await writeFile(join(root, 'secret.encrypted'), 'safe');

    const files = await discoverFiles({ rootPath: root, paths: ['ok.md', 'image.bin', 'locked.md', 'secret.encrypted'] });
    const byPath = new Map(files.map((file) => [file.relativePath, file]));
    expect((await readIndexableFile(byPath.get('ok.md'))).content).toBe('safe');
    expect((await readIndexableFile(byPath.get('image.bin'))).skip).toMatchObject({ code: 'unsupported' });
    expect((await readIndexableFile(byPath.get('secret.encrypted'))).skip).toMatchObject({ code: 'encrypted' });
    expect((await readIndexableFile(byPath.get('ok.md'), { maxBytes: 1 })).skip).toMatchObject({ code: 'oversized' });
    const denied = await readIndexableFile(byPath.get('locked.md'), {
      fsImpl: { stat: async () => ({ size: 4, mtimeMs: 1 }), readFile: async () => { const error = new Error('permission'); error.code = 'EACCES'; throw error; } },
    });
    expect(denied.skip).toMatchObject({ code: 'permission_denied' });
    expect(JSON.stringify(denied)).not.toContain(root);
  });

  it('returns bounded scan metadata and marks uncertain traversal failures', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    await mkdir(join(root, 'notes'), { recursive: true });
    await writeFile(join(root, 'notes/ok.md'), 'safe');

    const files = await discoverFiles({
      rootPath: root,
      paths: ['notes'],
      fsImpl: {
        lstat: async (path) => {
          if (path === join(root, 'notes')) return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false };
          return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false };
        },
        readdir: async () => {
          const error = new Error('permission denied');
          error.code = 'EACCES';
          throw error;
        },
      },
    });

    expect(files).toEqual([expect.objectContaining({ kind: 'skip', relativePath: 'notes' })]);
    expect(files.files).toBe(files);
    expect(files.scan).toMatchObject({ complete: false, uncertain: true });
    expect(files.scan.reasons).toContain('permission_denied');
    expect(JSON.stringify(files.scan)).not.toContain(root);
  });

  it('stops discovery at the requested entry budget and marks the scan truncated', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    await mkdir(join(root, 'notes'), { recursive: true });
    await writeFile(join(root, 'notes/a.md'), 'a');
    await writeFile(join(root, 'notes/b.md'), 'b');

    const files = await discoverFiles({ rootPath: root, paths: ['notes'], maxEntries: 1 });

    expect(files).toHaveLength(1);
    expect(files.scan).toMatchObject({ complete: false, uncertain: false, truncated: true });
  });

  it('uses a bounded directory stream when the preview entry budget is finite', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    await mkdir(join(root, 'notes'), { recursive: true });
    await writeFile(join(root, 'notes/a.md'), 'a');
    await writeFile(join(root, 'notes/b.md'), 'b');
    const calls = [];
    const files = await discoverFiles({
      rootPath: root,
      paths: ['notes'],
      maxEntries: 1,
      fsImpl: {
        lstat,
        opendir: async (path) => {
          const directory = await opendir(path);
          const originalRead = directory.read.bind(directory);
          return {
            read: async () => {
              calls.push('read');
              return originalRead();
            },
            close: () => directory.close(),
          };
        },
      },
    });

    expect(files).toHaveLength(1);
    expect(files.scan.truncated).toBe(true);
    expect(calls.length).toBeLessThanOrEqual(2);
  });

  it('caps bytes read from a file handle even if the file grows after stat', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    const file = { kind: 'file', absolutePath: join(root, 'notes.md'), relativePath: 'notes.md' };
    const bytes = Buffer.from('0123456789');
    const handle = {
      stat: async () => ({ size: 4 }),
      read: async (buffer, offset, length) => {
        const count = Math.min(length, bytes.length - offset);
        bytes.copy(buffer, offset, offset, offset + count);
        return { bytesRead: count };
      },
      close: async () => {},
    };
    const result = await readIndexableFile(file, {
      maxBytes: 4,
      fsImpl: {
        lstat: async () => ({ isSymbolicLink: () => false }),
        stat: async () => ({ size: 4, mtimeMs: 1 }),
        open: async () => handle,
      },
    });

    expect(result).toMatchObject({ kind: 'skip', skip: { code: 'oversized' } });
  });

  it('marks a disappeared explicit selection uncertain without throwing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    const files = await discoverFiles({ rootPath: root, paths: ['gone.md'] });
    expect(files).toEqual([expect.objectContaining({ kind: 'skip', relativePath: 'gone.md' })]);
    expect(files.scan).toMatchObject({ complete: false, uncertain: true });
    expect(files.scan.reasons).toContain('selection_unavailable');
  });

  it('observes special filesystem entries as unsupported', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    const special = {
      name: 'socket.data',
      isSymbolicLink: () => false,
      isDirectory: () => false,
      isFile: () => false,
    };
    const files = await discoverFiles({
      rootPath: root,
      paths: ['entries'],
      fsImpl: {
        lstat: async (path) => {
          if (path === join(root, 'entries')) return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false };
          return { isDirectory: () => false, isFile: () => false, isSymbolicLink: () => false };
        },
        readdir: async () => [special],
      },
    });
    expect(files).toEqual([expect.objectContaining({ kind: 'skip', relativePath: 'entries/socket.data', skip: { code: 'unsupported' } })]);
    expect(files.scan.observedPaths).toContain('entries/socket.data');
    expect(files.scan).toMatchObject({ complete: false, uncertain: true });
    expect(files.scan.reasons).toContain('unsupported');
  });

  it('marks a symlink root identity as unverified', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-indexer-'));
    roots.push(root);
    const identity = await scopeIdentityFor({
      rootPath: root,
      sourceId: 'scope-001',
      fsImpl: {
        lstat: async () => ({ dev: 1, ino: 2, isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false }),
      },
    });
    expect(identity.identityKnown).toBe(false);
  });
});
