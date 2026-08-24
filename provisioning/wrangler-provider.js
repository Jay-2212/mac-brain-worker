import { spawn as nodeSpawn } from 'node:child_process';
import { resolve } from 'node:path';
import { canonicalJson } from './contract.js';
import { CloudflareApiError, createCloudflareApiClient } from './cloudflare-api.js';

export class ProviderCommandError extends Error {
  constructor(operation, exitCode, { notFound = false } = {}) {
    super(`${operation} failed${Number.isInteger(exitCode) ? ` (exit ${exitCode})` : ''}`);
    this.name = 'ProviderCommandError';
    this.code = notFound ? 'provider_not_found' : Number.isInteger(exitCode) && exitCode === 0 ? 'provider_response_invalid' : 'provider_command_failed';
    this.operation = operation;
    this.exitCode = exitCode;
    this.notFound = notFound;
  }
}

function cells(line) {
  return line.split('│').slice(1, -1).map((cell) => cell.trim());
}

function tableRows(text, requiredHeaders, operation = 'provider table') {
  const lines = String(text || '').split(/\r?\n/).filter((line) => line.includes('│'));
  const headerIndex = lines.findIndex((line) => {
    const header = cells(line).map((value) => value.toLowerCase());
    return requiredHeaders.every((name) => header.includes(name));
  });
  if (headerIndex < 0) throw new ProviderCommandError(`${operation} response parsing`, 0);
  const headers = cells(lines[headerIndex]).map((value) => value.toLowerCase());
  const indexes = Object.fromEntries(requiredHeaders.map((header) => [header, headers.indexOf(header)]));
  const rows = [];
  for (const line of lines.slice(headerIndex + 1)) {
    if (/[─┬┼┴┌┐└┘]/.test(line)) continue;
    const row = cells(line);
    if (row.length !== headers.length) throw new ProviderCommandError(`${operation} response parsing`, 0);
    const values = Object.fromEntries(requiredHeaders.map((header) => [header, row[indexes[header]] || '']));
    if (!requiredHeaders.every((header) => values[header])) throw new ProviderCommandError(`${operation} response parsing`, 0);
    rows.push(values);
  }
  return rows;
}

export function parseD1List(text) {
  return tableRows(text, ['uuid', 'name'], 'd1 list').map(({ uuid, name }) => ({ providerId: uuid, name }));
}

export function parseVectorizeList(text) {
  return tableRows(text, ['name', 'dimensions', 'metric'], 'vectorize list').map(({ name, dimensions, metric }) => {
    if (!/^\d+$/.test(dimensions)) throw new ProviderCommandError('vectorize list response parsing', 0);
    const parsedDimensions = Number(dimensions);
    if (!Number.isSafeInteger(parsedDimensions) || parsedDimensions < 1 || !['cosine', 'euclidean', 'dot-product'].includes(metric)) {
      throw new ProviderCommandError('vectorize list response parsing', 0);
    }
    return { providerId: name, name, dimensions: parsedDimensions, metric };
  });
}

function parseJson(text, operation) {
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderCommandError(`${operation} response parsing`, 0);
  }
}

const WORKER_VERSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isWorkerVersionId(value) {
  return typeof value === 'string' && WORKER_VERSION_ID_PATTERN.test(value);
}

function parseVersionId(text) {
  const match = String(text || '').match(/^\s*(?:Worker )?Version ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/im);
  if (!match || !isWorkerVersionId(match[1])) throw new ProviderCommandError('versions upload response parsing', 0);
  return match[1];
}

function jsonVersionId(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.id === 'string') return value.id;
  if (typeof value.version_id === 'string') return value.version_id;
  if (value.result) return jsonVersionId(value.result);
  return null;
}

function jsonVersionName(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.name === 'string') return value.name;
  if (typeof value.script_name === 'string') return value.script_name;
  if (value.result) return jsonVersionName(value.result);
  return null;
}

function safeProviderId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

function safeWorkerProviderId(value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/i.test(value);
}

function providerApiError(operation, error) {
  if (!(error instanceof CloudflareApiError)) return error;
  const wrapped = new ProviderCommandError(operation, error.status, { notFound: error.notFound });
  wrapped.code = error.code;
  wrapped.retryable = error.retryable;
  return wrapped;
}

