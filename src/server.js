// Process entry point: wires config, ledger, HTTP server and graceful shutdown.

import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { Ledger } from './ledger.js';
import { createApp } from './http.js';
import { Metrics, createLogger } from './observability.js';

export async function start(config, { logger = createLogger({ level: config.logLevel }) } = {}) {
  const ledger = Ledger.open(config.dbPath);
  const metrics = new Metrics();
  const app = createApp({ ledger, logger, metrics, token: config.token, maxBodyBytes: config.maxBodyBytes });
  const server = createServer((req, res) => {
    app(req, res).catch((err) => {
      logger.error('handler crashed', { error: err instanceof Error ? err.stack : String(err) });
      if (!res.headersSent) res.writeHead(500).end();
      else res.destroy();
    });
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  const { port } = server.address();
  logger.info('listening', { port, db: config.dbPath, auth: Boolean(config.token) });

  let closing;
  // Stops accepting connections, lets in-flight requests finish (up to the grace period), then closes the database.
  const close = () => {
    closing ??= new Promise((resolve) => {
      const force = setTimeout(() => { server.closeAllConnections(); }, config.shutdownGraceMs);
      force.unref();
      server.close(() => {
        clearTimeout(force);
        ledger.close();
        logger.info('stopped');
        resolve();
      });
      server.closeIdleConnections();
    });
    return closing;
  };
  return { server, ledger, port, close };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  let running;
  try {
    running = await start(loadConfig());
  } catch (err) {
    process.stderr.write(`failed to start: ${err.message}\n`);
    process.exit(1);
  }
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => { running.close().then(() => process.exit(0)); });
  }
}
