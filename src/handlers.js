// ============================================================================
// MERIDIAN — HTTP HANDLERS & SHARED HELPERS
// ============================================================================
// This module holds everything that does NOT need the `cloudflare:workers`
// runtime import, so it can be loaded directly under plain Node for tests.
// The Workflow class (which does need that import) lives in src/index.js and
// re-exports this module's default fetch handler.
// ============================================================================

// ---- Bounded limits -------------------------------------------------------
// Kept in one place so every route enforces the same ceilings. Values are
// generous relative to normal usage (see instructions.md ingestion pipeline)
// but bound worst-case memory/DB/LLM-prompt blowup from a malformed or
// hostile request.
export const LIMITS = {
  VECTOR_DIM: 768,
  MAX_INGEST_BODY_BYTES: 10 * 1024 * 1024, // 10 MB
  MAX_INGEST_BATCH_SIZE: 200, // chunks per /ingest call (indexer sends sub-batches of 50)
  MAX_CHUNK_TEXT_LENGTH: 50000, // matches fetchFileContent's default read size
  MAX_ID_LENGTH: 512,
  MAX_PATH_LENGTH: 2048,
  MAX_TOPK: 50,
  MAX_QUERY_LENGTH: 2000,
  MAX_LOGS_LIMIT: 100,
  MAX_WEBHOOK_BODY_BYTES: 2 * 1024 * 1024, // 2 MB (file bytes come from Telegram's file API, not the webhook body)
  MAX_TELEGRAM_TEXT_LENGTH: 8000,
  MAX_WORKFLOW_QUERY_LENGTH: 4000,
  MAX_HISTORY_CHARS: 30000, // cumulative agent-loop prompt budget
  MAX_ACTION_RESULT_CHARS: 6000, // per-step truncation of tool output before it re-enters the prompt
  MAX_FILE_INGEST_TEXT: 200000, // cap stored text extracted from a single Telegram upload
};

export class ValidationError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'ValidationError';
    this.status = status;
  }
}

// ---- Response helpers -------------------------------------------------------

export function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function jsonError(status, message) {
  return jsonResponse(status, { error: message });
}

export function methodNotAllowed(allowed) {
  return new Response(JSON.stringify({ error: 'Method not allowed' }), {
    status: 405,
    headers: { 'Content-Type': 'application/json', Allow: allowed.join(', ') },
  });
}

// ---- Auth -------------------------------------------------------------------
// Constant-time comparison so a valid bearer token can't be brute-forced via
// response-time differences. This is a self-hosted, single-user deployment —
// this is deliberately simple rather than a general credential system.
function timingSafeEqualStrings(a, b) {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  const len = Math.max(aBytes.length, bBytes.length, 1);
  let mismatch = aBytes.length === bBytes.length ? 0 : 1;
  for (let i = 0; i < len; i++) {
    const x = i < aBytes.length ? aBytes[i] : 0;
    const y = i < bBytes.length ? bBytes[i] : 0;
    mismatch |= x ^ y;
  }
  return mismatch === 0;
}

// Returns true only if env.INGEST_TOKEN is configured AND the request's
// Authorization header carries a matching, non-empty bearer token. An unset
// secret never authorizes — guards against the `Bearer ${undefined}` ===
// `Bearer undefined` bypass that occurs if the token is misconfigured.
export function isAuthorized(request, env) {
  if (!env.INGEST_TOKEN || typeof env.INGEST_TOKEN !== 'string') return false;
  const authHeader = request.headers.get('Authorization') || '';
  const prefix = 'Bearer ';
  if (!authHeader.startsWith(prefix)) return false;
  const token = authHeader.slice(prefix.length).trim();
  if (!token) return false;
  return timingSafeEqualStrings(token, env.INGEST_TOKEN);
}

function requireAuth(request, env) {
  if (!isAuthorized(request, env)) {
    throw new ValidationError('Unauthorized', 401);
  }
}

