import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createCloudflareApiClient } from '../provisioning/cloudflare-api.js';

const ACCOUNT_ID = 'a'.repeat(32);
const WORKER_NAME = 'meridian-core-tx-001';
const WORKER_ID = 'b'.repeat(32);
const D1_ID = ['12345678', '1234', '4234', '8234', '123456789abc'].join('-');
const INDEX_NAME = 'meridian-index-tx-001';

function apiResponse(result, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return { errors: [], messages: [], result, success: true };
    },
  };
}

async function settleWithin(promise, timeoutMs) {
  return Promise.race([
    promise.catch((error) => error),
    new Promise((resolve) => setTimeout(() => resolve(new Error('test_harness_timeout')), timeoutMs)),
  ]);
}

describe('Cloudflare API transport', () => {
  it('uses the fixed Cloudflare origin and binds requests to the configured account', async () => {
    const calls = [];
    const credential = randomUUID();
    const client = createCloudflareApiClient({
      accountId: ACCOUNT_ID,
      tokenProvider: async () => credential,
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return apiResponse({ id: WORKER_ID, name: WORKER_NAME });
      },
    });

    await expect(client.createWorker({ name: WORKER_NAME })).resolves.toEqual({ id: WORKER_ID, name: WORKER_NAME });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/workers`);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.redirect).toBe('error');
    expect(calls[0].init.headers).toEqual({
      authorization: `Bearer ${credential}`,
      'content-type': 'application/json',
    });
    expect(calls[0].init.body).toBe(JSON.stringify({ name: WORKER_NAME }));
  });

  it('rejects redirect attempts without exposing the fetch error', async () => {
    const redirectDetail = ['redirect', 'detail', 'private'].join('-');
    const client = createCloudflareApiClient({
      accountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchImpl: async (_url, init) => {
        expect(init.redirect).toBe('error');
        throw new Error(redirectDetail);
      },
    });

    const error = await client.inspectWorker({ providerId: WORKER_ID }).catch((caught) => caught);
    expect(error).toMatchObject({ code: 'provider_unavailable' });
    expect(error.message).not.toContain(redirectDetail);
  });

  it('classifies an aborted request as a provider timeout', async () => {
    let aborted = false;
    const client = createCloudflareApiClient({
      accountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchTimeoutMs: 5,
      fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('request body should not escape'));
        }, { once: true });
      }),
    });

    const error = await client.inspectD1({ providerId: D1_ID }).catch((caught) => caught);
    expect(aborted).toBe(true);
    expect(error).toMatchObject({ code: 'provider_timeout', retryable: true });
    expect(error.message).not.toMatch(/request body/);
  });

  it('accepts a documented successful DELETE envelope without result but rejects error envelopes', async () => {
    const responseDetail = ['delete', 'response', 'private'].join('-');
    const responses = [
      { ok: true, status: 200, async json() { return { errors: [], messages: [], success: true }; } },
      { ok: true, status: 200, async json() { return { errors: [{ code: 1000, message: responseDetail }], messages: [], success: true }; } },
    ];
    const client = createCloudflareApiClient({
      accountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchImpl: async () => responses.shift(),
    });

    await expect(client.deleteWorker({ providerId: WORKER_ID })).resolves.toBeUndefined();
    const error = await client.deleteWorker({ providerId: WORKER_ID }).catch((caught) => caught);
    expect(error).toMatchObject({ code: 'provider_response_invalid' });
    expect(error.message).not.toContain(responseDetail);
  });

  it('rejects a successful D1 DELETE envelope that omits result', async () => {
    const client = createCloudflareApiClient({
      accountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { errors: [], messages: [], success: true };
        },
      }),
    });

    await expect(client.deleteD1({ providerId: D1_ID })).rejects.toMatchObject({ code: 'provider_response_invalid' });
  });

  it('rejects a successful Vectorize DELETE envelope that omits result', async () => {
    const client = createCloudflareApiClient({
      accountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { errors: [], messages: [], success: true };
        },
      }),
    });

    await expect(client.deleteVectorize({ providerId: INDEX_NAME })).rejects.toMatchObject({ code: 'provider_response_invalid' });
  });

  it('keeps the request deadline through stalled response JSON parsing', async () => {
    const bodyDetail = ['stalled', 'response', 'private'].join('-');
    const client = createCloudflareApiClient({
      accountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchTimeoutMs: 5,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: () => new Promise(() => bodyDetail),
      }),
    });

    const error = await settleWithin(client.inspectD1({ providerId: D1_ID }), 100);
    expect(error).toMatchObject({ code: 'provider_timeout', retryable: true });
    expect(error.message).not.toContain(bodyDetail);
  });

  it('bounds token acquisition with the same deadline and abort signal', async () => {
    const tokenDetail = randomUUID();
    let aborted = false;
    let fetchCalls = 0;
    const client = createCloudflareApiClient({
      accountId: ACCOUNT_ID,
      fetchTimeoutMs: 5,
      tokenProvider: (options = {}) => new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error(tokenDetail));
        }, { once: true });
      }),
      fetchImpl: async () => {
        fetchCalls += 1;
        return apiResponse({ uuid: D1_ID, name: 'meridian-db-tx-001' });
      },
    });

    const error = await settleWithin(client.inspectD1({ providerId: D1_ID }), 100);
    expect(error).toMatchObject({ code: 'provider_timeout', retryable: true });
    expect(aborted).toBe(true);
    expect(fetchCalls).toBe(0);
    expect(error.message).not.toContain(tokenDetail);
  });

  it('redacts status bodies and validates successful JSON envelopes', async () => {
    const responseDetail = ['provider', 'response', 'private'].join('-');
    const responses = [
      { ok: false, status: 502, async json() { throw new Error(responseDetail); } },
      { ok: true, status: 200, async json() { return { success: true }; } },
    ];
    const client = createCloudflareApiClient({
      accountId: ACCOUNT_ID,
      tokenProvider: async () => randomUUID(),
      fetchImpl: async () => responses.shift(),
    });

    const statusError = await client.deleteD1({ providerId: D1_ID }).catch((caught) => caught);
    expect(statusError).toMatchObject({ code: 'provider_http_error', status: 502 });
    expect(statusError.message).not.toContain(responseDetail);

    const malformed = await client.inspectVectorize({ providerId: INDEX_NAME }).catch((caught) => caught);
    expect(malformed).toMatchObject({ code: 'provider_response_invalid' });
    expect(malformed.message).not.toContain(responseDetail);
  });

  it('requests a fresh in-memory credential for each API call', async () => {
    const credentials = [
      randomUUID(),
      randomUUID(),
    ];
    let callsToProvider = 0;
    const headers = [];
    const client = createCloudflareApiClient({
      accountId: ACCOUNT_ID,
      tokenProvider: async () => credentials[callsToProvider++],
      fetchImpl: async (_url, init) => {
        headers.push(init.headers.authorization);
        return apiResponse({ uuid: D1_ID, name: 'meridian-db-tx-001' });
      },
    });

    await client.inspectD1({ providerId: D1_ID });
    await client.inspectD1({ providerId: D1_ID });

    expect(callsToProvider).toBe(2);
    expect(headers).toEqual([`Bearer ${credentials[0]}`, `Bearer ${credentials[1]}`]);
  });
});
