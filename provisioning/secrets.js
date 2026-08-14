import { randomBytes as nodeRandomBytes } from 'node:crypto';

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

