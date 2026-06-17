import { WorkflowEntrypoint } from "cloudflare:workers";

// ============================================================================
// CLOUDFLARE WORKFLOW: Durable Agent Search Pipeline
// ============================================================================
// This Workflow handles the heavy multi-step AI agent loop for Telegram queries.
// It runs with unlimited execution time and per-step retries, bypassing the
// 30-second ctx.waitUntil() wall-clock limit.
// ============================================================================

export class BrainQueryWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const { chatId, text, statusMsgId, userId, messageId } = event.payload;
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
        await sendTelegramMessage(env, chatId, "🔍 Searching your files...", statusMsgId);
        const preResults = await vectorSearch(env, text, 5);
        if (preResults.length > 0) {
          return preResults.map(r =>
            `- File Path: ${r.path}\n  Relevance Score: ${r.score.toFixed(3)}\n  Excerpt: "${r.text.substring(0, 500)}..."\n`
          ).join("\n");
        }
        return "(No initial matches found)";
      });

      // Step 3-N: Agent loop (up to MAX_STEPS iterations)
      const MAX_STEPS = 7;
      let history = [];
      let finalAnswer = "";

      for (let i = 1; i <= MAX_STEPS; i++) {
        // Agent reasoning step
        const decision = await step.do(`agent-reason-${i}`, { retries: { limit: 2, delay: '3 seconds', backoff: 'exponential' }, timeout: '120 seconds' }, async () => {
          const agentSystemPrompt = buildAgentPrompt(datesContext, preSearchResultText);
          const llmResponse = await env.AI.run('@cf/zai-org/glm-4.7-flash', {
            messages: [
              { role: 'system', content: agentSystemPrompt },
              ...history,
              { role: 'user', content: `Jay's Query: "${text}"\n\nStep ${i} of ${MAX_STEPS}. Analyze what is needed and choose your next action.` }
            ],
            max_tokens: 2000
          });

          let responseText = "";
          if (llmResponse && llmResponse.response != null) {
            responseText = String(llmResponse.response).trim();
          } else if (llmResponse && llmResponse.choices && llmResponse.choices.length > 0) {
            responseText = String(llmResponse.choices[0].message?.content || "").trim();
          }

          // Parse JSON from LLM response
          let cleanStr = responseText;
          if (cleanStr.startsWith("```")) {
            const firstNL = cleanStr.indexOf("\n");
            if (firstNL !== -1) cleanStr = cleanStr.substring(firstNL + 1);
            if (cleanStr.endsWith("```")) cleanStr = cleanStr.substring(0, cleanStr.length - 3);
            cleanStr = cleanStr.trim();
          }
          const startIdx = cleanStr.indexOf("{");
          const endIdx = cleanStr.lastIndexOf("}");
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

        // If LLM failed to produce valid JSON, fall back to synthesis
        if (!decision.parsed || !decision.parsed.action) {
          finalAnswer = await step.do('fallback-synthesis', { retries: { limit: 2, delay: '3 seconds', backoff: 'exponential' }, timeout: '120 seconds' }, async () => {
            await sendTelegramMessage(env, chatId, "🧠 Compiling your answer...", statusMsgId);
            const results = await vectorSearch(env, text, 8);
            const contextText = results.map(r => `[Source File: ${r.path}]\n${r.text}`).join("\n\n");
            return await synthesizeAnswer(env, text, contextText, datesContext);
          });
          break;
        }

        // Update conversation history
        history = [...history, { role: 'assistant', content: decision.raw }];

        // If the agent decided to respond, we're done
        if (decision.parsed.action === 'respond') {
          finalAnswer = decision.parsed.params?.answer || "Sorry, I couldn't find an answer.";
          break;
        }

        // Send status update to Telegram
        await step.do(`status-update-${i}`, { retries: { limit: 1, delay: '1 second' }, timeout: '10 seconds' }, async () => {
          let statusText = `⏳ ${decision.parsed.thought || "Thinking..."}`;
          if (decision.parsed.action === 'vectorSearch') {
            statusText = `🔍 Step ${i}: Searching semantically for "${decision.parsed.params?.query || text}"...`;
          } else if (decision.parsed.action === 'filePathSearch') {
            statusText = `📁 Step ${i}: Looking for files named "${decision.parsed.params?.term}"...`;
          } else if (decision.parsed.action === 'keywordSearch') {
            statusText = `📝 Step ${i}: Searching text for keyword "${decision.parsed.params?.term}"...`;
          } else if (decision.parsed.action === 'fetchFileContent') {
            const path = decision.parsed.params?.path || "";
            const filename = path.split('/').pop() || path;
            statusText = `📄 Step ${i}: Reading full content of ${filename}...`;
          } else if (decision.parsed.action === 'searchFileContent') {
            const path = decision.parsed.params?.path || "";
            const filename = path.split('/').pop() || path;
            statusText = `🔎 Step ${i}: Searching inside ${filename} for "${decision.parsed.params?.term}"...`;
          }
          await sendTelegramMessage(env, chatId, statusText, statusMsgId);
        });

        // Execute the search action
        const actionResult = await step.do(`agent-action-${i}`, { retries: { limit: 2, delay: '3 seconds', backoff: 'exponential' }, timeout: '60 seconds' }, async () => {
          const d = decision.parsed;
          try {
            if (d.action === 'vectorSearch') {
              const query = d.params?.query || text;
              const results = await vectorSearch(env, query, 12);
              return results.length > 0
                ? results.map(r => `ID: ${r.id}\nScore: ${r.score.toFixed(3)}\nPath: ${r.path}\nSnippet: ${r.text.substring(0, 500)}...\n---\n`).join("\n")
                : "No vector search results found.";
            } else if (d.action === 'filePathSearch') {
              const term = d.params?.term || "";
              const results = await filePathSearch(env, term);
              return results.length > 0
                ? results.map(r => `Path: ${r.path}\nChunks: ${r.count}\nModified: ${new Date(r.modified * 1000).toLocaleString('en-US', {timeZone: 'Asia/Kolkata'})}\n---\n`).join("\n")
                : "No files found matching that path.";
            } else if (d.action === 'keywordSearch') {
              const term = d.params?.term || "";
              const results = await keywordSearch(env, term);
              return results.length > 0
                ? results.map(r => `ID: ${r.id}\nPath: ${r.path}\nSnippet: ${r.text.substring(0, 500)}...\n---\n`).join("\n")
                : "No keyword matches found.";
            } else if (d.action === 'fetchFileContent') {
              const path = d.params?.path || "";
              return await fetchFileContent(env, path, 50000);
            } else if (d.action === 'searchFileContent') {
              const path = d.params?.path || "";
              const term = d.params?.term || "";
              return await searchFileContent(env, path, term);
            } else {
              return `Unknown action: ${d.action}`;
            }
          } catch (actionErr) {
            return `Error executing action: ${actionErr.message}`;
          }
        });

        // Update history with action result
        history = [...history, {
          role: 'user',
          content: `Action: ${decision.parsed.action}\nResults:\n${actionResult.substring(0, 12000)}${actionResult.length > 12000 ? '\n...[Truncated]...' : ''}`
        }];
      }

      // If no final answer after max steps, run synthesis fallback
      if (!finalAnswer) {
        finalAnswer = await step.do('max-steps-synthesis', { retries: { limit: 2, delay: '3 seconds', backoff: 'exponential' }, timeout: '120 seconds' }, async () => {
          await sendTelegramMessage(env, chatId, "🧠 Synthesizing final answer...", statusMsgId);
          const results = await vectorSearch(env, text, 8);
          const contextText = results.map(r => `[Source File: ${r.path}]\n${r.text}`).join("\n\n");
          return await synthesizeAnswer(env, text, contextText, datesContext);
        });
      }

      // Final step: Send the answer to Telegram and log success
      await step.do('send-final-answer', { retries: { limit: 3, delay: '2 seconds', backoff: 'exponential' }, timeout: '30 seconds' }, async () => {
        await sendTelegramMessage(env, chatId, finalAnswer, statusMsgId);
        await logMessageStatus(env, chatId, messageId, 'SUCCESS');
      });
    } catch (err) {
      await step.do('handle-workflow-failure', { retries: { limit: 2, delay: '2 seconds' }, timeout: '30 seconds' }, async () => {
        console.error(`[WORKFLOW FAILURE] Workflow run failed: ${err.message}`, err);
        await sendTelegramMessage(env, chatId, `⚠️ Processing failed: ${err.message}`, statusMsgId);
        await logMessageStatus(env, chatId, messageId, 'FAILED', err.message);
      });
      throw err;
    }
  }
}


