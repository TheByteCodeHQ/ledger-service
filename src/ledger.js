// The ledger itself: no HTTP in here. Money is integer minor units (cents). Every posting is one
// SQLite transaction opened with BEGIN IMMEDIATE, so two processes sharing the file are serialized
// and a failed posting leaves nothing behind.

import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { E } from './errors.js';

const SCHEMA_VERSION = 1;

const SCHEMA_V1 = `
CREATE TABLE accounts (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  currency       TEXT NOT NULL CHECK (length(currency) = 3),
  allow_negative INTEGER NOT NULL DEFAULT 0 CHECK (allow_negative IN (0, 1)),
  balance        INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL
);
CREATE TABLE transactions (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  id              TEXT NOT NULL UNIQUE,
  idempotency_key TEXT NOT NULL UNIQUE,
  request_hash    TEXT NOT NULL,
  memo            TEXT,
  reverses        TEXT UNIQUE REFERENCES transactions(id),
  created_at      TEXT NOT NULL
);
CREATE TABLE entries (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id TEXT NOT NULL REFERENCES transactions(id),
  account_id     TEXT NOT NULL REFERENCES accounts(id),
  amount         INTEGER NOT NULL CHECK (amount != 0),
  UNIQUE (transaction_id, account_id)
);
CREATE INDEX entries_by_account ON entries (account_id, id);
CREATE TRIGGER entries_are_immutable_update BEFORE UPDATE ON entries BEGIN SELECT RAISE(ABORT, 'entries are immutable'); END;
CREATE TRIGGER entries_are_immutable_delete BEFORE DELETE ON entries BEGIN SELECT RAISE(ABORT, 'entries are immutable'); END;
CREATE TRIGGER transactions_are_immutable_update BEFORE UPDATE ON transactions BEGIN SELECT RAISE(ABORT, 'transactions are immutable'); END;
CREATE TRIGGER transactions_are_immutable_delete BEFORE DELETE ON transactions BEGIN SELECT RAISE(ABORT, 'transactions are immutable'); END;
`;

export function openDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  migrate(db);
  return db;
}

function userVersion(db) {
  return db.prepare('PRAGMA user_version').get().user_version;
}

