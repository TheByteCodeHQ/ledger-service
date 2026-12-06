<div align="center">

<img src="assets/banner.svg" alt="ledger-service: a double-entry ledger API by TheByteCodeHQ" width="100%"/>

### Money that cannot be created, lost or double-spent, with the evidence in the repo.

<sub>A double-entry ledger as an HTTP service. Node.js standard library only, SQLite underneath.</sub>

<br/>

<a href="https://github.com/TheByteCodeHQ/ledger-service/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/TheByteCodeHQ/ledger-service/ci.yml?branch=main&style=for-the-badge&label=CI&labelColor=1c2541&color=5bc0be" alt="CI status"/></a>
<img src="https://img.shields.io/badge/Node-%E2%89%A5%2022.13-1c2541?style=for-the-badge&logo=nodedotjs&logoColor=6fffe9" alt="Node 22.13 or newer"/>
<img src="https://img.shields.io/badge/Dependencies-0-5bc0be?style=for-the-badge&labelColor=1c2541" alt="Zero dependencies"/>
<img src="https://img.shields.io/badge/Mutants%20caught-33%2F33-5bc0be?style=for-the-badge&labelColor=1c2541" alt="33 of 33 deliberate bugs caught"/>
<img src="https://img.shields.io/badge/License-MIT-3a506b?style=for-the-badge&labelColor=1c2541" alt="MIT license"/>

<br/><br/>

<a href="#-what-this-is"><b>What it is</b></a> &nbsp;·&nbsp;
<a href="#-see-it-work"><b>See it work</b></a> &nbsp;·&nbsp;
<a href="#%EF%B8%8F-guarantees"><b>Guarantees</b></a> &nbsp;·&nbsp;
<a href="#-quick-start"><b>Quick start</b></a> &nbsp;·&nbsp;
<a href="#-api"><b>API</b></a> &nbsp;·&nbsp;
<a href="#-evidence"><b>Evidence</b></a> &nbsp;·&nbsp;
<a href="#%EF%B8%8F-limits"><b>Limits</b></a>

</div>

---

## ✨ At a glance

<table>
<tr>
<td align="center" width="25%"><h2>0</h2><sub>runtime dependencies.<br/>Node's standard library only</sub></td>
<td align="center" width="25%"><h2>45</h2><sub>tests, about 1.3 s,<br/>on Linux and Windows</sub></td>
<td align="center" width="25%"><h2>33 / 33</h2><sub>deliberate bugs caught<br/>by the mutation check</sub></td>
<td align="center" width="25%"><h2>4</h2><sub>processes writing to one<br/>database file in a test</sub></td>
</tr>
</table>

## 🧭 What this is

A **ledger** is the record a bank, a wallet or a marketplace keeps of who owns how much. It is **double-entry**: money is never created or destroyed, it only moves. Every transaction is a set of entries that **sum to zero**: a debit of 1,200.00 from Sujoy is paired with a credit of 1,200.00 to the landlord.

`ledger-service` is that record as a small HTTP service: accounts, balanced transactions, reversals, a running history per account and a way to prove the books are consistent.

The interesting part is not moving numbers between rows. It is that real systems fail in a handful of well-known ways, and each one has a specific defence here:

| What goes wrong in practice | What this service does about it |
|---|---|
| A client times out and **retries**, so the payment is posted twice | Every posting needs an `Idempotency-Key`. The same request replays the original; a *different* request under that key is refused |
| The server crashes **half-way** through a multi-leg transfer | One database transaction per posting: all legs are written, or none are |
| Two requests read the same balance and **both spend it** | The write lock is taken before any balance is read (`BEGIN IMMEDIATE`), across processes |
| **Floating-point** rounding makes an unbalanced entry look balanced | Integer minor units, and the zero-sum check is done in `BigInt` (a test uses an input where a float sum is exactly 0 but the real sum is 1) |
| Someone **edits history** to hide a mistake | Entries and transactions cannot be updated or deleted, even by raw SQL. Corrections are reversals that leave both records visible |
| Stored balances **drift** from the entries that explain them | `GET /v1/integrity` recomputes every balance from the entries and checks every currency sums to zero |