// ============================================================================
// MAIN WORKER: Fetch Handler
// ============================================================================

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 1. INGESTION ENDPOINT (Called by Python script)
    if (url.pathname === '/ingest' && request.method === 'POST') {
      const authHeader = request.headers.get('Authorization');
      if (authHeader !== `Bearer ${env.INGEST_TOKEN}`) {
        return new Response('Unauthorized', { status: 401 });
      }

      try {
        const body = await request.json();
        if (!Array.isArray(body) || body.length === 0) {
          return new Response('Invalid payload', { status: 400 });
        }

        const vectorsToInsert = body.map(chunk => ({
          id: chunk.id,
          values: chunk.vector,
          namespace: "default"
        }));

        await env.VECTOR_INDEX.upsert(vectorsToInsert);

        const stmts = body.map(chunk => {
          return env.DB.prepare(
            `INSERT INTO documents (id, text, path, modified) 
             VALUES (?1, ?2, ?3, ?4) 
             ON CONFLICT(id) DO UPDATE SET text=excluded.text, modified=excluded.modified`
          ).bind(chunk.id, chunk.text, chunk.path, chunk.modified);
        });

        await env.DB.batch(stmts);

        console.log(`[INGEST] Successfully ingested batch of ${body.length} document chunks.`);

        return new Response(JSON.stringify({ success: true, inserted: body.length }), {
          headers: { 'Content-Type': 'application/json' }
        });
      } catch (e) {
        console.error("[INGEST ERROR] Failed to ingest document batch:", e);
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
      }
    }

    // 1b. DELETE FILE ENDPOINT (Called by Python script before uploading new chunks to prevent orphan chunks)
    if (url.pathname === '/delete-file' && request.method === 'POST') {
      const authHeader = request.headers.get('Authorization');
      if (authHeader !== `Bearer ${env.INGEST_TOKEN}`) {
        return new Response('Unauthorized', { status: 401 });
      }

      try {
        const body = await request.json();
        const { path } = body;
        if (!path) {
          return new Response('Missing path', { status: 400 });
        }

        // Find existing chunk IDs for this file path
        const existingDocs = await env.DB.prepare("SELECT id FROM documents WHERE path = ?").bind(path).all();
        const ids = existingDocs.results.map(r => r.id);

        if (ids.length > 0) {
          // Delete from Vectorize index in batches of 100
          for (let i = 0; i < ids.length; i += 100) {
            const batch = ids.slice(i, i + 100);
            await env.VECTOR_INDEX.deleteByIds(batch);
          }
          // Delete from D1 Database
          await env.DB.prepare("DELETE FROM documents WHERE path = ?").bind(path).run();
        }

        console.log(`[DELETE-FILE] Successfully deleted ${ids.length} chunks for path: ${path}`);
        return new Response(JSON.stringify({ success: true, deletedCount: ids.length }), {
          headers: { 'Content-Type': 'application/json' }
        });
      } catch (e) {
        console.error("[DELETE-FILE ERROR] Failed to delete file chunks:", e);
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
      }
    }

    // 2. SEARCH ENDPOINT (Called by MCP server/Terminal)
    if (url.pathname === '/search' && request.method === 'GET') {
      const authHeader = request.headers.get('Authorization');
      if (authHeader !== `Bearer ${env.INGEST_TOKEN}`) {
        return new Response('Unauthorized', { status: 401 });
      }

      const query = url.searchParams.get('q');
      if (!query) return new Response('Missing query param q', { status: 400 });

      try {
        const queryText = "Represent this sentence for searching relevant passages: " + query;
        const aiResponse = await env.AI.run('@cf/baai/bge-base-en-v1.5', { text: [queryText] });
        const queryVector = aiResponse.data[0];

        const searchResults = await env.VECTOR_INDEX.query(queryVector, { topK: 8, namespace: "default" });
        const matchIds = searchResults.matches.map(m => m.id);

        if (matchIds.length === 0) {
          return new Response(JSON.stringify({ results: [] }), { headers: { 'Content-Type': 'application/json' } });
        }

        const placeholders = matchIds.map(() => '?').join(',');
        const queryStmt = `SELECT id, text, path FROM documents WHERE id IN (${placeholders})`;
        const dbResults = await env.DB.prepare(queryStmt).bind(...matchIds).all();

        const finalResults = dbResults.results.map(row => {
          const matchInfo = searchResults.matches.find(m => m.id === row.id);
          return {
            id: row.id,
            path: row.path,
            text: row.text,
            score: matchInfo ? matchInfo.score : 0
          };
        }).sort((a, b) => b.score - a.score);

        return new Response(JSON.stringify({ results: finalResults }), {
          headers: { 'Content-Type': 'application/json' }
        });

      } catch (e) {
        console.error(`[SEARCH ERROR] Search failed for query "${query}":`, e);
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
      }
    }

    // 2a. SEARCH VECTOR ENDPOINT (Allows querying Vectorize using pre-computed vectors)
    if (url.pathname === '/search-vector' && request.method === 'POST') {
      const authHeader = request.headers.get('Authorization');
      if (authHeader !== `Bearer ${env.INGEST_TOKEN}`) {
        return new Response('Unauthorized', { status: 401 });
      }

      try {
        const body = await request.json();
        const queryVector = body.vector;

        if (!Array.isArray(queryVector) || queryVector.length !== 768) {
          return new Response('Invalid vector, expected 768 floats', { status: 400 });
        }

        const topK = body.topK || 8;
        const searchResults = await env.VECTOR_INDEX.query(queryVector, { topK, namespace: "default" });
        const matchIds = searchResults.matches.map(m => m.id);

        if (matchIds.length === 0) {
          return new Response(JSON.stringify({ results: [] }), { headers: { 'Content-Type': 'application/json' } });
        }

        const placeholders = matchIds.map(() => '?').join(',');
        const queryStmt = `SELECT id, text, path FROM documents WHERE id IN (${placeholders})`;
        const dbResults = await env.DB.prepare(queryStmt).bind(...matchIds).all();

        const finalResults = dbResults.results.map(row => {
          const matchInfo = searchResults.matches.find(m => m.id === row.id);
          return {
            id: row.id,
            path: row.path,
            text: row.text,
            score: matchInfo ? matchInfo.score : 0
          };
        }).sort((a, b) => b.score - a.score);

        return new Response(JSON.stringify({ results: finalResults }), {
          headers: { 'Content-Type': 'application/json' }
        });
      } catch (e) {
        console.error("[SEARCH-VECTOR ERROR] Vector search failed:", e);
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
      }
    }

    // 2b. DIAGNOSTICS ENDPOINT (System Health Check)
    if (url.pathname === '/diagnostics' && request.method === 'GET') {
      const authHeader = request.headers.get('Authorization');
      if (authHeader !== `Bearer ${env.INGEST_TOKEN}`) {
        return new Response('Unauthorized', { status: 401 });
      }

      try {
        const docCountRes = await env.DB.prepare("SELECT COUNT(*) as count FROM documents;").first();

        let docVectorCount = null;
        try {
          const docIndexDetails = await env.VECTOR_INDEX.describe();
          docVectorCount = docIndexDetails.vectorCount;
        } catch (e) {
          docVectorCount = `Error: ${e.message}`;
        }

        return new Response(JSON.stringify({
          success: true,
          timestamp: new Date().toISOString(),
          d1: {
            documents_count: docCountRes ? docCountRes.count : 0
          },
          vectorize: {
            documents_index_count: docVectorCount
          }
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      } catch (e) {
        console.error("[DIAGNOSTICS ERROR] Diagnostics check failed:", e);
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
      }
    }

    // 2c. LOGS ENDPOINT (Retrieve Telegram message logs)
    if (url.pathname === '/logs' && request.method === 'GET') {
      const authHeader = request.headers.get('Authorization');
      if (authHeader !== `Bearer ${env.INGEST_TOKEN}`) {
        return new Response('Unauthorized', { status: 401 });
      }

      try {
        const limit = parseInt(url.searchParams.get('limit') || '20');
        const logsRes = await env.DB.prepare(
          "SELECT id, chat_id, message_id, timestamp, status, error FROM message_logs ORDER BY timestamp DESC LIMIT ?"
        ).bind(limit).all();

        return new Response(JSON.stringify({
          success: true,
          logs: logsRes.results
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      } catch (e) {
        console.error("[LOGS ERROR] Failed to fetch logs:", e);
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
      }
    }


    // 3. TELEGRAM WEBHOOK — Creates a Workflow instance for heavy lifting
    if (url.pathname === '/webhook' && request.method === 'POST') {
      try {
        const payload = await request.json();
        console.log("Webhook payload received:", JSON.stringify(payload));

        const message = payload.message;
        if (!message) {
          return new Response('OK');
        }

        const chatId = message.chat.id;
        const messageId = message.message_id;
        const userId = message.from.id;
        const messageText = message.text;

        // Security check
        if (String(userId) !== String(env.AUTHORIZED_USER_ID).trim()) {
          console.log(`Unauthorized access attempt by userId: ${userId}`);
          await sendTelegramMessage(env, chatId, `Unauthorized access. Your userId is ${userId}.`);
          return new Response('OK');
        }

        // --- FILE / IMAGE INGESTION (lightweight, stays in fetch handler) ---
        if (message.photo || message.document) {
          // Background the file processing (it's quick enough for waitUntil)
          ctx.waitUntil(handleFileIngestion(message, env, chatId, messageId));
          return new Response('OK');
        }

        // --- TEXT QUERY → Workflow ---
        if (!messageText) {
          return new Response('OK');
        }

        // Log the message as RUNNING
        await logMessageStatus(env, chatId, messageId, 'RUNNING');

        // Send initial status message
        const statusMsgId = await sendTelegramMessage(env, chatId, "🔍 Thinking...");

        // Create a durable Workflow instance for the heavy agent search loop
        try {
          const instance = await env.BRAIN_WORKFLOW.create({
            params: {
              chatId,
              messageId,
              userId,
              text: messageText,
              statusMsgId
            }
          });
          console.log(`[WORKFLOW] Created workflow instance: ${instance.id} for query: "${messageText}"`);
        } catch (workflowErr) {
          console.error("[WORKFLOW ERROR] Failed to create workflow:", workflowErr);
          await sendTelegramMessage(env, chatId, `⚠️ Failed to start processing: ${workflowErr.message}`, statusMsgId);
          await logMessageStatus(env, chatId, messageId, 'FAILED', workflowErr.message);
        }

        return new Response('OK');
      } catch (e) {
        console.error("Webhook route error:", e);
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
      }
    }

    return new Response('Not Found', { status: 404 });
  }
};


// ============================================================================
// FILE INGESTION HANDLER (for Telegram file uploads)
// ============================================================================

async function handleFileIngestion(message, env, chatId, messageId) {
  try {
    await sendTelegramMessage(env, chatId, "⏳ Received file. Processing...");
    await logMessageStatus(env, chatId, messageId, 'RUNNING');

    let fileId = null;
    let isImage = false;
    let isText = false;

    if (message.photo) {
      fileId = message.photo[message.photo.length - 1].file_id;
      isImage = true;
    } else if (message.document) {
      fileId = message.document.file_id;
      const mime = message.document.mime_type || "";
      const name = message.document.file_name || "";
      if (mime.startsWith('image/')) isImage = true;
      else if (mime.startsWith('text/') || name.endsWith('.md') || name.endsWith('.csv') || name.endsWith('.txt')) isText = true;
      else {
        await logMessageStatus(env, chatId, messageId, 'FAILED', "Unsupported file type");
        await sendTelegramMessage(env, chatId, "⚠️ Cloudflare Workers cannot natively parse complex files like PDF, Word, Excel, or PPT. Please save this file to your iCloud/OneDrive folder so your Mac can ingest it using its heavy Python libraries!");
        return;
      }
    }

    // Download file from Telegram
    const fileResp = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${fileId}`);
    const fileData = await fileResp.json();
    const filePath = fileData.result.file_path;
    const downloadResp = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${filePath}`);
    const fileBuffer = await downloadResp.arrayBuffer();

    let extractedText = "";

    if (isImage) {
      const imageArray = [...new Uint8Array(fileBuffer)];
      const visionResp = await env.AI.run('@cf/meta/llama-3.2-11b-vision-instruct', {
        prompt: "Extract all text from this image exactly as written. Return ONLY the text, nothing else.",
        image: imageArray
      });
      extractedText = visionResp.response || "";
    } else if (isText) {
      extractedText = new TextDecoder("utf-8").decode(fileBuffer);
    }

    if (!extractedText || extractedText.trim() === "") {
      await sendTelegramMessage(env, chatId, "Could not extract any text from the file.");
      return;
    }

    // Generate embedding
    const embedText = extractedText.length > 2000 ? extractedText.substring(0, 2000) : extractedText;
    const aiResponse = await env.AI.run('@cf/baai/bge-base-en-v1.5', { text: [embedText] });
    const vector = aiResponse.data[0];

    // Store
    const docId = `tg-${Date.now()}`;
    await env.VECTOR_INDEX.upsert([{ id: docId, values: vector, namespace: "default" }]);
    await env.DB.prepare(
      `INSERT INTO documents (id, text, path, modified) VALUES (?1, ?2, ?3, ?4)`
    ).bind(docId, extractedText, `Telegram Upload - ${new Date().toLocaleString('en-US', {timeZone: 'Asia/Kolkata'})}`, Date.now() / 1000).run();

    await sendTelegramMessage(env, chatId, "✅ File successfully ingested into your second brain! You can now ask questions about it.");
    await logMessageStatus(env, chatId, messageId, 'SUCCESS');
  } catch (e) {
    console.error(e);
    await logMessageStatus(env, chatId, messageId, 'FAILED', e.message);
    await sendTelegramMessage(env, chatId, "Failed to process file.");
  }
}


// ============================================================================
// AGENT SYSTEM PROMPT BUILDER
// ============================================================================

function buildAgentPrompt(datesContext, preSearchResultText) {
  return `You are BrainBot, Jay's autonomous AI search agent, powered by moonshot-k2.6. You operate as the reasoning core of Jay's personal Second Brain.

PIPELINE POSITION & SPECIFIC TASK:
1. You are running inside a durable, unlimited-time execution pipeline (Cloudflare Workflows).
2. Your specific task is to find the absolute truth (exact values, dates, counts, names, salaries, etc.) for Jay's query.
3. You have access to a SQL relational database of document chunks, a vector search engine, and a tool to fetch file contents.

YOUR AUTONOMY & MINDSET:
- **Maximum Autonomy**: You have up to 7 search/reasoning steps. You are authorized to search, read, pivot, query synonyms, and cross-reference as much as necessary. Do NOT rush. Accuracy and completeness are 100x more important than speed.
- **Doubt and Verification**: Never assume. If you find a chunk saying "Operations Officer", and the user asked for "Operations Manager", verify if they refer to the same thing in context (e.g. they both belong to "Hospice"). If a salary is asked, do not assume or extrapolate; fetch the exact record and verify the columns.
- **Spreadsheet Structure Strategy**:
  - Spreadsheet rows are indexed as structured key-value lines: \`File: name | Sheet: sheet, Row X -> Column1: Value1 | Column2: Value2...\`.
  - Empty cells are omitted. Key-value pairs represent headers and values.
  - Pay attention to financial columns like \`CTC\`, \`Basic\`, \`Gross\`, \`Budgeted Cost\`, \`Annual CTC\`, etc., when asked for "salary" or "cost".
  - If a file path is found, search within it using \`searchFileContent\` with BROAD, SINGLE-WORD keywords (e.g. "Operations", "Hospice", "Salary", or the person's name) rather than complex phrases. If the first term yields nothing, try synonyms.

Date Context:
${datesContext}

Pre-retrieved Database Context & Promising Files:
${preSearchResultText}

Available Actions:
1. {"action": "vectorSearch", "params": {"query": "<query>"}}
   - Semantic vector search. Excellent for finding relevant files, sheets, or topics when the user's phrasing is conceptual.
2. {"action": "filePathSearch", "params": {"term": "<word>"}}
   - Search for files whose paths/names contain this keyword (e.g. "hospice", "viva", "ticket", "invoice").
3. {"action": "keywordSearch", "params": {"term": "<word>"}}
   - Direct SQL wildcard search inside document contents (uses SQL LIKE). Best for unique terms or specific ids.
4. {"action": "fetchFileContent", "params": {"path": "<absolute_path>"}}
   - Retrieve the FULL text content of a specific file. Use this to read the complete document when you need all the details.
5. {"action": "searchFileContent", "params": {"path": "<absolute_path>", "term": "<word>"}}
   - Search within a specific file for rows containing a keyword. Essential for filtering large spreadsheets or logs. Use SINGLE, BROAD keywords.
6. {"action": "respond", "params": {"answer": "<HTML formatted response>"}}
   - Answer Jay directly. Summarize your findings clearly. Show your step-by-step reasoning or mathematical calculations. Use Telegram HTML formatting (<b>bold</b>, <i>italics</i>, <code>code</code>).

SEARCH & RETRIEVAL STRATEGY:
- If a direct term search fails, try synonyms or related concepts (e.g., if "Operations Manager" yields no hits, search for "Operations", "Manager", "Director", "Officer", or "Staff").
- If the user asks for a calculation (e.g. "Operations Manager's salary"), find the row(s), retrieve all components (Basic, HRA, Gross, CTC, etc.), and list them. Show calculations clearly.
- Output ONLY valid JSON:
{
  "thought": "<brief 1-2 sentence thought detailing your search plan and reasoning>",
  "action": "<action_name>",
  "params": {...}
}`;
}


// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

async function sendTelegramMessage(env, chatId, text, editMessageId = null) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    console.error("TELEGRAM_BOT_TOKEN is undefined or empty!");
    throw new Error("TELEGRAM_BOT_TOKEN is not configured.");
  }

  const htmlText = markdownToHTML(text);
  const safeText = escapeTelegramHTML(htmlText);

  const MAX_MSG_LEN = 4096;
  const chunks = [];
  if (safeText.length <= MAX_MSG_LEN) {
    chunks.push(safeText);
  } else {
    let remaining = safeText;
    while (remaining.length > 0) {
      if (remaining.length <= MAX_MSG_LEN) {
        chunks.push(remaining);
        break;
      }
      let splitIdx = remaining.lastIndexOf('\n', MAX_MSG_LEN);
      if (splitIdx <= 0) splitIdx = MAX_MSG_LEN;
      chunks.push(remaining.substring(0, splitIdx));
      remaining = remaining.substring(splitIdx).trimStart();
    }
  }

  let firstMsgId = editMessageId;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    let resp;
    let usedEdit = false;

    if (i === 0 && editMessageId) {
      const editUrl = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/editMessageText`;
      resp = await fetch(editUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: editMessageId,
          text: chunk,
          parse_mode: 'HTML'
        })
      });

      if (resp.ok) {
        usedEdit = true;
        const resJson = await resp.json();
        if (resJson.result) {
          firstMsgId = resJson.result.message_id;
        }
      } else {
        console.warn(`Failed to edit message ${editMessageId}: ${await resp.text()}. Falling back to sending a new message.`);
      }
    }

    if (!usedEdit) {
      const sendUrl = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
      resp = await fetch(sendUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: chunk,
          parse_mode: 'HTML'
        })
      });

      if (resp.ok) {
        const resJson = await resp.json();
        if (resJson.result && (!firstMsgId || i === 0)) {
          firstMsgId = resJson.result.message_id;
        }
      }
    }

    if (!resp.ok) {
      console.warn(`Telegram send/edit failed. Retrying chunk in plain text...`);
      const plainChunk = chunk.replace(/<[^>]*>/g, '');
      const fallbackUrl = usedEdit
        ? `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/editMessageText`
        : `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;

      const fallbackPayload = {
        chat_id: chatId,
        text: plainChunk
      };
      if (usedEdit) {
        fallbackPayload.message_id = editMessageId;
      }

      resp = await fetch(fallbackUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fallbackPayload)
      });

      if (!resp.ok) {
        const errorBody = await resp.text();
        console.error(`Telegram plain text fallback failed: ${errorBody}`);
        throw new Error(`Telegram API error (plain text fallback): ${resp.status} - ${errorBody}`);
      } else {
        const resJson = await resp.json();
        if (resJson.result && (!firstMsgId || i === 0)) {
          firstMsgId = resJson.result.message_id;
        }
      }
    }
  }

  return firstMsgId;
}

