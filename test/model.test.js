// Model-based test: a second, deliberately naive implementation of the rules is run side by side with the
// real ledger on thousands of random operations (valid, invalid, retried, reversed). They must agree on
// every outcome and every balance. Same author for both, so it checks consistency, not that the rules are right.

import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryLedger } from './helpers/harness.js';

function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ACCOUNTS = [
  { id: 'u1', currency: 'USD', neg: false }, { id: 'u2', currency: 'USD', neg: false }, { id: 'u3', currency: 'USD', neg: false },
  { id: 'ub', currency: 'USD', neg: true }, { id: 'e1', currency: 'EUR', neg: false }, { id: 'eb', currency: 'EUR', neg: true },
];

class Model {
  constructor() {
    this.balance = new Map(ACCOUNTS.map((a) => [a.id, 0]));
    this.meta = new Map(ACCOUNTS.map((a) => [a.id, a]));
    this.txs = new Map(); // id -> { entries, reverses }
    this.keys = new Map(); // key -> { fingerprint, id }
    this.reversed = new Set();
    this.n = 0;
  }

  apply(entries, key, fingerprint, reverses) {
    for (const e of entries) if (!this.meta.has(e.account)) return { code: 'unknown_account' };
    if (new Set(entries.map((e) => this.meta.get(e.account).currency)).size > 1) return { code: 'currency_mismatch' };
    for (const e of entries) {
      const next = this.balance.get(e.account) + e.amount;
      if (!Number.isSafeInteger(next)) return { code: 'balance_overflow' };
      if (next < 0 && !this.meta.get(e.account).neg) return { code: 'insufficient_funds' };
    }
    for (const e of entries) this.balance.set(e.account, this.balance.get(e.account) + e.amount);
    const id = `m${++this.n}`;
    this.txs.set(id, { entries, reverses });
    this.keys.set(key, { fingerprint, id });
    if (reverses) this.reversed.add(reverses);
    return { ok: true, id, replayed: false };
  }

  post(key, entries, memo) {
    if (entries.reduce((s, e) => s + BigInt(e.amount), 0n) !== 0n) return { code: 'unbalanced' };
    const fingerprint = JSON.stringify([[...entries].sort((a, b) => (a.account < b.account ? -1 : 1)).map((e) => [e.account, e.amount]), memo]);
    const seen = this.keys.get(key);
    if (seen) return seen.fingerprint === fingerprint ? { ok: true, id: seen.id, replayed: true } : { code: 'idempotency_key_reused' };
    return this.apply(entries, key, fingerprint, null);
  }

  reverse(key, id) {
    const fingerprint = `reverse|${id}`;
    const seen = this.keys.get(key);
    if (seen) return seen.fingerprint === fingerprint ? { ok: true, id: seen.id, replayed: true } : { code: 'idempotency_key_reused' };
    const original = this.txs.get(id);
    if (!original) return { code: 'not_found' };
    if (original.reverses) return { code: 'cannot_reverse_a_reversal' };
    if (this.reversed.has(id)) return { code: 'already_reversed' };
    return this.apply(original.entries.map((e) => ({ account: e.account, amount: -e.amount })), key, fingerprint, id);
  }
}

