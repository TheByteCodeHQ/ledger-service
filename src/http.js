// The HTTP layer: routing, auth, body limits, error mapping, request logging and metrics.
// It holds no business rules; those live in ledger.js.

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { E, LedgerError } from './errors.js';
import { Metrics } from './observability.js';
import { parseAccountInput, parseCursorNumber, parseIdempotencyKey, parseLimit, parseTransactionInput } from './validation.js';

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

const digest = (text) => createHash('sha256').update(text).digest();

function pickRequestId(value) {
  return typeof value === 'string' && REQUEST_ID_RE.test(value) ? value : randomUUID();
}

function isBusy(err) {
  return err && err.code === 'ERR_SQLITE_ERROR' && typeof err.errcode === 'number' && [5, 6].includes(err.errcode & 0xff);
}

function compile(path) {
  const names = [];
  const source = path.replace(/:([a-z]+)/g, (_, name) => { names.push(name); return '([^/]+)'; });
  return { regex: new RegExp(`^${source}$`), names };
}

async function readJson(req, maxBytes, { required }) {
  const length = Number(req.headers['content-length']);
  if (Number.isFinite(length) && length > maxBytes) throw Object.assign(new LedgerError(413, 'body_too_large', `body exceeds ${maxBytes} bytes`), { closeConnection: true });
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new LedgerError(413, 'body_too_large', `body exceeds ${maxBytes} bytes`), { closeConnection: true });
    chunks.push(chunk);
  }
  if (size === 0) {
    if (required) throw E.validation('a JSON body is required', [{ path: '', message: 'empty body' }]);
    return {};
  }
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new LedgerError(415, 'unsupported_media_type', 'Content-Type must be application/json');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw E.validation('body is not valid JSON', [{ path: '', message: 'invalid JSON' }]);
  }
}

