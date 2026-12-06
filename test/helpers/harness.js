// Shared test plumbing: an in-memory ledger, a real HTTP server on a random port, and a tiny client.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../../src/ledger.js';
import { start } from '../../src/server.js';
import { loadConfig } from '../../src/config.js';
import { createLogger } from '../../src/observability.js';

export function memoryLedger() {
  let tick = 0;
  return Ledger.open(':memory:', { now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)) });
}

export function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-test-'));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function startServer(overrides = {}) {
  const lines = [];
  const config = { ...loadConfig({ PORT: '0', HOST: '127.0.0.1', LEDGER_DB: ':memory:' }), ...overrides };
  const logger = createLogger({ level: 'debug', write: (line) => lines.push(line) });
  const running = await start(config, { logger });
  const base = `http://127.0.0.1:${running.port}`;
  const call = async (method, path, { body, headers = {}, raw } = {}) => {
    const init = { method, headers: { ...headers } };
    if (raw !== undefined) init.body = raw;
    else if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers['content-type'] ??= 'application/json';
    }
    const res = await fetch(base + path, init);
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    return { status: res.status, headers: res.headers, text, json };
  };
  return { ...running, base, call, logs: () => lines.join(''), logLines: () => lines.map((l) => JSON.parse(l)) };
}

let counter = 0;
export const nextKey = () => `key-${++counter}`;

export function seedAccounts(ledger) {
  ledger.createAccount({ id: 'alice', name: 'Alice', currency: 'USD', allowNegative: false });
  ledger.createAccount({ id: 'bob', name: 'Bob', currency: 'USD', allowNegative: false });
  ledger.createAccount({ id: 'bank', name: 'Bank funding', currency: 'USD', allowNegative: true });
  ledger.createAccount({ id: 'eur-wallet', name: 'Euro wallet', currency: 'EUR', allowNegative: false });
}

export const fund = (ledger, account, amount) =>
  ledger.postTransaction({ idempotencyKey: nextKey(), entries: [{ account: 'bank', amount: -amount }, { account, amount }], memo: 'funding' });
