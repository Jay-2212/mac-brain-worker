import { spawn as nodeSpawn } from 'node:child_process';
import { canonicalJson } from './contract.js';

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

function tableRows(text, requiredHeaders) {
  const lines = String(text || '').split(/\r?\n/).filter((line) => line.includes('│'));
  const headerIndex = lines.findIndex((line) => {
    const header = cells(line).map((value) => value.toLowerCase());
    return requiredHeaders.every((name) => header.includes(name));
  });
  if (headerIndex < 0) return [];
  const headers = cells(lines[headerIndex]).map((value) => value.toLowerCase());
  const indexes = Object.fromEntries(requiredHeaders.map((header) => [header, headers.indexOf(header)]));
  const rows = [];
  for (const line of lines.slice(headerIndex + 1)) {
    if (/[─┬┼┴┌┐└┘]/.test(line)) continue;
    const row = cells(line);
    if (row.length < headers.length) continue;
    const values = Object.fromEntries(requiredHeaders.map((header) => [header, row[indexes[header]] || '']));
    if (requiredHeaders.every((header) => values[header])) rows.push(values);
  }
  return rows;
}

export function parseD1List(text) {
  return tableRows(text, ['uuid', 'name']).map(({ uuid, name }) => ({ providerId: uuid, name }));
}

export function parseVectorizeList(text) {
  return tableRows(text, ['name', 'dimensions', 'metric']).map(({ name, dimensions, metric }) => ({
    providerId: name,
    name,
    dimensions: Number.parseInt(dimensions, 10),
    metric,
  }));
}

function parseJson(text, operation) {
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderCommandError(`${operation} response parsing`, 0);
  }
}

function parseVersionId(text) {
  const match = String(text || '').match(/Version ID:\s*([0-9a-f-]{8,})/i);
  if (!match) throw new ProviderCommandError('versions upload response parsing', 0);
  return match[1];
}

function jsonVersionId(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.id === 'string') return value.id;
  if (typeof value.version_id === 'string') return value.version_id;
  if (value.result) return jsonVersionId(value.result);
  return null;
}

function appendGlobals(args, { profile, configPath, cwd } = {}) {
  const result = [...args];
  if (configPath) result.push('--config', configPath);
  if (profile) result.push('--profile', profile);
  if (cwd) result.push('--cwd', cwd);
  return result;
}

