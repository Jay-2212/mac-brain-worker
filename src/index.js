import { WorkflowEntrypoint } from 'cloudflare:workers';
import {
  buildAgentPrompt,
  capHistory,
  fetchFileContent,
  filePathSearch,
  keywordSearch,
  logMessageStatus,
  searchFileContent,
  sendTelegramMessage,
  synthesizeAnswer,
  vectorSearch,
  LIMITS,
} from './handlers.js';

// ============================================================================
// CLOUDFLARE WORKFLOW: Durable Agent Search Pipeline
// ============================================================================
// This Workflow handles the heavy multi-step AI agent loop for Telegram queries.
// It runs with unlimited execution time and per-step retries, bypassing the
// 30-second ctx.waitUntil() wall-clock limit. Bounded to MAX_STEPS iterations,
// each step has its own bounded retry policy — no step retries indefinitely,
// and side effects (Telegram sends, D1 writes) live inside idempotent steps
// per Cloudflare Workflows guidance.
// ============================================================================

export class BrainQueryWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const { chatId, text, statusMsgId, messageId } = event.payload;
    const env = this.env;

    try {
      // Step 1: Calculate timezone-aware dates
      const datesContext = await step.do('compute-dates', async () => {
        const tz = 'Asia/Kolkata';
        const getD = (offset) => {
          const d = new Date();
          d.setDate(d.getDate() - offset);
          return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
        };
        const relDates = { today: getD(0), yesterday: getD(1) };
        const weekdayStr = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' }).format(new Date());
        for (let i = 0; i < 7; i++) {
          const d = new Date();
          d.setDate(d.getDate() - i);
          const dayName = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' }).format(d);
          const formatted = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
          relDates[`last_${dayName.toLowerCase()}`] = formatted;
        }
        return `Today is ${relDates.today} (${weekdayStr})\nYesterday was ${relDates.yesterday}\nLast Monday was ${relDates.last_monday}\nLast Tuesday was ${relDates.last_tuesday}\nLast Wednesday was ${relDates.last_wednesday}\nLast Thursday was ${relDates.last_thursday}\nLast Friday was ${relDates.last_friday}\nLast Saturday was ${relDates.last_saturday}\nLast Sunday was ${relDates.last_sunday}`;
      });

      // Step 2: Pre-search vector lookup
      const preSearchResultText = await step.do('pre-search', { retries: { limit: 2, delay: '2 seconds', backoff: 'exponential' }, timeout: '60 seconds' }, async () => {
        await sendTelegramMessage(env, chatId, '🔍 Searching your files...', statusMsgId);
        const preResults = await vectorSearch(env, text, 5);
        if (preResults.length > 0) {
          return preResults.map((r) =>
            `- File Path: ${r.path}\n  Relevance Score: ${r.score.toFixed(3)}\n  Excerpt: "${r.text.substring(0, 500)}..."\n`
          ).join('\n');
        }
        return '(No initial matches found)';
      });

      // Step 3-N: Agent loop (up to MAX_STEPS iterations)
      const MAX_STEPS = 7;
      let history = [];
      let finalAnswer = '';

      for (let i = 1; i <= MAX_STEPS; i++) {
        const decision = await step.do(`agent-reason-${i}`, { retries: { limit: 2, delay: '3 seconds', backoff: 'exponential' }, timeout: '120 seconds' }, async () => {
          const agentSystemPrompt = buildAgentPrompt(datesContext, preSearchResultText);
          const llmResponse = await env.AI.run('@cf/zai-org/glm-4.7-flash', {
            messages: [
              { role: 'system', content: agentSystemPrompt },
              ...history,
              { role: 'user', content: `Jay's Query: "${text}"\n\nStep ${i} of ${MAX_STEPS}. Analyze what is needed and choose your next action.` },
            ],
            max_tokens: 2000,
          });

          let responseText = '';
          if (llmResponse && llmResponse.response != null) {
            responseText = String(llmResponse.response).trim();
          } else if (llmResponse && llmResponse.choices && llmResponse.choices.length > 0) {
            responseText = String(llmResponse.choices[0].message?.content || '').trim();
          }

          let cleanStr = responseText;
          if (cleanStr.startsWith('```')) {
            const firstNL = cleanStr.indexOf('\n');
            if (firstNL !== -1) cleanStr = cleanStr.substring(firstNL + 1);
            if (cleanStr.endsWith('```')) cleanStr = cleanStr.substring(0, cleanStr.length - 3);
            cleanStr = cleanStr.trim();
          }
          const startIdx = cleanStr.indexOf('{');
          const endIdx = cleanStr.lastIndexOf('}');
          if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
            cleanStr = cleanStr.substring(startIdx, endIdx + 1);
          }

          try {
            const parsed = JSON.parse(cleanStr);
            return { raw: responseText, parsed };
          } catch (parseErr) {
            return { raw: responseText, parsed: null };
          }
        });

        if (!decision.parsed || !decision.parsed.action) {
          finalAnswer = await step.do('fallback-synthesis', { retries: { limit: 2, delay: '3 seconds', backoff: 'exponential' }, timeout: '120 seconds' }, async () => {
            await sendTelegramMessage(env, chatId, '🧠 Compiling your answer...', statusMsgId);
            const results = await vectorSearch(env, text, 8);
            const contextText = results.map((r) => `[Source File: ${r.path}]\n${r.text}`).join('\n\n');
            return await synthesizeAnswer(env, text, contextText, datesContext);
          });
          break;
        }

        history = capHistory([...history, { role: 'assistant', content: decision.raw.slice(0, LIMITS.MAX_ACTION_RESULT_CHARS) }]);

        if (decision.parsed.action === 'respond') {
          finalAnswer = decision.parsed.params?.answer || "Sorry, I couldn't find an answer.";
          break;
        }

        await step.do(`status-update-${i}`, { retries: { limit: 1, delay: '1 second' }, timeout: '10 seconds' }, async () => {
          let statusText = `⏳ ${decision.parsed.thought || 'Thinking...'}`;
          if (decision.parsed.action === 'vectorSearch') {
            statusText = `🔍 Step ${i}: Searching semantically for "${decision.parsed.params?.query || text}"...`;
          } else if (decision.parsed.action === 'filePathSearch') {
            statusText = `📁 Step ${i}: Looking for files named "${decision.parsed.params?.term}"...`;
          } else if (decision.parsed.action === 'keywordSearch') {
            statusText = `📝 Step ${i}: Searching text for keyword "${decision.parsed.params?.term}"...`;
          } else if (decision.parsed.action === 'fetchFileContent') {
            const path = decision.parsed.params?.path || '';
            const filename = path.split('/').pop() || path;
            statusText = `📄 Step ${i}: Reading full content of ${filename}...`;
          } else if (decision.parsed.action === 'searchFileContent') {
            const path = decision.parsed.params?.path || '';
            const filename = path.split('/').pop() || path;
            statusText = `🔎 Step ${i}: Searching inside ${filename} for "${decision.parsed.params?.term}"...`;
          }
          await sendTelegramMessage(env, chatId, statusText, statusMsgId);
        });

        const actionResult = await step.do(`agent-action-${i}`, { retries: { limit: 2, delay: '3 seconds', backoff: 'exponential' }, timeout: '60 seconds' }, async () => {
          const d = decision.parsed;
          try {
            if (d.action === 'vectorSearch') {
              const query = d.params?.query || text;
              const results = await vectorSearch(env, query, 12);
              return results.length > 0
                ? results.map((r) => `ID: ${r.id}\nScore: ${r.score.toFixed(3)}\nPath: ${r.path}\nSnippet: ${r.text.substring(0, 500)}...\n---\n`).join('\n')
                : 'No vector search results found.';
            } else if (d.action === 'filePathSearch') {
              const term = d.params?.term || '';
              const results = await filePathSearch(env, term);
              return results.length > 0
                ? results.map((r) => `Path: ${r.path}\nChunks: ${r.count}\nModified: ${new Date(r.modified * 1000).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })}\n---\n`).join('\n')
                : 'No files found matching that path.';
            } else if (d.action === 'keywordSearch') {
              const term = d.params?.term || '';
              const results = await keywordSearch(env, term);
              return results.length > 0
                ? results.map((r) => `ID: ${r.id}\nPath: ${r.path}\nSnippet: ${r.text.substring(0, 500)}...\n---\n`).join('\n')
                : 'No keyword matches found.';
            } else if (d.action === 'fetchFileContent') {
              const path = d.params?.path || '';
              return await fetchFileContent(env, path, 50000);
            } else if (d.action === 'searchFileContent') {
              const path = d.params?.path || '';
              const term = d.params?.term || '';
              return await searchFileContent(env, path, term);
            } else {
              return `Unknown action: ${d.action}`;
            }
          } catch (actionErr) {
            console.error('[WORKFLOW ACTION ERROR]', actionErr);
            return 'Error executing action.';
          }
        });

        history = capHistory([
          ...history,
          {
            role: 'user',
            content: `Action: ${decision.parsed.action}\nResults:\n${actionResult.substring(0, LIMITS.MAX_ACTION_RESULT_CHARS)}${actionResult.length > LIMITS.MAX_ACTION_RESULT_CHARS ? '\n...[Truncated]...' : ''}`,
          },
        ]);
      }

      if (!finalAnswer) {
        finalAnswer = await step.do('max-steps-synthesis', { retries: { limit: 2, delay: '3 seconds', backoff: 'exponential' }, timeout: '120 seconds' }, async () => {
          await sendTelegramMessage(env, chatId, '🧠 Synthesizing final answer...', statusMsgId);
          const results = await vectorSearch(env, text, 8);
          const contextText = results.map((r) => `[Source File: ${r.path}]\n${r.text}`).join('\n\n');
          return await synthesizeAnswer(env, text, contextText, datesContext);
        });
      }

      await step.do('send-final-answer', { retries: { limit: 3, delay: '2 seconds', backoff: 'exponential' }, timeout: '30 seconds' }, async () => {
        await sendTelegramMessage(env, chatId, finalAnswer, statusMsgId);
        await logMessageStatus(env, chatId, messageId, 'SUCCESS');
      });
    } catch (err) {
      await step.do('handle-workflow-failure', { retries: { limit: 2, delay: '2 seconds' }, timeout: '30 seconds' }, async () => {
        console.error('[WORKFLOW FAILURE] Workflow run failed:', err);
        await sendTelegramMessage(env, chatId, '⚠️ Processing failed. Please try again.', statusMsgId);
        await logMessageStatus(env, chatId, messageId, 'FAILED', 'Workflow run failed');
      });
      throw err;
    }
  }
}

// ============================================================================
// MAIN WORKER: Fetch Handler
// ============================================================================
// The actual route logic lives in ./handlers.js so it can be unit tested
// under plain Node without needing the cloudflare:workers runtime shim
// that this file (and only this file) requires for WorkflowEntrypoint.
export { default } from './handlers.js';
