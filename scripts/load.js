// A small closed-loop load test against a real server and a real database file on this machine.
// Usage: npm run load [requests] [concurrency]
// It reports what THIS machine did; it is not a capacity claim for any other environment.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/observability.js';

const total = Number(process.argv[2] ?? 5000);
const concurrency = Number(process.argv[3] ?? 16);
const dir = mkdtempSync(join(tmpdir(), 'ledger-load-'));

const config = loadConfig({ PORT: '0', HOST: '127.0.0.1', LEDGER_DB: join(dir, 'ledger.db') });
const running = await start(config, { logger: createLogger({ level: 'error', write: () => {} }) });
const base = `http://127.0.0.1:${running.port}`;
const json = { 'content-type': 'application/json' };

const accounts = Array.from({ length: 200 }, (_, i) => `acct-${i}`);
await fetch(`${base}/v1/accounts`, { method: 'POST', headers: json, body: JSON.stringify({ id: 'bank', name: 'bank', currency: 'USD', allow_negative: true }) });
for (const id of accounts) {
  await fetch(`${base}/v1/accounts`, { method: 'POST', headers: json, body: JSON.stringify({ id, name: id, currency: 'USD' }) });
  await fetch(`${base}/v1/transactions`, { method: 'POST', headers: { ...json, 'idempotency-key': `fund-${id}` }, body: JSON.stringify({ entries: [{ account: 'bank', amount: -1_000_000 }, { account: id, amount: 1_000_000 }] }) });
}

const latencies = [];
const statuses = new Map();
let issued = 0;

async function worker(id) {
  while (issued < total) {
    const n = issued++;
    const from = accounts[(n * 7 + id) % accounts.length];
    const to = accounts[(n * 13 + id + 1) % accounts.length];
    if (from === to) continue;
    const started = performance.now();
    const res = await fetch(`${base}/v1/transactions`, {
      method: 'POST',
      headers: { ...json, 'idempotency-key': `load-${n}` },
      body: JSON.stringify({ entries: [{ account: from, amount: -(1 + (n % 50)) }, { account: to, amount: 1 + (n % 50) }] }),
    });
    await res.arrayBuffer();
    latencies.push(performance.now() - started);
    statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
  }
}

const t0 = performance.now();
await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i)));
const seconds = (performance.now() - t0) / 1000;

latencies.sort((a, b) => a - b);
const pct = (p) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))].toFixed(2);
const integrity = (await (await fetch(`${base}/v1/integrity`)).json()).ok;

console.log(`requests        ${latencies.length} (${concurrency} concurrent clients)`);
console.log(`status codes    ${[...statuses].map(([s, n]) => `${s}x${n}`).join(' ')}`);
console.log(`throughput      ${(latencies.length / seconds).toFixed(0)} postings/s`);
console.log(`latency ms      p50 ${pct(50)}  p95 ${pct(95)}  p99 ${pct(99)}  max ${latencies.at(-1).toFixed(2)}`);
console.log(`integrity check ${integrity ? 'ok' : 'FAILED'}`);
console.log(`environment     node ${process.version}, ${process.platform}, synchronous=FULL, WAL, one process`);

await running.close();
rmSync(dir, { recursive: true, force: true });
process.exit(integrity ? 0 : 1);
