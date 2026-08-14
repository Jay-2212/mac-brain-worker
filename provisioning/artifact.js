import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';

const IGNORED_DIRECTORIES = new Set(['.git', 'node_modules', '.wrangler', 'coverage']);

function ignoredEntry(name, isDirectory) {
  if (isDirectory && (IGNORED_DIRECTORIES.has(name) || name.startsWith('.meridian-phase5b-'))) return true;
  return name === '.env' || name.startsWith('.env.') || name.startsWith('.dev.vars') || name.endsWith('.pem') || name.endsWith('.key');
}

async function collectFiles(root, current = root) {
  const entries = await readdir(current, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (ignoredEntry(entry.name, entry.isDirectory())) continue;
    const path = resolve(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectFiles(root, path));
    } else if (entry.isFile()) {
      files.push({ path, relativePath: relative(root, path).split('/').join('/') });
    } else if (entry.isSymbolicLink()) {
      throw new Error(`artifact contains unsupported symbolic link ${entry.name}`);
    }
  }
  return files;
}

export async function computeArtifactDigest(sourceRoot) {
  if (typeof sourceRoot !== 'string' || sourceRoot.length === 0) throw new Error('sourceRoot is required');
  const root = resolve(sourceRoot);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory()) throw new Error('sourceRoot must be a directory');

  const hash = createHash('sha256');
  hash.update('meridian-artifact-v1\0', 'utf8');
  for (const file of await collectFiles(root)) {
    const content = await readFile(file.path);
    hash.update(`file\0${file.relativePath}\0${content.length}\0`, 'utf8');
    hash.update(content);
    hash.update('\0', 'utf8');
  }
  return `sha256:${hash.digest('hex')}`;
}