export function createProcessRunner({ binary = 'wrangler', cwd = process.cwd(), env = process.env, spawn = nodeSpawn } = {}) {
  const safeEnv = { ...env };
  delete safeEnv.CLOUDFLARE_API_TOKEN;
  delete safeEnv.CLOUDFLARE_API_KEY;
  delete safeEnv.CLOUDFLARE_EMAIL;

  return (args, { input, capture = true } = {}) => new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd, env: safeEnv, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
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

export function createWranglerProvider({ runner = createProcessRunner(), profile, authDirectory, defaultConfigPath } = {}) {
  if (typeof runner !== 'function') throw new Error('provider runner is required');

  async function invoke(operation, args, { input, capture = true, configPath = defaultConfigPath, useProfile = true, cwd } = {}) {
    const result = await runner(appendGlobals(args, { profile: useProfile ? profile : undefined, configPath, cwd }), { input, capture, secret: typeof input === 'string' });
    if (!result || result.code !== 0) {
      throw new ProviderCommandError(operation, result?.code, { notFound: result?.notFound === true });
    }
    return result.stdout || '';
  }

  return {
    async identify() {
      const output = await invoke('whoami', ['whoami', '--json'], { useProfile: false, cwd: authDirectory });
      const identity = parseJson(output, 'whoami');
      const account = identity.accounts?.[0];
      if (!identity.loggedIn || !account?.id) throw new ProviderCommandError('whoami identity', 0);
      return {
        authType: identity.authType || 'unknown',
        profile: profile || 'default',
        accountId: account.id,
        accountName: account.name || 'unknown',
        tokenPermissions: Array.isArray(identity.tokenPermissions) ? [...identity.tokenPermissions] : [],
      };
    },

    async inspectCapabilities({ model } = {}) {
      const identity = await this.identify();
      const capabilities = {
        account: { profile: identity.profile, accountId: identity.accountId, authType: identity.authType },
        workers: { available: identity.tokenPermissions.some((permission) => permission.startsWith('workers')) },
        d1: { available: false },
        vectorize: { available: false },
        workersAI: { available: false, modelAvailable: false },
      };
      try {
        await invoke('d1 list', ['d1', 'list']);
        capabilities.d1.available = true;
      } catch (error) {
        capabilities.d1.error = error instanceof ProviderCommandError ? error.code : 'provider_error';
      }
      try {
        await invoke('vectorize list', ['vectorize', 'list']);
        capabilities.vectorize.available = true;
      } catch (error) {
        capabilities.vectorize.error = error instanceof ProviderCommandError ? error.code : 'provider_error';
      }
      try {
        const output = await invoke('ai models list', ['ai', 'models', 'list']);
        capabilities.workersAI.available = true;
        capabilities.workersAI.modelAvailable = !model || output.includes(model);
      } catch (error) {
        capabilities.workersAI.error = error instanceof ProviderCommandError ? error.code : 'provider_error';
      }
      return capabilities;
    },

    async inventory({ workerName } = {}) {
      const d1Output = await invoke('d1 list', ['d1', 'list']);
      const vectorizeOutput = await invoke('vectorize list', ['vectorize', 'list']);
      let worker = null;
      if (workerName) {
        try {
          const output = await invoke('worker versions list', ['versions', 'list', '--name', workerName]);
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
      return { kind: 'vectorize', name, providerId: name, dimensions: parsed.dimensions ?? parsed.result?.dimensions ?? dimensions, metric: parsed.metric ?? parsed.result?.metric ?? metric };
    },

    async putSecret({ workerName, name, value, configPath } = {}) {
      if (typeof value !== 'string' || value.length === 0) throw new Error('secret value is required in memory');
      await invoke('secret put', ['secret', 'put', name, '--name', workerName], { input: `${value}\n`, capture: false, configPath });
      return { name, state: 'stored' };
    },

    async applyMigrations({ databaseName, schemaPath, configPath } = {}) {
      await invoke('d1 schema apply', ['d1', 'execute', databaseName, '--remote', '--file', schemaPath], { configPath });
      await invoke('d1 migrations apply', ['d1', 'migrations', 'apply', databaseName, '--remote'], { configPath });
      return { state: 'applied' };
    },

    async uploadCandidate({ workerName, configPath, message } = {}) {
      const output = await invoke('versions upload', ['versions', 'upload', '--name', workerName, '--message', message], { configPath });
      const versionId = parseVersionId(output);
      return { workerName, versionId };
    },

    async deployCandidate({ workerName, versionId, message } = {}) {
      await invoke('versions deploy', ['versions', 'deploy', `${versionId}@100%`, '--name', workerName, '--yes', '--message', message]);
      return { workerName, versionId, state: 'deployed' };
    },

    async inspectCandidate({ workerName, versionId } = {}) {
      const output = await invoke('versions view', ['versions', 'view', versionId, '--name', workerName, '--json']);
      const parsed = parseJson(output, 'versions view');
      const returnedId = jsonVersionId(parsed);
      if (returnedId && returnedId !== versionId) throw new ProviderCommandError('versions view identity', 0);
      return { workerName, versionId: returnedId || versionId, state: 'observed' };
    },

    async deleteD1({ name } = {}) {
      await invoke('d1 delete', ['d1', 'delete', name, '--skip-confirmation']);
      return { name, state: 'deleted' };
    },

    async deleteVectorize({ name } = {}) {
      await invoke('vectorize delete', ['vectorize', 'delete', name, '--force']);
      return { name, state: 'deleted' };
    },

    // Exported for adapter-contract tests and for future integrations that need
    // to compare the exact nonsecret candidate payload without raw CLI output.
    canonicalize(value) {
      return canonicalJson(value);
    },
  };
}
