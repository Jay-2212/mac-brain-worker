#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createWranglerProvider, createProcessRunner } from '../provisioning/wrangler-provider.js';
import { computeArtifactDigest } from '../provisioning/artifact.js';
import { writeCandidateConfig } from '../provisioning/config.js';
import { CORE_RELEASE_REQUIRED_PATHS, createCoreReleaseManifest } from '../provisioning/core-release-manifest.js';
import { loadLedger, persistLedger } from '../provisioning/ledger.js';
import { provision, rollback } from '../provisioning/provisioner.js';
import { writeEphemeralSecretsFile } from '../provisioning/secrets.js';
import { validateTransactionId } from '../provisioning/contract.js';

const HELP = `Meridian Phase 5B provisioning tool

Usage:
  node scripts/provision.mjs --inspect [--manifest <path>] [--profile <name>] --auth-directory <path>
  node scripts/provision.mjs --artifact-digest --source-root <path>
  node scripts/provision.mjs --core-manifest --source-root <path>
  node scripts/provision.mjs --provision --manifest <path> --source-root <path> --transaction <id> --allow-live-mutation
  node scripts/provision.mjs --rollback <ledger-path> --allow-live-mutation [--profile <name>] --auth-directory <path>

Options:
  --inspect                 Read-only account, capability, and resource inspection
  --artifact-digest         Print the deterministic digest for a source/artifact root
  --core-manifest           Print a generated Core-only B release manifest for the artifact root
  --provision               Resume or run a transaction from a release manifest
  --rollback <path>         Roll back only resources recorded as transaction-owned
  --manifest <path>         Relative or absolute local release manifest JSON path
  --source-root <path>      Exact source/artifact root whose digest must match the manifest
  --transaction <id>        Stable transaction ID used for unique resource names
  --state <path>            Nonsecret transaction ledger path
  --profile <name>          Wrangler OAuth profile (default: meridian)
  --auth-directory <path>   Directory bound to the Wrangler OAuth profile for whoami
  --account-id <id>         Expected 32-character provider account ID
  --allow-live-mutation    Required for provisioning and rollback
  --help                    Show this help

The tool never prints credential values. Inspect is read-only. Provisioning and
rollback require explicit mutation authority and use the named Wrangler OAuth
profile rather than a repository-stored API token.
`;

function parseArgs(argv) {
  const result = { profile: 'meridian', mode: null, allowLiveMutation: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') result.help = true;
    else if (argument === '--inspect') result.mode = 'inspect';
    else if (argument === '--artifact-digest') result.mode = 'artifact-digest';
    else if (argument === '--core-manifest') result.mode = 'core-manifest';
    else if (argument === '--provision') result.mode = 'provision';
    else if (argument === '--allow-live-mutation') result.allowLiveMutation = true;
    else if (argument === '--manifest' || argument === '--source-root' || argument === '--transaction' || argument === '--state' || argument === '--profile' || argument === '--auth-directory' || argument === '--account-id') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`${argument} requires a value`);
      index += 1;
      if (argument === '--manifest') result.manifestPath = value;
      if (argument === '--source-root') result.sourceRoot = value;
      if (argument === '--transaction') result.transactionId = value;
      if (argument === '--state') result.statePath = value;
      if (argument === '--profile') result.profile = value;
      if (argument === '--auth-directory') result.authDirectory = value;
      if (argument === '--account-id') result.accountId = value;
    } else if (argument === '--rollback') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error('--rollback requires a ledger path');
      index += 1;
      result.mode = 'rollback';
      result.statePath = value;
    } else {
      throw new Error(`unknown option: ${argument}`);
    }
  }
  return result;
}

function defaultStatePath(transactionId) {
  validateTransactionId(transactionId);
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'meridian', 'provisioning', `${transactionId}.json`);
}

async function readManifest(path) {
  if (!path) throw new Error('--manifest is required for provisioning');
  return JSON.parse(await readFile(path, 'utf8'));
}

function makeProvider(profile, authDirectory, expectedAccountId, commandDirectory = process.cwd()) {
  if (!authDirectory) throw new Error('--auth-directory is required so the selected OAuth profile is account-scoped');
  if (!expectedAccountId || !/^[0-9a-f]{32}$/i.test(expectedAccountId)) throw new Error('--account-id is required so the selected Cloudflare account is explicit');
  const localBinary = join(process.cwd(), 'node_modules', '.bin', 'wrangler');
  if (!existsSync(localBinary)) throw new Error('repository-pinned Wrangler is missing; run npm ci before provisioning');
  return createWranglerProvider({
    profile,
    authDirectory,
    expectedAccountId,
    runner: createProcessRunner({ binary: localBinary, cwd: commandDirectory }),
  });
}

