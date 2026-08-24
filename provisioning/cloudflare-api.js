const API_BASE_URL = 'https://api.cloudflare.com/client/v4/';
const ACCOUNT_ID_PATTERN = /^[0-9a-f]{32}$/i;
const PATH_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const WORKER_PROVIDER_ID_PATTERN = /^[0-9a-f]{32}$/i;
const D1_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CloudflareApiError extends Error {
  constructor(code = 'provider_api_error', { status, notFound = false, retryable = false } = {}) {
    super('Cloudflare API request failed.');
    this.name = 'CloudflareApiError';
    this.code = code;
    this.notFound = notFound;
    this.retryable = retryable;
    if (Number.isInteger(status)) this.status = status;
  }
}

function invalidConfiguration(code) {
  throw new CloudflareApiError(code);
}

function requireAccountId(accountId) {
  if (typeof accountId !== 'string' || !ACCOUNT_ID_PATTERN.test(accountId)) invalidConfiguration('provider_account_invalid');
  return accountId;
}

function requirePathSegment(value, code = 'provider_identity_invalid') {
  if (typeof value !== 'string' || !PATH_SEGMENT_PATTERN.test(value)) invalidConfiguration(code);
  return value;
}

function requireWorkerId(value) {
  if (typeof value !== 'string' || !WORKER_PROVIDER_ID_PATTERN.test(value)) invalidConfiguration('provider_identity_invalid');
  return value;
}

function requireD1Id(value) {
  if (typeof value !== 'string' || !D1_ID_PATTERN.test(value)) invalidConfiguration('provider_identity_invalid');
  return value;
}

function valueOf(input, key) {
  return typeof input === 'string' ? input : input?.[key];
}

function endpoint(path) {
  return new URL(path, API_BASE_URL);
}

function responseIsOk(response) {
  const status = Number(response?.status);
  return response?.ok === true || (response?.ok === undefined && Number.isInteger(status) && status >= 200 && status < 300);
}

function responseStatus(response) {
  const status = Number(response?.status);
  return Number.isInteger(status) ? status : undefined;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSuccessfulEnvelope(envelope, responseContract) {
  if (
    !isObject(envelope) ||
    envelope.success !== true ||
    !Array.isArray(envelope.errors) ||
    envelope.errors.length > 0 ||
    !Array.isArray(envelope.messages)
  ) return false;
  return Object.prototype.hasOwnProperty.call(envelope, 'result') || responseContract === 'worker-delete';
}

export function createCloudflareApiClient({
  accountId,
  tokenProvider,
  fetchImpl = globalThis.fetch,
  fetchTimeoutMs = 15000,
} = {}) {
  const boundAccountId = requireAccountId(accountId);
  if (typeof tokenProvider !== 'function') invalidConfiguration('provider_token_supplier_invalid');
  if (typeof fetchImpl !== 'function') invalidConfiguration('provider_fetch_unavailable');
  if (!Number.isInteger(fetchTimeoutMs) || fetchTimeoutMs <= 0) invalidConfiguration('provider_timeout_invalid');

  async function request(method, path, body, responseContract = 'result-required') {
    const controller = new AbortController();
    let timer;
    const timeoutError = new CloudflareApiError('provider_timeout', { retryable: true });
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(timeoutError);
      }, fetchTimeoutMs);
    });

    try {
      async function bounded(operation) {
        const operationPromise = Promise.resolve().then(operation);
        try {
          return await Promise.race([operationPromise, timeoutPromise]);
        } finally {
          void operationPromise.catch(() => {});
        }
      }

      let credential;
      try {
        credential = await bounded(() => tokenProvider({ signal: controller.signal }));
      } catch (error) {
        if (error === timeoutError) throw error;
        throw new CloudflareApiError('provider_auth_unavailable', { retryable: true });
      }
      if (typeof credential !== 'string' || credential.trim().length === 0) {
        throw new CloudflareApiError('provider_auth_invalid');
      }

      let response;
      try {
        response = await bounded(() => fetchImpl(endpoint(path), {
          method,
          headers: {
            authorization: `Bearer ${credential}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: 'error',
          signal: controller.signal,
        }));
      } catch (error) {
        if (error === timeoutError) throw error;
        throw new CloudflareApiError('provider_unavailable', { retryable: true });
      }

      const status = responseStatus(response);
      if (!responseIsOk(response)) {
        throw new CloudflareApiError(status === 404 ? 'provider_not_found' : 'provider_http_error', {
          status,
          notFound: status === 404,
          retryable: status === undefined || status >= 500,
        });
      }
      if (!response || typeof response.json !== 'function') {
        throw new CloudflareApiError('provider_response_invalid', { status });
      }

      let envelope;
      try {
        envelope = await bounded(() => response.json());
      } catch (error) {
        if (error === timeoutError) throw error;
        throw new CloudflareApiError('provider_response_invalid', { status });
      }
      if (!isSuccessfulEnvelope(envelope, responseContract)) {
        throw new CloudflareApiError('provider_response_invalid', { status });
      }
      return envelope.result;
    } finally {
      clearTimeout(timer);
    }
  }

  const workerPath = (providerId) => `accounts/${boundAccountId}/workers/workers/${encodeURIComponent(requireWorkerId(providerId))}`;
  const d1Path = (providerId) => `accounts/${boundAccountId}/d1/database/${encodeURIComponent(requireD1Id(providerId))}`;
  const vectorizePath = (providerId) => `accounts/${boundAccountId}/vectorize/v2/indexes/${encodeURIComponent(requirePathSegment(providerId))}`;

  return Object.freeze({
    async createWorker(input = {}) {
      const requestedName = requirePathSegment(valueOf(input, 'name') ?? valueOf(input, 'workerName'), 'provider_worker_name_invalid');
      return request('POST', `accounts/${boundAccountId}/workers/workers`, { name: requestedName });
    },
    inspectWorker(input) {
      return request('GET', workerPath(valueOf(input, 'providerId')));
    },
    deleteWorker(input) {
      return request('DELETE', workerPath(valueOf(input, 'providerId')), undefined, 'worker-delete');
    },
    inspectD1(input) {
      return request('GET', d1Path(valueOf(input, 'providerId')));
    },
    deleteD1(input) {
      return request('DELETE', d1Path(valueOf(input, 'providerId')));
    },
    inspectVectorize(input) {
      return request('GET', vectorizePath(valueOf(input, 'providerId')));
    },
    deleteVectorize(input) {
      return request('DELETE', vectorizePath(valueOf(input, 'providerId')));
    },
  });
}
