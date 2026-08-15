import { createHash } from 'node:crypto';
import { lstat, open, opendir, readdir, readFile, stat } from 'node:fs/promises';
import { O_NOFOLLOW, O_RDONLY } from 'node:constants';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { validateRelativePath } from './protocol.js';

export const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_SUPPORTED_EXTENSIONS = Object.freeze([
  '.cjs', '.css', '.csv', '.html', '.htm', '.js', '.json', '.log', '.markdown', '.md', '.mjs',
  '.py', '.rst', '.scss', '.sh', '.sql', '.swift', '.toml', '.ts', '.tsx', '.txt', '.xml', '.yaml', '.yml', '.jsx', '.zsh',
]);

const SUPPORTED_EXTENSIONS = new Set(DEFAULT_SUPPORTED_EXTENSIONS);
const ENCRYPTED_EXTENSIONS = new Set(['.enc', '.encrypted']);
const DEFAULT_FS = Object.freeze({ lstat, open, opendir, readdir, readFile, stat });

export class IndexerFileError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'IndexerFileError';
    this.code = code;
  }
}

function skip(relativePath, code) {
  return { kind: 'skip', relativePath, skip: { code } };
}

function createScanMetadata() {
  return {
    complete: true,
    uncertain: false,
    truncated: false,
    reasons: [],
    observedPaths: [],
  };
}

function observe(scan, relativePath) {
  if (typeof relativePath === 'string' && !scan.observedPaths.includes(relativePath)) scan.observedPaths.push(relativePath);
}

function markUncertain(scan, reason) {
  scan.complete = false;
  scan.uncertain = true;
  if (!scan.reasons.includes(reason)) scan.reasons.push(reason);
}

function attachScanMetadata(output, scan) {
  output.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  const metadata = Object.freeze({
    complete: scan.complete === true && scan.truncated !== true,
    uncertain: scan.uncertain === true,
    truncated: scan.truncated === true,
    reasons: Object.freeze([...scan.reasons].sort()),
    observedPaths: Object.freeze([...scan.observedPaths].sort()),
  });
  Object.defineProperties(output, {
    files: { value: output, enumerable: false },
    scan: { value: metadata, enumerable: false },
    metadata: { value: metadata, enumerable: false },
  });
  return output;
}

function relativeInside(rootPath, candidatePath) {
  const value = relative(rootPath, candidatePath).split(sep).join('/');
  if (!value || value === '..' || value.startsWith('../') || isAbsolute(value)) {
    throw new IndexerFileError('path_outside_root');
  }
  return value;
}

function validateSelection(selection) {
  try {
    return validateRelativePath(selection);
  } catch {
    throw new IndexerFileError('invalid_selection', 'relative path selection is invalid');
  }
}

async function readDirectoryEntries(currentPath, fsImpl, maxEntries, bounded) {
  if (bounded && typeof fsImpl.opendir === 'function') {
    const directory = await fsImpl.opendir(currentPath);
    const entries = [];
    let truncated = false;
    try {
      while (entries.length < maxEntries) {
        const entry = await directory.read();
        if (entry === null) break;
        entries.push(entry);
      }
      if (entries.length >= maxEntries && (await directory.read()) !== null) truncated = true;
    } finally {
      await directory.close().catch(() => {});
    }
    return { entries, truncated };
  }
  return { entries: await fsImpl.readdir(currentPath, { withFileTypes: true }), truncated: false };
}

async function walk(rootPath, currentPath, fsImpl, output, scan, maxEntries, bounded) {
  if (output.length >= maxEntries) {
    scan.truncated = true;
    return;
  }
  let entries;
  try {
    const directory = await readDirectoryEntries(currentPath, fsImpl, maxEntries - output.length, bounded);
    entries = directory.entries;
    if (directory.truncated) scan.truncated = true;
  } catch (error) {
    const relativePath = relativeInside(rootPath, currentPath);
    if (error?.code === 'EACCES' || error?.code === 'EPERM') {
      output.push(skip(relativePath, 'permission_denied'));
      markUncertain(scan, 'permission_denied');
    } else if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      output.push(skip(relativePath, 'unavailable'));
      markUncertain(scan, 'selection_unavailable');
    } else {
      output.push(skip(relativePath, 'discovery_failed'));
      markUncertain(scan, 'discovery_failed');
    }
    observe(scan, relativePath);
    return;
  }
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (output.length >= maxEntries) {
      scan.truncated = true;
      break;
    }
    const child = resolve(currentPath, entry.name);
    const childRelativePath = relativeInside(rootPath, child);
    if (entry.isSymbolicLink()) {
      output.push(skip(childRelativePath, 'symlink_unsupported'));
      observe(scan, childRelativePath);
      markUncertain(scan, 'symlink_unsupported');
    } else if (entry.isDirectory()) {
      await walk(rootPath, child, fsImpl, output, scan, maxEntries, bounded);
    } else if (entry.isFile()) {
      output.push({ kind: 'file', absolutePath: child, relativePath: childRelativePath });
      observe(scan, childRelativePath);
    } else {
      output.push(skip(childRelativePath, 'unsupported'));
      observe(scan, childRelativePath);
      markUncertain(scan, 'unsupported');
    }
  }
}