// Strips any configured secret values out of a string before it is ever
// logged, stored, or returned — defense in depth in case an upstream error
// message happens to echo back a header or config value.
export function redactSecrets(str, env) {
  if (typeof str !== 'string' || !str) return str;
  let out = str;
  for (const key of ['INGEST_TOKEN', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET']) {
    const val = env[key];
    if (typeof val === 'string' && val.length >= 6 && out.includes(val)) {
      out = out.split(val).join('[REDACTED]');
    }
  }
  return out;
}

// ---- Body parsing / validation ----------------------------------------------

export async function parseJsonBody(request, maxBytes) {
  const contentLength = request.headers.get('content-length');
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new ValidationError('Payload too large');
  }
  const text = await request.text();
  if (text.length > maxBytes) {
    throw new ValidationError('Payload too large');
  }
  if (!text) {
    throw new ValidationError('Malformed JSON');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError('Malformed JSON');
  }
}

export function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function isValidVector(vec, dim = LIMITS.VECTOR_DIM) {
  return (
    Array.isArray(vec) &&
    vec.length === dim &&
    vec.every((n) => typeof n === 'number' && Number.isFinite(n))
  );
}

function isNonEmptyString(v, maxLen) {
  return typeof v === 'string' && v.length > 0 && v.length <= maxLen;
}

function validateChunk(chunk, index) {
  if (!chunk || typeof chunk !== 'object') {
    throw new ValidationError(`Invalid chunk at index ${index}`);
  }
  if (!isNonEmptyString(chunk.id, LIMITS.MAX_ID_LENGTH)) {
    throw new ValidationError(`Invalid or missing id at index ${index}`);
  }
  if (typeof chunk.text !== 'string' || chunk.text.length > LIMITS.MAX_CHUNK_TEXT_LENGTH) {
    throw new ValidationError(`Invalid or oversized text at index ${index}`);
  }
  if (!isNonEmptyString(chunk.path, LIMITS.MAX_PATH_LENGTH)) {
    throw new ValidationError(`Invalid or missing path at index ${index}`);
  }
  if (typeof chunk.modified !== 'number' || !Number.isFinite(chunk.modified)) {
    throw new ValidationError(`Invalid or missing modified timestamp at index ${index}`);
  }
  if (!isValidVector(chunk.vector)) {
    throw new ValidationError(`Vector at index ${index} must be an array of ${LIMITS.VECTOR_DIM} finite numbers`);
  }
}

// ---- Routes -------------------------------------------------------------

async function handleIngest(request, env) {
  requireAuth(request, env);
  const body = await parseJsonBody(request, LIMITS.MAX_INGEST_BODY_BYTES);

  if (!Array.isArray(body) || body.length === 0) {
    throw new ValidationError('Invalid payload: expected a non-empty array of chunks');
  }
  if (body.length > LIMITS.MAX_INGEST_BATCH_SIZE) {
    throw new ValidationError(`Batch too large: max ${LIMITS.MAX_INGEST_BATCH_SIZE} chunks per request`);
  }
  body.forEach(validateChunk);

  // D1 first: a document row without a vector is merely unsearchable by
  // similarity (harmless). A Vectorize entry without a D1 row is a
  // dangling match that would surface in results and resolve to nothing.
  // Writing D1 first avoids ever creating that dangling state.
  const stmts = body.map((chunk) =>
    env.DB.prepare(
      `INSERT INTO documents (id, text, path, modified)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(id) DO UPDATE SET text=excluded.text, modified=excluded.modified`
    ).bind(chunk.id, chunk.text, chunk.path, chunk.modified)
  );
  await env.DB.batch(stmts);

  const vectorsToInsert = body.map((chunk) => ({
    id: chunk.id,
    values: chunk.vector,
    namespace: 'default',
  }));
  await env.VECTOR_INDEX.upsert(vectorsToInsert);

  console.log(`[INGEST] Ingested batch of ${body.length} document chunks.`);
  return jsonResponse(200, { success: true, inserted: body.length });
}

