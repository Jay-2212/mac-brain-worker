import { describe, expect, it } from 'vitest';
import { createCoreClient } from '../src/indexer/client.js';

describe('Meridian Core indexer client', () => {
  it('resolves Core routes and sends the bearer header without exposing it in errors', async () => {
    const calls = [];
    const client = createCoreClient({
      baseUrl: 'https://core.example.test/base/',
      token: 'token-that-must-not-appear',
      fetchImpl: async (url, init) => { calls.push({ url: String(url), init }); return { ok: true, status: 200 }; },
    });
    await client.begin({ sourceId: 'scope-001', generation: 'g-001', relativePath: 'notes.md', expectedChunks: 0 });
    expect(calls[0].url).toBe('https://core.example.test/api/v1/sources/reconcile');
    expect(calls[0].init.headers.authorization).toBe('Bearer token-that-must-not-appear');
    expect(calls[0].init.body).not.toContain('/Users/');
  });

  it('classifies HTTP and URL failures generically', async () => {
    const client = createCoreClient({ baseUrl: 'https://core.example.test', token: 'secret', fetchImpl: async () => ({ ok: false, status: 502, text: async () => 'raw provider body secret' }) });
    await expect(client.commit({ sourceId: 'scope-001', generation: 'g-001' })).rejects.toMatchObject({ code: 'remote_failed' });
    await expect(client.commit({ sourceId: 'scope-001', generation: 'g-001' })).rejects.not.toThrow(/secret|provider body/i);
    expect(() => createCoreClient({ baseUrl: 'not a url', token: 'secret' })).toThrow(/Meridian Core/i);
    expect(() => createCoreClient({ baseUrl: 'https://user:pass@core.example.test', token: 'secret' })).toThrow(/Meridian Core/i);
    expect(() => createCoreClient({ baseUrl: 'http://core.example.test', token: 'secret' })).toThrow(/Meridian Core/i);
    expect(() => createCoreClient({ baseUrl: 'http://127.0.0.1:8787', token: 'secret' })).toThrow(/Meridian Core/i);
    expect(() => createCoreClient({ baseUrl: 'http://127.0.0.1:8787', token: 'secret', allowInsecureLocalhost: true })).not.toThrow();
  });
});
