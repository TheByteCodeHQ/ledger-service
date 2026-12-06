// Real contention: several OS processes write to one SQLite file at once. This is what BEGIN IMMEDIATE,
// the UNIQUE idempotency key and the in-transaction balance check are for.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ledger } from '../src/ledger.js';
import { tempDir } from './helpers/harness.js';

const HAMMER = fileURLToPath(new URL('./helpers/hammer.js', import.meta.url));
const WORKERS = 4;
const ITERATIONS = 250;
const SHARED = 25;
const FUNDING = 5000;

function runWorker(dbPath, id) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', HAMMER, dbPath, String(id), String(ITERATIONS), String(SHARED)]);
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => (code === 0 ? resolve({ stats: JSON.parse(out), err }) : reject(new Error(`worker ${id} exited ${code}: ${err}`))));
  });
}

test('4 processes hammering one database keep every invariant', { timeout: 120000 }, async () => {
  const tmp = tempDir();
  const dbPath = join(tmp.dir, 'ledger.db');
  try {
    const ledger = Ledger.open(dbPath);
    ledger.createAccount({ id: 'bank', name: 'bank', currency: 'USD', allowNegative: true });
    for (const id of ['p1', 'p2', 'p3', 'p4']) {
      ledger.createAccount({ id, name: id, currency: 'USD', allowNegative: false });
      ledger.postTransaction({ idempotencyKey: `fund-${id}`, entries: [{ account: 'bank', amount: -FUNDING }, { account: id, amount: FUNDING }], memo: null });
    }
    const setupTransactions = 4;

    const results = await Promise.all(Array.from({ length: WORKERS }, (_, i) => runWorker(dbPath, i)));
    const sum = (field) => results.reduce((s, r) => s + r.stats[field], 0);

    assert.equal(sum('other'), 0, results.map((r) => r.err).join(''));
    // every attempt ended as exactly one of: created, replayed, refused for lack of funds
    assert.equal(sum('created') + sum('replayed') + sum('insufficient'), WORKERS * (ITERATIONS + SHARED));

    const all = ledger.listTransactions({ after: 0, limit: 200 });
    let count = all.transactions.length;
    let cursor = all.next_after;
    while (cursor !== null) {
      const page = ledger.listTransactions({ after: cursor, limit: 200 });
      count += page.transactions.length;
      cursor = page.next_after;
    }
    assert.equal(count, setupTransactions + sum('created'), 'one stored transaction per created posting, none lost or doubled');

    // the shared keys were posted by all workers: at most one transaction each (some may have been refused by every worker)
    const sharedRows = ledger.db.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT idempotency_key) AS keys FROM transactions WHERE idempotency_key LIKE 'shared-%'").get();
    assert.equal(sharedRows.n, sharedRows.keys, 'no shared key produced two transactions');
    assert.ok(sharedRows.n >= 1 && sharedRows.n <= SHARED, `shared postings stored: ${sharedRows.n}`);
    assert.ok(sum('replayed') >= 1, 'workers must have replayed each other\'s keys, otherwise nothing was contended');

    const report = ledger.integrity();
    assert.equal(report.ok, true, JSON.stringify(report));
    const balances = ['p1', 'p2', 'p3', 'p4'].map((id) => ledger.getAccount(id).balance);
    assert.ok(balances.every((b) => b >= 0), `a no-overdraft account went negative: ${balances}`);
    assert.equal(balances.reduce((s, b) => s + b, 0), FUNDING * 4, 'money was neither created nor destroyed');
    assert.equal(ledger.getAccount('bank').balance, -FUNDING * 4);
    ledger.close();
  } finally {
    tmp.remove();
  }
});

test('two connections racing on the same Idempotency-Key produce one transaction', () => {
  const tmp = tempDir();
  const dbPath = join(tmp.dir, 'ledger.db');
  try {
    const a = Ledger.open(dbPath);
    const b = Ledger.open(dbPath);
    a.createAccount({ id: 'x', name: 'x', currency: 'USD', allowNegative: true });
    a.createAccount({ id: 'y', name: 'y', currency: 'USD', allowNegative: true });
    const body = { idempotencyKey: 'race', entries: [{ account: 'x', amount: -5 }, { account: 'y', amount: 5 }], memo: null };
    const first = a.postTransaction(body);
    const second = b.postTransaction(body);
    assert.equal(first.replayed, false);
    assert.equal(second.replayed, true);
    assert.equal(second.transaction.id, first.transaction.id);
    assert.equal(a.getAccount('y').balance, 5);
    a.close();
    b.close();
  } finally {
    tmp.remove();
  }
});

test('opening a fresh database from several processes at once creates the schema exactly once', async () => {
  const tmp = tempDir();
  const dbPath = join(tmp.dir, 'fresh.db');
  try {
    const script = `import {Ledger} from ${JSON.stringify(new URL('../src/ledger.js', import.meta.url).href)}; const l = Ledger.open(${JSON.stringify(dbPath)}); l.close();`;
    const runs = Array.from({ length: 6 }, () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script]);
      let err = '';
      child.stderr.on('data', (d) => { err += d; });
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err))));
    }));
    await Promise.all(runs);
    const ledger = Ledger.open(dbPath);
    assert.equal(ledger.db.prepare('PRAGMA user_version').get().user_version, 1);
    ledger.close();
  } finally {
    tmp.remove();
  }
});