async function handleDeleteFile(request, env) {
  requireAuth(request, env);
  const body = await parseJsonBody(request, LIMITS.MAX_INGEST_BODY_BYTES);
  const { path } = body || {};
  if (!isNonEmptyString(path, LIMITS.MAX_PATH_LENGTH)) {
    throw new ValidationError('Missing or invalid path');
  }

  const existingDocs = await env.DB.prepare('SELECT id FROM documents WHERE path = ?').bind(path).all();
  const ids = existingDocs.results.map((r) => r.id);

  if (ids.length > 0) {
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      await env.VECTOR_INDEX.deleteByIds(batch);
    }
    await env.DB.prepare('DELETE FROM documents WHERE path = ?').bind(path).run();
  }

  console.log(`[DELETE-FILE] Deleted ${ids.length} chunks.`);
  return jsonResponse(200, { success: true, deletedCount: ids.length });
}

async function resolveVectorMatches(env, searchResults) {
  const matchIds = searchResults.matches.map((m) => m.id);
  if (matchIds.length === 0) return [];

  const placeholders = matchIds.map(() => '?').join(',');
  const queryStmt = `SELECT id, text, path FROM documents WHERE id IN (${placeholders})`;
  const dbResults = await env.DB.prepare(queryStmt).bind(...matchIds).all();

  return dbResults.results
    .map((row) => {
      const matchInfo = searchResults.matches.find((m) => m.id === row.id);
      return { id: row.id, path: row.path, text: row.text, score: matchInfo ? matchInfo.score : 0 };
    })
    .sort((a, b) => b.score - a.score);
}

async function handleSearch(request, env, url) {
  requireAuth(request, env);
  const query = url.searchParams.get('q');
  if (!isNonEmptyString(query, LIMITS.MAX_QUERY_LENGTH)) {
    throw new ValidationError('Missing or invalid query param q');
  }

  const queryText = 'Represent this sentence for searching relevant passages: ' + query;
  const aiResponse = await env.AI.run('@cf/baai/bge-base-en-v1.5', { text: [queryText] });
  const queryVector = aiResponse.data[0];

  const searchResults = await env.VECTOR_INDEX.query(queryVector, { topK: 8, namespace: 'default' });
  const finalResults = await resolveVectorMatches(env, searchResults);
  return jsonResponse(200, { results: finalResults });
}

async function handleSearchVector(request, env) {
  requireAuth(request, env);
  const body = await parseJsonBody(request, LIMITS.MAX_INGEST_BODY_BYTES);
  const queryVector = body?.vector;

  if (!isValidVector(queryVector)) {
    throw new ValidationError(`Invalid vector: expected an array of ${LIMITS.VECTOR_DIM} finite numbers`);
  }
  const topK = clampInt(body.topK, 1, LIMITS.MAX_TOPK, 8);

  const searchResults = await env.VECTOR_INDEX.query(queryVector, { topK, namespace: 'default' });
  const finalResults = await resolveVectorMatches(env, searchResults);
  return jsonResponse(200, { results: finalResults });
}

async function handleDiagnostics(request, env) {
  requireAuth(request, env);
  const docCountRes = await env.DB.prepare('SELECT COUNT(*) as count FROM documents;').first();

  let docVectorCount = null;
  try {
    const docIndexDetails = await env.VECTOR_INDEX.describe();
    docVectorCount = docIndexDetails.vectorCount;
  } catch (e) {
    console.error('[DIAGNOSTICS] Vectorize describe() failed:', e);
    docVectorCount = null;
  }

  return jsonResponse(200, {
    success: true,
    timestamp: new Date().toISOString(),
    d1: { documents_count: docCountRes ? docCountRes.count : 0 },
    vectorize: { documents_index_count: docVectorCount },
  });
}

async function handleLogs(request, env, url) {
  requireAuth(request, env);
  const limit = clampInt(url.searchParams.get('limit'), 1, LIMITS.MAX_LOGS_LIMIT, 20);
  const logsRes = await env.DB.prepare(
    'SELECT id, chat_id, message_id, timestamp, status, error FROM message_logs ORDER BY timestamp DESC LIMIT ?'
  ).bind(limit).all();

  return jsonResponse(200, {
    success: true,
    logs: logsRes.results.map((row) => ({ ...row, error: redactSecrets(row.error, env) })),
  });
}

