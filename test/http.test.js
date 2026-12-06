import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer, seedAccounts, fund, nextKey } from './helpers/harness.js';

async function withServer(overrides, fn) {
  const s = await startServer(overrides);
  try {
    seedAccounts(s.ledger);
    await fn(s);
  } finally {
    await s.close();
  }
}

const post = (s, body, key = nextKey(), extra = {}) => s.call('POST', '/v1/transactions', { body, headers: { 'idempotency-key': key, ...extra } });
const transferBody = (from, to, amount, memo) => ({ entries: [{ account: from, amount: -amount }, { account: to, amount }], ...(memo ? { memo } : {}) });

test('POST /v1/transactions: 201 with Location, then 200 and Idempotent-Replayed on retry', () => withServer({}, async (s) => {
  fund(s.ledger, 'alice', 500);
  const first = await post(s, transferBody('alice', 'bob', 100, 'rent'), 'k1');
  assert.equal(first.status, 201);
  assert.match(first.headers.get('location'), /^\/v1\/transactions\/[0-9a-f-]{36}$/);
  assert.equal(first.json.entries.length, 2);
  const retry = await post(s, transferBody('alice', 'bob', 100, 'rent'), 'k1');
  assert.equal(retry.status, 200);
  assert.equal(retry.headers.get('idempotent-replayed'), 'true');
  assert.equal(retry.json.id, first.json.id);
  const acct = await s.call('GET', '/v1/accounts/alice');
  assert.equal(acct.json.balance, 400);
}));

test('error cases map to the right status and a stable error code', () => withServer({}, async (s) => {
  fund(s.ledger, 'alice', 50);
  const cases = [
    [await post(s, transferBody('alice', 'bob', 51)), 422, 'insufficient_funds'],
    [await post(s, { entries: [{ account: 'alice', amount: -5 }, { account: 'bob', amount: 4 }] }), 422, 'unbalanced'],
    [await post(s, transferBody('alice', 'ghost', 5)), 422, 'unknown_account'],
    [await post(s, transferBody('alice', 'eur-wallet', 5)), 422, 'currency_mismatch'],
    [await s.call('POST', '/v1/transactions', { body: transferBody('alice', 'bob', 5) }), 400, 'validation_error'],
    [await s.call('GET', '/v1/accounts/ghost'), 404, 'not_found'],
    [await s.call('GET', '/v1/transactions/ghost'), 404, 'not_found'],
    [await s.call('GET', '/nope'), 404, 'not_found'],
  ];
  for (const [res, status, code] of cases) {
    assert.equal(res.status, status, res.text);
    assert.equal(res.json.error.code, code);
    assert.ok(res.json.error.request_id);
  }
}));

test('the same Idempotency-Key with a different body is 422', () => withServer({}, async (s) => {
  fund(s.ledger, 'alice', 50);
  await post(s, transferBody('alice', 'bob', 5), 'dup');
  const res = await post(s, transferBody('alice', 'bob', 6), 'dup');
  assert.equal(res.status, 422);
  assert.equal(res.json.error.code, 'idempotency_key_reused');
}));

test('validation: unknown fields, bad amounts, duplicates and too-few entries are all 400 with paths', () => withServer({}, async (s) => {
  const bad = [
    { entries: [{ account: 'alice', amount: -1 }, { account: 'bob', amount: 1 }], extra: true },
    { entries: [{ account: 'alice', amount: -1.5 }, { account: 'bob', amount: 1.5 }] },
    { entries: [{ account: 'alice', amount: '5' }, { account: 'bob', amount: -5 }] },
    { entries: [{ account: 'alice', amount: 0 }, { account: 'bob', amount: 0 }] },
    { entries: [{ account: 'alice', amount: 5 }, { account: 'alice', amount: -5 }] },
    { entries: [{ account: 'alice', amount: 5 }] },
    { entries: 'nope' },
    { entries: [{ account: 'alice', amount: -1 }, { account: 'bob', amount: 1 }], memo: 'line\nbreak' },
    [],
    'text',
  ];
  for (const body of bad) {
    const res = await post(s, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.ok(Array.isArray(res.json.error.details) && res.json.error.details.length >= 1, JSON.stringify(body));
  }
}));

test('malformed JSON, wrong content type and oversize bodies', () => withServer({ maxBodyBytes: 1024 }, async (s) => {
  const h = { 'idempotency-key': 'x' };
  const badJson = await s.call('POST', '/v1/transactions', { raw: '{nope', headers: { ...h, 'content-type': 'application/json' } });
  assert.equal(badJson.status, 400);
  const wrongType = await s.call('POST', '/v1/transactions', { raw: '{}', headers: { ...h, 'content-type': 'text/plain' } });
  assert.equal(wrongType.status, 415);
  const huge = await s.call('POST', '/v1/transactions', { raw: JSON.stringify({ memo: 'x'.repeat(5000) }), headers: { ...h, 'content-type': 'application/json' } });
  assert.equal(huge.status, 413);
  const empty = await s.call('POST', '/v1/transactions', { headers: h });
  assert.equal(empty.status, 400);
}));

test('a chunked body that never declares its length is still cut off at the limit', () => withServer({ maxBodyBytes: 1024 }, async (s) => {
  const status = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: s.port, method: 'POST', path: '/v1/transactions', headers: { 'content-type': 'application/json', 'idempotency-key': 'chunky', 'transfer-encoding': 'chunked' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', (err) => (err.code === 'ECONNRESET' ? resolve(413) : reject(err)));
    for (let i = 0; i < 8; i++) req.write('x'.repeat(512));
    req.end();
  });
  assert.equal(status, 413);
}));

