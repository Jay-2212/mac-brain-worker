import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/;

export async function withGeneratedBearerSecret(consumer, {
  name,
  bytes = 32,
  randomBytes = nodeRandomBytes,
} = {}) {
  if (typeof consumer !== 'function') throw new Error('secret consumer is required');
  if (typeof name !== 'string' || !SECRET_NAME_PATTERN.test(name)) throw new Error('secret name is invalid');
  if (!Number.isInteger(bytes) || bytes < 32) throw new Error('bearer secret must contain at least 256 bits');

  const raw = randomBytes(bytes);
  if (!Buffer.isBuffer(raw) || raw.length !== bytes) throw new Error('randomBytes must return the requested byte length');
  const secret = raw.toString('base64url');
  let transferred = false;
  const transfer = {
    name,
    take() {
      if (transferred) throw new Error('secret may be transferred only once');
      transferred = true;
      return secret;
    },
  };

  try {
    const result = await consumer(transfer);
    if (!transferred) throw new Error('secret was not transferred to the trusted sink');
    if (JSON.stringify(result ?? null).includes(secret)) throw new Error('secret returned by trusted sink');
    return result;
  } finally {
    raw.fill(0);
  }
}

export async function writeEphemeralSecretsFile({ name, value, directory = tmpdir() } = {}) {
  if (typeof name !== 'string' || !SECRET_NAME_PATTERN.test(name)) throw new Error('secret name is invalid');
  if (typeof value !== 'string' || value.length === 0) throw new Error('secret value is required in memory');
  if (typeof directory !== 'string' || directory.length === 0) throw new Error('secret directory is required');

  const root = await mkdtemp(join(directory, 'meridian-phase5b-secret-'));
  try {
    await chmod(root, 0o700);
    const secretFilePath = join(root, 'secrets.json');
    await writeFile(secretFilePath, `${JSON.stringify({ [name]: value })}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    await chmod(secretFilePath, 0o600);
    let cleaned = false;
    return {
      secretFilePath,
      async cleanup() {
        if (cleaned) return;
        cleaned = true;
        await rm(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
