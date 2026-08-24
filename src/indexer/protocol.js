import {
  MAX_CHUNK_TEXT_LENGTH,
  MAX_GENERATION_LENGTH,
  MAX_RELATIVE_PATH_LENGTH,
  MAX_SOURCE_ID_LENGTH,
} from '../core/contract.js';

export const INDEXER_PROTOCOL_VERSION = '1.0.0';
export const CONTROL_PROTOCOL_VERSION = INDEXER_PROTOCOL_VERSION;
export const CONTROL_ACTIONS = Object.freeze([
  'preview',
  'index',
  'rebuild',
  'probe',
  'delete-source',
  'delete-all',
]);
export const CONTROL_PURGE_CONFIRMATION = 'PURGE_CORE_DATA';
export const CONTROL_EXIT_CODES = Object.freeze({
  ok: 0,
  failed: 1,
  recoverable: 2,
  invalid: 64,
});

export const CORE_ENDPOINTS = Object.freeze({
  version: '/version',
  diagnostics: '/diagnostics',
  reconcile: '/api/v1/sources/reconcile',
  ingest: '/api/v1/ingest',
  search: '/api/v1/search',
  deleteSource: '/api/v1/sources/delete',
  purge: '/api/v1/purge',
  cleanup: '/api/v1/cleanup',
});

const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const SAFE_METADATA = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const ACTIONS = new Set(['begin', 'commit', 'cancel']);
const SKIP_CODES = new Set(['unsupported', 'encrypted', 'oversized', 'permission_denied', 'symlink_unsupported', 'invalid_utf8', 'unavailable', 'read_failed', 'discovery_failed']);
const PROGRESS_STATUSES = new Set(['completed', 'partial_failure', 'cancelled', 'reconciliation_required']);
const BASE_COUNT_KEYS = ['discovered', 'unchanged', 'committed', 'skipped', 'failed', 'cancelled', 'reconciliation_required'];
const COUNT_KEYS = [...BASE_COUNT_KEYS, 'deleted', 'delete_failed', 'reconciliation_skipped'];
const MAX_PROGRESS_COUNT = 1_000_000_000;
const EVENT_FIELDS = Object.freeze({
  run_started: ['protocol_version', 'type'],
  run_finished: ['protocol_version', 'type', 'status', 'counts'],
  file_started: ['protocol_version', 'type', 'source_id', 'relative_path'],
  file_unchanged: ['protocol_version', 'type', 'source_id', 'relative_path'],
  file_skipped: ['protocol_version', 'type', 'source_id', 'relative_path', 'code'],
  source_started: ['protocol_version', 'type', 'source_id', 'relative_path', 'generation', 'expected_chunks'],
  chunk_uploaded: ['protocol_version', 'type', 'source_id', 'relative_path', 'generation', 'uploaded_chunks', 'total_chunks'],
  source_committed: ['protocol_version', 'type', 'source_id', 'relative_path', 'generation'],
  source_failed: ['protocol_version', 'type', 'source_id', 'relative_path', 'generation', 'code'],
  source_cancelled: ['protocol_version', 'type', 'source_id', 'relative_path', 'generation'],
  source_deleted: ['protocol_version', 'type', 'source_id', 'relative_path'],
  source_delete_failed: ['protocol_version', 'type', 'source_id', 'relative_path', 'code'],
  reconciliation_skipped: ['protocol_version', 'type', 'source_id', 'code'],
});

export class IndexerProtocolError extends Error {
  constructor(message, code = 'invalid_protocol') {
    super(message);
    this.name = 'IndexerProtocolError';
    this.code = code;
  }
}

const CONTROL_FIELDS = new Set([
  'control_version', 'action', 'baseUrl', 'sources', 'statePath',
  'scopeId', 'sourceId', 'confirmation', 'allowInsecureLocalhost',
  'rebuildToken', 'maxBytes', 'chunkSize', 'batchSize',
]);
const CONTROL_SOURCE_FIELDS = new Set(['sourceId', 'source_id', 'rootPath', 'root_path', 'paths']);
const MAX_CONTROL_BYTES = 50 * 1024 * 1024;

function invalid(message) {
  throw new IndexerProtocolError(message);
}

function controlInvalid(message, code) {
  const error = new IndexerProtocolError(message, code);
  error.exitCode = CONTROL_EXIT_CODES.invalid;
  throw error;
}

