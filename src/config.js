// Configuration comes only from environment variables; bad values stop the process at start-up.

function integer(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}, got '${raw}'`);
  return n;
}

export function loadConfig(env = process.env) {
  const level = env.LOG_LEVEL ?? 'info';
  if (!['debug', 'info', 'warn', 'error'].includes(level)) throw new Error(`LOG_LEVEL must be debug, info, warn or error, got '${level}'`);
  const token = env.LEDGER_API_TOKEN ?? '';
  if (token !== '' && token.length < 16) throw new Error('LEDGER_API_TOKEN must be at least 16 characters when set');
  return {
    port: integer(env, 'PORT', 8080, 0, 65535),
    host: env.HOST ?? '0.0.0.0',
    dbPath: env.LEDGER_DB ?? './data/ledger.db',
    logLevel: level,
    token,
    maxBodyBytes: integer(env, 'MAX_BODY_BYTES', 65536, 1024, 5 * 1024 * 1024),
    shutdownGraceMs: integer(env, 'SHUTDOWN_GRACE_MS', 10000, 100, 120000),
  };
}
