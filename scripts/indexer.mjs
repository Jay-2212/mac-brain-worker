import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isAbsolute, resolve } from 'node:path';
import { createCoreClient } from '../src/indexer/client.js';
import { DEFAULT_MAX_FILE_BYTES, discoverFiles, readIndexableFile } from '../src/indexer/files.js';
import {
  CONTROL_EXIT_CODES,
  CONTROL_PROTOCOL_VERSION,
  CONTROL_PURGE_CONFIRMATION,
  createBeginRequest,
  createControlRequest,
  validateRelativePath,
  validateSourceId,
} from '../src/indexer/protocol.js';
import { createFileStateStore, createMemoryStateStore, runOnce } from '../src/indexer/runner.js';

const HELP = `Meridian control executable v${CONTROL_PROTOCOL_VERSION}

Reads one JSON request from stdin and emits bounded JSON lines. Supported actions:
preview, index, rebuild, probe, delete-source, delete-all.
Legacy index requests without control_version/action remain accepted.
`;

const MAX_PREVIEW_ENTRIES = 1_000;
const MAX_PREVIEW_BYTES = 50 * 1024 * 1024;
const PROBE_TEXT = 'Meridian semantic control probe.';
const PROBE_QUERY = 'Meridian semantic control probe';
const PROBE_RELATIVE_PATH = 'meridian-probe.txt';
const PROBE_CLEANUP_SCOPE = 'probe-cleanup-v1';
const PROBE_CLEANUP_PATH = 'meridian-probe-cleanup';
const DEFAULT_PROBE_TIMEOUT_MS = 30_000;
const DEFAULT_PROBE_CLEANUP_TIMEOUT_MS = 10_000;
const MAX_PROBE_TIMEOUT_MS = 120_000;
const SAFE_SKIP_CODES = new Set([
  'unsupported', 'encrypted', 'oversized', 'permission_denied',
  'symlink_unsupported', 'invalid_utf8', 'unavailable', 'read_failed',
  'discovery_failed',
]);

export class ControlError extends Error {
  constructor(code, message = code, exitCode = CONTROL_EXIT_CODES.failed) {
    super(message);
    this.name = 'ControlError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

function errorCode(error, fallback = 'control_failed') {
  return typeof error?.code === 'string' && /^[a-z0-9_]+$/.test(error.code) ? error.code : fallback;
}

function invalidControlError(code) {
  return new ControlError(code, code, CONTROL_EXIT_CODES.invalid);
}

function normalizeSources(value, { rebuild = false, rebuildToken } = {}) {
  if (!Array.isArray(value) || value.length === 0) throw invalidControlError('sources_required');
  return value.map((source) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) throw invalidControlError('source_invalid');
    const sourceId = source.sourceId ?? source.source_id;
    try {
      validateSourceId(sourceId);
    } catch {
      throw invalidControlError('source_id_invalid');
    }
    const rootPath = source.rootPath ?? source.root_path;
    if (typeof rootPath !== 'string' || !isAbsolute(rootPath)) throw invalidControlError('root_path_required');
    if (!Array.isArray(source.paths) || source.paths.length === 0) throw invalidControlError('explicit_selection_required');
    const paths = source.paths.map((path) => {
      try {
        return validateRelativePath(path);
      } catch {
        throw invalidControlError('selection_invalid');
      }
    });
    const normalized = { sourceId, rootPath, paths: [...new Set(paths)] };
    if (rebuild) {
      normalized.rebuild = true;
      normalized.rebuildToken = rebuildToken;
    }
    return normalized;
  });
}

function stateStoreFor(request, dependencies) {
  if (dependencies.stateStore) return dependencies.stateStore;
  if (request.statePath !== undefined) {
    if (!isAbsolute(request.statePath)) throw invalidControlError('state_path_required');
    return createFileStateStore(request.statePath);
  }
  return createMemoryStateStore();
}