async function vectorSearch(env, query, topK = 12) {
  const queryText = "Represent this sentence for searching relevant passages: " + query;
  const aiResponse = await env.AI.run('@cf/baai/bge-base-en-v1.5', { text: [queryText] });
  const queryVector = aiResponse.data[0];
  const searchResults = await env.VECTOR_INDEX.query(queryVector, { topK, namespace: "default" });
  const matchIds = searchResults.matches.map(m => m.id);

  if (matchIds.length === 0) return [];

  const placeholders = matchIds.map(() => '?').join(',');
  const queryStmt = `SELECT id, text, path, modified FROM documents WHERE id IN (${placeholders})`;
  const dbResults = await env.DB.prepare(queryStmt).bind(...matchIds).all();

  return dbResults.results.map(row => {
    const matchInfo = searchResults.matches.find(m => m.id === row.id);
    return {
      id: row.id,
      path: row.path,
      text: row.text,
      score: matchInfo ? matchInfo.score : 0,
      modified: row.modified
    };
  }).sort((a, b) => b.score - a.score);
}

async function filePathSearch(env, term) {
  const queryStmt = `SELECT path, COUNT(*) as count, MIN(modified) as modified FROM documents WHERE path LIKE ? GROUP BY path LIMIT 15`;
  const dbResults = await env.DB.prepare(queryStmt).bind(`%${term}%`).all();
  return dbResults.results;
}