function run(seed, steps) {
  const rand = prng(seed);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const ledger = memoryLedger();
  for (const a of ACCOUNTS) ledger.createAccount({ id: a.id, name: a.id, currency: a.currency, allowNegative: a.neg });
  const model = new Model();
  const realIds = new Map(); // model id -> real id
  const used = []; // { key, entries } for retries
  const outcomes = {};

  const attempt = (fn) => {
    try { return { ok: true, ...fn() }; } catch (err) { return { code: err.code ?? `crash:${err.message}` }; }
  };

  for (let step = 0; step < steps; step++) {
    const roll = rand();
    let expected;
    let actual;
    if (roll < 0.8) {
      let key;
      let entries;
      if (used.length && rand() < 0.25) {
        const prior = pick(used);
        key = prior.key;
        entries = rand() < 0.6 ? prior.entries : prior.entries.map((e, i) => (i === 0 ? { ...e, amount: e.amount + 1 } : e));
      } else {
        key = `k${step}`;
        const size = 2 + Math.floor(rand() * 3);
        const pool = rand() < 0.05 ? [...ACCOUNTS.map((a) => a.id), 'ghost'] : rand() < 0.1 ? ACCOUNTS.map((a) => a.id) : ACCOUNTS.filter((a) => a.currency === 'USD').map((a) => a.id);
        const chosen = [];
        while (chosen.length < Math.min(size, pool.length)) { const a = pick(pool); if (!chosen.includes(a)) chosen.push(a); }
        const big = rand() < 0.03;
        const amounts = chosen.slice(0, -1).map(() => (big ? Number.MAX_SAFE_INTEGER - 5 : 1 + Math.floor(rand() * 250)) * (rand() < 0.5 ? -1 : 1));
        const last = -amounts.reduce((s, x) => s + x, 0);
        amounts.push(rand() < 0.07 ? last + 1 : last);
        entries = chosen.map((account, i) => ({ account, amount: amounts[i] })).filter((e) => e.amount !== 0);
        if (entries.length < 2 || amounts.some((x) => !Number.isSafeInteger(x))) continue;
        used.push({ key, entries });
      }
      const memo = rand() < 0.5 ? null : 'm';
      expected = model.post(key, entries, memo);
      actual = attempt(() => { const r = ledger.postTransaction({ idempotencyKey: key, entries, memo }); return { id: r.transaction.id, replayed: r.replayed }; });
      if (expected.ok && actual.ok && !expected.replayed) realIds.set(expected.id, actual.id);
    } else {
      const ids = [...realIds.keys()];
      const target = rand() < 0.05 || !ids.length ? 'ghost' : pick(ids);
      const key = rand() < 0.2 && used.length ? pick(used).key : `r${step}`;
      expected = model.reverse(key, target);
      actual = attempt(() => { const r = ledger.reverseTransaction({ id: target === 'ghost' ? 'ghost' : realIds.get(target), idempotencyKey: key }); return { id: r.transaction.id, replayed: r.replayed }; });
      if (expected.ok && actual.ok && !expected.replayed) realIds.set(expected.id, actual.id);
    }
    const label = expected.ok ? (expected.replayed ? 'replayed' : 'posted') : expected.code;
    outcomes[label] = (outcomes[label] ?? 0) + 1;
    assert.equal(actual.ok ? (actual.replayed ? 'replayed' : 'posted') : actual.code, label, `seed ${seed} step ${step}`);
    if (step % 50 === 0) {
      for (const a of ACCOUNTS) assert.equal(ledger.getAccount(a.id).balance, model.balance.get(a.id), `seed ${seed} step ${step} account ${a.id}`);
    }
  }
  for (const a of ACCOUNTS) assert.equal(ledger.getAccount(a.id).balance, model.balance.get(a.id), `seed ${seed} final ${a.id}`);
  assert.equal(ledger.integrity().ok, true);
  return outcomes;
}

test('the ledger agrees with an independent model on 5 seeds x 3000 random operations', () => {
  const total = {};
  for (const seed of [1, 2, 3, 4, 5]) {
    for (const [k, v] of Object.entries(run(seed, 3000))) total[k] = (total[k] ?? 0) + v;
  }
  // The run must actually exercise every interesting outcome, or agreement would prove little.
  for (const needed of ['posted', 'replayed', 'insufficient_funds', 'unbalanced', 'idempotency_key_reused', 'already_reversed', 'unknown_account', 'currency_mismatch', 'not_found']) {
    assert.ok((total[needed] ?? 0) >= 5, `outcome '${needed}' occurred only ${total[needed] ?? 0} times: ${JSON.stringify(total)}`);
  }
});