> [!NOTE]
> It is a self-contained reference implementation of those rules, with the evidence that they hold. It is not a payments product: there is no card network, no currency conversion, no user model. See [Limits](#%EF%B8%8F-limits).

## 🎬 See it work

Real responses from the running service (`created_at` and `request_id` fields trimmed for space). Sujoy has been topped up with 2,000.00 (`200000` minor units).

```bash
# 1. Pay the rent: 201 Created
curl -X POST localhost:8080/v1/transactions -H 'Idempotency-Key: rent-2026-12' -H 'content-type: application/json' \
  -d '{"entries":[{"account":"sujoy","amount":-120000},{"account":"landlord","amount":120000}],"memo":"December rent"}'
```
```json
{"id":"919dfb23-38b3-489c-bedf-12c140317e0b","seq":2,"memo":"December rent","reverses":null,"reversed_by":null,
 "entries":[{"account":"sujoy","amount":-120000},{"account":"landlord","amount":120000}]}
```

**2. The client never saw the answer and sends the identical request again.** It gets `200` with `Idempotent-Replayed: true` and the **same transaction id**. Nothing is posted a second time.

**3. Same key, but the amount was changed.** Refused rather than silently replayed:

```text
HTTP 422  {"error":{"code":"idempotency_key_reused","message":"this Idempotency-Key was already used with a different request"}}
```

**4. Try to spend more than Sujoy has left (800.00 remains).** Nothing is written:

```text
HTTP 422  {"error":{"code":"insufficient_funds","message":"account 'sujoy' has 80000, cannot apply -90000",
           "details":{"account":"sujoy","balance":80000,"amount":-90000}}}
```

**5. Entries that do not add up to zero:**

```text
HTTP 422  {"error":{"code":"unbalanced","message":"entries sum to -1, they must sum to zero","details":{"sum":"-1"}}}
```

**6. Prove the books are consistent:**

```bash
curl localhost:8080/v1/integrity
```
```json
{"ok":true,"balance_mismatches":[],"unbalanced_transactions":[],"currency_totals":[{"currency":"USD","total":0,"accounts":3}]}
```

Amounts are **integers in minor units** (cents). Positive credits an account, negative debits it.

## 🔬 How a posting is processed

<div align="center">
<img src="assets/flow.svg" alt="The six steps of a posting: validate, check the entries balance, take the write lock, look up the idempotency key, check accounts and balances, then commit. Steps 3 to 6 are one database transaction." width="100%"/>
</div>

## 🛡️ Guarantees

| | Guarantee | How it is enforced |
|---|---|---|
| ⚖️ | **Every transaction sums to zero** | Checked with `BigInt` before anything is written |
| 🧱 | **No partial postings** | One `BEGIN IMMEDIATE` SQLite transaction per posting; a refusal on the 5th leg writes nothing for legs 1-4 |
| 🚫 | **No overdraft** on accounts that forbid it | Every new balance is computed and checked before the first write |
| 🔁 | **A retry never posts twice** | Unique `Idempotency-Key` plus a fingerprint of the request; the key lookup happens inside the same write lock as the posting, so two processes racing on one key produce one transaction |
| 🔒 | **History cannot be rewritten** | `UPDATE` and `DELETE` on entries and transactions are blocked by database triggers; mistakes are fixed by a **reversal**, a new set of entries |
| 🔍 | **Balances can be proven** | `GET /v1/integrity` recomputes every balance from the entries (`500` with a report if anything disagrees) |
| 🎯 | **Amounts are exact** | Integers within JavaScript's safe range; fractions, strings and zero are rejected; a balance that would overflow is refused |

## 🚀 Quick start

<table>
<tr>
<td width="50%" valign="top">

**Node 22.13 or newer**

```bash
git clone https://github.com/TheByteCodeHQ/ledger-service.git
cd ledger-service
npm start
```

Listens on `:8080`, data in `./data/ledger.db`.

</td>
<td width="50%" valign="top">

**Docker**

```bash
docker build -t ledger-service .
docker run -p 8080:8080 -v ledger-data:/data \
  -e LEDGER_API_TOKEN=change-me-to-16-chars-or-more \
  ledger-service
```

The database lives on the `/data` volume; the process runs as an unprivileged user.

</td>
</tr>
</table>

<details>
<summary><b>Configuration</b> (environment variables; bad values stop the process at start-up)</summary>

<br/>

| Variable | Default | Meaning |
|---|---|---|
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Where to listen |
| `LEDGER_DB` | `./data/ledger.db` | SQLite file (WAL mode, `synchronous=FULL`) |
| `LEDGER_API_TOKEN` | unset | If set (16+ characters), every route except `/healthz` and `/readyz` needs `Authorization: Bearer <token>` |
| `MAX_BODY_BYTES` | `65536` | Larger bodies get `413`, including chunked ones that never declare a length |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `SHUTDOWN_GRACE_MS` | `10000` | How long `SIGTERM` waits for in-flight requests |

</details>

## 🔌 API

The full contract is [`openapi.json`](openapi.json); a test fails if it and the router ever disagree.

| Endpoint | What it does |
|---|---|
| `POST /v1/accounts` | Create an account (`allow_negative` for funding and bank accounts). Retrying the same creation is safe |
| `GET /v1/accounts` · `/v1/accounts/{id}` | List (paged by id) · fetch with balance |
| `GET /v1/accounts/{id}/entries` | Entries with a running `balance_after`, paged |
| `POST /v1/transactions` | Post a balanced transaction. **`Idempotency-Key` header required** |
| `GET /v1/transactions` · `/v1/transactions/{id}` | List in posting order · fetch (shows `reversed_by`) |
| `POST /v1/transactions/{id}/reverse` | Post the exact opposite, once. Refused if the money has since moved on |
| `GET /v1/integrity` | Recompute and verify everything |
| `GET /healthz` · `/readyz` · `/metrics` | Liveness · readiness (the database answers) · Prometheus metrics |

Errors always look like `{"error": {"code", "message", "details?", "request_id"}}` with a stable `code`:
`validation_error` · `unbalanced` · `insufficient_funds` · `unknown_account` · `currency_mismatch` · `balance_overflow` · `idempotency_key_reused` · `already_reversed` · `cannot_reverse_a_reversal` · `account_exists` · `not_found` · `unauthorized` · `body_too_large` · `busy`

## 📈 Operating it

| | |
|---|---|
| **Logs** | One JSON line per request (`id`, `method`, `route`, `status`, `ms`). Bodies, memos and tokens are never logged (a test checks it). A client `X-Request-Id` is echoed only if it is plain; otherwise a UUID replaces it |
| **Metrics** | Counts and latency histograms labelled by *route pattern* (`/v1/accounts/:id`), never the raw URL, so clients cannot create unbounded label values (a test sends 20 random paths and checks they collapse into one series) |
| **Shutdown** | `SIGTERM`/`SIGINT` stop accepting connections, let in-flight requests finish, close the database, then exit |
| **Busy database** | If another process holds the write lock past 5 s, the client gets `503` with `Retry-After`, never a hang or a `500` |
| **Internal errors** | A generic message to the client; the stack goes to the log only |

## 🧪 Evidence

```bash
npm test          # 45 tests, about 1.3 s
npm run mutate    # 33 deliberate bugs, all caught
npm run load      # throughput and latency on your machine
```

| | Check | What it proves |
|---|---|---|
| 1 | **Rule tests** (`ledger.test.js`, `http.test.js`) | Each guarantee above has a test that fails if it is broken, plus the HTTP behaviour around it: statuses, validation paths, auth, logging, metrics |
| 2 | **Model-based test** (`model.test.js`) | A second, naive implementation of the rules runs beside the real ledger on up to 15,000 random operations (valid, invalid, retried with the same and a different body, reversed, reversed twice) across 5 seeds. They must agree on every outcome and balance, and the test fails unless every interesting outcome occurred at least 5 times, so agreement cannot be vacuous |
| 3 | **Real contention** (`concurrency.test.js`) | 4 separate OS processes attempt 1,100 postings against one database file at once, with 25 keys that all four post. Afterwards: one stored transaction per created posting, no key produced two, no no-overdraft account is negative, the balances add up to exactly what was funded, and the integrity check passes |
| 4 | **Mutation check** (`scripts/mutate.js`) | 33 one-line bugs (float sum, off-by-one overdraft, `BEGIN IMMEDIATE` downgraded to `BEGIN`, rollback removed, triggers dropped, auth bypassed...), each applied alone with the suite re-run. CI runs it on every push |
| 5 | **Contract test** (`contract.test.js`) | Every route is documented and every documented operation exists; real responses carry every field the schema requires |
| 6 | **CI on 6 jobs** | Tests on Ubuntu and Windows, Node 22.13.0 and 24; the mutation check; and a container job that builds the image, posts a transaction, stops it with `SIGTERM`, restarts it on the same volume and checks the data and the integrity check survived |

> [!NOTE]
> **What the mutation check found.** The first run caught 31 of 33. The two survivors were real gaps in the tests: a last page that wrongly claimed another page existed when the count was an exact multiple of the page size, and a request-body limit that only the `Content-Length` pre-check was testing, not the streaming check that protects chunked uploads. Tests were added and all 33 are now caught.

### Measured on one machine

`npm run load`: 5,000 postings, 16 concurrent clients, one process, a real file with `synchronous=FULL`, Windows laptop, Node 24.

| Throughput | p50 | p95 | p99 | Integrity after |
|---|---|---|---|---|
| **474 postings/s** | 30 ms | 56 ms | 81 ms | ok |

That is what *this* machine did, dominated by a durable disk sync per posting. It is not a capacity claim for any other environment. Loosening `synchronous` would be faster and would give up the guarantee that an acknowledged posting survives power loss.

## ⚠️ Limits

> [!WARNING]
> Read these before relying on it.

- **One writer at a time.** SQLite serializes writes, so this is a single-node service. Several *processes* can share one file (tested); several *machines* cannot. Scaling out means moving the same rules onto a server database, which is real work and not done here.
- **Idempotency keys never expire** and are global, not per client. A *failed* request does not consume its key, so a retry after fixing the problem works. That is a deliberate choice.
- **Safe-integer money.** Balances are limited to ±9,007,199,254,740,991 minor units; a posting that would exceed that is refused (`balance_overflow`). Currencies are 3-letter labels with no exponent handling and no conversion; one transaction is one currency.
- **Authentication is one shared bearer token.** No users, no per-account permissions, no rate limiting. Put it behind a gateway that has them.
- **Reversal is strict.** It restores the original entries exactly or is refused (`insufficient_funds` if the money has moved on); there is no partial refund, and a reversal cannot be reversed.
- **Account history is O(entries) per page** (a window function over that account's entries). Fine for thousands, not for millions on one account.

**Verification status**

- Verified by CI (all six jobs passed on the first run, and the workflow repeats them on every push): the Docker image builds and runs, `SIGTERM` shuts it down cleanly and the data survives a restart (Linux), and the stated minimum Node 22.13.0 passes.
- Not exercised: graceful `SIGTERM` handling on Windows (it has no real signals), and Windows containers. A process force-killed mid-run did restart with its data and a passing integrity check.
- The model-based test and the implementation were written by the same person, so they check that the rules are applied consistently, not that they are the rules your business needs.
- The load numbers come from one laptop.

## 🗂️ Layout

<details>
<summary>Show the project structure</summary>

```
src/ledger.js         the domain: accounts, postings, reversals, integrity (no HTTP)
src/http.js           routing, auth, body limits, error mapping, request log, metrics
src/validation.js     strict request shapes (unknown fields rejected)
src/server.js         process entry: config, listen, graceful shutdown
src/observability.js  JSON logger, Prometheus metrics
src/config.js         environment parsing; bad values stop start-up
openapi.json          the published contract
test/                 rules, HTTP, model-based, multi-process, contract
scripts/              mutate.js, load.js
assets/               README graphics
```

</details>

---

<div align="center">

**Built by [Sujyonta Kumar Giri](https://github.com/TheByteCodeHQ)** · part of **[TheByteCodeHQ](https://github.com/TheByteCodeHQ?tab=repositories)**
<br/>
<sub>Engineering leadership across development, QA &amp; automation, DevOps &amp; cloud, and agentic AI. MIT licensed.</sub>

<img src="assets/footer.svg" width="100%" alt=""/>

</div>