function clientFor(request, dependencies) {
  if (dependencies.client) return dependencies.client;
  const factory = dependencies.createClient ?? createCoreClient;
  return factory({
    baseUrl: request.baseUrl,
    token: dependencies.token ?? process.env.MERIDIAN_CORE_TOKEN,
    fetchImpl: dependencies.fetchImpl,
    allowInsecureLocalhost: request.allowInsecureLocalhost === true,
  });
}

function countShape() {
  return { discovered: 0, supported: 0, skipped: 0, bytes: 0, truncated: false };
}

function boundedSkipCode(value) {
  return SAFE_SKIP_CODES.has(value) ? value : 'read_failed';
}

async function preview(request, dependencies) {
  const sources = normalizeSources(request.sources);
  const discover = dependencies.discoverFiles ?? discoverFiles;
  const read = dependencies.readIndexableFile ?? readIndexableFile;
  const counts = countShape();
  const skipped = {};
  let complete = true;
  let uncertain = false;
  let processed = 0;

  for (const source of sources) {
    if (processed >= MAX_PREVIEW_ENTRIES) {
      counts.truncated = true;
      break;
    }
    let discovered;
    try {
      discovered = await discover({
        rootPath: source.rootPath,
        paths: source.paths,
        fsImpl: dependencies.fileSystem,
        maxEntries: MAX_PREVIEW_ENTRIES - processed,
      });
    } catch {
      complete = false;
      uncertain = true;
      skipped.unavailable = (skipped.unavailable ?? 0) + 1;
      continue;
    }
    if (discovered?.scan?.complete !== true || discovered?.scan?.uncertain === true) {
      complete = false;
      uncertain = true;
    }
    const entries = discovered?.files ?? discovered;
    if (discovered?.scan?.truncated === true) {
      counts.truncated = true;
      complete = false;
      uncertain = true;
    }
    for (const entry of entries) {
      if (processed >= MAX_PREVIEW_ENTRIES) {
        counts.truncated = true;
        break;
      }
      processed += 1;
      counts.discovered += 1;
      if (entry?.kind === 'skip') {
        counts.skipped += 1;
        const code = boundedSkipCode(entry.skip?.code);
        skipped[code] = (skipped[code] ?? 0) + 1;
        if (['permission_denied', 'unavailable', 'read_failed', 'discovery_failed', 'symlink_unsupported'].includes(code)) {
          complete = false;
          uncertain = true;
        }
        continue;
      }
      let file;
      try {
        const remainingBytes = MAX_PREVIEW_BYTES - counts.bytes;
        if (remainingBytes <= 0) {
          counts.truncated = true;
          break;
        }
        file = await read(entry, {
          maxBytes: Math.min(request.maxBytes ?? DEFAULT_MAX_FILE_BYTES, remainingBytes),
          fsImpl: dependencies.fileSystem,
          rootPath: source.rootPath,
        });
      } catch {
        file = { kind: 'skip', skip: { code: 'read_failed' } };
      }
      if (file?.kind === 'skip') {
        counts.skipped += 1;
        const code = boundedSkipCode(file.skip?.code);
        skipped[code] = (skipped[code] ?? 0) + 1;
        if (['permission_denied', 'unavailable', 'read_failed', 'discovery_failed', 'symlink_unsupported'].includes(code)) {
          complete = false;
          uncertain = true;
        }
        continue;
      }
      counts.supported += 1;
      const bytes = typeof file?.content === 'string' ? Buffer.byteLength(file.content, 'utf8') : 0;
      counts.bytes = Math.min(MAX_PREVIEW_BYTES, counts.bytes + bytes);
      if (counts.bytes === MAX_PREVIEW_BYTES && bytes > 0) counts.truncated = true;
    }
  }

  return {
    control_version: CONTROL_PROTOCOL_VERSION,
    action: 'preview',
    status: uncertain ? 'uncertain' : 'ready',
    counts,
    skipped,
    scan: { complete, uncertain, truncated: counts.truncated },
    exit_code: uncertain ? CONTROL_EXIT_CODES.recoverable : CONTROL_EXIT_CODES.ok,
  };
}

