import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeArtifactDigest } from '../provisioning/artifact.js';

describe('artifact source digest', () => {
  it('hashes the source tree deterministically while excluding generated and secret files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-artifact-'));
    await writeFile(join(root, 'index.js'), 'export default 1;\n');
    await writeFile(join(root, '.env'), 'MERIDIAN_CORE_TOKEN=do-not-hash\n');
    await writeFile(join(root, 'order.txt'), 'first\n');
    const first = await computeArtifactDigest(root);

    await writeFile(join(root, 'order.txt'), 'changed\n');
    const second = await computeArtifactDigest(root);
    expect(first).not.toBe(second);

    await writeFile(join(root, '.env'), 'MERIDIAN_CORE_TOKEN=changed-secret\n');
    expect(await computeArtifactDigest(root)).toBe(second);
    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/);
    await rm(root, { recursive: true, force: true });
  });

  it('uses locale-independent ordering and rejects forbidden Core-scope markers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-artifact-scope-'));
    await writeFile(join(root, 'a'), 'a\n');
    await writeFile(join(root, 'ä'), 'umlaut\n');
    await writeFile(join(root, 'b'), 'b\n');

    const originalLocaleCompare = String.prototype.localeCompare;
    String.prototype.localeCompare = () => { throw new Error('localeCompare must not be used for artifact ordering'); };
    try {
      await expect(computeArtifactDigest(root)).resolves.toMatch(/^sha256:[0-9a-f]{64}$/);
    } finally {
      String.prototype.localeCompare = originalLocaleCompare;
    }

    await writeFile(join(root, 'core.js'), 'export const workflow = false;\n');
    await expect(computeArtifactDigest(root)).rejects.toThrow(/forbidden workflow marker/i);
    await rm(root, { recursive: true, force: true });
  });

  it('requires manifest-referenced files and migration directories to be digest-covered', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meridian-artifact-references-'));
    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(join(root, 'migrations'), { recursive: true });
    await writeFile(join(root, 'src', 'index.js'), 'export default 1;\n');
    await writeFile(join(root, 'schema.sql'), 'create table example(id integer);\n');
    await writeFile(join(root, 'migrations', '0001_init.sql'), 'create index example_id on example(id);\n');

    await expect(computeArtifactDigest(root, {
      requiredPaths: ['src/index.js', 'schema.sql'],
      requiredDirectories: ['migrations'],
    })).resolves.toMatch(/^sha256:[0-9a-f]{64}$/);
    await expect(computeArtifactDigest(root, { requiredPaths: ['missing.js'] })).rejects.toThrow(/not digest-covered/i);
    await expect(computeArtifactDigest(root, { requiredPaths: ['.env'] })).rejects.toThrow(/not digest-covered/i);
    await rm(root, { recursive: true, force: true });
  });
});
