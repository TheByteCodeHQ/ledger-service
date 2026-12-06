# ledger-service

**A double-entry ledger as an HTTP service, built so that money cannot be created, lost or double-spent, and so that you can see the evidence for that.**
Node.js standard library only (no dependencies, no build step). SQLite for storage.

```
$ curl -s -H 'Idempotency-Key: rent-2026-12' -H 'content-type: application/json' localhost:8080/v1/transactions \
    -d '{"entries":[{"account":"alice","amount":-120000},{"account":"landlord","amount":120000}],"memo":"December rent"}'
{"id":"c05bc5ba-...","seq":7,"created_at":"...","memo":"December rent","reverses":null,"reversed_by":null,
 "entries":[{"account":"alice","amount":-120000},{"account":"landlord","amount":120000}]}
```

Send the same request again with the same `Idempotency-Key` and you get the **same transaction back** (HTTP 200, `Idempotent-Replayed: true`) and nothing is posted twice.
Send a different body with that key and you get a `422`, not a silent replay.

## What it guarantees

| Guarantee | How it is enforced |
|---|---|
| Every transaction sums to zero | Checked with `BigInt` before anything is written (a float sum can round a non-zero total to exactly 0; there is a test with that exact input) |
| No partial postings | One `BEGIN IMMEDIATE` SQLite transaction per posting; a refusal on the 5th leg writes nothing for legs 1-4 |
| No overdraft on accounts that forbid it | Every new balance is computed and checked before the first write |
| A retried request never posts twice | Unique `Idempotency-Key` plus a fingerprint of the request; the key lookup happens inside the same write lock as the posting, so two processes racing on one key produce one transaction |
| History cannot be rewritten | `UPDATE`/`DELETE` on entries and transactions are blocked by database triggers; mistakes are fixed by a **reversal**, which is itself a new entry set |
| Stored balances can be proven right | `GET /v1/integrity` recomputes every balance from the entries and checks that each currency sums to zero (`500` with a report if not) |
| Amounts are exact | Integers in minor units (cents), within JavaScript's safe-integer range; fractions, strings and zero are rejected |

## Run it

```bash
# Node 22.13+ (uses the built-in node:sqlite)
npm start                       # listens on :8080, data in ./data/ledger.db

# or with Docker (the database lives on the /data volume)
docker build -t ledger-service .
docker run -p 8080:8080 -v ledger-data:/data -e LEDGER_API_TOKEN=change-me-to-16-chars-or-more ledger-service
```

| Variable | Default | Meaning |
|---|---|---|
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Where to listen |
| `LEDGER_DB` | `./data/ledger.db` | SQLite file (WAL mode, `synchronous=FULL`) |
| `LEDGER_API_TOKEN` | unset | If set (16+ characters), every route except `/healthz` and `/readyz` needs `Authorization: Bearer <token>` |
| `MAX_BODY_BYTES` | `65536` | Larger bodies get `413`, including chunked ones that never declare a length |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `SHUTDOWN_GRACE_MS` | `10000` | How long `SIGTERM` waits for in-flight requests |

## API

The full contract is [`openapi.json`](openapi.json); a test fails if it and the router ever disagree.

| | |
|---|---|
| `POST /v1/accounts` | Create an account (`allow_negative` for funding/bank accounts). Retrying the same creation is safe. |
| `GET /v1/accounts`, `/v1/accounts/{id}` | List (paged by id) / fetch with balance |
| `GET /v1/accounts/{id}/entries` | Entries with a running `balance_after`, paged |
| `POST /v1/transactions` | Post a balanced transaction. **`Idempotency-Key` header required.** |
| `GET /v1/transactions`, `/v1/transactions/{id}` | List in posting order / fetch (shows `reversed_by`) |
| `POST /v1/transactions/{id}/reverse` | Post the exact opposite, once. Refused if the money has since moved on (`insufficient_funds`) |
| `GET /v1/integrity` | Recompute and verify everything |
| `GET /healthz`, `/readyz`, `/metrics` | Liveness, readiness (database answers), Prometheus metrics |

Errors are always `{"error": {"code", "message", "details?", "request_id"}}` with a stable `code`
(`unbalanced`, `insufficient_funds`, `unknown_account`, `currency_mismatch`, `idempotency_key_reused`, `already_reversed`, ...).

## Operating it

