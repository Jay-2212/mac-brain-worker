import {
  MAX_CHUNK_TEXT_LENGTH,
  MAX_INGEST_BATCH_SIZE,
} from './contract.js';
import { CoreError } from './errors.js';
import {
  validateChunkOrdinal,
  validateGeneration,
  validateSourceIdentity,
} from './identity.js';

const VECTOR_STATES = new Set(['pending', 'ready', 'failed']);
const VECTOR_ERROR_CODES = new Set(['PROVIDER_ERROR', 'VECTORIZE_ERROR', 'TIMEOUT', 'UNKNOWN_ERROR']);
const MAX_METADATA_LENGTH = 256;
const SAFE_METADATA_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function invalid(message, code = 'VALIDATION_ERROR', status = 400) {
  throw new CoreError(code, message, status);
}

function objectInput(input, label) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid(`Invalid ${label}.`);
  return input;
}

function validateExpectedChunks(value) {
  if (!Number.isSafeInteger(value) || value < 0) invalid('Invalid expected chunk count.');
  return value;
}

function validateVectorState(value) {
  const state = value ?? 'pending';
  if (!VECTOR_STATES.has(state)) invalid('Invalid vector state.');
  return state;
}

function validateVectorError(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !VECTOR_ERROR_CODES.has(value)) {
    invalid('Invalid vector error classification.');
  }
  return value;
}

function validatePathFreeMetadata(value, label) {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_METADATA_LENGTH
    || value !== value.trim()
    || !SAFE_METADATA_TOKEN.test(value)
    || /^[A-Za-z]:/.test(value)
    || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)
  ) {
    invalid(`Invalid ${label}.`);
  }
  return value;
}

export function validateBeginInput(input) {
  const value = objectInput(input, 'begin input');
  const identity = validateSourceIdentity(value);
  return {
    ...identity,
    modifiedAt: validatePathFreeMetadata(value.modifiedAt ?? value.modified_at, 'modified_at'),
    contentHash: validatePathFreeMetadata(value.contentHash ?? value.content_hash, 'content_hash'),
    generation: validateGeneration(value.generation),
    expectedChunks: validateExpectedChunks(value.expectedChunks ?? value.expected_chunks),
  };
}

export function validateIngestInput(input) {
  const value = objectInput(input, 'ingest input');
  const sourceId = value.sourceId ?? value.source_id;
  const generation = validateGeneration(value.generation);
  if (typeof sourceId !== 'string') invalid('Invalid source ID.');
  // The source ID is validated without requiring path metadata for ingest.
  validateSourceIdentity({ sourceId, relativePath: 'chunk' });
  if (!Array.isArray(value.chunks) || value.chunks.length > MAX_INGEST_BATCH_SIZE) invalid('Invalid chunk batch.');

  const chunks = value.chunks.map((chunk) => {
    objectInput(chunk, 'chunk');
    const ordinal = validateChunkOrdinal(chunk.ordinal);
    if (typeof chunk.text !== 'string' || chunk.text.length > MAX_CHUNK_TEXT_LENGTH || chunk.text.includes('\u0000')) {
      invalid('Invalid chunk text.');
    }
    const normalized = {
      ordinal,
      text: chunk.text,
      vectorState: validateVectorState(chunk.vectorState ?? chunk.vector_state),
    };
    const vectorError = validateVectorError(chunk.vectorError ?? chunk.vector_error);
    if (vectorError !== null) normalized.vectorError = vectorError;
    return normalized;
  });
  return { sourceId, generation, chunks };
}

export function validateCommitInput(input) {
  const value = objectInput(input, 'commit input');
  const sourceId = value.sourceId ?? value.source_id;
  if (typeof sourceId !== 'string') invalid('Invalid source ID.');
  validateSourceIdentity({ sourceId, relativePath: 'chunk' });
  return {
    sourceId,
    generation: validateGeneration(value.generation),
  };
}

export function assertCompleteGeneration(progress) {
  if (!progress || typeof progress !== 'object') invalid('Generation is incomplete.', 'INCOMPLETE_GENERATION', 409);
  const expectedChunks = progress.expectedChunks ?? progress.expected_chunks;
  const chunks = progress.chunks;
  if (!Number.isSafeInteger(expectedChunks) || expectedChunks < 0 || !Array.isArray(chunks) || chunks.length !== expectedChunks) {
    invalid('Generation is incomplete.', 'INCOMPLETE_GENERATION', 409);
  }
  const ordinals = chunks.map((chunk) => chunk.ordinal).sort((left, right) => left - right);
  if (ordinals.some((ordinal, index) => ordinal !== index)) {
    invalid('Generation ordinals are incomplete.', 'INCOMPLETE_GENERATION', 409);
  }
  if (chunks.some((chunk) => chunk.vectorState !== 'ready' && chunk.vector_state !== 'ready')) {
    invalid('Generation vectors are not ready.', 'INCOMPLETE_GENERATION', 409);
  }
  return true;
}