async function handleWebhook(request, env, url, ctx) {
  // Optional Telegram secret-token validation (see SECURITY.md). Only
  // enforced when TELEGRAM_WEBHOOK_SECRET is configured, so existing
  // deployments that haven't set it up keep working unchanged.
  if (env.TELEGRAM_WEBHOOK_SECRET) {
    const provided = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
    if (!timingSafeEqualStrings(provided, env.TELEGRAM_WEBHOOK_SECRET)) {
      // Telegram doesn't care about the response; return 200 so it doesn't retry-storm us.
      return new Response('OK');
    }
  }

  const body = await parseJsonBody(request, LIMITS.MAX_WEBHOOK_BODY_BYTES);
  console.log('[WEBHOOK] Update received');

  const message = body.message;
  if (!message) {
    return new Response('OK');
  }

  const chatId = message.chat?.id;
  const messageId = message.message_id;
  const userId = message.from?.id;
  const messageText = typeof message.text === 'string' ? message.text.slice(0, LIMITS.MAX_TELEGRAM_TEXT_LENGTH) : message.text;

  if (chatId === undefined || messageId === undefined || userId === undefined) {
    return new Response('OK');
  }

  // Authorization check. Never echo the sender's ID or any other
  // identifying detail back to an unauthorized chat — silently drop it.
  if (String(userId) !== String(env.AUTHORIZED_USER_ID || '').trim()) {
    console.log('[WEBHOOK] Rejected message from unauthorized sender');
    return new Response('OK');
  }

  if (message.photo || message.document) {
    ctx.waitUntil(handleFileIngestion(message, env, chatId, messageId));
    return new Response('OK');
  }

  if (!messageText) {
    return new Response('OK');
  }

  await logMessageStatus(env, chatId, messageId, 'RUNNING');
  const statusMsgId = await sendTelegramMessage(env, chatId, '🔍 Thinking...');

  try {
    const instance = await env.BRAIN_WORKFLOW.create({
      params: { chatId, messageId, userId, text: messageText, statusMsgId },
    });
    console.log(`[WORKFLOW] Created workflow instance: ${instance.id}`);
  } catch (workflowErr) {
    console.error('[WORKFLOW ERROR] Failed to create workflow:', workflowErr);
    await sendTelegramMessage(env, chatId, '⚠️ Failed to start processing. Please try again.', statusMsgId);
    await logMessageStatus(env, chatId, messageId, 'FAILED', 'Failed to create workflow instance');
  }

  return new Response('OK');
}

// ============================================================================
// FILE INGESTION HANDLER (for Telegram file uploads)
// ============================================================================