function migrate(db) {
  const current = userVersion(db);
  if (current > SCHEMA_VERSION) throw new Error(`database schema ${current} is newer than this build supports (${SCHEMA_VERSION})`);
  if (current === SCHEMA_VERSION) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    // Re-read inside the lock: another process may have created the schema while we waited.
    if (userVersion(db) < 1) {
      db.exec(SCHEMA_V1);
      db.exec('PRAGMA user_version = 1');
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function plain(row) {
  return row ? { ...row } : undefined;
}

export class Ledger {
  constructor(db, { now = () => new Date() } = {}) {
    this.db = db;
    this.now = now;
    this.q = {
      account: db.prepare('SELECT id, name, currency, allow_negative, balance, created_at FROM accounts WHERE id = ?'),
      insertAccount: db.prepare('INSERT INTO accounts (id, name, currency, allow_negative, created_at) VALUES (?, ?, ?, ?, ?)'),
      accountsAfter: db.prepare('SELECT id, name, currency, allow_negative, balance, created_at FROM accounts WHERE id > ? ORDER BY id LIMIT ?'),
      txByKey: db.prepare('SELECT id, request_hash FROM transactions WHERE idempotency_key = ?'),
      txById: db.prepare('SELECT seq, id, memo, reverses, created_at FROM transactions WHERE id = ?'),
      txAfter: db.prepare('SELECT seq, id, memo, reverses, created_at FROM transactions WHERE seq > ? ORDER BY seq LIMIT ?'),
      reversalOf: db.prepare('SELECT id FROM transactions WHERE reverses = ?'),
      entriesOf: db.prepare('SELECT account_id AS account, amount FROM entries WHERE transaction_id = ? ORDER BY id'),
      insertTx: db.prepare('INSERT INTO transactions (id, idempotency_key, request_hash, memo, reverses, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
      insertEntry: db.prepare('INSERT INTO entries (transaction_id, account_id, amount) VALUES (?, ?, ?)'),
      setBalance: db.prepare('UPDATE accounts SET balance = ? WHERE id = ?'),
      history: db.prepare(`
        SELECT id, transaction_id, amount, balance_after, created_at FROM (
          SELECT e.id, e.transaction_id, e.amount, t.created_at,
                 SUM(e.amount) OVER (ORDER BY e.id) AS balance_after
          FROM entries e JOIN transactions t ON t.id = e.transaction_id
          WHERE e.account_id = ?
        ) WHERE id > ? ORDER BY id LIMIT ?`),
      balanceCheck: db.prepare(`
        SELECT a.id AS account, a.currency, a.balance AS stored, COALESCE(SUM(e.amount), 0) AS computed
        FROM accounts a LEFT JOIN entries e ON e.account_id = a.id GROUP BY a.id`),
      unbalancedTx: db.prepare('SELECT transaction_id FROM entries GROUP BY transaction_id HAVING SUM(amount) != 0'),
      currencyTotals: db.prepare('SELECT currency, SUM(balance) AS total, COUNT(*) AS accounts FROM accounts GROUP BY currency ORDER BY currency'),
      ping: db.prepare('SELECT 1 AS ok'),
    };
  }

  static open(path, options) {
    return new Ledger(openDatabase(path), options);
  }

  close() {
    this.db.close();
  }

  ping() {
    return this.q.ping.get().ok === 1;
  }

  // BEGIN IMMEDIATE takes the write lock up front, so two postings can never both read a stale balance.
  #immediate(work) {
    this.db.exec('BEGIN IMMEDIATE');
    let result;
    try {
      result = work();
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    try {
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw err;
    }
    return result;
  }

  #accountView(row) {
    return { id: row.id, name: row.name, currency: row.currency, allow_negative: row.allow_negative === 1, balance: row.balance, created_at: row.created_at };
  }

  #transactionView(row) {
    const reversal = this.q.reversalOf.get(row.id);
    return {
      id: row.id,
      seq: row.seq,
      created_at: row.created_at,
      memo: row.memo,
      reverses: row.reverses,
      reversed_by: reversal ? reversal.id : null,
      entries: this.q.entriesOf.all(row.id).map(plain),
    };
  }

  // ---- accounts -------------------------------------------------------------------------------

  createAccount({ id, name, currency, allowNegative }) {
    const accountId = id ?? randomUUID();
    return this.#immediate(() => {
      const existing = this.q.account.get(accountId);
      if (existing) {
        // Retrying the same creation is safe; the same id with different attributes is a real conflict.
        const same = existing.name === name && existing.currency === currency && (existing.allow_negative === 1) === allowNegative;
        if (!same) throw E.conflict('account_exists', `account '${accountId}' already exists with different attributes`);
        return { account: this.#accountView(existing), created: false };
      }
      this.q.insertAccount.run(accountId, name, currency, allowNegative ? 1 : 0, this.now().toISOString());
      return { account: this.#accountView(this.q.account.get(accountId)), created: true };
    });
  }

  getAccount(id) {
    const row = this.q.account.get(id);
    if (!row) throw E.notFound('account', id);
    return this.#accountView(row);
  }

  listAccounts({ after = '', limit }) {
    const rows = this.q.accountsAfter.all(after, limit + 1);
    const page = rows.slice(0, limit).map((r) => this.#accountView(r));
    return { accounts: page, next_after: rows.length > limit ? page[page.length - 1].id : null };
  }

  accountHistory(id, { after, limit }) {
    this.getAccount(id);
    const rows = this.q.history.all(id, after, limit + 1).map(plain);
    const page = rows.slice(0, limit);
    return { entries: page, next_after: rows.length > limit ? page[page.length - 1].id : null };
  }

  // ---- transactions ---------------------------------------------------------------------------

  postTransaction({ idempotencyKey, entries, memo }) {
    // BigInt on purpose: a float sum can round a non-zero total to exactly zero.
    const total = entries.reduce((sum, e) => sum + BigInt(e.amount), 0n);
    if (total !== 0n) throw E.unprocessable('unbalanced', `entries sum to ${total}, they must sum to zero`, { sum: total.toString() });
    const canonical = [...entries].sort((a, b) => (a.account < b.account ? -1 : 1)).map((e) => [e.account, e.amount]);
    const hash = sha256(JSON.stringify({ e: canonical, m: memo }));
    return this.#immediate(() => {
      const replay = this.#replay(idempotencyKey, hash);
      if (replay) return replay;
      return this.#apply({ key: idempotencyKey, hash, memo, reverses: null, entries });
    });
  }

  reverseTransaction({ id, idempotencyKey, memo = null }) {
    const hash = sha256(`reverse|${id}|${memo ?? ''}`);
    return this.#immediate(() => {
      const replay = this.#replay(idempotencyKey, hash);
      if (replay) return replay;
      const original = this.q.txById.get(id);
      if (!original) throw E.notFound('transaction', id);
      if (original.reverses) throw E.conflict('cannot_reverse_a_reversal', `transaction '${id}' is itself a reversal`);
      if (this.q.reversalOf.get(id)) throw E.conflict('already_reversed', `transaction '${id}' was already reversed`);
      const entries = this.q.entriesOf.all(id).map((e) => ({ account: e.account, amount: -e.amount }));
      return this.#apply({ key: idempotencyKey, hash, memo: memo ?? `reversal of ${id}`, reverses: id, entries });
    });
  }

  #replay(key, hash) {
    const existing = this.q.txByKey.get(key);
    if (!existing) return null;
    if (existing.request_hash !== hash) {
      throw E.unprocessable('idempotency_key_reused', 'this Idempotency-Key was already used with a different request');
    }
    return { transaction: this.#transactionView(this.q.txById.get(existing.id)), replayed: true };
  }

  #apply({ key, hash, memo, reverses, entries }) {
    const accounts = entries.map((e) => {
      const row = this.q.account.get(e.account);
      if (!row) throw E.unprocessable('unknown_account', `account '${e.account}' does not exist`, { account: e.account });
      return row;
    });
    const currency = accounts[0].currency;
    for (const row of accounts) {
      if (row.currency !== currency) {
        throw E.unprocessable('currency_mismatch', 'all accounts in one transaction must share a currency', { currencies: [...new Set(accounts.map((a) => a.currency))].sort() });
      }
    }
    // Work out every new balance before writing anything, so a refusal changes nothing.
    const next = entries.map((e, i) => {
      const balance = accounts[i].balance + e.amount;
      if (!Number.isSafeInteger(balance)) throw E.unprocessable('balance_overflow', `balance of '${e.account}' would leave the safe integer range`, { account: e.account });
      if (balance < 0 && accounts[i].allow_negative !== 1) {
        throw E.unprocessable('insufficient_funds', `account '${e.account}' has ${accounts[i].balance}, cannot apply ${e.amount}`, { account: e.account, balance: accounts[i].balance, amount: e.amount });
      }
      return balance;
    });
    const id = randomUUID();
    this.q.insertTx.run(id, key, hash, memo, reverses, this.now().toISOString());
    entries.forEach((e, i) => {
      this.q.insertEntry.run(id, e.account, e.amount);
      this.q.setBalance.run(next[i], e.account);
    });
    return { transaction: this.#transactionView(this.q.txById.get(id)), replayed: false };
  }

  getTransaction(id) {
    const row = this.q.txById.get(id);
    if (!row) throw E.notFound('transaction', id);
    return this.#transactionView(row);
  }

  listTransactions({ after, limit }) {
    const rows = this.q.txAfter.all(after, limit + 1);
    const page = rows.slice(0, limit).map((r) => this.#transactionView(r));
    return { transactions: page, next_after: rows.length > limit ? page[page.length - 1].seq : null };
  }

  // ---- integrity ------------------------------------------------------------------------------

  // Recomputes everything from the immutable entries and compares it with the stored balances.
  integrity() {
    const mismatches = this.q.balanceCheck.all().filter((r) => r.stored !== r.computed).map(plain);
    const unbalanced = this.q.unbalancedTx.all().map((r) => r.transaction_id);
    const totals = this.q.currencyTotals.all().map(plain);
    const ok = mismatches.length === 0 && unbalanced.length === 0 && totals.every((t) => t.total === 0);
    return { ok, balance_mismatches: mismatches, unbalanced_transactions: unbalanced, currency_totals: totals };
  }
}