test('wrong method on a known path is 405 with an Allow header', () => withServer({}, async (s) => {
  const res = await s.call('DELETE', '/v1/accounts/alice');
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET');
}));

test('accounts: create, retry safely, conflict, list with paging', () => withServer({}, async (s) => {
  const made = await s.call('POST', '/v1/accounts', { body: { id: 'carol', name: 'Carol', currency: 'USD' } });
  assert.equal(made.status, 201);
  assert.equal(made.json.balance, 0);
  assert.equal((await s.call('POST', '/v1/accounts', { body: { id: 'carol', name: 'Carol', currency: 'USD' } })).status, 200);
  const clash = await s.call('POST', '/v1/accounts', { body: { id: 'carol', name: 'Carol', currency: 'USD', allow_negative: true } });
  assert.equal(clash.status, 409);
  const typo = await s.call('POST', '/v1/accounts', { body: { name: 'X', currency: 'USD', allow_negatve: true } });
  assert.equal(typo.status, 400);
  const lowercase = await s.call('POST', '/v1/accounts', { body: { name: 'X', currency: 'usd' } });
  assert.equal(lowercase.status, 400);
  const generated = await s.call('POST', '/v1/accounts', { body: { name: 'No id', currency: 'USD' } });
  assert.equal(generated.status, 201);
  assert.ok(generated.json.id.length > 10);
  const ids = [];
  let after = '';
  for (let i = 0; i < 10; i++) {
    const page = await s.call('GET', `/v1/accounts?limit=2&after=${encodeURIComponent(after)}`);
    ids.push(...page.json.accounts.map((a) => a.id));
    if (!page.json.next_after) break;
    after = page.json.next_after;
  }
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes('carol') && ids.includes('alice'));
}));

test('reverse endpoint: 201, replay 200, second reversal 409, bad body 400', () => withServer({}, async (s) => {
  fund(s.ledger, 'alice', 100);
  const sent = await post(s, transferBody('alice', 'bob', 40));
  const rev = await s.call('POST', `/v1/transactions/${sent.json.id}/reverse`, { body: { memo: 'oops' }, headers: { 'idempotency-key': 'rev' } });
  assert.equal(rev.status, 201);
  assert.equal(rev.json.memo, 'oops');
  assert.equal((await s.call('POST', `/v1/transactions/${sent.json.id}/reverse`, { body: { memo: 'oops' }, headers: { 'idempotency-key': 'rev' } })).status, 200);
  assert.equal((await s.call('POST', `/v1/transactions/${sent.json.id}/reverse`, { headers: { 'idempotency-key': 'other' } })).status, 409);
  assert.equal((await s.call('POST', `/v1/transactions/${sent.json.id}/reverse`, { body: { memo: 5 }, headers: { 'idempotency-key': 'k9' } })).status, 400);
  assert.equal((await s.call('POST', `/v1/transactions/${sent.json.id}/reverse`, { body: { memoo: 'x' }, headers: { 'idempotency-key': 'k10' } })).status, 400);
  assert.equal((await s.call('GET', `/v1/transactions/${sent.json.id}`)).json.reversed_by, rev.json.id);
}));

test('history endpoint returns a running balance and honours limit/after', () => withServer({}, async (s) => {
  fund(s.ledger, 'alice', 100);
  await post(s, transferBody('alice', 'bob', 10));
  await post(s, transferBody('alice', 'bob', 20));
  const all = await s.call('GET', '/v1/accounts/alice/entries?limit=2');
  assert.deepEqual(all.json.entries.map((e) => e.balance_after), [100, 90]);
  const rest = await s.call('GET', `/v1/accounts/alice/entries?after=${all.json.next_after}`);
  assert.deepEqual(rest.json.entries.map((e) => e.balance_after), [70]);
  assert.equal((await s.call('GET', '/v1/accounts/alice/entries?limit=0')).status, 400);
  assert.equal((await s.call('GET', '/v1/accounts/alice/entries?limit=9999')).status, 400);
  assert.equal((await s.call('GET', '/v1/accounts/alice/entries?after=-1')).status, 400);
}));

