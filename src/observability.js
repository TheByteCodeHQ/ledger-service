// Structured logs and Prometheus metrics, both without dependencies.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger({ level = 'info', write = (line) => process.stdout.write(line) } = {}) {
  const min = LEVELS[level] ?? LEVELS.info;
  const emit = (name) => (msg, fields = {}) => {
    if (LEVELS[name] < min) return;
    write(`${JSON.stringify({ ts: new Date().toISOString(), level: name, msg, ...fields })}\n`);
  };
  return { debug: emit('debug'), info: emit('info'), warn: emit('warn'), error: emit('error') };
}

const BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500];

export class Metrics {
  constructor() {
    this.requests = new Map(); // "method|route|status" -> count
    this.latency = new Map(); // route -> { buckets: number[], sum, count }
  }

  // `route` is always a fixed label from the router ("unmatched" for anything else), never the raw URL,
  // so a client cannot create unbounded label values.
  observe(method, route, status, ms) {
    const key = `${method}|${route}|${status}`;
    this.requests.set(key, (this.requests.get(key) ?? 0) + 1);
    let h = this.latency.get(route);
    if (!h) {
      h = { buckets: new Array(BUCKETS_MS.length).fill(0), sum: 0, count: 0 };
      this.latency.set(route, h);
    }
    BUCKETS_MS.forEach((le, i) => { if (ms <= le) h.buckets[i] += 1; });
    h.sum += ms;
    h.count += 1;
  }

  render() {
    const lines = ['# HELP ledger_http_requests_total HTTP requests by route and status.', '# TYPE ledger_http_requests_total counter'];
    for (const [key, n] of [...this.requests].sort()) {
      const [method, route, status] = key.split('|');
      lines.push(`ledger_http_requests_total{method="${method}",route="${route}",status="${status}"} ${n}`);
    }
    lines.push('# HELP ledger_http_request_duration_ms Request latency in milliseconds.', '# TYPE ledger_http_request_duration_ms histogram');
    for (const [route, h] of [...this.latency].sort()) {
      BUCKETS_MS.forEach((le, i) => lines.push(`ledger_http_request_duration_ms_bucket{route="${route}",le="${le}"} ${h.buckets[i]}`));
      lines.push(`ledger_http_request_duration_ms_bucket{route="${route}",le="+Inf"} ${h.count}`);
      lines.push(`ledger_http_request_duration_ms_sum{route="${route}"} ${h.sum.toFixed(3)}`);
      lines.push(`ledger_http_request_duration_ms_count{route="${route}"} ${h.count}`);
    }
    return `${lines.join('\n')}\n`;
  }
}
