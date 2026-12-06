import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryLedger, seedAccounts, fund, nextKey } from './helpers/harness.js';

const MAX = Number.MAX_SAFE_INTEGER;

function setup() {
  const ledger = memoryLedger();
  seedAccounts(ledger);
  return ledger;
}

const code = (fn) => {
  try { fn(); } catch (err) { return err.code; }
  return 'no-error';
};

const transfer = (ledger, from, to, amount, key = nextKey()) =>
  ledger.postTransaction({ idempotencyKey: key, entries: [{ account: from, amount: -amount }, { account: to, amount }], memo: null });

test('a posting moves money and keeps the books balanced', () => {
  const ledger = setup();
  fund(ledger, 'alice', 1000);
  transfer(ledger, 'alice', 'bob', 300);
  assert.equal(ledger.getAccount('alice').balance, 700);
  assert.equal(ledger.getAccount('bob').balance, 300);
  assert.equal(ledger.getAccount('bank').balance, -1000);
  assert.equal(ledger.integrity().ok, true);
});

test('entries that do not sum to zero are refused', () => {
  const ledger = setup();
  assert.equal(code(() => ledger.postTransaction({ idempotencyKey: 'k', entries: [{ account: 'bank', amount: -10 }, { account: 'alice', amount: 9 }], memo: null })), 'unbalanced');
});

test('a float sum cannot hide an unbalanced posting', () => {
  // In floating point, ((MAX + 1) + 1 - MAX) - 1 is exactly 0 even though the true sum is 1.
  const ledger = setup();
  ledger.createAccount({ id: 'a', name: 'a', currency: 'USD', allowNegative: true });
  ledger.createAccount({ id: 'b', name: 'b', currency: 'USD', allowNegative: true });
  ledger.createAccount({ id: 'c', name: 'c', currency: 'USD', allowNegative: true });
  ledger.createAccount({ id: 'd', name: 'd', currency: 'USD', allowNegative: true });
  ledger.createAccount({ id: 'e', name: 'e', currency: 'USD', allowNegative: true });
  const entries = [{ account: 'a', amount: MAX }, { account: 'b', amount: 1 }, { account: 'c', amount: 1 }, { account: 'd', amount: -MAX }, { account: 'e', amount: -1 }];
  assert.equal(entries.reduce((s, e) => s + e.amount, 0), 0, 'the float sum really is 0');
  assert.equal(code(() => ledger.postTransaction({ idempotencyKey: 'k', entries, memo: null })), 'unbalanced');
});

test('an overdraft is refused and nothing is written, even for the other legs', () => {
  const ledger = setup();
  fund(ledger, 'alice', 100);
  const before = ledger.listTransactions({ after: 0, limit: 100 }).transactions.length;
  const entries = [{ account: 'alice', amount: -101 }, { account: 'bob', amount: 50 }, { account: 'bank', amount: 51 }];
  assert.equal(code(() => ledger.postTransaction({ idempotencyKey: 'k', entries, memo: null })), 'insufficient_funds');
  assert.equal(ledger.getAccount('alice').balance, 100);
  assert.equal(ledger.getAccount('bob').balance, 0);
  assert.equal(ledger.listTransactions({ after: 0, limit: 100 }).transactions.length, before);
  assert.equal(ledger.integrity().ok, true);
});

test('spending exactly the whole balance is allowed', () => {
  const ledger = setup();
  fund(ledger, 'alice', 100);
  transfer(ledger, 'alice', 'bob', 100);
  assert.equal(ledger.getAccount('alice').balance, 0);
});

test('an account flagged allow_negative may go below zero', () => {
  const ledger = setup();
  transfer(ledger, 'bank', 'alice', 5);
  assert.equal(ledger.getAccount('bank').balance, -5);
});

test('unknown accounts and mixed currencies are refused', () => {
  const ledger = setup();
  assert.equal(code(() => transfer(ledger, 'bank', 'nobody', 5)), 'unknown_account');
  assert.equal(code(() => transfer(ledger, 'bank', 'eur-wallet', 5)), 'currency_mismatch');
});