export async function discoverFiles({ rootPath, paths, fsImpl = DEFAULT_FS, maxEntries = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof rootPath !== 'string' || !isAbsolute(rootPath)) throw new IndexerFileError('root_path_required');
  if (!Array.isArray(paths) || paths.length === 0) throw new IndexerFileError('explicit_selection_required');
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new IndexerFileError('max_entries_invalid');
  const root = resolve(rootPath);
  const output = [];
  const scan = createScanMetadata();
  const bounded = maxEntries !== Number.MAX_SAFE_INTEGER;
  for (const selection of paths) {
    if (output.length >= maxEntries) {
      scan.truncated = true;
      break;
    }
    const relativeSelection = validateSelection(selection);
    const candidate = resolve(root, relativeSelection);
    const candidateRelativePath = relativeInside(root, candidate);
    let info;
    try {
      info = await fsImpl.lstat(candidate);
    } catch (error) {
      if (error?.code === 'EACCES' || error?.code === 'EPERM') {
        output.push(skip(candidateRelativePath, 'permission_denied'));
        markUncertain(scan, 'permission_denied');
      } else if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        output.push(skip(candidateRelativePath, 'unavailable'));
        markUncertain(scan, 'selection_unavailable');
      } else {
        output.push(skip(candidateRelativePath, 'discovery_failed'));
        markUncertain(scan, 'discovery_failed');
      }
      observe(scan, candidateRelativePath);
      continue;
    }
    if (info.isSymbolicLink()) {
      output.push(skip(candidateRelativePath, 'symlink_unsupported'));
      observe(scan, candidateRelativePath);
      markUncertain(scan, 'symlink_unsupported');
    } else if (info.isDirectory()) {
      await walk(root, candidate, fsImpl, output, scan, maxEntries, bounded);
    } else if (info.isFile()) {
      output.push({ kind: 'file', absolutePath: candidate, relativePath: candidateRelativePath });
      observe(scan, candidateRelativePath);
    } else {
      output.push(skip(candidateRelativePath, 'unsupported'));
      observe(scan, candidateRelativePath);
      markUncertain(scan, 'unsupported');
    }
  }
  return attachScanMetadata(output, scan);
}

export async function scopeIdentityFor({ rootPath, sourceId, fsImpl = DEFAULT_FS } = {}) {
  if (typeof rootPath !== 'string' || !isAbsolute(rootPath)) throw new IndexerFileError('root_path_required');
  if (typeof sourceId !== 'string' || sourceId.length === 0) throw new IndexerFileError('source_id_required');
  const root = resolve(rootPath);
  if (typeof fsImpl.lstat !== 'function') return { rootIdentity: null, scopeIdentity: null, identityKnown: false };
  let info = null;
  try {
    info = await fsImpl.lstat(root);
  } catch {
    return { rootIdentity: null, scopeIdentity: null, identityKnown: false };
  }
  if (typeof info?.isSymbolicLink !== 'function' || typeof info?.isDirectory !== 'function' || info.isSymbolicLink() || !info.isDirectory()) {
    return { rootIdentity: null, scopeIdentity: null, identityKnown: false };
  }
  const device = typeof info?.dev === 'bigint' ? info.dev.toString() : Number.isSafeInteger(info?.dev) && info.dev >= 0 ? String(info.dev) : null;
  const inode = typeof info?.ino === 'bigint' ? info.ino.toString() : Number.isSafeInteger(info?.ino) && info.ino >= 0 ? String(info.ino) : null;
  if (device === null || inode === null) return { rootIdentity: null, scopeIdentity: null, identityKnown: false };
  const rootIdentity = `r-${createHash('sha256').update(`${root}\u0000${device}\u0000${inode}`, 'utf8').digest('hex')}`;
  const scopeIdentity = `s-${createHash('sha256').update(`${sourceId}\u0000${rootIdentity}`, 'utf8').digest('hex')}`;
  return { rootIdentity, scopeIdentity, identityKnown: true };
}