export async function handleFileIngestion(message, env, chatId, messageId) {
  try {
    await sendTelegramMessage(env, chatId, '⏳ Received file. Processing...');
    await logMessageStatus(env, chatId, messageId, 'RUNNING');

    let fileId = null;
    let isImage = false;
    let isText = false;

    if (message.photo) {
      fileId = message.photo[message.photo.length - 1].file_id;
      isImage = true;
    } else if (message.document) {
      fileId = message.document.file_id;
      const mime = message.document.mime_type || '';
      const name = message.document.file_name || '';
      if (mime.startsWith('image/')) isImage = true;
      else if (mime.startsWith('text/') || name.endsWith('.md') || name.endsWith('.csv') || name.endsWith('.txt')) isText = true;
      else {
        await logMessageStatus(env, chatId, messageId, 'FAILED', 'Unsupported file type');
        await sendTelegramMessage(env, chatId, '⚠️ Cloudflare Workers cannot natively parse complex files like PDF, Word, Excel, or PPT. Please save this file to your iCloud/OneDrive folder so your Mac can ingest it using its heavy Python libraries!');
        return;
      }
    }

    const fileResp = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${fileId}`);
    const fileData = await fileResp.json();
    const filePath = fileData.result?.file_path;
    if (!filePath) {
      await sendTelegramMessage(env, chatId, 'Failed to retrieve file from Telegram.');
      await logMessageStatus(env, chatId, messageId, 'FAILED', 'Telegram getFile returned no path');
      return;
    }
    const downloadResp = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${filePath}`);
    const fileBuffer = await downloadResp.arrayBuffer();

    let extractedText = '';

    if (isImage) {
      const imageArray = [...new Uint8Array(fileBuffer)];
      const visionResp = await env.AI.run('@cf/meta/llama-3.2-11b-vision-instruct', {
        prompt: 'Extract all text from this image exactly as written. Return ONLY the text, nothing else.',
        image: imageArray,
      });
      extractedText = visionResp.response || '';
    } else if (isText) {
      extractedText = new TextDecoder('utf-8').decode(fileBuffer);
    }

    if (!extractedText || extractedText.trim() === '') {
      await sendTelegramMessage(env, chatId, 'Could not extract any text from the file.');
      return;
    }
    if (extractedText.length > LIMITS.MAX_FILE_INGEST_TEXT) {
      extractedText = extractedText.slice(0, LIMITS.MAX_FILE_INGEST_TEXT);
    }

    const embedText = extractedText.length > 2000 ? extractedText.substring(0, 2000) : extractedText;
    const aiResponse = await env.AI.run('@cf/baai/bge-base-en-v1.5', { text: [embedText] });
    const vector = aiResponse.data[0];

    // Derived (not random) id: a redelivered Telegram update for the same
    // message reuses the same id, so the upsert/ON CONFLICT below is
    // idempotent instead of creating a duplicate document on every retry.
    const docId = `tg-${chatId}-${messageId}`;
    await env.DB.prepare(
      `INSERT INTO documents (id, text, path, modified) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(id) DO UPDATE SET text=excluded.text, modified=excluded.modified`
    ).bind(docId, extractedText, `Telegram Upload - ${new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })}`, Date.now() / 1000).run();
    await env.VECTOR_INDEX.upsert([{ id: docId, values: vector, namespace: 'default' }]);

    await sendTelegramMessage(env, chatId, '✅ File successfully ingested into your second brain! You can now ask questions about it.');
    await logMessageStatus(env, chatId, messageId, 'SUCCESS');
  } catch (e) {
    console.error('[FILE INGESTION ERROR]', e);
    await logMessageStatus(env, chatId, messageId, 'FAILED', 'File ingestion failed');
    await sendTelegramMessage(env, chatId, 'Failed to process file.');
  }
}

// ============================================================================
// AGENT SYSTEM PROMPT BUILDER
// ============================================================================

export function buildAgentPrompt(datesContext, preSearchResultText) {
  return `You are BrainBot, Jay's autonomous AI search agent. You operate as the reasoning core of Jay's personal Second Brain.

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
   - Retrieve the FULL text content of a specific file (up to 50,000 characters). Use this to read the complete document when you need all the details.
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

export async function sendTelegramMessage(env, chatId, text, editMessageId = null) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    console.error('TELEGRAM_BOT_TOKEN is undefined or empty!');
    throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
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
        body: JSON.stringify({ chat_id: chatId, message_id: editMessageId, text: chunk, parse_mode: 'HTML' }),
      });

      if (resp.ok) {
        usedEdit = true;
        const resJson = await resp.json();
        if (resJson.result) firstMsgId = resJson.result.message_id;
      } else {
        console.warn(`Failed to edit message ${editMessageId}. Falling back to sending a new message.`);
      }
    }

    if (!usedEdit) {
      const sendUrl = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
      resp = await fetch(sendUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: chunk, parse_mode: 'HTML' }),
      });

      if (resp.ok) {
        const resJson = await resp.json();
        if (resJson.result && (!firstMsgId || i === 0)) firstMsgId = resJson.result.message_id;
      }
    }

    if (!resp.ok) {
      console.warn('Telegram send/edit failed. Retrying chunk in plain text...');
      const plainChunk = chunk.replace(/<[^>]*>/g, '');
      const fallbackUrl = usedEdit
        ? `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/editMessageText`
        : `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;

      const fallbackPayload = { chat_id: chatId, text: plainChunk };
      if (usedEdit) fallbackPayload.message_id = editMessageId;

      resp = await fetch(fallbackUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fallbackPayload),
      });

      if (!resp.ok) {
        console.error(`Telegram plain text fallback failed with status ${resp.status}`);
        throw new Error(`Telegram API error: ${resp.status}`);
      } else {
        const resJson = await resp.json();
        if (resJson.result && (!firstMsgId || i === 0)) firstMsgId = resJson.result.message_id;
      }
    }
  }

  return firstMsgId;
}

