// Mutation check: break the code on purpose, one small change at a time, and confirm the test suite notices.
// A surviving mutant means a behaviour no test pins down. Files are always restored, even on Ctrl-C or a crash.

import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const file = (name) => `${root}src/${name}`;

// [file, description, exact text to find (must occur once), replacement]
const MUTANTS = [
  ['ledger.js', 'sum check uses floats instead of BigInt', 'const total = entries.reduce((sum, e) => sum + BigInt(e.amount), 0n);\n    if (total !== 0n)', 'const total = entries.reduce((sum, e) => sum + e.amount, 0);\n    if (total !== 0)'],
  ['ledger.js', 'unbalanced postings are accepted', "if (total !== 0n) throw E.unprocessable('unbalanced'", "if (false) throw E.unprocessable('unbalanced'"],
  ['ledger.js', 'overdraft check is off by one', 'if (balance < 0 && accounts[i].allow_negative !== 1)', 'if (balance < -1 && accounts[i].allow_negative !== 1)'],
  ['ledger.js', 'allow_negative is ignored', 'if (balance < 0 && accounts[i].allow_negative !== 1)', 'if (balance < 0)'],
  ['ledger.js', 'overflow guard removed', 'if (!Number.isSafeInteger(balance)) throw', 'if (false) throw'],
  ['ledger.js', 'currency check removed', "if (row.currency !== currency) {", 'if (false) {'],
  ['ledger.js', 'idempotency fingerprint ignores the amounts', 'map((e) => [e.account, e.amount]);', 'map((e) => [e.account]);'],
  ['ledger.js', 'idempotency fingerprint depends on entry order', "const canonical = [...entries].sort((a, b) => (a.account < b.account ? -1 : 1))", 'const canonical = [...entries]'],
  ['ledger.js', 'a reused key with a different body is replayed', "if (existing.request_hash !== hash) {", 'if (false) {'],
  ['ledger.js', 'BEGIN IMMEDIATE downgraded to a deferred transaction', "this.db.exec('BEGIN IMMEDIATE');\n    let result;", "this.db.exec('BEGIN');\n    let result;"],
  ['ledger.js', 'failed postings are not rolled back', "} catch (err) {\n      this.db.exec('ROLLBACK');\n      throw err;\n    }\n    try {", "} catch (err) {\n      throw err;\n    }\n    try {"],
  ['ledger.js', 'balance update uses the wrong value', 'this.q.setBalance.run(next[i], e.account);', 'this.q.setBalance.run(next[i] + 1, e.account);'],
  ['ledger.js', 'double reversal allowed', "if (this.q.reversalOf.get(id)) throw E.conflict('already_reversed'", "if (false) throw E.conflict('already_reversed'"],
  ['ledger.js', 'reversal of a reversal allowed', "if (original.reverses) throw E.conflict('cannot_reverse_a_reversal'", "if (false) throw E.conflict('cannot_reverse_a_reversal'"],
  ['ledger.js', 'reversal does not negate the amounts', 'amount: -e.amount }));\n      return this.#apply({ key: idempotencyKey, hash, memo: memo ??', 'amount: e.amount }));\n      return this.#apply({ key: idempotencyKey, hash, memo: memo ??'],
  ['ledger.js', 'immutability triggers removed', 'CREATE TRIGGER entries_are_immutable_update BEFORE UPDATE ON entries BEGIN SELECT RAISE(ABORT, \'entries are immutable\'); END;', ''],
  ['ledger.js', 'integrity check ignores balance mismatches', 'filter((r) => r.stored !== r.computed)', 'filter(() => false)'],
  ['ledger.js', 'history running balance is not cumulative', 'SUM(e.amount) OVER (ORDER BY e.id) AS balance_after', 'e.amount AS balance_after'],
  ['ledger.js', 'last page claims there is another page', 'rows.length > limit ? page[page.length - 1].id : null };\n  }\n\n  // ---- transactions', 'rows.length >= limit ? page[page.length - 1].id : null };\n  }\n\n  // ---- transactions'],
  ['ledger.js', 'account re-creation with different attributes accepted', "if (!same) throw E.conflict('account_exists'", "if (false) throw E.conflict('account_exists'"],
  ['validation.js', 'unknown request fields accepted', "if (!allowed.includes(key)) problems.push", 'if (false) problems.push'],
  ['validation.js', 'duplicate accounts in one posting accepted', "} else if (seen.has(entry.account)) {", '} else if (false) {'],
  ['validation.js', 'fractional amounts accepted', 'if (!Number.isSafeInteger(entry.amount) || entry.amount === 0) {', 'if (!Number.isFinite(entry.amount) || entry.amount === 0) {'],
  ['validation.js', 'zero amounts accepted', 'if (!Number.isSafeInteger(entry.amount) || entry.amount === 0) {', 'if (!Number.isSafeInteger(entry.amount)) {'],
  ['validation.js', 'control characters allowed in memos', "if (CONTROL_RE.test(value)) {\n    problems.push({ path, message: 'must not contain control characters' });", "if (false) {\n    problems.push({ path, message: 'must not contain control characters' });"],
  ['http.js', 'auth is never enforced', 'if (!route.public && !authorized(req)) {', 'if (false) {'],
  ['http.js', 'token compared with a wrong digest', 'return timingSafeEqual(digest(supplied), tokenDigest);', 'return supplied.length > 0;'],
  ['http.js', 'body size limit not enforced while streaming', 'if (size > maxBytes) throw Object.assign', 'if (false) throw Object.assign'],
  ['http.js', 'replay answered with 201 instead of 200', 'status: replayed ? 200 : 201, body: transaction, headers: { location: `/v1/transactions/${transaction.id}` } };\n        if (replayed) out.headers[\'idempotent-replayed\'] = \'true\';\n        return out;\n      },\n    },\n    {\n      method: \'GET\', path: \'/v1/transactions\',', 'status: 201, body: transaction, headers: { location: `/v1/transactions/${transaction.id}` } };\n        if (replayed) out.headers[\'idempotent-replayed\'] = \'true\';\n        return out;\n      },\n    },\n    {\n      method: \'GET\', path: \'/v1/transactions\','],
  ['http.js', 'internal errors leak their message', "message: 'internal error', request_id", 'message: String(err.message), request_id'],
  ['http.js', 'metrics label uses the raw path', 'routeLabel = route.path;', 'routeLabel = pathname;'],
  ['http.js', 'unknown request ids are echoed unchecked', 'return typeof value === \'string\' && REQUEST_ID_RE.test(value) ? value : randomUUID();', 'return typeof value === \'string\' && value ? value : randomUUID();'],
  ['http.js', 'integrity violations still return 200', 'return { status: 500, body: { error: { code: \'integrity_violation\'', 'return { status: 200, body: { error: { code: \'integrity_violation\''],
];