export function createApp({ ledger, logger, metrics = new Metrics(), token = '', maxBodyBytes = 65536 }) {
  const tokenDigest = token ? digest(token) : null;

  const routes = [
    { method: 'GET', path: '/healthz', public: true, run: () => ({ status: 200, body: { status: 'ok' } }) },
    {
      method: 'GET', path: '/readyz', public: true,
      run: () => {
        let ready = false;
        try { ready = ledger.ping(); } catch (err) { logger.warn('readiness check failed', { error: String(err.message) }); }
        return ready ? { status: 200, body: { status: 'ready' } } : { status: 503, body: { status: 'not ready' } };
      },
    },
    { method: 'GET', path: '/metrics', run: () => ({ status: 200, text: metrics.render(), type: 'text/plain; version=0.0.4; charset=utf-8' }) },
    {
      method: 'POST', path: '/v1/accounts', body: 'required',
      run: ({ body }) => {
        const { account, created } = ledger.createAccount(parseAccountInput(body));
        return { status: created ? 201 : 200, body: account, headers: { location: `/v1/accounts/${encodeURIComponent(account.id)}` } };
      },
    },
    {
      method: 'GET', path: '/v1/accounts',
      run: ({ query }) => ({ status: 200, body: ledger.listAccounts({ after: query.get('after') ?? '', limit: parseLimit(query.get('limit')) }) }),
    },
    { method: 'GET', path: '/v1/accounts/:id', run: ({ params }) => ({ status: 200, body: ledger.getAccount(params.id) }) },
    {
      method: 'GET', path: '/v1/accounts/:id/entries',
      run: ({ params, query }) => ({ status: 200, body: ledger.accountHistory(params.id, { after: parseCursorNumber(query.get('after')), limit: parseLimit(query.get('limit')) }) }),
    },
    {
      method: 'POST', path: '/v1/transactions', body: 'required',
      run: ({ body, headers }) => {
        const key = parseIdempotencyKey(headers['idempotency-key']);
        const { transaction, replayed } = ledger.postTransaction({ idempotencyKey: key, ...parseTransactionInput(body) });
        const out = { status: replayed ? 200 : 201, body: transaction, headers: { location: `/v1/transactions/${transaction.id}` } };
        if (replayed) out.headers['idempotent-replayed'] = 'true';
        return out;
      },
    },
    {
      method: 'GET', path: '/v1/transactions',
      run: ({ query }) => ({ status: 200, body: ledger.listTransactions({ after: parseCursorNumber(query.get('after')), limit: parseLimit(query.get('limit')) }) }),
    },
    { method: 'GET', path: '/v1/transactions/:id', run: ({ params }) => ({ status: 200, body: ledger.getTransaction(params.id) }) },
    {
      method: 'POST', path: '/v1/transactions/:id/reverse', body: 'optional',
      run: ({ params, body, headers }) => {
        const key = parseIdempotencyKey(headers['idempotency-key']);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw E.validation('body must be a JSON object', [{ path: '', message: 'not an object' }]);
        const extra = Object.keys(body).filter((k) => k !== 'memo');
        if (extra.length) throw E.validation('unknown field(s)', extra.map((k) => ({ path: k, message: 'unknown field' })));
        if (body.memo !== undefined && (typeof body.memo !== 'string' || body.memo.length < 1 || body.memo.length > 280)) {
          throw E.validation('memo must be 1-280 characters', [{ path: 'memo', message: 'invalid' }]);
        }
        const { transaction, replayed } = ledger.reverseTransaction({ id: params.id, idempotencyKey: key, memo: body.memo ?? null });
        const out = { status: replayed ? 200 : 201, body: transaction, headers: { location: `/v1/transactions/${transaction.id}` } };
        if (replayed) out.headers['idempotent-replayed'] = 'true';
        return out;
      },
    },
    {
      method: 'GET', path: '/v1/integrity',
      run: () => {
        const report = ledger.integrity();
        if (report.ok) return { status: 200, body: report };
        return { status: 500, body: { error: { code: 'integrity_violation', message: 'stored balances disagree with the entries', details: report } } };
      },
    },
  ].map((r) => ({ ...r, ...compile(r.path) }));

  function resolve(method, pathname) {
    let allowed = [];
    for (const route of routes) {
      const m = route.regex.exec(pathname);
      if (!m) continue;
      if (route.method === method) {
        const params = {};
        route.names.forEach((name, i) => {
          try { params[name] = decodeURIComponent(m[i + 1]); } catch { params[name] = m[i + 1]; }
        });
        return { route, params };
      }
      allowed.push(route.method);
    }
    return { allowed: [...new Set(allowed)] };
  }

  function authorized(req) {
    if (!tokenDigest) return true;
    const header = String(req.headers.authorization ?? '');
    const supplied = header.startsWith('Bearer ') ? header.slice(7) : '';
    return timingSafeEqual(digest(supplied), tokenDigest);
  }

  async function handle(req, res) {
    const started = process.hrtime.bigint();
    const requestId = pickRequestId(req.headers['x-request-id']);
    const raw = req.url ?? '/';
    const cut = raw.indexOf('?');
    const pathname = cut === -1 ? raw : raw.slice(0, cut);
    const search = cut === -1 ? '' : raw.slice(cut + 1);
    let routeLabel = 'unmatched';
    let status = 500;
    let errorCode;

    const send = (code, { body, text, type, headers = {}, close = false } = {}) => {
      status = code;
      const payload = text ?? (body === undefined ? '' : JSON.stringify(body));
      res.writeHead(code, {
        'content-type': type ?? 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(payload),
        'x-request-id': requestId,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...(close ? { connection: 'close' } : {}),
        ...headers,
      });
      res.end(payload);
    };

    res.on('close', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      const finished = res.writableFinished;
      metrics.observe(req.method ?? 'UNKNOWN', routeLabel, finished ? status : 499, ms);
      logger[status >= 500 && finished ? 'error' : 'info']('request', {
        id: requestId, method: req.method, route: routeLabel, status: finished ? status : 499, ms: Math.round(ms * 100) / 100, ...(errorCode ? { error: errorCode } : {}),
      });
    });

    try {
      if (!pathname.startsWith('/')) throw new LedgerError(400, 'bad_request', 'request target must be an absolute path');
      const found = resolve(req.method, pathname);
      if (!found.route) {
        if (found.allowed.length) {
          errorCode = 'method_not_allowed';
          return send(405, { body: { error: { code: errorCode, message: `use ${found.allowed.join(', ')}` } }, headers: { allow: found.allowed.join(', ') } });
        }
        throw new LedgerError(404, 'not_found', 'no such route');
      }
      const { route, params } = found;
      routeLabel = route.path;
      if (!route.public && !authorized(req)) {
        throw Object.assign(new LedgerError(401, 'unauthorized', 'missing or invalid bearer token'), { headers: { 'www-authenticate': 'Bearer' } });
      }
      const body = route.body ? await readJson(req, maxBodyBytes, { required: route.body === 'required' }) : undefined;
      const out = route.run({ params, query: new URLSearchParams(search), body, headers: req.headers });
      return send(out.status, out);
    } catch (err) {
      if (err instanceof LedgerError) {
        errorCode = err.code;
        const payload = { error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}), request_id: requestId } };
        return send(err.status, { body: payload, headers: err.headers, close: err.closeConnection });
      }
      if (isBusy(err)) {
        errorCode = 'busy';
        return send(503, { body: { error: { code: 'busy', message: 'the database is busy, retry shortly', request_id: requestId } }, headers: { 'retry-after': '1' } });
      }
      errorCode = 'internal';
      logger.error('unhandled error', { id: requestId, error: err instanceof Error ? err.stack : String(err) });
      return send(500, { body: { error: { code: 'internal', message: 'internal error', request_id: requestId } } });
    }
  }

  // Exposed so a test can check that the published OpenAPI document and the router never drift apart.
  handle.routes = routes.map(({ method, path }) => ({ method, path }));
  return handle;
}