export async function vectorSearch(env, query, topK = 12) {
  const boundedQuery = String(query).slice(0, LIMITS.MAX_WORKFLOW_QUERY_LENGTH);
  const queryText = 'Represent this sentence for searching relevant passages: ' + boundedQuery;
  const aiResponse = await env.AI.run('@cf/baai/bge-base-en-v1.5', { text: [queryText] });
  const queryVector = aiResponse.data[0];
  const searchResults = await env.VECTOR_INDEX.query(queryVector, { topK, namespace: 'default' });
  const matchIds = searchResults.matches.map((m) => m.id);

  if (matchIds.length === 0) return [];

  const placeholders = matchIds.map(() => '?').join(',');
  const queryStmt = `SELECT id, text, path, modified FROM documents WHERE id IN (${placeholders})`;
  const dbResults = await env.DB.prepare(queryStmt).bind(...matchIds).all();

  return dbResults.results
    .map((row) => {
      const matchInfo = searchResults.matches.find((m) => m.id === row.id);
      return { id: row.id, path: row.path, text: row.text, score: matchInfo ? matchInfo.score : 0, modified: row.modified };
    })
    .sort((a, b) => b.score - a.score);
}

export async function filePathSearch(env, term) {
  const boundedTerm = String(term).slice(0, LIMITS.MAX_PATH_LENGTH);
  const queryStmt = `SELECT path, COUNT(*) as count, MIN(modified) as modified FROM documents WHERE path LIKE ? GROUP BY path LIMIT 15`;
  const dbResults = await env.DB.prepare(queryStmt).bind(`%${boundedTerm}%`).all();
  return dbResults.results;
}

export async function keywordSearch(env, term) {
  const boundedTerm = String(term).slice(0, LIMITS.MAX_QUERY_LENGTH);
  const queryStmt = `SELECT id, path, text, modified FROM documents WHERE text LIKE ? LIMIT 15`;
  const dbResults = await env.DB.prepare(queryStmt).bind(`%${boundedTerm}%`).all();
  return dbResults.results;
}

export async function fetchFileContent(env, path, maxChars = 50000) {
  const queryStmt = `SELECT id, text FROM documents WHERE path = ?`;
  const dbResults = await env.DB.prepare(queryStmt).bind(path).all();
  if (!dbResults.results || dbResults.results.length === 0) {
    return '(No content found for this file path)';
  }

  const rows = dbResults.results;
  rows.sort((a, b) => {
    const idxA = parseInt(a.id.split('-').pop()) || 0;
    const idxB = parseInt(b.id.split('-').pop()) || 0;
    return idxA - idxB;
  });

  let fullText = '';
  for (const r of rows) {
    if (fullText.length + r.text.length > maxChars) {
      fullText += r.text.substring(0, maxChars - fullText.length) + '\n...[TRUNCATED due to length limits]...';
      break;
    }
    fullText += r.text + '\n';
  }
  return fullText;
}

export async function searchFileContent(env, path, term) {
  const boundedTerm = String(term).slice(0, LIMITS.MAX_QUERY_LENGTH);
  const queryStmt = `SELECT id, text FROM documents WHERE path = ? AND text LIKE ? LIMIT 15`;
  const dbResults = await env.DB.prepare(queryStmt).bind(path, `%${boundedTerm}%`).all();
  if (!dbResults.results || dbResults.results.length === 0) {
    return '(No matching content found for this keyword in the file)';
  }
  return dbResults.results.map((r) => r.text).join('\n---\n');
}

