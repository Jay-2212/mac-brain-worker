import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { materializeCoreArtifact } from '../scripts/core-artifact.mjs';

const roots = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Core artifact materializer', () => {
  it('copies only the actual A Core entrypoint, schema, and migrations into a digestable artifact', async () => {
    const output = await mkdtemp(join(tmpdir(), 'meridian-core-artifact-'));
    roots.push(output);
    const artifact = await materializeCoreArtifact({ sourceRoot: process.cwd(), destination: join(output, 'artifact') });
    expect(artifact.sourceDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await readFile(join(artifact.output, 'src/core/worker.js'), 'utf8')).toContain('const worker');
    expect(await readFile(join(artifact.output, 'schema.sql'), 'utf8')).toContain('document_versions');
    expect(await readFile(join(artifact.output, 'migrations/0001_core_foundation.sql'), 'utf8')).toContain('sources');
    expect(await readFile(join(artifact.output, 'src/core/worker.js'), 'utf8')).not.toMatch(/Telegram|Workflow/i);
  });
});
