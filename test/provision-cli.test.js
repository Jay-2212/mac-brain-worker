import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const script = new URL('../scripts/provision.mjs', import.meta.url).pathname;

describe('Phase 5B provisioning CLI', () => {
  it('prints a safe help contract without authenticating or mutating', async () => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, '--help'], { cwd: process.cwd() });

    expect(stderr).toBe('');
    expect(stdout).toMatch(/--inspect/);
    expect(stdout).toMatch(/--allow-live-mutation/);
    expect(stdout).toMatch(/--account-id/);
    expect(stdout).toMatch(/rollback/i);
    expect(stdout).not.toMatch(/token-value|Bearer /i);
  });

  it('rejects provisioning and rollback without explicit mutation authority', async () => {
    await expect(execFileAsync(process.execPath, [script, '--provision', '--manifest', 'missing.json'], { cwd: process.cwd() })).rejects.toMatchObject({
      stderr: expect.stringMatching(/allow-live-mutation/i),
    });
    await expect(execFileAsync(process.execPath, [script, '--rollback', 'missing.json'], { cwd: process.cwd() })).rejects.toMatchObject({
      stderr: expect.stringMatching(/allow-live-mutation/i),
    });
  });
});