function safeCounts(counts = {}) {
  const keys = ['discovered', 'unchanged', 'committed', 'skipped', 'failed', 'cancelled', 'reconciliation_required', 'deleted', 'delete_failed', 'reconciliation_skipped'];
  return Object.fromEntries(keys.filter((key) => Number.isSafeInteger(counts[key])).map((key) => [key, counts[key]]));
}

function runExitCode(status) {
  return status === 'completed' ? CONTROL_EXIT_CODES.ok : CONTROL_EXIT_CODES.recoverable;
}

async function runIndex(request, dependencies) {
  const rebuild = request.action === 'rebuild';
  const rebuildToken = rebuild
    ? (request.rebuildToken ?? (dependencies.createRebuildToken?.() ?? randomBytes(16).toString('hex')))
    : undefined;
  const sources = normalizeSources(request.sources, { rebuild, rebuildToken });
  const result = await (dependencies.runner ?? runOnce)({
    sources,
    client: clientFor(request, dependencies),
    stateStore: stateStoreFor(request, dependencies),
    emit: dependencies.emit ?? (() => {}),
    signal: dependencies.signal,
    fileSystem: dependencies.fileSystem,
    maxBytes: request.maxBytes,
    chunkSize: request.chunkSize,
    batchSize: request.batchSize,
  });
  return {
    control_version: CONTROL_PROTOCOL_VERSION,
    action: request.action,
    status: result.status,
    counts: safeCounts(result.counts),
    ...(request.legacy ? { legacy_input: true } : {}),
    exit_code: runExitCode(result.status),
  };
}

async function bodyOf(value) {
  if (value && typeof value.json === 'function') {
    try {
      return await value.json();
    } catch {
      throw new ControlError('remote_failed');
    }
  }
  return value;
}

function acknowledged(value) {
  return value === true
    || value?.ok === true
    || value?.purged === true
    || value?.state === 'deleted'
    || (Number.isInteger(Number(value?.status)) && Number(value.status) >= 200 && Number(value.status) < 300);
}

function probeFailureCode(error) {
  const code = errorCode(error, 'probe_failed');
  return ['remote_failed', 'remote_unavailable', 'core_token_missing', 'remote_url_invalid', 'version_mismatch', 'not_ready', 'search_mismatch', 'probe_timeout', 'cancelled'].includes(code)
    ? code
    : 'probe_failed';
}

function probeSourceId(dependencies) {
  const raw = dependencies.probeId ?? randomBytes(12).toString('hex');
  const suffix = String(raw).replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 48) || randomBytes(8).toString('hex');
  return validateSourceId(`probe-${suffix}`);
}

function probeCleanupRecord(sourceId, generation) {
  return {
    relative_path: PROBE_CLEANUP_PATH,
    content_hash: `sha256:${createHash('sha256').update(PROBE_TEXT, 'utf8').digest('hex')}`,
    generation,
    status: 'active',
    scope_id: PROBE_CLEANUP_SCOPE,
    scope_identity: PROBE_CLEANUP_SCOPE,
    root_identity: PROBE_CLEANUP_SCOPE,
    sourceId,
  };
}

async function persistProbeCleanup(stateStore, sourceId, generation) {
  try {
    const state = await stateStore.read();
    const next = structuredClone(state);
    next.sources[sourceId] = probeCleanupRecord(sourceId, generation);
    delete next.sources[sourceId].sourceId;
    await stateStore.write(next);
    return true;
  } catch {
    return false;
  }
}

async function removeProbeCleanup(stateStore, sourceId) {
  try {
    const state = await stateStore.read();
    const next = structuredClone(state);
    delete next.sources[sourceId];
    await stateStore.write(next);
    return true;
  } catch {
    return false;
  }
}

function boundedProbeTimeout(value, fallback) {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_PROBE_TIMEOUT_MS ? value : fallback;
}

