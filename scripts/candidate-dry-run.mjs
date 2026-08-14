import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { computeArtifactDigest } from '../provisioning/artifact.js';
import { renderCandidateConfig, writeCandidateConfig } from '../provisioning/config.js';
import { CORE_RELEASE_REQUIRED_PATHS, createCoreReleaseManifest } from '../provisioning/core-release-manifest.js';
import { createProcessRunner } from '../provisioning/wrangler-provider.js';

function option(argv, name) {
  const index = argv.indexOf(name);
  return index < 0 ? undefined : argv[index + 1];
}

function run(binary, args, cwd) {
  const runner = createProcessRunner({ binary, cwd, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  return runner(args).then((result) => {
    if (result.code !== 0) throw new Error('candidate dry run failed');
    return result.stdout;
  });
}

export async function runCandidateDryRun(sourceRoot) {
  const root = resolve(sourceRoot);
  const sourceDigest = await computeArtifactDigest(root, {
    requiredPaths: CORE_RELEASE_REQUIRED_PATHS,
    requiredDirectories: ['migrations'],
  });
  const manifest = createCoreReleaseManifest({ sourceDigest });
  const resources = {
    worker: { name: 'meridian-core-candidate-001', providerId: 'meridian-core-candidate-001' },
    d1: { name: 'meridian-core-db-candidate-001', providerId: 'a'.repeat(32) },
    vectorize: { name: 'meridian-core-index-candidate-001', providerId: 'meridian-core-index-candidate-001' },
  };
  const rendered = renderCandidateConfig({ manifest, accountId: 'b'.repeat(32), resources });
  const configArtifact = await writeCandidateConfig({ text: rendered.text, directory: root });
  const outputDirectory = join(root, '.meridian-phase5b-dry-run-output');
  try {
    const output = await run(join(process.cwd(), 'node_modules/.bin/wrangler'), ['deploy', '--dry-run', '--config', configArtifact.path, '--outdir', outputDirectory], root);
    return { output, sourceDigest, configDigest: rendered.digest };
  } finally {
    await configArtifact.cleanup();
    await rm(outputDirectory, { recursive: true, force: true }).catch(() => {});
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const sourceRoot = option(process.argv.slice(2), '--source-root');
    if (!sourceRoot) throw new Error('--source-root is required');
    const result = await runCandidateDryRun(sourceRoot);
    process.stdout.write(result.output);
  } catch {
    process.stderr.write('candidate_dry_run_failed\n');
    process.exitCode = 1;
  }
}