async function exactApiRead(operation, action) {
  try {
    return await action();
  } catch (error) {
    if (error instanceof CloudflareApiError && error.notFound) return null;
    throw providerApiError(operation, error);
  }
}

function providerIdentityError(operation) {
  return new ProviderCommandError(operation, 0);
}

function normalizeWorkerResponse(value, expectedName, expectedProviderId, operation) {
  const providerId = value?.id;
  const name = value?.name;
  if (
    !safeWorkerProviderId(providerId) ||
    typeof name !== 'string' ||
    name.length === 0 ||
    (expectedName !== undefined && name !== expectedName) ||
    (expectedProviderId !== undefined && providerId !== expectedProviderId)
  ) {
    throw providerIdentityError(operation);
  }
  return { kind: 'worker', name, providerId };
}

function normalizeD1Response(value, providerId, operation) {
  const uuid = value?.uuid;
  const name = value?.name;
  if (typeof uuid !== 'string' || uuid.toLowerCase() !== providerId.toLowerCase() || typeof name !== 'string' || name.length === 0) {
    throw providerIdentityError(operation);
  }
  return { kind: 'd1', name, providerId };
}

function normalizeVectorizeResponse(value, providerId, operation) {
  const name = value?.name;
  const dimensions = value?.dimensions ?? value?.config?.dimensions;
  const metric = value?.metric ?? value?.config?.metric;
  if (
    name !== providerId ||
    !Number.isSafeInteger(dimensions) ||
    dimensions < 1 ||
    !['cosine', 'euclidean', 'dot-product'].includes(metric)
  ) {
    throw providerIdentityError(operation);
  }
  return { kind: 'vectorize', name, providerId, dimensions, metric };
}

function appendGlobals(args, { profile, configPath, cwd } = {}) {
  const result = [...args];
  if (configPath) result.push('--config', configPath);
  if (profile) result.push('--profile', profile);
  if (cwd) result.push('--cwd', cwd);
  return result;
}

const SAFE_ENVIRONMENT_KEYS = new Set([
  'CI', 'FORCE_COLOR', 'HOME', 'LANG', 'NO_COLOR', 'PATH', 'PWD', 'SHELL',
  'TERM', 'TMP', 'TEMP', 'TMPDIR', 'USER', 'XDG_CONFIG_HOME', 'WRANGLER_LOG',
]);
const SENSITIVE_ENVIRONMENT_NAME = /(token|secret|password|authorization|api[_-]?key|private[_-]?key|telegram|ingest|bearer|credential)/i;

function safeEnvironment(env) {
  return Object.fromEntries(Object.entries(env || {}).filter(([key, value]) => (
    value !== undefined && (SAFE_ENVIRONMENT_KEYS.has(key) || key.startsWith('LC_')) && !SENSITIVE_ENVIRONMENT_NAME.test(key)
  )));
}

function assertAuthProfileBinding(output, profile, authDirectory) {
  if (!profile || !authDirectory) throw new ProviderCommandError('auth profile binding', 0);
  const row = tableRows(output, ['profile', 'bound directories'], 'auth list').find(({ profile: name }) => name === profile);
  const expectedDirectory = resolve(authDirectory);
  const directories = String(row?.['bound directories'] || '').split(/,\s*/).map((value) => value.trim()).filter(Boolean);
  if (!directories.some((directory) => directory === expectedDirectory)) throw new ProviderCommandError('auth profile binding', 0);
}

export function createProcessRunner({ binary = 'wrangler', cwd = process.cwd(), env = process.env, spawn = nodeSpawn } = {}) {
  const safeEnv = safeEnvironment(env);

  return (args, { input, capture = true, signal } = {}) => new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd,
      env: safeEnv,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(signal === undefined ? {} : { signal }),
    });
    let stdout = '';
    let stderr = '';
    let truncated = false;
    const maxOutput = 2 * 1024 * 1024;
    child.stdout.on('data', (chunk) => {
      if (!capture || truncated) return;
      if (stdout.length + chunk.length > maxOutput) {
        truncated = true;
        return;
      }
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16 * 1024) stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code: Number.isInteger(code) ? code : 1,
        stdout: capture ? stdout : '',
        notFound: /not found|does not exist|no worker|10007/i.test(stderr),
      });
    });
    if (typeof input === 'string') child.stdin.end(input);
    else child.stdin.end();
  });
}