function classifyExtension(relativePath) {
  const extension = extname(relativePath).toLowerCase();
  if (ENCRYPTED_EXTENSIONS.has(extension)) return 'encrypted';
  if (!SUPPORTED_EXTENSIONS.has(extension)) return 'unsupported';
  return null;
}

async function readBoundedHandle(handle, maxBytes) {
  if (typeof handle.read !== 'function') return handle.readFile();
  const buffer = Buffer.allocUnsafe(maxBytes + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const result = await handle.read(buffer, offset, buffer.length - offset, null);
    const bytesRead = Number(result?.bytesRead);
    if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > buffer.length - offset) throw new IndexerFileError('read_failed');
    offset += bytesRead;
    if (bytesRead === 0) break;
  }
  return buffer.subarray(0, offset);
}

export async function readIndexableFile(file, { maxBytes = DEFAULT_MAX_FILE_BYTES, fsImpl = DEFAULT_FS, rootPath } = {}) {
  if (!file || file.kind !== 'file' || typeof file.relativePath !== 'string' || typeof file.absolutePath !== 'string') {
    throw new IndexerFileError('file_input_invalid');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new IndexerFileError('max_bytes_invalid');
  if (rootPath !== undefined) {
    try {
      if (relativeInside(resolve(rootPath), resolve(file.absolutePath)) !== file.relativePath) throw new IndexerFileError('path_outside_root');
    } catch {
      throw new IndexerFileError('path_outside_root');
    }
  }
  const extensionSkip = classifyExtension(file.relativePath);
  if (extensionSkip) return skip(file.relativePath, extensionSkip);

  let metadata;
  try {
    if (typeof fsImpl.lstat === 'function') {
      const link = await fsImpl.lstat(file.absolutePath);
      if (link.isSymbolicLink()) return skip(file.relativePath, 'symlink_unsupported');
    }
    metadata = await fsImpl.stat(file.absolutePath);
  } catch (error) {
    if (error?.code === 'EACCES' || error?.code === 'EPERM') return skip(file.relativePath, 'permission_denied');
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return skip(file.relativePath, 'unavailable');
    return skip(file.relativePath, 'read_failed');
  }
  if (!Number.isSafeInteger(metadata.size) || metadata.size < 0 || metadata.size > maxBytes) {
    return skip(file.relativePath, 'oversized');
  }

  let bytes;
  let handle;
  try {
    if (typeof fsImpl.open === 'function') {
      handle = await fsImpl.open(file.absolutePath, O_RDONLY | O_NOFOLLOW);
      const opened = await handle.stat();
      if (!Number.isSafeInteger(opened.size) || opened.size < 0 || opened.size > maxBytes) return skip(file.relativePath, 'oversized');
      bytes = await readBoundedHandle(handle, maxBytes);
    } else {
      bytes = await fsImpl.readFile(file.absolutePath);
    }
  } catch (error) {
    if (error?.code === 'EACCES' || error?.code === 'EPERM') return skip(file.relativePath, 'permission_denied');
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return skip(file.relativePath, 'unavailable');
    if (error?.code === 'ELOOP') return skip(file.relativePath, 'symlink_unsupported');
    throw new IndexerFileError('read_failed');
  } finally {
    await handle?.close().catch(() => {});
  }
  if (!Buffer.isBuffer(bytes) || bytes.length > maxBytes) return skip(file.relativePath, 'oversized');
  let content;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  } catch {
    return skip(file.relativePath, 'invalid_utf8');
  }
  const contentHash = `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`;
  return {
    kind: 'file',
    relativePath: file.relativePath,
    content,
    contentHash,
    modifiedAt: String(Math.trunc(Number(metadata.mtimeMs) || 0)),
  };
}

export function chunkText(text, maxChunkLength = 50_000) {
  if (typeof text !== 'string' || !Number.isSafeInteger(maxChunkLength) || maxChunkLength < 1) throw new IndexerFileError('chunking_input_invalid');
  if (text.length === 0) return [];
  const chunks = [];
  for (let offset = 0; offset < text.length; offset += maxChunkLength) chunks.push(text.slice(offset, offset + maxChunkLength));
  return chunks;
}
