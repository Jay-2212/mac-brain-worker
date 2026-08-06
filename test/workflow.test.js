import { describe, it, expect, beforeEach, vi } from 'vitest';
import { BrainQueryWorkflow } from '../src/index.js';
import { createMockEnv } from './mocks.js';

// A fake `step` that just invokes the callback inline (no real durability/
// retries — this exercises the workflow's control flow and side effects,
// not Cloudflare's actual step-persistence engine). Records call order so
// we can assert on the bounded-steps behavior.
function makeFakeStep() {
  const calls = [];
  return {
    calls,
    async do(name, optsOrFn, maybeFn) {
      calls.push(name);
      const fn = typeof optsOrFn === 'function' ? optsOrFn : maybeFn;
      return fn();
    },
  };
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url) => {
      if (String(url).includes('/sendMessage') || String(url).includes('/editMessageText')) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    })
  );
});

describe('BrainQueryWorkflow', () => {
  it('terminates as soon as the agent responds, without exhausting MAX_STEPS', async () => {
    const { env, messageLogs } = createMockEnv();
    // Mock AI always immediately returns a `respond` action.
    env.AI.run = async (model) => {
      if (model === '@cf/baai/bge-base-en-v1.5') return { data: [new Array(768).fill(0.001)] };
      return { response: JSON.stringify({ thought: 'done', action: 'respond', params: { answer: 'final answer' } }) };
    };

    const workflow = new BrainQueryWorkflow({}, env);
    const step = makeFakeStep();
    await workflow.run({ payload: { chatId: 1, messageId: 2, userId: 3, text: 'hi', statusMsgId: 9 } }, step);

    const reasonSteps = step.calls.filter((c) => c.startsWith('agent-reason-'));
    expect(reasonSteps.length).toBe(1); // responded on the first iteration, loop did not continue to 7
    expect(messageLogs.get('1-2').status).toBe('SUCCESS');
  });

  it('never exceeds MAX_STEPS=7 reasoning iterations even if the agent never responds', async () => {
    const { env } = createMockEnv();
    env.AI.run = async (model) => {
      if (model === '@cf/baai/bge-base-en-v1.5') return { data: [new Array(768).fill(0.001)] };
      // Always request another vectorSearch — never 'respond'.
      return { response: JSON.stringify({ thought: 'again', action: 'vectorSearch', params: { query: 'x' } }) };
    };

    const workflow = new BrainQueryWorkflow({}, env);
    const step = makeFakeStep();
    await workflow.run({ payload: { chatId: 1, messageId: 2, userId: 3, text: 'hi', statusMsgId: 9 } }, step);

    const reasonSteps = step.calls.filter((c) => c.startsWith('agent-reason-'));
    expect(reasonSteps.length).toBe(7);
    expect(step.calls).toContain('max-steps-synthesis');
  });

  it('on failure, logs FAILED with a generic message and never sends the raw error to Telegram', async () => {
    const { env, messageLogs } = createMockEnv();
    env.AI.run = async () => {
      throw new Error(`internal failure exposing token ${env.INGEST_TOKEN}`);
    };

    const sentTexts = [];
    global.fetch = vi.fn(async (url, opts) => {
      if (opts?.body) {
        const parsed = JSON.parse(opts.body);
        if (parsed.text) sentTexts.push(parsed.text);
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    });

    const workflow = new BrainQueryWorkflow({}, env);
    const step = makeFakeStep();
    await expect(
      workflow.run({ payload: { chatId: 1, messageId: 2, userId: 3, text: 'hi', statusMsgId: 9 } }, step)
    ).rejects.toThrow();

    expect(messageLogs.get('1-2').status).toBe('FAILED');
    expect(messageLogs.get('1-2').error).not.toContain(env.INGEST_TOKEN);
    for (const t of sentTexts) expect(t).not.toContain(env.INGEST_TOKEN);
  });
});
