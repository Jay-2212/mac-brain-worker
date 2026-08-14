import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  API_VERSION,
  CORE_PROFILE,
  EMBEDDING_MODEL,
  MAX_CHUNK_TEXT_LENGTH,
  MAX_GENERATION_LENGTH,
  MAX_INGEST_BATCH_SIZE,
  MAX_QUERY_LENGTH,
  MAX_RELATIVE_PATH_LENGTH,
  MAX_SOURCE_ID_LENGTH,
  MAX_TOP_K,
  RELEASE_VERSION,
  SCHEMA_VERSION,
  VECTOR_DIMENSION,
  VECTOR_METRIC,
} from '../../src/core/contract.js';
import {
  CoreError,
  classifyProviderError,
  errorResponse,
  safeLogProviderFailure,
} from '../../src/core/errors.js';
import { isCoreAuthorized, requireCoreAuth } from '../../src/core/auth.js';

function requestWithAuthorization(value) {
  return new Request('https://core.example/api/v1/search', {
    headers: value === undefined ? {} : { Authorization: value },
  });
}

describe('Meridian Core contract constants', () => {
  it('exposes the versioned Core and provider contract', () => {
    expect({
      API_VERSION,
      RELEASE_VERSION,
      SCHEMA_VERSION,
      CORE_PROFILE,
      EMBEDDING_MODEL,
      VECTOR_DIMENSION,
      VECTOR_METRIC,
    }).toEqual({
      API_VERSION: '1.0.0',
      RELEASE_VERSION: '5A.1.0',
      SCHEMA_VERSION: 2,
      CORE_PROFILE: 'core',
      EMBEDDING_MODEL: '@cf/baai/bge-base-en-v1.5',
      VECTOR_DIMENSION: 768,
      VECTOR_METRIC: 'cosine',
    });
  });

  it('exposes bounded request limits for downstream Core routes', () => {
    expect({
      MAX_INGEST_BATCH_SIZE,
      MAX_CHUNK_TEXT_LENGTH,
      MAX_SOURCE_ID_LENGTH,
      MAX_RELATIVE_PATH_LENGTH,
      MAX_GENERATION_LENGTH,
      MAX_QUERY_LENGTH,
      MAX_TOP_K,
    }).toEqual({
      MAX_INGEST_BATCH_SIZE: 200,
      MAX_CHUNK_TEXT_LENGTH: 50000,
      MAX_SOURCE_ID_LENGTH: 256,
      MAX_RELATIVE_PATH_LENGTH: 2048,
      MAX_GENERATION_LENGTH: 128,
      MAX_QUERY_LENGTH: 2000,
      MAX_TOP_K: 50,
    });
  });
});

describe('machine-readable Core errors', () => {
  afterEach(() => vi.restoreAllMocks());

  it('serializes a CoreError without exposing details outside its stable contract', async () => {
    const response = errorResponse(new CoreError('VALIDATION_ERROR', 'Invalid request.', 400, {
      secret: 'do-not-return',
    }));

    expect(response.status).toBe(400);
    expect(response.headers.get('content-type')).toMatch(/application\/json/);
    expect(await response.json()).toEqual({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request.' } });
  });

  it('never returns a provider-shaped raw CoreError body', async () => {
    const rawProviderBody = 'Workers AI upstream body: bearer-secret at /Users/jay/private.txt';
    const response = errorResponse(new CoreError('PROVIDER_ERROR', rawProviderBody, 502));
    const responseText = await response.text();

    expect(response.status).toBe(502);
    expect(responseText).not.toContain(rawProviderBody);
    expect(JSON.parse(responseText)).toEqual({
      error: { code: 'PROVIDER_ERROR', message: 'Provider operation failed.' },
    });
  });

  it('classifies and logs provider failures without raw provider text', () => {
    const providerFailure = new Error('provider body contains bearer-secret and /Users/jay/private.txt');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const classified = classifyProviderError('Workers AI', 'embed', providerFailure);
    const logged = safeLogProviderFailure('Workers AI', 'embed', providerFailure);

    expect(classified).toBeInstanceOf(CoreError);
    expect(classified.code).toBe('PROVIDER_ERROR');
    expect(classified.status).toBe(502);
    expect(classified.message).toBe('Provider operation failed.');
    expect(logged).toEqual({ code: 'PROVIDER_ERROR', provider: 'Workers AI', operation: 'embed' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('bearer-secret');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('/Users/jay/private.txt');
  });
});

describe('Core bearer authentication', () => {
  const env = { MERIDIAN_CORE_TOKEN: 'correct-high-entropy-token' };

  it('accepts only the exact configured bearer token', () => {
    expect(isCoreAuthorized(requestWithAuthorization('Bearer correct-high-entropy-token'), env)).toBe(true);
    expect(isCoreAuthorized(requestWithAuthorization('Bearer wrong-token'), env)).toBe(false);
    expect(isCoreAuthorized(requestWithAuthorization('Bearer correct-high-entropy-token-extra'), env)).toBe(false);
  });

  it.each([
    ['missing header', undefined],
    ['blank header', ''],
    ['wrong scheme', 'Basic correct-high-entropy-token'],
    ['blank bearer', 'Bearer '],
  ])('fails closed for %s', (_label, authorization) => {
    expect(isCoreAuthorized(requestWithAuthorization(authorization), env)).toBe(false);
  });

  it('fails closed when the configured token is absent or blank', () => {
    expect(isCoreAuthorized(requestWithAuthorization('Bearer correct-high-entropy-token'), {})).toBe(false);
    expect(isCoreAuthorized(requestWithAuthorization('Bearer correct-high-entropy-token'), { MERIDIAN_CORE_TOKEN: '  ' })).toBe(false);
  });

  it('requires auth with a generic machine-readable 401 error', () => {
    expect(() => requireCoreAuth(requestWithAuthorization('Bearer wrong-token'), env)).toThrow(CoreError);
    try {
      requireCoreAuth(requestWithAuthorization('Bearer wrong-token'), env);
    } catch (error) {
      expect(error.code).toBe('UNAUTHORIZED');
      expect(error.status).toBe(401);
      expect(error.message).toBe('Authentication required.');
    }
  });
});
