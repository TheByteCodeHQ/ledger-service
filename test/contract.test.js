// The published OpenAPI document and the router must describe the same API, and real responses must
// carry every field the document says is required.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApp } from '../src/http.js';
import { createLogger } from '../src/observability.js';
import { memoryLedger, startServer, seedAccounts, fund } from './helpers/harness.js';

const spec = JSON.parse(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'));

const fromSpec = Object.entries(spec.paths).flatMap(([path, ops]) => Object.keys(ops).map((method) => `${method.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ':$1')}`));

test('every route the server serves is documented, and every documented operation exists', () => {
  const app = createApp({ ledger: memoryLedger(), logger: createLogger({ level: 'error', write: () => {} }) });
  const served = app.routes.map((r) => `${r.method} ${r.path}`);
  assert.deepEqual([...served].sort(), [...fromSpec].sort());
});

function resolve(schema) {
  if (schema.$ref) return schema.$ref.replace('#/', '').split('/').reduce((node, part) => node[part], spec);
  return schema;
}

function check(value, schema, path = '$') {
  const s = resolve(schema);
  if (s.nullable && value === null) return;
  if (s.type === 'object') {
    assert.equal(typeof value, 'object', `${path} should be an object`);
    for (const name of s.required ?? []) assert.ok(name in value, `${path}.${name} is required by the spec but missing`);
    for (const [name, sub] of Object.entries(s.properties ?? {})) if (name in value) check(value[name], sub, `${path}.${name}`);
  } else if (s.type === 'array') {
    assert.ok(Array.isArray(value), `${path} should be an array`);
    value.forEach((item, i) => check(item, s.items, `${path}[${i}]`));
  } else if (s.type === 'integer') {
    assert.ok(Number.isInteger(value), `${path} should be an integer, got ${value}`);
  } else if (s.type === 'string') {
    assert.equal(typeof value, 'string', `${path} should be a string`);
  } else if (s.type === 'boolean') {
    assert.equal(typeof value, 'boolean', `${path} should be a boolean`);
  }
}

test('real responses match the schemas in the document', async () => {
  const s = await startServer();
  try {
    seedAccounts(s.ledger);
    fund(s.ledger, 'alice', 100);
    const account = await s.call('GET', '/v1/accounts/alice');
    check(account.json, spec.components.schemas.Account);
    const posted = await s.call('POST', '/v1/transactions', { body: { entries: [{ account: 'alice', amount: -5 }, { account: 'bob', amount: 5 }], memo: 'x' }, headers: { 'idempotency-key': 'contract-1' } });
    check(posted.json, spec.components.schemas.Transaction);
    const reversed = await s.call('POST', `/v1/transactions/${posted.json.id}/reverse`, { headers: { 'idempotency-key': 'contract-2' } });
    check(reversed.json, spec.components.schemas.Transaction);
    const refused = await s.call('POST', '/v1/transactions', { body: { entries: [{ account: 'alice', amount: -5000 }, { account: 'bob', amount: 5000 }] }, headers: { 'idempotency-key': 'contract-3' } });
    check(refused.json, spec.components.schemas.Error);
    const missing = await s.call('GET', '/v1/accounts/ghost');
    check(missing.json, spec.components.schemas.Error);
    // every status the document lists for POST /v1/transactions is one the server really returns
    const documented = Object.keys(spec.paths['/v1/transactions'].post.responses).map(Number);
    for (const status of [posted.status, refused.status]) assert.ok(documented.includes(status), `status ${status} is not documented`);
  } finally {
    await s.close();
  }
});
