const SAFE_PROVIDER_NAMES = new Set(['D1', 'Vectorize', 'Workers AI']);
const SAFE_OPERATION_NAMES = new Set(['embed', 'query', 'upsert', 'delete', 'describe', 'migrate', 'cleanup']);
const SAFE_FIXED_MESSAGES = new Map([
  ['INTERNAL_ERROR', 'Internal server error.'],
  ['PROVIDER_ERROR', 'Provider operation failed.'],
  ['UNAUTHORIZED', 'Authentication required.'],
]);

export class CoreError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'CoreError';
    this.code = code;
    this.status = status;
  }
}

export function errorResponse(error) {
  const safeError = error instanceof CoreError
    ? error
    : new CoreError('INTERNAL_ERROR', 'Internal server error.', 500);
  const message = SAFE_FIXED_MESSAGES.get(safeError.code)
    ?? (safeError.code === 'VALIDATION_ERROR' && typeof safeError.message === 'string'
      ? safeError.message
      : 'Request failed.');

  return new Response(JSON.stringify({
    error: {
      code: safeError.code,
      message,
    },
  }), {
    status: safeError.status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export function classifyProviderError(_provider, _operation, _error) {
  return new CoreError('PROVIDER_ERROR', 'Provider operation failed.', 502);
}

function safeProviderName(provider) {
  return SAFE_PROVIDER_NAMES.has(provider) ? provider : 'unknown';
}

function safeOperationName(operation) {
  return SAFE_OPERATION_NAMES.has(operation) ? operation : 'unknown';
}

export function safeLogProviderFailure(provider, operation, _error) {
  const event = {
    code: 'PROVIDER_ERROR',
    provider: safeProviderName(provider),
    operation: safeOperationName(operation),
  };
  console.warn('[meridian-core-provider-failure]', event);
  return event;
}