function makeStore(statePath) {
  return {
    async load() {
      try {
        return await loadLedger(statePath);
      } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
      }
    },
    async save(ledger) {
      await persistLedger(statePath, ledger);
    },
  };
}

function summary(ledger) {
  return {
    transactionId: ledger.transactionId,
    state: ledger.state,
    candidateDigest: ledger.candidate?.artifact?.candidateDigest || null,
    deployment: ledger.deployment ? { workerName: ledger.deployment.workerName, versionId: ledger.deployment.versionId, state: ledger.deployment.state } : null,
    validation: ledger.validation,
    rollback: ledger.rollback,
    created: ledger.created,
    failure: ledger.failure,
  };
}

function safeCliErrorCode(error) {
  if (error?.name === 'ContractError' || error instanceof SyntaxError) return 'invalid_manifest';
  if (typeof error?.code === 'string' && /^[A-Za-z0-9_.-]+$/.test(error.code)) return error.code;
  return 'provisioning_failed';
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  if (!options.mode) throw new Error('choose --inspect, --artifact-digest, --core-manifest, --provision, or --rollback');
  if ((options.mode === 'provision' || options.mode === 'rollback') && !options.allowLiveMutation) {
    const error = new Error('mutation authority required');
    error.code = 'mutation_authority_required';
    throw error;
  }

  const sourceRoot = options.sourceRoot ? resolve(options.sourceRoot) : undefined;
  if (options.mode === 'artifact-digest') {
    if (!sourceRoot) throw new Error('--source-root is required for artifact digesting');
    process.stdout.write(`${await computeArtifactDigest(sourceRoot)}\n`);
    return;
  }
  if (options.mode === 'core-manifest') {
    if (!sourceRoot) throw new Error('--source-root is required for Core manifest generation');
    const sourceDigest = await computeArtifactDigest(sourceRoot, {
      requiredPaths: CORE_RELEASE_REQUIRED_PATHS,
      requiredDirectories: ['migrations'],
    });
    process.stdout.write(`${JSON.stringify(createCoreReleaseManifest({ sourceDigest }), null, 2)}\n`);
    return;
  }

  const provider = makeProvider(options.profile, options.authDirectory, options.accountId, sourceRoot || process.cwd());
  if (options.mode === 'inspect') {
    const manifest = options.manifestPath ? await readManifest(options.manifestPath) : null;
    const capabilities = await provider.inspectCapabilities({ model: manifest?.workersAI?.model });
    const inventory = await provider.inventory();
    process.stdout.write(`${JSON.stringify({ capabilities, inventory }, null, 2)}\n`);
    return;
  }

  if (options.mode === 'rollback') {
    const statePath = options.statePath;
    const ledger = await loadLedger(statePath);
    const store = makeStore(statePath);
    const result = await rollback({ ledger, provider, ledgerStore: store });
    process.stdout.write(`${JSON.stringify(summary(result), null, 2)}\n`);
    return;
  }

  const manifest = await readManifest(options.manifestPath);
  if (!options.transactionId) throw new Error('--transaction is required for provisioning so retries reuse the same ownership ledger');
  if (!sourceRoot) throw new Error('--source-root is required so the manifest digest is bound to the uploaded artifact');
  const statePath = options.statePath || defaultStatePath(options.transactionId);
  const store = makeStore(statePath);
  const configArtifacts = [];
  const writeEphemeralConfig = async (text) => {
    const artifact = await writeCandidateConfig({ text, directory: sourceRoot });
    configArtifacts.push(artifact);
    return artifact.path;
  };
  try {
    const result = await provision({
      manifest,
      sourceRoot,
      transactionId: options.transactionId,
      expectedAccountId: options.accountId,
      provider,
      ledgerStore: store,
      bootstrapConfigPath: async ({ text }) => writeEphemeralConfig(text),
      configPath: async ({ text }) => writeEphemeralConfig(text),
      secretSink: ({ name, value }) => writeEphemeralSecretsFile({ name, value }),
    });
    process.stdout.write(`${JSON.stringify(summary(result.ledger), null, 2)}\n`);
  } finally {
    await Promise.all(configArtifacts.map((artifact) => artifact.cleanup()));
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${safeCliErrorCode(error)}\n`);
  process.exitCode = 1;
}