test('integrity endpoint is 200 when sound and 500 when stored balances were tampered with', () => withServer({}, async (s) => {
  fund(s.ledger, 'alice', 100);
  assert.equal((await s.call('GET', '/v1/integrity')).status, 200);
  s.ledger.db.exec("UPDATE accounts SET balance = 7 WHERE id = 'bob'");
  const res = await s.call('GET', '/v1/integrity');
  assert.equal(res.status, 500);
  assert.equal(res.json.error.code, 'integrity_violation');
  assert.equal(res.json.error.details.balance_mismatches[0].account, 'bob');
}));

test('bearer token: required everywhere except health probes, compared safely', () => withServer({ token: 'a-long-enough-secret' }, async (s) => {
  assert.equal((await s.call('GET', '/healthz')).status, 200);
  assert.equal((await s.call('GET', '/readyz')).status, 200);
  const none = await s.call('GET', '/v1/accounts');
  assert.equal(none.status, 401);
  assert.equal(none.headers.get('www-authenticate'), 'Bearer');
  assert.equal((await s.call('GET', '/v1/accounts', { headers: { authorization: 'Bearer nope' } })).status, 401);
  assert.equal((await s.call('GET', '/v1/accounts', { headers: { authorization: 'Basic a-long-enough-secret' } })).status, 401);
  assert.equal((await s.call('GET', '/metrics')).status, 401);
  assert.equal((await s.call('GET', '/v1/accounts', { headers: { authorization: 'Bearer a-long-enough-secret' } })).status, 200);
  // an unauthenticated caller learns nothing about whether a route or a body would have been valid
  assert.equal((await s.call('POST', '/v1/transactions', { raw: '{nope', headers: { 'content-type': 'application/json' } })).status, 401);
}));

test('request ids: a sane incoming one is echoed, a hostile one is replaced', () => withServer({}, async (s) => {
  const good = await s.call('GET', '/healthz', { headers: { 'x-request-id': 'trace-123' } });
  assert.equal(good.headers.get('x-request-id'), 'trace-123');
  const hostile = await s.call('GET', '/healthz', { headers: { 'x-request-id': 'a b"c' } });
  assert.match(hostile.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
}));

test('logs: one JSON line per request, never the token, memo or body', () => withServer({ token: 'a-long-enough-secret' }, async (s) => {
  fund(s.ledger, 'alice', 100);
  await post(s, transferBody('alice', 'bob', 5, 'SECRET-MEMO-TEXT'), nextKey(), { authorization: 'Bearer a-long-enough-secret' });
  await s.call('GET', '/v1/accounts', { headers: { authorization: 'Bearer wrong-token-value' } });
  const text = s.logs();
  assert.ok(!text.includes('a-long-enough-secret'));
  assert.ok(!text.includes('wrong-token-value'));
  assert.ok(!text.includes('SECRET-MEMO-TEXT'));
  const lines = s.logLines().filter((l) => l.msg === 'request');
  assert.ok(lines.length >= 2);
  const created = lines.find((l) => l.route === '/v1/transactions');
  assert.equal(created.status, 201);
  assert.equal(created.method, 'POST');
  assert.equal(lines.find((l) => l.status === 401).error, 'unauthorized');
}));

test('metrics: counts by fixed route label, unknown paths cannot create new labels', () => withServer({}, async (s) => {
  for (let i = 0; i < 20; i++) await s.call('GET', `/random-path-${i}`);
  await s.call('GET', '/v1/accounts/alice');
  await s.call('GET', '/v1/accounts/bob');
  const text = (await s.call('GET', '/metrics')).text;
  assert.match(text, /ledger_http_requests_total\{method="GET",route="unmatched",status="404"\} 20/);
  assert.match(text, /ledger_http_requests_total\{method="GET",route="\/v1\/accounts\/:id",status="200"\} 2/);
  assert.ok(!text.includes('random-path'));
  assert.match(text, /ledger_http_request_duration_ms_count\{route="\/v1\/accounts\/:id"\} 2/);
}));

test('readyz reports 503 when the database is gone, healthz stays up', () => withServer({}, async (s) => {
  s.ledger.db.close();
  assert.equal((await s.call('GET', '/healthz')).status, 200);
  const ready = await s.call('GET', '/readyz');
  assert.equal(ready.status, 503, 'a closed database must make the service not ready');
  s.ledger.db = { close() {} };
}));

test('internal errors never leak details to the client', () => withServer({}, async (s) => {
  s.ledger.getAccount = () => { throw new Error('secret stack detail'); };
  const res = await s.call('GET', '/v1/accounts/alice');
  assert.equal(res.status, 500);
  assert.equal(res.json.error.message, 'internal error');
  assert.ok(!res.text.includes('secret stack detail'));
  assert.ok(s.logs().includes('secret stack detail'));
}));

test('close() stops listening and closes the database', async () => {
  const s = await startServer();
  await s.close();
  await assert.rejects(fetch(`${s.base}/healthz`));
  assert.throws(() => s.ledger.ping());
});
