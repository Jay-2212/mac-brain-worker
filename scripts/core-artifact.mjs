import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { computeArtifactDigest } from '../provisioning/artifact.js';
import { CORE_MIGRATIONS } from '../src/core/schema.js';

export const CORE_ARTIFACT_REQUIRED_PATHS = Object.freeze(['src/core/worker.js', 'schema.sql']);
export const CORE_ARTIFACT_REQUIRED_DIRECTORIES = Object.freeze(['migrations']);

async function copyTree(source, destination) {
  await mkdir(destination, { recursive: true });
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const sourcePath = join(source, entry.name);
    const destinationPath = join(destination, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Core artifact source contains an unsupported symbolic link');
    if (entry.name === '.env' || entry.name.startsWith('.env.') || entry.name.startsWith('.dev.vars') || entry.name.endsWith('.pem') || entry.name.endsWith('.key')) continue;
    if (entry.isDirectory()) await copyTree(sourcePath, destinationPath);
    else if (entry.isFile()) await copyFile(sourcePath, destinationPath);
    else throw new Error('Core artifact source contains an unsupported entry');
  }
}

export async function materializeCoreArtifact({ sourceRoot = process.cwd(), destination } = {}) {
  if (typeof destination !== 'string' || destination.length === 0) throw new Error('destination is required');
  const root = resolve(sourceRoot);
  const output = resolve(destination);
  const outputRelative = relative(root, output).split(sep).join('/');
  if (outputRelative === '' || (outputRelative !== '..' && !outputRelative.startsWith('../'))) throw new Error('destination must be outside sourceRoot');
  await mkdir(output, { recursive: false });
  await copyTree(join(root, 'src/core'), join(output, 'src/core'));
  await mkdir(join(output, 'migrations'), { recursive: true });
  const migrations = await readdir(join(root, 'migrations'), { withFileTypes: true });
  for (const migration of CORE_MIGRATIONS) {
    const entry = migrations.find((candidate) => candidate.name === migration.file.split('/').at(-1));
    if (!entry || entry.isSymbolicLink() || !entry.isFile()) throw new Error('Core migration set is incomplete');
    await copyFile(join(root, migration.file), join(output, migration.file));
  }
  await copyFile(join(root, 'schema.sql'), join(output, 'schema.sql'));
  const sourceDigest = await computeArtifactDigest(output, {
    requiredPaths: CORE_ARTIFACT_REQUIRED_PATHS,
    requiredDirectories: CORE_ARTIFACT_REQUIRED_DIRECTORIES,
  });
  return { output, sourceDigest };
}

function option(argv, name) {
  const index = argv.indexOf(name);
  return index < 0 ? undefined : argv[index + 1];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const args = process.argv.slice(2);
    const output = option(args, '--output');
    if (!output) throw new Error('--output is required');
    const result = await materializeCoreArtifact({ sourceRoot: option(args, '--source-root') || process.cwd(), destination: output });
    process.stdout.write(`${JSON.stringify({ sourceDigest: result.sourceDigest })}\n`);
  } catch {
    process.stderr.write('core_artifact_failed\n');
    process.exitCode = 1;
  }
}
