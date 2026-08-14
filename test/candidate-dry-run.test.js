import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { materializeCoreArtifact } from '../scripts/core-artifact.mjs';
import { runCandidateDryRun } from '../scripts/candidate-dry-run.mjs';

const roots = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Core candidate dry-run', () => {
  it('bundles the generated candidate config against the actual minimized Core artifact', async () => {
    const output = await mkdtemp(join(tmpdir(), 'meridian-candidate-dry-run-'));
    roots.push(output);
    const artifact = await materializeCoreArtifact({ sourceRoot: process.cwd(), destination: join(output, 'artifact') });
    const result = await runCandidateDryRun(artifact.output);
    expect(result.sourceDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.configDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.output).toContain('env.DB');
    expect(result.output).toContain('env.VECTOR_INDEX');
    expect(result.output).toContain('env.AI');
    expect(result.output).not.toMatch(/Workflow|Telegram|BRAIN_WORKFLOW|Bearer|token/i);
  });
});