async function keywordSearch(env, term) {
  const queryStmt = `SELECT id, path, text, modified FROM documents WHERE text LIKE ? LIMIT 15`;
  const dbResults = await env.DB.prepare(queryStmt).bind(`%${term}%`).all();
  return dbResults.results;
}

async function fetchFileContent(env, path, maxChars = 50000) {
  const queryStmt = `SELECT id, text FROM documents WHERE path = ?`;
  const dbResults = await env.DB.prepare(queryStmt).bind(path).all();
  if (!dbResults.results || dbResults.results.length === 0) {
    return "(No content found for this file path)";
  }

  const rows = dbResults.results;

  rows.sort((a, b) => {
    const idxA = parseInt(a.id.split('-').pop()) || 0;
    const idxB = parseInt(b.id.split('-').pop()) || 0;
    return idxA - idxB;
  });

  let fullText = "";
  for (const r of rows) {
    if (fullText.length + r.text.length > maxChars) {
      fullText += r.text.substring(0, maxChars - fullText.length) + "\n...[TRUNCATED due to length limits]...";
      break;
    }
    fullText += r.text + "\n";
  }
  return fullText;
}


async function searchFileContent(env, path, term) {
  const queryStmt = `SELECT id, text FROM documents WHERE path = ? AND text LIKE ? LIMIT 15`;
  const dbResults = await env.DB.prepare(queryStmt).bind(path, `%${term}%`).all();
  if (!dbResults.results || dbResults.results.length === 0) {
    return "(No matching content found for this keyword in the file)";
  }
  return dbResults.results.map(r => r.text).join("\n---\n");
}