test('a balance that would leave the safe integer range is refused', () => {
  const ledger = setup();
  transfer(ledger, 'bank', 'alice', MAX);
  assert.equal(code(() => transfer(ledger, 'bank', 'alice', 1)), 'balance_overflow');
  assert.equal(ledger.getAccount('alice').balance, MAX);
});

test('replaying an Idempotency-Key returns the original and posts nothing new', () => {
  const ledger = setup();
  fund(ledger, 'alice', 100);
  const first = transfer(ledger, 'alice', 'bob', 40, 'same-key');
  const again = transfer(ledger, 'alice', 'bob', 40, 'same-key');
  assert.equal(first.replayed, false);
  assert.equal(again.replayed, true);
  assert.equal(again.transaction.id, first.transaction.id);
  assert.equal(ledger.getAccount('alice').balance, 60);
});

test('the same key with a different request is rejected, not silently replayed', () => {
  const ledger = setup();
  fund(ledger, 'alice', 100);
  transfer(ledger, 'alice', 'bob', 40, 'same-key');
  assert.equal(code(() => transfer(ledger, 'alice', 'bob', 41, 'same-key')), 'idempotency_key_reused');
  assert.equal(ledger.getAccount('alice').balance, 60);
});

test('entry order does not change the idempotency fingerprint', () => {
  const ledger = setup();
  fund(ledger, 'alice', 100);
  const a = ledger.postTransaction({ idempotencyKey: 'k', entries: [{ account: 'alice', amount: -5 }, { account: 'bob', amount: 5 }], memo: 'm' });
  const b = ledger.postTransaction({ idempotencyKey: 'k', entries: [{ account: 'bob', amount: 5 }, { account: 'alice', amount: -5 }], memo: 'm' });
  assert.equal(b.replayed, true);
  assert.equal(b.transaction.id, a.transaction.id);
});

test('a failed posting does not consume its Idempotency-Key', () => {
  const ledger = setup();
  assert.equal(code(() => transfer(ledger, 'alice', 'bob', 10, 'retry-me')), 'insufficient_funds');
  fund(ledger, 'alice', 10);
  const ok = transfer(ledger, 'alice', 'bob', 10, 'retry-me');
  assert.equal(ok.replayed, false);
});

test('reversing a transaction restores balances once, and only once', () => {
  const ledger = setup();
  fund(ledger, 'alice', 100);
  const sent = transfer(ledger, 'alice', 'bob', 30);
  const reversal = ledger.reverseTransaction({ id: sent.transaction.id, idempotencyKey: 'rev-1' });
  assert.equal(reversal.transaction.reverses, sent.transaction.id);
  assert.equal(ledger.getAccount('alice').balance, 100);
  assert.equal(ledger.getAccount('bob').balance, 0);
  assert.equal(ledger.getTransaction(sent.transaction.id).reversed_by, reversal.transaction.id);
  assert.equal(code(() => ledger.reverseTransaction({ id: sent.transaction.id, idempotencyKey: 'rev-2' })), 'already_reversed');
  assert.equal(ledger.reverseTransaction({ id: sent.transaction.id, idempotencyKey: 'rev-1' }).replayed, true);
});

test('a reversal cannot itself be reversed, and unknown ids are 404s', () => {
  const ledger = setup();
  fund(ledger, 'alice', 100);
  const sent = transfer(ledger, 'alice', 'bob', 30);
  const reversal = ledger.reverseTransaction({ id: sent.transaction.id, idempotencyKey: 'r' });
  assert.equal(code(() => ledger.reverseTransaction({ id: reversal.transaction.id, idempotencyKey: 'r2' })), 'cannot_reverse_a_reversal');
  assert.equal(code(() => ledger.reverseTransaction({ id: 'nope', idempotencyKey: 'r3' })), 'not_found');
});