function suite() {
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--test', 'test/**/*.test.js'], { cwd: root, encoding: 'utf8', timeout: 180000 });
  return run.status === 0;
}

const originals = new Map();
const restore = () => { for (const [path, text] of originals) writeFileSync(path, text); };
process.on('SIGINT', () => { restore(); process.exit(130); });
process.on('uncaughtException', (err) => { restore(); throw err; });

const only = process.argv[2] ? Number(process.argv[2]) : null;
let survived = 0;
let invalid = 0;
try {
  if (!only && !suite()) { console.error('the unmodified suite must pass before mutating'); process.exit(2); }
  MUTANTS.forEach(([name, description, find, replace], index) => {
    if (only !== null && only !== index) return;
    const path = file(name);
    if (!originals.has(path)) originals.set(path, readFileSync(path, 'utf8'));
    const source = originals.get(path);
    const hits = source.split(find).length - 1;
    if (hits !== 1) {
      invalid++;
      console.log(`#${index} INVALID  ${description} (pattern found ${hits} times)`);
      return;
    }
    writeFileSync(path, source.replace(find, () => replace));
    const caught = !suite();
    writeFileSync(path, source);
    if (!caught) survived++;
    console.log(`#${index} ${caught ? 'caught  ' : 'SURVIVED'} ${description}`);
  });
} finally {
  restore();
}
console.log(`\n${MUTANTS.length - survived - invalid} of ${MUTANTS.length} mutants caught, ${survived} survived, ${invalid} invalid`);
process.exit(survived || invalid ? 1 : 0);