export function createWranglerProvider({
  runner = createProcessRunner(),
  profile,
  authDirectory,
  defaultConfigPath,
  expectedAccountId,
  tokenProvider,
  tokenSupplier,
  fetchImpl,
  fetchTimeoutMs,
} = {}) {
  if (typeof runner !== 'function') throw new Error('provider runner is required');
  if (expectedAccountId !== undefined && !/^[0-9a-f]{32}$/i.test(expectedAccountId)) throw new Error('expectedAccountId must be a 32-character provider account ID');

  async function invoke(operation, args, { input, capture = true, configPath = defaultConfigPath, useProfile = true, cwd, secret = false, signal } = {}) {
    let result;
    try {
      result = await runner(appendGlobals(args, { profile: useProfile ? profile : undefined, configPath, cwd }), {
        input,
        capture,
        secret: secret || typeof input === 'string',
        ...(signal === undefined ? {} : { signal }),
      });
    } catch {
      throw new ProviderCommandError(operation);
    }
    if (!result || result.code !== 0) {
      throw new ProviderCommandError(operation, result?.code, { notFound: result?.notFound === true });
    }
    return result.stdout || '';
  }

  async function identify() {
    if (!expectedAccountId) throw new ProviderCommandError('whoami account selection', 0);
    const authOutput = await invoke('auth list', ['auth', 'list'], { useProfile: false, cwd: authDirectory });
    assertAuthProfileBinding(authOutput, profile, authDirectory);
    const output = await invoke('whoami', ['whoami', '--json'], { useProfile: false, cwd: authDirectory });
    const identity = parseJson(output, 'whoami');
    const account = identity.accounts?.[0];
    if (!identity.loggedIn || !account?.id) throw new ProviderCommandError('whoami identity', 0);
    if (expectedAccountId && account.id.toLowerCase() !== expectedAccountId.toLowerCase()) throw new ProviderCommandError('whoami account selection', 0);
    return {
      authType: identity.authType || 'unknown',
      profile: profile || 'default',
      accountId: account.id,
      accountName: account.name || 'unknown',
      tokenPermissions: Array.isArray(identity.tokenPermissions) ? [...identity.tokenPermissions] : [],
    };
  }

  async function readWranglerToken({ signal } = {}) {
    const output = await invoke('auth token', ['auth', 'token', '--json'], {
      useProfile: true,
      cwd: authDirectory,
      secret: true,
      signal,
    });
    const credentials = parseJson(output, 'auth token');
    if (!['oauth', 'api_token'].includes(credentials?.type) || typeof credentials.token !== 'string' || credentials.token.length === 0) {
      throw new ProviderCommandError('auth token response parsing', 0);
    }
    return credentials.token;
  }

  let api = null;
  async function getCloudflareApi() {
    if (api) return api;
    const identity = await identify();
    api = createCloudflareApiClient({
      accountId: identity.accountId,
      tokenProvider: tokenProvider || tokenSupplier || readWranglerToken,
      fetchImpl,
      fetchTimeoutMs,
    });
    return api;
  }

  async function inspectWorkerByProviderId({ name, providerId } = {}) {
    if (!safeWorkerProviderId(providerId)) throw providerIdentityError('worker inspect identity');
    const result = await exactApiRead('worker inspect', () => getCloudflareApi().then((client) => client.inspectWorker({ providerId })));
    if (result === null) return null;
    return normalizeWorkerResponse(result, name, providerId, 'worker inspect identity');
  }

  async function inspectD1ByProviderId({ providerId } = {}) {
    if (!safeProviderId(providerId)) throw providerIdentityError('d1 inspect identity');
    const result = await exactApiRead('d1 inspect', () => getCloudflareApi().then((client) => client.inspectD1({ providerId })));
    if (result === null) return null;
    return normalizeD1Response(result, providerId, 'd1 inspect identity');
  }

  async function inspectVectorizeByProviderId({ providerId } = {}) {
    if (!safeProviderId(providerId)) throw providerIdentityError('vectorize inspect identity');
    const result = await exactApiRead('vectorize inspect', () => getCloudflareApi().then((client) => client.inspectVectorize({ providerId })));
    if (result === null) return null;
    return normalizeVectorizeResponse(result, providerId, 'vectorize inspect identity');
  }

  async function reserveWorker({ workerName } = {}) {
    if (!safeProviderId(workerName)) throw providerIdentityError('worker create identity');
    let result;
    try {
      result = await getCloudflareApi().then((client) => client.createWorker({ name: workerName }));
    } catch (error) {
      throw providerApiError('worker create', error);
    }
    const created = normalizeWorkerResponse(result, workerName, undefined, 'worker create response identity');
    const observed = await inspectWorkerByProviderId({ name: workerName, providerId: created.providerId });
    if (!observed || observed.name !== created.name || observed.providerId !== created.providerId) {
      throw providerIdentityError('worker create verification');
    }
    return created;
  }

  async function deleteWorkerByProviderId({ name, providerId } = {}) {
    const current = await inspectWorkerByProviderId({ name, providerId });
    if (!current) return { kind: 'worker', name: name || providerId, providerId, state: 'already_absent' };
    try {
      await (await getCloudflareApi()).deleteWorker({ providerId });
    } catch (error) {
      if (error instanceof CloudflareApiError && error.notFound) return { ...current, state: 'already_absent' };
      throw providerApiError('worker delete', error);
    }
    return { ...current, state: 'deleted' };
  }

  async function deleteD1ByProviderId({ name, providerId } = {}) {
    const current = await inspectD1ByProviderId({ providerId });
    if (!current) return { kind: 'd1', name: name || providerId, providerId, state: 'already_absent' };
    if (name !== undefined && current.name !== name) throw providerIdentityError('d1 delete identity');
    try {
      await (await getCloudflareApi()).deleteD1({ providerId });
    } catch (error) {
      if (error instanceof CloudflareApiError && error.notFound) return { ...current, state: 'already_absent' };
      throw providerApiError('d1 delete', error);
    }
    return { ...current, state: 'deleted' };
  }

  async function deleteVectorizeByProviderId({ name, providerId, dimensions, metric } = {}) {
    const current = await inspectVectorizeByProviderId({ providerId });
    if (!current) return { kind: 'vectorize', name: name || providerId, providerId, dimensions, metric, state: 'already_absent' };
    if (
      (name !== undefined && current.name !== name) ||
      (dimensions !== undefined && current.dimensions !== dimensions) ||
      (metric !== undefined && current.metric !== metric)
    ) {
      throw providerIdentityError('vectorize delete identity');
    }
    try {
      await (await getCloudflareApi()).deleteVectorize({ providerId });
    } catch (error) {
      if (error instanceof CloudflareApiError && error.notFound) return { ...current, state: 'already_absent' };
      throw providerApiError('vectorize delete', error);
    }
    return { ...current, state: 'deleted' };
  }

  return {
    identify,
    atomicWorkerReservation: true,
    reserveWorker,
    inspectWorkerByProviderId,
    deleteWorkerByProviderId,
    inspectD1ByProviderId,
    deleteD1ByProviderId,
    inspectVectorizeByProviderId,
    deleteVectorizeByProviderId,

    async inspectCapabilities({ model, configPath } = {}) {
      const identity = await this.identify();
      const capabilities = {
        account: { profile: identity.profile, accountId: identity.accountId, authType: identity.authType },
        workers: { available: identity.tokenPermissions.some((permission) => permission.startsWith('workers')) },
        d1: { available: false },
        vectorize: { available: false },
        workersAI: { available: false, modelAvailable: false },
      };
      try {
        await invoke('d1 list', ['d1', 'list'], { configPath });
        capabilities.d1.available = true;
      } catch (error) {
        capabilities.d1.error = error instanceof ProviderCommandError ? error.code : 'provider_error';
      }
      try {
        await invoke('vectorize list', ['vectorize', 'list'], { configPath });
        capabilities.vectorize.available = true;
      } catch (error) {
        capabilities.vectorize.error = error instanceof ProviderCommandError ? error.code : 'provider_error';
      }
      try {
        const output = await invoke('ai models list', ['ai', 'models', 'list'], { configPath });
        capabilities.workersAI.available = true;
        capabilities.workersAI.modelAvailable = !model || output.includes(model);
      } catch (error) {
        capabilities.workersAI.error = error instanceof ProviderCommandError ? error.code : 'provider_error';
      }
      return capabilities;
    },

    async inventory({ workerName, configPath } = {}) {
      const d1Output = await invoke('d1 list', ['d1', 'list'], { configPath });
      const vectorizeOutput = await invoke('vectorize list', ['vectorize', 'list'], { configPath });
      let worker = null;
      if (workerName) {
        try {
          const output = await invoke('worker versions list', ['versions', 'list', '--name', workerName], { configPath });
          if (/version id|created:/i.test(output)) worker = { providerId: workerName, name: workerName };
        } catch (error) {
          if (!(error instanceof ProviderCommandError && error.notFound)) throw error;
        }
      }
      return { worker, d1: parseD1List(d1Output), vectorize: parseVectorizeList(vectorizeOutput) };
    },

    async createD1({ name, binding, configPath } = {}) {
      const output = await invoke('d1 create', ['d1', 'create', name, '--binding', binding, '--update-config=false', '--use-remote=false'], { configPath });
      const providerId = output.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0];
      if (!providerId) throw new ProviderCommandError('d1 create response parsing', 0);
      return { kind: 'd1', name, providerId };
    },

    async createVectorize({ name, dimensions, metric, binding, configPath } = {}) {
      const output = await invoke('vectorize create', ['vectorize', 'create', name, '--dimensions', String(dimensions), '--metric', metric, '--json', '--binding', binding, '--update-config=false', '--use-remote=false'], { configPath });
      const parsed = parseJson(output, 'vectorize create');
      const response = parsed.result && typeof parsed.result === 'object' ? parsed.result : parsed;
      const actualName = response.name;
      const actualDimensions = response.dimensions;
      const actualMetric = response.metric;
      if (actualName !== name || actualDimensions !== dimensions || actualMetric !== metric) throw new ProviderCommandError('vectorize create response attributes', 0);
      return { kind: 'vectorize', name: actualName, providerId: actualName, dimensions: actualDimensions, metric: actualMetric };
    },

    async applyMigrations({ databaseName, schemaPath, migrationsDir, configPath } = {}) {
      if (typeof migrationsDir !== 'string' || migrationsDir.length === 0) throw new ProviderCommandError('migration directory descriptor', 0);
      await invoke('d1 schema apply', ['d1', 'execute', databaseName, '--remote', '--file', schemaPath], { configPath });
      await invoke('d1 migrations apply', ['d1', 'migrations', 'apply', databaseName, '--remote'], { configPath });
      return { state: 'applied', applied: [schemaPath, migrationsDir] };
    },

    async uploadCandidate({ workerName, configPath, message, secretFilePath } = {}) {
      const args = ['versions', 'upload', '--name', workerName, '--message', message];
      if (secretFilePath) args.push('--secrets-file', secretFilePath);
      const output = await invoke('versions upload', args, { configPath });
      const versionId = parseVersionId(output);
      return { workerName, versionId };
    },

    async deployCandidate({ workerName, versionId, message, configPath } = {}) {
      if (!isWorkerVersionId(versionId)) throw new ProviderCommandError('versions deploy identity', 0);
      await invoke('versions deploy', ['versions', 'deploy', `${versionId}@100%`, '--name', workerName, '--yes', '--message', message], { configPath });
      return { workerName, versionId, state: 'deployed' };
    },

    async inspectCandidate({ workerName, versionId, configPath } = {}) {
      if (!isWorkerVersionId(versionId)) throw new ProviderCommandError('versions view identity', 0);
      const output = await invoke('versions view', ['versions', 'view', versionId, '--name', workerName, '--json'], { configPath });
      const parsed = parseJson(output, 'versions view');
      const returnedId = jsonVersionId(parsed);
      const returnedName = jsonVersionName(parsed);
      if (returnedId !== versionId || (returnedName !== null && returnedName !== workerName)) throw new ProviderCommandError('versions view identity', 0);
      return { workerName, versionId: returnedId, state: 'observed' };
    },

    // Exported for adapter-contract tests and for future integrations that need
    // to compare the exact nonsecret candidate payload without raw CLI output.
    canonicalize(value) {
      return canonicalJson(value);
    },
  };
}