test('a reversal that would overdraw the receiver is refused (the money has moved on)', () => {
  const ledger = setup();
  fund(ledger, 'alice', 100);
  const sent = transfer(ledger, 'alice', 'bob', 30);
  transfer(ledger, 'bob', 'bank', 30);
  assert.equal(code(() => ledger.reverseTransaction({ id: sent.transaction.id, idempotencyKey: 'r' })), 'insufficient_funds');
  assert.equal(ledger.getTransaction(sent.transaction.id).reversed_by, null);
});

test('entries and transactions are immutable at the database level', () => {
  const ledger = setup();
  fund(ledger, 'alice', 100);
  for (const sql of ['UPDATE entries SET amount = 1', 'DELETE FROM entries', "UPDATE transactions SET memo = 'x'", 'DELETE FROM transactions']) {
    assert.throws(() => ledger.db.exec(sql), /immutable/, sql);
  }
});

test('integrity check catches a balance edited behind the ledger\'s back', () => {
  const ledger = setup();
  fund(ledger, 'alice', 100);
  assert.equal(ledger.integrity().ok, true);
  ledger.db.exec("UPDATE accounts SET balance = balance + 1 WHERE id = 'alice'");
  const report = ledger.integrity();
  assert.equal(report.ok, false);
  assert.deepEqual(report.balance_mismatches.map((m) => m.account), ['alice']);
  assert.equal(report.currency_totals.find((t) => t.currency === 'USD').total, 1);
  assert.equal(report.currency_totals.find((t) => t.currency === 'EUR').total, 0);
});

test('account history shows a running balance that ends at the current balance', () => {
  const ledger = setup();
  fund(ledger, 'alice', 100);
  transfer(ledger, 'alice', 'bob', 30);
  transfer(ledger, 'bob', 'alice', 10);
  const { entries } = ledger.accountHistory('alice', { after: 0, limit: 50 });
  assert.deepEqual(entries.map((e) => e.amount), [100, -30, 10]);
  assert.deepEqual(entries.map((e) => e.balance_after), [100, 70, 80]);
  assert.equal(entries.at(-1).balance_after, ledger.getAccount('alice').balance);
});

test('pagination walks every entry exactly once', () => {
  const ledger = setup();
  fund(ledger, 'alice', 1000);
  for (let i = 0; i < 12; i++) transfer(ledger, 'alice', 'bob', 1);
  const seen = [];
  let after = 0;
  for (;;) {
    const page = ledger.accountHistory('alice', { after, limit: 5 });
    seen.push(...page.entries.map((e) => e.id));
    if (page.next_after === null) break;
    after = page.next_after;
  }
  assert.equal(seen.length, 13);
  assert.equal(new Set(seen).size, 13);
  assert.deepEqual(seen, [...seen].sort((x, y) => x - y));
});

test('the last page has no cursor, even when the count is an exact multiple of the page size', () => {
  const ledger = setup();
  fund(ledger, 'alice', 1000);
  for (let i = 0; i < 9; i++) transfer(ledger, 'alice', 'bob', 1);
  assert.equal(ledger.accountHistory('alice', { after: 0, limit: 10 }).next_after, null, 'exactly 10 entries, limit 10');
  assert.equal(ledger.accountHistory('alice', { after: 0, limit: 11 }).next_after, null);
  assert.notEqual(ledger.accountHistory('alice', { after: 0, limit: 9 }).next_after, null);
  assert.equal(ledger.listAccounts({ after: '', limit: 4 }).next_after, null, 'exactly 4 accounts, limit 4');
  assert.equal(ledger.listTransactions({ after: 0, limit: 10 }).next_after, null, 'exactly 10 transactions, limit 10');
});

test('creating the same account twice is safe, but changing it is a conflict', () => {
  const ledger = setup();
  const again = ledger.createAccount({ id: 'alice', name: 'Alice', currency: 'USD', allowNegative: false });
  assert.equal(again.created, false);
  assert.equal(code(() => ledger.createAccount({ id: 'alice', name: 'Alice', currency: 'USD', allowNegative: true })), 'account_exists');
  assert.equal(code(() => ledger.createAccount({ id: 'alice', name: 'Alicia', currency: 'USD', allowNegative: false })), 'account_exists');
});