async function withProbeTimeout(operation, timeoutMs, parentSignal) {
  if (parentSignal?.aborted) throw new ControlError('cancelled');
  const controller = new AbortController();
  let parentAbort;
  let timer;
  let rejectTimeout;
  let rejectParent;
  const timeout = new Promise((_, reject) => { rejectTimeout = reject; });
  const parent = new Promise((_, reject) => { rejectParent = reject; });
  if (parentSignal) {
    parentAbort = () => {
      controller.abort();
      rejectParent(new ControlError('cancelled'));
    };
    parentSignal.addEventListener('abort', parentAbort, { once: true });
  }
  timer = setTimeout(() => {
    controller.abort();
    rejectTimeout(new ControlError('probe_timeout'));
  }, timeoutMs);
  try {
    return await Promise.race([
      Promise.resolve().then(() => operation(controller.signal)),
      timeout,
      ...(parentSignal ? [parent] : []),
    ]);
  } finally {
    clearTimeout(timer);
    if (parentSignal && parentAbort) parentSignal.removeEventListener('abort', parentAbort);
  }
}

async function retryPendingProbeCleanup(client, stateStore, signal, cleanupTimeoutMs) {
  let state;
  try {
    state = await stateStore.read();
  } catch {
    return { ok: false, code: 'state_unavailable' };
  }
  const pending = Object.entries(state?.sources ?? {}).filter(([, record]) => (
    record?.status === 'active'
    && record.scope_id === PROBE_CLEANUP_SCOPE
    && record.scope_identity === PROBE_CLEANUP_SCOPE
    && record.relative_path === PROBE_CLEANUP_PATH
  ));
  for (const [sourceId] of pending) {
    if (signal?.aborted) return { ok: false, code: 'cancelled', sourceId };
    try {
      const response = await withProbeTimeout((cleanupSignal) => client.deleteSource({ sourceId, signal: cleanupSignal }), cleanupTimeoutMs, signal);
      if (!acknowledged(response)) return { ok: false, code: 'cleanup_required', sourceId };
    } catch {
      return { ok: false, code: 'cleanup_required', sourceId };
    }
    const next = structuredClone(state);
    delete next.sources[sourceId];
    try {
      await stateStore.write(next);
    } catch {
      return { ok: false, code: 'state_persist_failed', sourceId };
    }
    state = next;
  }
  return { ok: true };
}

