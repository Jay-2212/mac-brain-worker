import { CoreError } from './errors.js';

function equalTokenBytes(left, right) {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  const length = Math.max(leftBytes.length, rightBytes.length);
  let difference = leftBytes.length ^ rightBytes.length;

  for (let index = 0; index < length; index += 1) {
    difference |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }

  return difference === 0;
}

export function isCoreAuthorized(request, env) {
  const configuredToken = env?.MERIDIAN_CORE_TOKEN;
  if (typeof configuredToken !== 'string' || configuredToken.trim() === '') return false;

  const authorization = request?.headers?.get('authorization');
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return false;

  const presentedToken = authorization.slice('Bearer '.length);
  if (presentedToken.length === 0) return false;
  return equalTokenBytes(presentedToken, configuredToken);
}

export function requireCoreAuth(request, env) {
  if (!isCoreAuthorized(request, env)) {
    throw new CoreError('UNAUTHORIZED', 'Authentication required.', 401);
  }
  return true;
}