- **Logs:** one JSON line per request (`id`, `method`, `route`, `status`, `ms`). Bodies, memos and tokens are never logged (a test checks this). A client-supplied `X-Request-Id` is echoed only if it is plain; otherwise a UUID replaces it.
- **Metrics:** request counts and latency histograms labelled by the *route pattern* (`/v1/accounts/:id`), never the raw URL, so a client cannot create unbounded label values (a test sends 20 random paths and checks they collapse into one `unmatched` series).
- **Shutdown:** `SIGTERM`/`SIGINT` stop accepting connections, let in-flight requests finish, close the database, then exit.
- **Busy database:** if another process holds the write lock past 5 s the client gets `503` with `Retry-After`, never a hang or a `500`.
- **Internal errors** return a generic message; the stack goes to the log only.

## Evidence

```
npm test            45 tests, about 2 s
npm run mutate      33 deliberate bugs, all caught
npm run load        throughput and latency on your machine
```

1. **Rule tests** (`ledger.test.js`, `http.test.js`): each rule in the table above has a test that fails if it is broken, plus the HTTP behaviour around it: statuses, validation paths, auth, logging, metrics.
2. **Model-based test** (`model.test.js`): a second, naive implementation of the rules runs side by side with the real ledger on up to 15,000 random operations, 3,000 per seed (valid, invalid, retried with the same and a different body, reversed, reversed twice) across 5 seeds. They must agree on every outcome and balance, and the test fails unless every interesting outcome occurred at least 5 times, so agreement cannot be vacuous.
3. **Real contention** (`concurrency.test.js`): 4 separate OS processes attempt 1,100 postings (some are refused for lack of funds, and that is counted) against one database file at once, with 25 keys that all four post. Afterwards: one stored transaction per created posting, no key produced two, no no-overdraft account is negative, the four balances still add up to exactly what was funded, and the integrity check passes. Also: a fresh database opened by 6 processes at once creates its schema once.
4. **Mutation check** (`scripts/mutate.js`): 33 one-line bugs (float sum, off-by-one overdraft, `BEGIN IMMEDIATE` downgraded to a plain `BEGIN`, rollback removed, triggers dropped, auth bypassed, ...), each applied alone and the suite re-run. The first run caught 31; the two survivors showed real gaps (a last page that wrongly claimed there was another page, and a body-size limit that only the `Content-Length` pre-check was testing, not the streaming one). Tests were added and now all 33 are caught. CI runs this on every push.
5. **Contract test** (`contract.test.js`): every route is documented and every documented operation exists; real responses are checked against the schemas' required fields.

### Measured, on one machine

`npm run load` (5,000 postings, 16 concurrent clients, one process, real file with `synchronous=FULL`) on a Windows laptop with Node 24:

```
throughput 474 postings/s    latency p50 30 ms   p95 56 ms   p99 81 ms   integrity ok
```

That is what *this* machine did, dominated by a durable disk sync per posting. It is not a capacity claim for any other environment. Loosening `synchronous` would be faster and would give up the guarantee that an acknowledged posting survives power loss.

## Limits (read before relying on it)

- **One writer at a time.** SQLite serializes writes, so this is a single-node service. Scaling out means moving the same rules onto a server database, which is a real piece of work and not done here. Several *processes* can share one file (tested); several *machines* cannot.
- **Idempotency keys never expire** and are global, not per client. A failed request does not consume its key (so a retry after fixing the problem works), which is a deliberate choice.
- **Safe-integer money.** Balances are limited to ±9,007,199,254,740,991 minor units; a posting that would exceed it is refused (`balance_overflow`). Currencies are 3-letter labels with no exponent handling and no conversion; one transaction is one currency.
- **Authentication is one shared bearer token.** There are no users, no per-account permissions and no rate limiting. Put it behind a gateway that has them.
- **Reversal is strict.** It restores the original entries exactly or is refused; there is no partial refund. A reversal cannot be reversed (post a new transaction instead).
- **Account history is O(entries) per page** (a window function over the account's entries). Fine for thousands, not for millions of entries on one account.
- **Not verified here:**
  - The `Dockerfile` and the CI `container` job (build, run, post, `SIGTERM`, restart, check data) have **not been run locally**: no container engine was running on the machine this was built on. They run for the first time in CI.
  - The graceful-`SIGTERM` path was not exercised on Windows (it has no real signals); only the container job covers it. A process that was force-killed mid-run did restart with its data and a passing integrity check.
  - Node 22.13.0 is the stated minimum; it was developed and tested on Node 24, and the CI matrix is what verifies 22.13.
  - The model-based test and the implementation were written by the same person, so they check consistency of the rules, not that the rules are the ones your business needs.

## Layout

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
```

## License

MIT