async function probe(request, dependencies) {
  const client = clientFor(request, dependencies);
  const stateStore = stateStoreFor(request, dependencies);
  const cleanupTimeoutMs = boundedProbeTimeout(dependencies.probeCleanupTimeoutMs, DEFAULT_PROBE_CLEANUP_TIMEOUT_MS);
  const pending = await retryPendingProbeCleanup(client, stateStore, dependencies.signal, cleanupTimeoutMs);
  if (!pending.ok) {
    return {
      control_version: CONTROL_PROTOCOL_VERSION,
      action: 'probe',
      status: 'cleanup_required',
      code: 'cleanup_required',
      ...(pending.sourceId ? { cleanup_source_id: pending.sourceId } : {}),
      readiness: { version: 'not_run', diagnostics: 'not_run', ingest: 'not_run', search: 'not_run', cleanup: 'required' },
      exit_code: CONTROL_EXIT_CODES.recoverable,
    };
  }
  const sourceId = probeSourceId(dependencies);
  const generation = `g-${createHash('sha256').update(`probe\u0000${sourceId}`, 'utf8').digest('hex')}`;
  const contentHash = `sha256:${createHash('sha256').update(PROBE_TEXT, 'utf8').digest('hex')}`;
  const readiness = { version: 'not_run', diagnostics: 'not_run', ingest: 'not_run', search: 'not_run', cleanup: 'not_run' };
  if (!await persistProbeCleanup(stateStore, sourceId, generation)) {
    return {
      control_version: CONTROL_PROTOCOL_VERSION,
      action: 'probe',
      status: 'failed',
      code: 'state_persist_failed',
      readiness,
      exit_code: CONTROL_EXIT_CODES.recoverable,
    };
  }
  const primaryTimeoutMs = boundedProbeTimeout(dependencies.probeTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
  const primaryDeadline = Date.now() + primaryTimeoutMs;
  const runPrimary = (operation) => {
    const remaining = primaryDeadline - Date.now();
    if (remaining < 1) return Promise.reject(new ControlError('probe_timeout'));
    return withProbeTimeout(operation, remaining, dependencies.signal);
  };
  const runCleanup = (operation) => withProbeTimeout(operation, cleanupTimeoutMs, dependencies.signal);
  let primaryCode;
  let cleanupCode;
  try {
    const version = await bodyOf(await runPrimary((signal) => client.version(signal)));
    if (!version || typeof version !== 'object' || version.api_version !== '1.0.0') throw new ControlError('version_mismatch');
    readiness.version = 'ok';
    const diagnostics = await bodyOf(await runPrimary((signal) => client.diagnostics(signal)));
    const components = diagnostics?.components;
    const diagnosticsOk = diagnostics?.ok === true
      || (components && ['d1', 'migrations', 'vectorize', 'ai'].every((key) => components[key]?.ok === true));
    if (!diagnosticsOk) throw new ControlError('not_ready');
    readiness.diagnostics = 'ok';
    await runPrimary((signal) => client.begin({
      ...createBeginRequest({ sourceId, generation, relativePath: PROBE_RELATIVE_PATH, displayName: PROBE_RELATIVE_PATH, modifiedAt: '0', contentHash, expectedChunks: 1 }),
      signal,
    }));
    await runPrimary((signal) => client.ingest({ sourceId, generation, chunks: [{ ordinal: 0, text: PROBE_TEXT }], signal }));
    await runPrimary((signal) => client.commit({ sourceId, generation, signal }));
    readiness.ingest = 'ok';
    const search = await bodyOf(await runPrimary((signal) => client.search({ query: PROBE_QUERY, topK: 5, signal })));
    const results = Array.isArray(search?.results) ? search.results : [];
    if (!results.some((result) => result?.sourceId === sourceId || result?.source_id === sourceId)) throw new ControlError('search_mismatch');
    readiness.search = 'ok';
  } catch (error) {
    primaryCode = probeFailureCode(error);
  }
  try {
    if (typeof client.deleteSource !== 'function') throw new ControlError('remote_failed');
    const cleanup = await runCleanup((signal) => client.deleteSource({ sourceId, signal }));
    if (!acknowledged(cleanup)) throw new ControlError('remote_failed');
    readiness.cleanup = 'ok';
  } catch {
    cleanupCode = 'cleanup_required';
    readiness.cleanup = 'required';
  }
  if (cleanupCode) {
    return { control_version: CONTROL_PROTOCOL_VERSION, action: 'probe', status: 'cleanup_required', code: 'cleanup_required', cleanup_source_id: sourceId, ...(primaryCode ? { primary_code: primaryCode } : {}), readiness, exit_code: CONTROL_EXIT_CODES.recoverable };
  }
  if (!await removeProbeCleanup(stateStore, sourceId)) {
    readiness.cleanup = 'required';
    return { control_version: CONTROL_PROTOCOL_VERSION, action: 'probe', status: 'cleanup_required', code: 'cleanup_required', cleanup_source_id: sourceId, ...(primaryCode ? { primary_code: primaryCode } : {}), readiness, exit_code: CONTROL_EXIT_CODES.recoverable };
  }
  if (primaryCode) return { control_version: CONTROL_PROTOCOL_VERSION, action: 'probe', status: 'failed', code: primaryCode, readiness, exit_code: CONTROL_EXIT_CODES.failed };
  return { control_version: CONTROL_PROTOCOL_VERSION, action: 'probe', status: 'passed', readiness, exit_code: CONTROL_EXIT_CODES.ok };
}

function requestedScope(request) {
  const scopeId = request.scopeId ?? request.sourceId;
  try {
    return validateSourceId(scopeId);
  } catch {
    throw invalidControlError('scope_id_invalid');
  }
}

async function deleteSource(request, dependencies) {
  const client = clientFor(request, dependencies);
  const stateStore = stateStoreFor(request, dependencies);
  const scopeId = requestedScope(request);
  let state;
  try {
    state = await stateStore.read();
  } catch {
    throw new ControlError('state_unavailable');
  }
  const candidates = Object.entries(state?.sources ?? {}).filter(([, record]) => (
    record?.status === 'active'
    && record.scope_id === scopeId
    && !(record.scope_id === PROBE_CLEANUP_SCOPE && record.scope_identity === PROBE_CLEANUP_SCOPE && record.relative_path === PROBE_CLEANUP_PATH)
  ));
  const nextState = structuredClone(state);
  let deleted = 0;
  let failed = 0;
  for (const [sourceId] of candidates) {
    try {
      const response = await client.deleteSource({ sourceId });
      if (!acknowledged(response)) throw new ControlError('remote_failed');
      delete nextState.sources[sourceId];
      await stateStore.write(nextState);
      deleted += 1;
    } catch {
      failed += 1;
    }
  }
  return { control_version: CONTROL_PROTOCOL_VERSION, action: 'delete-source', status: failed > 0 ? 'cleanup_required' : 'completed', counts: { matched: candidates.length, deleted, failed }, ...(failed > 0 ? { code: 'cleanup_required' } : {}), exit_code: failed > 0 ? CONTROL_EXIT_CODES.recoverable : CONTROL_EXIT_CODES.ok };
}

async function deleteAll(request, dependencies) {
  const client = clientFor(request, dependencies);
  const stateStore = stateStoreFor(request, dependencies);
  let response;
  try {
    response = await client.purge({ confirmation: CONTROL_PURGE_CONFIRMATION });
  } catch (error) {
    return { control_version: CONTROL_PROTOCOL_VERSION, action: 'delete-all', status: 'failed', code: errorCode(error, 'remote_failed'), exit_code: CONTROL_EXIT_CODES.failed };
  }
  if (!acknowledged(response)) return { control_version: CONTROL_PROTOCOL_VERSION, action: 'delete-all', status: 'failed', code: 'remote_failed', exit_code: CONTROL_EXIT_CODES.failed };
  try {
    await stateStore.write({ version: 2, sources: {} });
  } catch {
    return { control_version: CONTROL_PROTOCOL_VERSION, action: 'delete-all', status: 'cleanup_required', code: 'state_persist_failed', exit_code: CONTROL_EXIT_CODES.recoverable };
  }
  return { control_version: CONTROL_PROTOCOL_VERSION, action: 'delete-all', status: 'completed', purged: true, exit_code: CONTROL_EXIT_CODES.ok };
}

export async function dispatchControl(input, dependencies = {}) {
  const request = createControlRequest(input);
  if (request.action === 'preview') return preview(request, dependencies);
  if (request.action === 'index' || request.action === 'rebuild') return runIndex(request, dependencies);
  if (request.action === 'probe') return probe(request, dependencies);
  if (request.action === 'delete-source') return deleteSource(request, dependencies);
  if (request.action === 'delete-all') return deleteAll(request, dependencies);
  throw new ControlError('action_invalid', 'action is invalid', CONTROL_EXIT_CODES.invalid);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function writeLine(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function main() {
  if (process.argv.includes('--help')) {
    process.stdout.write(HELP);
    return CONTROL_EXIT_CODES.ok;
  }
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    writeLine({ type: 'error', code: 'invalid_json', exit_code: CONTROL_EXIT_CODES.invalid });
    return CONTROL_EXIT_CODES.invalid;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    const result = await dispatchControl(input, { signal: controller.signal, emit: writeLine });
    writeLine(result);
    return result.exit_code;
  } catch (error) {
    writeLine({ type: 'error', code: errorCode(error), exit_code: Number.isInteger(error?.exitCode) ? error.exitCode : CONTROL_EXIT_CODES.failed });
    return Number.isInteger(error?.exitCode) ? error.exitCode : CONTROL_EXIT_CODES.failed;
  } finally {
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', abort);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exitCode = await main();
