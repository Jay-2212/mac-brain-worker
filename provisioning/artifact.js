import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';

const IGNORED_DIRECTORIES = new Set(['.git', 'node_modules', '.wrangler', 'coverage']);
const FORBIDDEN_CORE_ARTIFACT_TERMS = ['telegram', 'workflow', 'brainqueryworkflow'];

function compareCodeUnits(left, right) {
  const limit = Math.min(left.length, right.length);
  for (let index = 0; index < limit; index += 1) {
    const difference = left.charCodeAt(index) - right.charCodeAt(index);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

function ignoredEntry(name, isDirectory) {
  if (isDirectory && (IGNORED_DIRECTORIES.has(name) || name.startsWith('.meridian-phase5b-'))) return true;
  return name === '.env' || name.startsWith('.env.') || name.startsWith('.dev.vars') || name.endsWith('.pem') || name.endsWith('.key');
}

async function collectFiles(root, current = root) {
  const entries = await readdir(current, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((left, right) => compareCodeUnits(left.name, right.name))) {
    if (ignoredEntry(entry.name, entry.isDirectory())) continue;
    const path = resolve(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectFiles(root, path));
    } else if (entry.isFile()) {
      files.push({ path, relativePath: relative(root, path).split(sep).join('/') });
    } else if (entry.isSymbolicLink()) {
      throw new Error(`artifact contains unsupported symbolic link ${entry.name}`);
    }
  }
  return files;
}

function assertCoreOnlyFile(file, content) {
  const relativePath = file.relativePath.toLowerCase();
  const text = content.toString('utf8').toLowerCase();
  const forbidden = FORBIDDEN_CORE_ARTIFACT_TERMS.find((term) => relativePath.includes(term) || text.includes(term));
  if (forbidden) throw new Error(`artifact scope contains forbidden ${forbidden} marker in ${file.relativePath}`);
}

function normalizeRequiredPath(root, value, field) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.startsWith('/') ||
    value.startsWith('~') ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.includes('\\') ||
    value.split('/').includes('..')
  ) {
    throw new Error(`${field} must be a relative artifact path`);
  }
  const absolute = resolve(root, value);
  const normalized = relative(root, absolute).split(sep).join('/');
  if (normalized !== value) throw new Error(`${field} must be a normalized artifact path`);
  return normalized;
}

export async function computeArtifactDigest(sourceRoot, { requiredPaths = [], requiredDirectories = [] } = {}) {
  if (typeof sourceRoot !== 'string' || sourceRoot.length === 0) throw new Error('sourceRoot is required');
  const root = resolve(sourceRoot);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory()) throw new Error('sourceRoot must be a directory');

  if (!Array.isArray(requiredPaths) || !Array.isArray(requiredDirectories)) throw new Error('required artifact references must be arrays');
  const requiredFilePaths = requiredPaths.map((value, index) => normalizeRequiredPath(root, value, `requiredPaths[${index}]`));
  const requiredDirectoryPaths = requiredDirectories.map((value, index) => normalizeRequiredPath(root, value, `requiredDirectories[${index}]`));
  const files = await collectFiles(root);
  const coveredFiles = new Set(files.map((file) => file.relativePath));
  for (const path of requiredFilePaths) {
    if (!coveredFiles.has(path)) throw new Error(`required artifact file is not digest-covered: ${path}`);
  }
  for (const path of requiredDirectoryPaths) {
    if (!files.some((file) => file.relativePath.startsWith(`${path}/`))) {
      throw new Error(`required artifact directory is not digest-covered: ${path}`);
    }
  }

  const hash = createHash('sha256');
  hash.update('meridian-artifact-v1\0', 'utf8');
  for (const file of files) {
    const content = await readFile(file.path);
    assertCoreOnlyFile(file, content);
    hash.update(`file\0${file.relativePath}\0${content.length}\0`, 'utf8');
    hash.update(content);
    hash.update('\0', 'utf8');
  }
  return `sha256:${hash.digest('hex')}`;
}