async function synthesizeAnswer(env, query, contextText, datesContext) {
  const currentLocalTimeStr = new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata', dateStyle: 'full', timeStyle: 'long' });
  const systemPrompt = `You are a personal AI assistant named BrainBot, serving Jay. You are talking to Jay through Telegram.
You are provided with relevant context retrieved from Jay's personal database.
=== PERSONAL DOCUMENTS RETRIEVED ===
${contextText}

Guidelines:
- Act as a highly intelligent, analytical, and friendly personal assistant. Talk directly to Jay.
- DO NOT just repeat or narrate the retrieved data. Perform the requested analysis, calculations, comparisons, or logic on it first.
- If Jay asks to calculate a salary, find a date, compare figures, or extract specific stats, perform those math operations and calculations yourself. Show your step-by-step reasoning or calculation clearly in a structured format.
- If the retrieved documents contain structured tables (e.g., pipe-separated values like 'Name | Role | Salary'), parse them carefully to extract the precise rows/values needed, sum/average them if appropriate, and format the output beautifully.
- Synthesize a final, clear, and direct answer with the resolved analysis.
- Format all your output using Telegram HTML styling (<b>bold</b>, <i>italics</i>, <code>code</code>). Never use markdown stars.
- Do not use raw '<', '>', or '&' characters in your narrative text; use HTML entities or text words to prevent Telegram HTML parsing errors.`;

  const prompt = `Current Local Time: ${currentLocalTimeStr} (Indian Standard Time)\n\nQuestion: ${query}`;

  const llmResponse = await env.AI.run('@cf/zai-org/glm-4.7-flash', {
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: prompt }
    ],
    max_tokens: 4096,
    temperature: 0.2,
    top_p: 0.85
  });

  let answer = "Sorry, I couldn't generate an answer.";
  if (llmResponse && llmResponse.response) {
    answer = llmResponse.response;
  } else if (llmResponse && llmResponse.choices && llmResponse.choices.length > 0) {
    answer = llmResponse.choices[0].message?.content || answer;
  }
  return answer;
}