function objectInput(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${label} must be an object`);
  return value;
}

function controlObjectInput(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) controlInvalid(`${label} must be an object`, 'control_request_invalid');
  return value;
}

function token(value, label, maxLength) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength || !SAFE_TOKEN.test(value)) {
    invalid(`${label} is invalid`);
  }
  return value;
}

export function validateSourceId(value) {
  return token(value, 'source ID', MAX_SOURCE_ID_LENGTH);
}

export function validateGeneration(value) {
  return token(value, 'generation', MAX_GENERATION_LENGTH);
}

export function validateRelativePath(value) {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_RELATIVE_PATH_LENGTH
    || value.includes('\\')
    || value.includes('\u0000')
    || value.startsWith('/')
    || value.startsWith('~')
    || /^[A-Za-z]:/.test(value)
    || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)
    || value.startsWith('./')
    || value.endsWith('/')
    || value.includes('//')
    || value.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    invalid('relative path is invalid');
  }
  return value;
}

function optionalMetadata(value, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > 256 || !SAFE_METADATA.test(value)) invalid(`${label} is invalid`);
  return value;
}

function optionalDisplayName(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > 255 || value.includes('/') || value.includes('\\') || value.includes('\u0000') || value === '.' || value === '..') invalid('display name is invalid');
  return value;
}

function expectedChunks(value) {
  if (!Number.isSafeInteger(value) || value < 0) invalid('expected chunk count is invalid');
  return value;
}

function coreIdentity(input) {
  const value = objectInput(input, 'request');
  return {
    source_id: validateSourceId(value.sourceId ?? value.source_id),
    generation: validateGeneration(value.generation),
  };
}

export function createBeginRequest(input) {
  const value = objectInput(input, 'begin request');
  const body = {
    action: 'begin',
    ...coreIdentity(value),
    relative_path: validateRelativePath(value.relativePath ?? value.relative_path),
    expected_chunks: expectedChunks(value.expectedChunks ?? value.expected_chunks),
  };
  const optional = [
    ['display_name', value.displayName ?? value.display_name, 'display name'],
    ['modified_at', value.modifiedAt ?? value.modified_at, 'modified metadata'],
    ['content_hash', value.contentHash ?? value.content_hash, 'content hash'],
  ];
  for (const [key, raw, label] of optional) {
    const normalized = key === 'display_name' ? optionalDisplayName(raw) : optionalMetadata(raw, label);
    if (normalized !== undefined) body[key] = normalized;
  }
  return body;
}

export function createIngestRequest(input) {
  const value = objectInput(input, 'ingest request');
  const chunks = value.chunks;
  if (!Array.isArray(chunks) || chunks.length === 0 || chunks.length > 200) invalid('chunks are invalid');
  const normalized = chunks.map((chunk) => {
    objectInput(chunk, 'chunk');
    if (!Number.isSafeInteger(chunk.ordinal) || chunk.ordinal < 0) invalid('chunk ordinal is invalid');
    if (typeof chunk.text !== 'string' || chunk.text.length === 0 || chunk.text.length > MAX_CHUNK_TEXT_LENGTH || chunk.text.includes('\u0000')) invalid('chunk text is invalid');
    return { ordinal: chunk.ordinal, text: chunk.text };
  });
  return { ...coreIdentity(value), chunks: normalized };
}

function createActionRequest(action, input) {
  if (!ACTIONS.has(action)) invalid('reconciliation action is invalid');
  return { action, ...coreIdentity(objectInput(input, `${action} request`)) };
}

export function createCommitRequest(input) {
  return createActionRequest('commit', input);
}

export function createCancelRequest(input) {
  return createActionRequest('cancel', input);
}

export function createSearchRequest({ query, topK = 10, top_k: topKSnake } = {}) {
  const value = query;
  const limit = topKSnake ?? topK;
  if (typeof value !== 'string' || value.length === 0 || value.length > 2_000 || value.includes('\u0000') || value.startsWith('/') || value.includes('\\') || /^[A-Za-z]:[\\/]/.test(value) || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value) || value.split('/').some((segment) => segment === '.' || segment === '..') || /(?:^|\s)\/(?:Users|tmp|private|var|etc)(?:\/|\s|$)/i.test(value)) invalid('query is invalid');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) invalid('top_k is invalid');
  return { query: value, top_k: limit };
}

export function createDeleteSourceRequest({ sourceId, source_id: sourceIdSnake } = {}) {
  return { source_id: validateSourceId(sourceIdSnake ?? sourceId) };
}

export function createCleanupRequest({ limit = 100 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) invalid('cleanup limit is invalid');
  return { limit };
}

export function createDeleteAllRequest(input = {}) {
  const value = controlObjectInput(input, 'delete-all request');
  if (value.confirmation !== CONTROL_PURGE_CONFIRMATION) {
    controlInvalid('explicit delete-all confirmation is required', 'confirmation_required');
  }
  return { confirmation: CONTROL_PURGE_CONFIRMATION };
}

function validateControlSources(sources) {
  if (sources === undefined) return;
  for (const source of sources) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) controlInvalid('source is invalid', 'source_invalid');
    const unknown = Object.keys(source).find((key) => !CONTROL_SOURCE_FIELDS.has(key));
    if (unknown) controlInvalid('source contains an unknown field', 'unknown_field');
    if (source.sourceId !== undefined && source.source_id !== undefined && source.sourceId !== source.source_id) controlInvalid('source ID aliases conflict', 'alias_conflict');
    if (source.rootPath !== undefined && source.root_path !== undefined && source.rootPath !== source.root_path) controlInvalid('root path aliases conflict', 'alias_conflict');
    const sourceId = source.sourceId ?? source.source_id;
    try {
      validateSourceId(sourceId);
    } catch {
      controlInvalid('source ID is invalid', 'source_id_invalid');
    }
    const rootPath = source.rootPath ?? source.root_path;
    if (typeof rootPath !== 'string' || !rootPath.startsWith('/')) controlInvalid('root path is invalid', 'root_path_invalid');
    if (!Array.isArray(source.paths) || source.paths.length === 0) controlInvalid('explicit selections are required', 'explicit_selection_required');
    for (const path of source.paths) {
      try {
        validateRelativePath(path);
      } catch {
        controlInvalid('selection is invalid', 'selection_invalid');
      }
    }
  }
}

export function createControlRequest(input, { allowLegacy = true } = {}) {
  const value = controlObjectInput(input, 'control request');
  const unknown = Object.keys(value).find((key) => !CONTROL_FIELDS.has(key));
  if (unknown) controlInvalid('control request contains an unknown field', 'unknown_field');

  const hasVersion = Object.hasOwn(value, 'control_version');
  const hasAction = Object.hasOwn(value, 'action');
  let controlVersion = value.control_version;
  let action = value.action;
  let legacy = false;
  if (!hasVersion && !hasAction) {
    if (!allowLegacy) controlInvalid('control version and action are required', 'control_version_required');
    controlVersion = CONTROL_PROTOCOL_VERSION;
    action = 'index';
    legacy = true;
  } else {
    if (!hasVersion) controlInvalid('control version is required when action is explicit', 'control_version_required');
    if (!hasAction) controlInvalid('action is required when control version is explicit', 'action_required');
    if (controlVersion !== CONTROL_PROTOCOL_VERSION) controlInvalid('control version is invalid', 'control_version_invalid');
    if (typeof action !== 'string' || !CONTROL_ACTIONS.includes(action)) controlInvalid('action is invalid', 'action_invalid');
  }
  if (typeof action !== 'string' || !CONTROL_ACTIONS.includes(action)) controlInvalid('action is invalid', 'action_invalid');
  if (value.baseUrl !== undefined && typeof value.baseUrl !== 'string') controlInvalid('base URL is invalid', 'base_url_invalid');
  if (value.statePath !== undefined && typeof value.statePath !== 'string') controlInvalid('state path is invalid', 'state_path_invalid');
  if (value.sources !== undefined && !Array.isArray(value.sources)) controlInvalid('sources are invalid', 'sources_invalid');
  validateControlSources(value.sources);
  if (value.scopeId !== undefined && typeof value.scopeId !== 'string') controlInvalid('scope ID is invalid', 'scope_id_invalid');
  if (value.sourceId !== undefined && typeof value.sourceId !== 'string') controlInvalid('source ID is invalid', 'source_id_invalid');
  if (value.maxBytes !== undefined && (!Number.isSafeInteger(value.maxBytes) || value.maxBytes < 1 || value.maxBytes > MAX_CONTROL_BYTES)) controlInvalid('max bytes is invalid', 'max_bytes_invalid');
  if (value.chunkSize !== undefined && (!Number.isSafeInteger(value.chunkSize) || value.chunkSize < 1 || value.chunkSize > MAX_CHUNK_TEXT_LENGTH)) controlInvalid('chunk size is invalid', 'chunk_size_invalid');
  if (value.batchSize !== undefined && (!Number.isSafeInteger(value.batchSize) || value.batchSize < 1 || value.batchSize > 200)) controlInvalid('batch size is invalid', 'batch_size_invalid');
  if (action === 'delete-all') createDeleteAllRequest(value);
  if (action === 'delete-source' && value.scopeId === undefined && value.sourceId === undefined) {
    controlInvalid('delete-source scope is required', 'scope_required');
  }
  if (action === 'delete-source' && value.scopeId !== undefined && value.sourceId !== undefined && value.scopeId !== value.sourceId) {
    controlInvalid('delete-source scope aliases conflict', 'alias_conflict');
  }
  return {
    ...value,
    control_version: controlVersion,
    action,
    ...(legacy ? { legacy: true } : {}),
  };
}

export const validateControlRequest = createControlRequest;

function safeJsonCheck(value) {
  if (typeof value === 'string' && (value.includes('\u0000') || value.startsWith('/') || value.startsWith('~') || value.includes('file://') || /^[A-Za-z]:[\\/]/.test(value))) invalid('protocol value contains a local path');
  if (Array.isArray(value)) value.forEach(safeJsonCheck);
  else if (value && typeof value === 'object') Object.values(value).forEach(safeJsonCheck);
}

export function validateProgressEvent(input) {
  const value = objectInput(input, 'progress event');
  if (!EVENT_FIELDS[value.type]) invalid('progress event type is invalid');
  const allowed = new Set(EVENT_FIELDS[value.type]);
  const unknown = Object.keys(value).find((key) => !allowed.has(key));
  if (unknown) invalid(`progress event contains unknown field ${unknown}`);
  for (const field of EVENT_FIELDS[value.type]) {
    if (value[field] === undefined) invalid(`progress event is missing ${field}`);
  }
  if (value.protocol_version !== INDEXER_PROTOCOL_VERSION) invalid('progress protocol version is invalid');
  if (value.source_id !== undefined) validateSourceId(value.source_id);
  if (value.relative_path !== undefined) validateRelativePath(value.relative_path);
  if (value.generation !== undefined) validateGeneration(value.generation);
  if (value.code !== undefined && !SKIP_CODES.has(value.code) && !['remote_failed', 'index_failed', 'state_reconciliation_required', 'cancelled', 'incomplete_scan', 'scope_identity_unavailable'].includes(value.code)) invalid('progress code is invalid');
  for (const key of ['expected_chunks', 'uploaded_chunks', 'total_chunks']) {
    if (value[key] !== undefined && (!Number.isSafeInteger(value[key]) || value[key] < 0 || value[key] > MAX_PROGRESS_COUNT)) invalid('progress count is invalid');
  }
  if (value.status !== undefined && !PROGRESS_STATUSES.has(value.status)) invalid('progress status is invalid');
  if (value.type === 'run_finished') {
    if (!value.counts || typeof value.counts !== 'object' || Array.isArray(value.counts)) invalid('progress counts are invalid');
    const unknownCount = Object.keys(value.counts).find((key) => !COUNT_KEYS.includes(key));
    if (unknownCount) invalid('progress counts contain unknown fields');
    if (BASE_COUNT_KEYS.some((key) => !Object.hasOwn(value.counts, key)) || Object.keys(value.counts).some((key) => !COUNT_KEYS.includes(key)) || COUNT_KEYS.some((key) => Object.hasOwn(value.counts, key) && (!Number.isSafeInteger(value.counts[key]) || value.counts[key] < 0 || value.counts[key] > MAX_PROGRESS_COUNT))) invalid('progress counts are invalid');
    const fileOutcomes = value.counts.unchanged + value.counts.committed + value.counts.skipped + value.counts.failed + value.counts.cancelled;
    const reconciliationCapacity = value.counts.discovered + (value.counts.delete_failed || 0) + (value.counts.reconciliation_skipped || 0);
    if (fileOutcomes > value.counts.discovered + (value.counts.reconciliation_skipped || 0) || value.counts.reconciliation_required > reconciliationCapacity) invalid('progress counts are inconsistent');
  }
  if (value.type === 'chunk_uploaded' && value.uploaded_chunks > value.total_chunks) invalid('uploaded chunk count exceeds total');
  safeJsonCheck(value);
  return value;
}

export function createProgressEvent(input) {
  const value = objectInput(input, 'progress event');
  const event = { protocol_version: INDEXER_PROTOCOL_VERSION, type: value.type };
  for (const [key, sourceKey] of [
    ['source_id', 'sourceId'],
    ['relative_path', 'relativePath'],
    ['generation', 'generation'],
    ['expected_chunks', 'expectedChunks'],
    ['uploaded_chunks', 'uploadedChunks'],
    ['total_chunks', 'totalChunks'],
    ['code', 'code'],
    ['status', 'status'],
    ['counts', 'counts'],
  ]) {
    if (value[sourceKey] !== undefined) event[key] = value[sourceKey];
  }
  return validateProgressEvent(event);
}
