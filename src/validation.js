// Strict request-shape checks. Unknown fields are rejected so a typo ("allow_negatve") fails loudly
// instead of silently creating an account with the wrong rules.

import { E } from './errors.js';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export const MAX_ENTRIES = 100;
export const MAX_NAME = 120;
export const MAX_MEMO = 280;
export const MAX_KEY = 255;

function fail(problems) {
  return E.validation(`${problems.length} validation problem(s)`, problems);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rejectUnknown(body, allowed, problems, prefix = '') {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) problems.push({ path: prefix + key, message: 'unknown field' });
  }
}

function text(value, path, { max, min = 1, optional = false }, problems) {
  if (value === undefined || value === null) {
    if (!optional) problems.push({ path, message: 'is required' });
    return undefined;
  }
  if (typeof value !== 'string') {
    problems.push({ path, message: 'must be a string' });
    return undefined;
  }
  if (value.length < min || value.length > max) {
    problems.push({ path, message: `must be ${min}-${max} characters` });
    return undefined;
  }
  if (CONTROL_RE.test(value)) {
    problems.push({ path, message: 'must not contain control characters' });
    return undefined;
  }
  return value;
}

export function isValidId(value) {
  return typeof value === 'string' && ID_RE.test(value);
}

export function parseAccountInput(body) {
  if (!isObject(body)) throw fail([{ path: '', message: 'body must be a JSON object' }]);
  const problems = [];
  rejectUnknown(body, ['id', 'name', 'currency', 'allow_negative'], problems);
  const name = text(body.name, 'name', { max: MAX_NAME }, problems);
  if (typeof body.currency !== 'string' || !CURRENCY_RE.test(body.currency)) {
    problems.push({ path: 'currency', message: 'must be a 3-letter upper-case code such as USD' });
  }
  let id;
  if (body.id !== undefined) {
    if (isValidId(body.id)) id = body.id;
    else problems.push({ path: 'id', message: 'must match [A-Za-z0-9][A-Za-z0-9._:-]{0,63}' });
  }
  let allowNegative = false;
  if (body.allow_negative !== undefined) {
    if (typeof body.allow_negative === 'boolean') allowNegative = body.allow_negative;
    else problems.push({ path: 'allow_negative', message: 'must be true or false' });
  }
  if (problems.length) throw fail(problems);
  return { id, name, currency: body.currency, allowNegative };
}

export function parseTransactionInput(body) {
  if (!isObject(body)) throw fail([{ path: '', message: 'body must be a JSON object' }]);
  const problems = [];
  rejectUnknown(body, ['entries', 'memo'], problems);
  const memo = text(body.memo, 'memo', { max: MAX_MEMO, optional: true }, problems);
  const entries = [];
  if (!Array.isArray(body.entries)) {
    problems.push({ path: 'entries', message: 'must be an array' });
  } else if (body.entries.length < 2 || body.entries.length > MAX_ENTRIES) {
    problems.push({ path: 'entries', message: `must contain 2-${MAX_ENTRIES} entries` });
  } else {
    const seen = new Set();
    body.entries.forEach((entry, i) => {
      const at = `entries[${i}]`;
      if (!isObject(entry)) return problems.push({ path: at, message: 'must be an object' });
      rejectUnknown(entry, ['account', 'amount'], problems, `${at}.`);
      if (!isValidId(entry.account)) {
        problems.push({ path: `${at}.account`, message: 'must be a valid account id' });
      } else if (seen.has(entry.account)) {
        problems.push({ path: `${at}.account`, message: 'appears more than once in this transaction' });
      } else {
        seen.add(entry.account);
      }
      if (!Number.isSafeInteger(entry.amount) || entry.amount === 0) {
        problems.push({ path: `${at}.amount`, message: 'must be a non-zero integer in minor units (positive credits, negative debits)' });
      }
      entries.push({ account: entry.account, amount: entry.amount });
    });
  }
  if (problems.length) throw fail(problems);
  return { entries, memo: memo ?? null };
}

export function parseIdempotencyKey(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_KEY || CONTROL_RE.test(value)) {
    throw E.validation('Idempotency-Key header is required (1-255 printable characters)', [{ path: 'Idempotency-Key', message: 'missing or invalid' }]);
  }
  return value;
}

export function parseLimit(value, fallback = 50, max = 200) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw E.validation(`limit must be an integer from 1 to ${max}`, [{ path: 'limit', message: 'out of range' }]);
  return n;
}

export function parseCursorNumber(value) {
  if (value === null || value === undefined || value === '') return 0;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw E.validation('after must be a non-negative integer', [{ path: 'after', message: 'invalid cursor' }]);
  return n;
}
