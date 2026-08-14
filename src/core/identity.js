import {
  MAX_GENERATION_LENGTH,
  MAX_RELATIVE_PATH_LENGTH,
  MAX_SOURCE_ID_LENGTH,
} from './contract.js';
import { CoreError } from './errors.js';

const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function invalid(message) {
  throw new CoreError('VALIDATION_ERROR', message, 400);
}

function validateOpaqueToken(value, maxLength, label) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength || !SAFE_TOKEN.test(value)) {
    invalid(`Invalid ${label}.`);
  }
  return value;
}

function validateRelativePath(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_RELATIVE_PATH_LENGTH ||
    value.includes('\\') ||
    value.includes('\u0000') ||
    value.startsWith('/') ||
    /^[A-Za-z]:/.test(value) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value) ||
    value.startsWith('./') ||
    value.endsWith('/') ||
    value.includes('//') ||
    value.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    invalid('Invalid relative path.');
  }
  return value;
}

function validateDisplayName(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 255 ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\u0000') ||
    value === '.' ||
    value === '..'
  ) {
    invalid('Invalid display name.');
  }
  return value;
}

export function validateSourceIdentity(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('Invalid source identity.');

  const sourceId = input.sourceId ?? input.source_id;
  const relativePath = input.relativePath ?? input.relative_path;
  const displayName = input.displayName ?? input.display_name;

  const result = {
    sourceId: validateOpaqueToken(sourceId, MAX_SOURCE_ID_LENGTH, 'source ID'),
    relativePath: validateRelativePath(relativePath),
  };
  if (displayName !== undefined && displayName !== null) result.displayName = validateDisplayName(displayName);
  return result;
}

export function validateGeneration(generation) {
  return validateOpaqueToken(generation, MAX_GENERATION_LENGTH, 'generation');
}

export function validateChunkOrdinal(ordinal) {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0) invalid('Invalid chunk ordinal.');
  return ordinal;
}

export async function deriveVectorId(sourceId, generation, ordinal) {
  const safeSourceId = validateOpaqueToken(sourceId, MAX_SOURCE_ID_LENGTH, 'source ID');
  const safeGeneration = validateGeneration(generation);
  const safeOrdinal = validateChunkOrdinal(ordinal);
  const identity = `${safeSourceId}\u0000${safeGeneration}\u0000${safeOrdinal}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
