import { readFile } from 'node:fs/promises';
import { createCoreClient } from '../src/indexer/client.js';
import { createFileStateStore, createMemoryStateStore, runOnce } from '../src/indexer/runner.js';

const HELP = `Meridian one-shot indexer

Reads one JSON invocation from stdin. MERIDIAN_CORE_TOKEN is read from the
process environment and is never printed. Progress events are JSON lines.

Input shape: {"baseUrl":"https://...","sources":[{"sourceId":"opaque","rootPath":"<selected-root>","paths":["notes"]}],"statePath":"<state-file>"}
`;

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function errorCode(error) {
  return typeof error?.code === 'string' && /^[a-z0-9_]+$/.test(error.code) ? error.code : 'indexer_failed';
}

if (process.argv.includes('--help')) {
  process.stdout.write(HELP);
} else {
  try {
    const input = JSON.parse(await readStdin());
    const token = process.env.MERIDIAN_CORE_TOKEN;
    const client = createCoreClient({ baseUrl: input.baseUrl, token });
    const stateStore = input.statePath ? createFileStateStore(input.statePath) : createMemoryStateStore();
    const controller = new AbortController();
    const abort = () => controller.abort();
    process.once('SIGINT', abort);
    process.once('SIGTERM', abort);
    let result;
    try {
      result = await runOnce({
        sources: input.sources,
        client,
        stateStore,
        signal: controller.signal,
        emit: (event) => process.stdout.write(`${JSON.stringify(event)}\n`),
      });
    } finally {
      process.removeListener('SIGINT', abort);
      process.removeListener('SIGTERM', abort);
    }
    process.stdout.write(`${JSON.stringify({ type: 'result', status: result.status, counts: result.counts })}\n`);
    if (result.status === 'partial_failure' || result.status === 'reconciliation_required') process.exitCode = 2;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ type: 'error', code: errorCode(error) })}\n`);
    process.exitCode = 1;
  }
}
