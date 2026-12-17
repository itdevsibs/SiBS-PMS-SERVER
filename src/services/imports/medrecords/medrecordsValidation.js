import { MedRecordsError } from './medrecordsErrors.js';
export function validateScope(scope) {
  if (!Number.isSafeInteger(scope?.accountId) || scope.accountId < 1 || scope.accountId > 2147483647 || typeof scope.sourceTenant !== 'string' || !/^[A-Za-z0-9.-]{1,191}$/.test(scope.sourceTenant)) throw new MedRecordsError('INVALID_SCOPE');
  return { accountId: scope.accountId, sourceTenant: scope.sourceTenant };
}
export function validateActor(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._@+-]{1,100}$/.test(value)) throw new MedRecordsError('INVALID_ACTOR', 403);
  return value;
}
export function validateId(value) {
  const id = String(value ?? '');
  if (!/^[1-9][0-9]{0,19}$/.test(id) || BigInt(id) > 18446744073709551615n) throw new MedRecordsError('INVALID_ID');
  return id;
}
export function validateDate(value, dateOnly = false) {
  const re = dateOnly ? /^\d{4}-\d{2}-\d{2}$/ : /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
  if (typeof value !== 'string' || !re.test(value) || Number(value.slice(0,4)) < 1000) throw new MedRecordsError('INVALID_COVERAGE');
  const full = dateOnly ? value + ' 00:00:00' : value;
  const d = new Date(full.replace(' ', 'T') + 'Z');
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0,19).replace('T',' ') !== full) throw new MedRecordsError('INVALID_COVERAGE');
  return value;
}
export function validateCoverage(start, end) {
  validateDate(start); validateDate(end);
  if (end <= start) throw new MedRecordsError('INVALID_COVERAGE');
  return { start, end };
}
export function normalizeAgentIdentity(value) {
  if (typeof value !== 'string' || value.length > 255 || /[\u0000-\u001f\u007f]/.test(value)) throw new MedRecordsError('INVALID_AGENT_IDENTITY');
  const key = value.normalize('NFKC').trim().replace(/\s+/g,' ').toUpperCase();
  if (!key || key.length > 255) throw new MedRecordsError('INVALID_AGENT_IDENTITY');
  return key;
}
export function pagination(options = {}) {
  const limit = Number(options.limit ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new MedRecordsError('INVALID_PAGINATION');
  return { limit, afterId: options.afterId == null ? '0' : validateId(options.afterId) };
}
