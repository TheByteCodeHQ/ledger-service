// A worker process for the concurrency test: many postings against a database file shared with other workers.
// Usage: node hammer.js <dbPath> <workerId> <iterations> <sharedKeys>

import { Ledger } from '../../src/ledger.js';

const [dbPath, workerArg, iterationsArg, sharedArg] = process.argv.slice(2);
const worker = Number(workerArg);
const iterations = Number(iterationsArg);
const sharedKeys = Number(sharedArg);
const ledger = Ledger.open(dbPath);
const accounts = ['p1', 'p2', 'p3', 'p4'];

let seed = (worker + 1) * 7919;
const rand = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };

const stats = { created: 0, replayed: 0, insufficient: 0, busy: 0, other: 0 };

function post(key, from, to, amount) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const r = ledger.postTransaction({ idempotencyKey: key, entries: [{ account: from, amount: -amount }, { account: to, amount }], memo: null });
      if (r.replayed) stats.replayed++; else stats.created++;
      return;
    } catch (err) {
      if (err.code === 'insufficient_funds') { stats.insufficient++; return; }
      if (err.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(err.errcode & 0xff)) { stats.busy++; continue; }
      stats.other++;
      process.stderr.write(`unexpected: ${err.code} ${err.message}\n`);
      return;
    }
  }
}

// Every worker posts the same payload under the same shared keys: exactly one transaction per key may exist.
for (let j = 0; j < sharedKeys; j++) post(`shared-${j}`, 'p1', 'p2', 1 + j);
for (let i = 0; i < iterations; i++) {
  const from = accounts[Math.floor(rand() * accounts.length)];
  let to = accounts[Math.floor(rand() * accounts.length)];
  if (to === from) to = accounts[(accounts.indexOf(from) + 1) % accounts.length];
  post(`w${worker}-${i}`, from, to, 1 + Math.floor(rand() * 400));
}
ledger.close();
process.stdout.write(`${JSON.stringify(stats)}\n`);
