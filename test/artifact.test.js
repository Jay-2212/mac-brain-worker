import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
});
