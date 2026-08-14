import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, sha256Text, validateReleaseManifest } from './contract.js';

function transactionSuffix(transactionId) {
  const suffix = String(transactionId)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/g, '');
  if (!suffix) throw new Error('transactionId must contain a name-safe character');
  return suffix;
}

function nameFor(prefix, suffix) {
  const availablePrefixLength = 63 - suffix.length - 1;
  if (availablePrefixLength < 1) throw new Error('transactionId is too long for a Cloudflare resource name');
  const trimmedPrefix = prefix.slice(0, availablePrefixLength).replace(/-+$/g, '');
  if (!trimmedPrefix) throw new Error('resource name prefix is too long');
  return `${trimmedPrefix}-${suffix}`;
}

export function materializeResourceNames(manifest, transactionId) {
  const normalized = validateReleaseManifest(manifest);
  const suffix = transactionSuffix(transactionId);
  const resources = {
    worker: { name: nameFor(normalized.worker.namePrefix, suffix), providerId: nameFor(normalized.worker.namePrefix, suffix) },
    d1: { name: nameFor(normalized.resources.d1.namePrefix, suffix) },
    vectorize: { name: nameFor(normalized.resources.vectorize.namePrefix, suffix), providerId: nameFor(normalized.resources.vectorize.namePrefix, suffix) },
  };
  const names = Object.values(resources).map(({ name }) => name);
  if (new Set(names).size !== names.length) throw new Error('worker, D1, and Vectorize names must be unique');
  return resources;
}

function requireProviderResource(resources, key) {
  const resource = resources?.[key];
  if (!resource || typeof resource.name !== 'string' || typeof resource.providerId !== 'string') {
    throw new Error(`resources.${key} must include a name and providerId`);
  }
  return resource;
}

export function renderCandidateConfig({ manifest, accountId, resources }) {
  const normalized = validateReleaseManifest(manifest);
  if (typeof accountId !== 'string' || !/^[0-9a-f]{32}$/i.test(accountId)) throw new Error('accountId must be a 32-character provider account ID');
  const worker = requireProviderResource(resources, 'worker');
  const d1 = requireProviderResource(resources, 'd1');
  const vectorize = requireProviderResource(resources, 'vectorize');

  const config = {
    name: worker.name,
    // writeCandidateConfig places the ephemeral config in a child directory of
    // the source checkout, so Wrangler resolves these paths through its parent.
    main: `../${normalized.worker.entrypoint}`,
    compatibility_date: normalized.worker.compatibilityDate,
    account_id: accountId,
    d1_databases: [{
      binding: normalized.worker.bindings.d1,
      database_name: d1.name,
      database_id: d1.providerId,
      migrations_dir: `../${normalized.migrations.directory}`,
    }],
    vectorize: [{
      binding: normalized.worker.bindings.vectorize,
      index_name: vectorize.name,
    }],
    ai: { binding: normalized.worker.bindings.ai },
    secrets: { required: [normalized.worker.credentialSecretName] },
  };

  const text = `${JSON.stringify(config, null, 2)}\n`;
  return { text, digest: sha256Text(canonicalJson(config)), config };
}

export function renderBootstrapConfig({ manifest, accountId, workerName }) {
  const normalized = validateReleaseManifest(manifest);
  if (typeof accountId !== 'string' || !/^[0-9a-f]{32}$/i.test(accountId)) throw new Error('accountId must be a 32-character provider account ID');
  if (typeof workerName !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/.test(workerName)) throw new Error('workerName must be a legal Cloudflare Worker name');

  const config = {
    name: workerName,
    main: `../${normalized.worker.entrypoint}`,
    compatibility_date: normalized.worker.compatibilityDate,
    account_id: accountId,
  };
  return { text: `${JSON.stringify(config, null, 2)}\n`, config };
}

export async function writeCandidateConfig({ text, directory = process.cwd() } = {}) {
  if (typeof text !== 'string' || text.length === 0) throw new Error('candidate config text is required');
  const temporaryDirectory = await mkdtemp(join(directory, '.meridian-phase5b-'));
  const path = join(temporaryDirectory, 'wrangler.jsonc');
  try {
    await writeFile(path, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await chmod(path, 0o600);
    let cleaned = false;
    return {
      path,
      async cleanup() {
        if (cleaned) return;
        cleaned = true;
        await rm(temporaryDirectory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(temporaryDirectory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