function markdownToHTML(text) {
  let html = text;
  html = html.replace(/```(?:[a-zA-Z0-9#+-]+)?\n([\s\S]*?)\n```/g, '<pre>$1</pre>');
  html = html.replace(/```([\s\S]*?)```/g, '<pre>$1</pre>');
  html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  html = html.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  html = html.replace(/\*([^*]+)\*/g, '<i>$1</i>');
  html = html.replace(/(^|\s)_([^_]+)_(?=\s|$|[.,!?;:])/g, '$1<i>$2</i>');
  return html;
}

function escapeTelegramHTML(text) {
  let safe = text.replace(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;)/g, '&amp;');
  const validTagRegex = /<\/?(b|strong|i|em|u|s|strike|del|tg-spoiler|code|pre)(?:\s[^>]*)?>|<\/?span(?:\s+class=["']tg-spoiler["'])?>|<\/?a(?:\s+href=["'][^"']*["'])?>/i;

  return safe.replace(/<[^>]*>?/g, (match) => {
    if (match.startsWith('<') && match.endsWith('>')) {
      if (validTagRegex.test(match)) {
        return match;
      }
    }
    return match.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  });
}

async function logMessageStatus(env, chatId, messageId, status, error = null) {
  const logId = `${chatId}-${messageId}`;
  const timestamp = new Date().toISOString();
  try {
    await env.DB.prepare(
      `INSERT INTO message_logs (id, chat_id, message_id, timestamp, status, error)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(id) DO UPDATE SET status=excluded.status, error=excluded.error, timestamp=excluded.timestamp`
    ).bind(logId, chatId, messageId, timestamp, status, error).run();
    console.log(`[LOG] Logged message ${logId} as ${status}.`);
  } catch (logErr) {
    console.error(`[LOG ERROR] Failed to write message log to D1:`, logErr);
  }
}