export async function synthesizeAnswer(env, query, contextText, datesContext) {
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
      { role: 'user', content: prompt },
    ],
    max_tokens: 4096,
    temperature: 0.2,
    top_p: 0.85,
  });

  let answer = "Sorry, I couldn't generate an answer.";
  if (llmResponse && llmResponse.response) {
    answer = llmResponse.response;
  } else if (llmResponse && llmResponse.choices && llmResponse.choices.length > 0) {
    answer = llmResponse.choices[0].message?.content || answer;
  }
  return answer;
}

export function markdownToHTML(text) {
  let html = text;
  html = html.replace(/```(?:[a-zA-Z0-9#+-]+)?\n([\s\S]*?)\n```/g, '<pre>$1</pre>');
  html = html.replace(/```([\s\S]*?)```/g, '<pre>$1</pre>');
  html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  html = html.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  html = html.replace(/\*([^*]+)\*/g, '<i>$1</i>');
  html = html.replace(/(^|\s)_([^_]+)_(?=\s|$|[.,!?;:])/g, '$1<i>$2</i>');
  return html;
}

export function escapeTelegramHTML(text) {
  let safe = text.replace(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;)/g, '&amp;');
  const validTagRegex = /<\/?(b|strong|i|em|u|s|strike|del|tg-spoiler|code|pre)(?:\s[^>]*)?>|<\/?span(?:\s+class=["']tg-spoiler["'])?>|<\/?a(?:\s+href=["'][^"']*["'])?>/i;

  return safe.replace(/<[^>]*>?/g, (match) => {
    if (match.startsWith('<') && match.endsWith('>')) {
      if (validTagRegex.test(match)) return match;
    }
    return match.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  });
}

export async function logMessageStatus(env, chatId, messageId, status, error = null) {
  const logId = `${chatId}-${messageId}`;
  const timestamp = new Date().toISOString();
  const safeError = error ? redactSecrets(String(error).slice(0, 2000), env) : null;
  try {
    await env.DB.prepare(
      `INSERT INTO message_logs (id, chat_id, message_id, timestamp, status, error)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(id) DO UPDATE SET status=excluded.status, error=excluded.error, timestamp=excluded.timestamp`
    ).bind(logId, chatId, messageId, timestamp, status, safeError).run();
  } catch (logErr) {
    console.error('[LOG ERROR] Failed to write message log to D1:', logErr);
  }
}

// Trims agent-loop history to a total character budget, dropping the
// oldest entries first, so a long-running 7-step loop can't grow the LLM
// prompt without bound.
export function capHistory(history, maxTotalChars = LIMITS.MAX_HISTORY_CHARS) {
  let total = history.reduce((sum, h) => sum + h.content.length, 0);
  const trimmed = [...history];
  while (total > maxTotalChars && trimmed.length > 2) {
    const removed = trimmed.shift();
    total -= removed.content.length;
  }
  return trimmed;
}

// ---- Router -----------------------------------------------------------------

const ROUTES = {
  '/ingest': { method: 'POST', handler: handleIngest },
  '/delete-file': { method: 'POST', handler: handleDeleteFile },
  '/search': { method: 'GET', handler: handleSearch },
  '/search-vector': { method: 'POST', handler: handleSearchVector },
  '/diagnostics': { method: 'GET', handler: handleDiagnostics },
  '/logs': { method: 'GET', handler: handleLogs },
  '/webhook': { method: 'POST', handler: handleWebhook },
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const route = ROUTES[url.pathname];

    if (!route) {
      return jsonError(404, 'Not found');
    }
    if (request.method !== route.method) {
      return methodNotAllowed([route.method]);
    }

    try {
      return await route.handler(request, env, url, ctx);
    } catch (e) {
      if (e instanceof ValidationError) {
        return jsonError(e.status, e.message);
      }
      console.error(`[ERROR] ${url.pathname}:`, e);
      return jsonError(500, 'Internal server error');
    }
  },
};
