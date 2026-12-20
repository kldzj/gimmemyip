import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { attach, proxyHeader } from '@kldzj/proxy-protocol';

/** @param {string} name */
const read = name => readFileSync(new URL(`./public/${name}`, import.meta.url));
const template = read('index.html').toString();
const assets = new Map([
  ['app.js', 'text/javascript; charset=utf-8'],
  ['style.css', 'text/css; charset=utf-8'],
  ['icon.svg', 'image/svg+xml'],
  ['day.png', 'image/png'],
  ['night.png', 'image/png'],
  ['ibm-plex-sans.woff2', 'font/woff2'],
  ['jetbrains-mono.woff2', 'font/woff2'],
  ['ibm-plex-sans-LICENSE.txt', 'text/plain; charset=utf-8'],
  ['jetbrains-mono-LICENSE.txt', 'text/plain; charset=utf-8'],
].map(([name, type]) => [`/${name}`, { type, body: read(name) }]));

const routes = new Set(['/', '/ip', '/json', '/port', '/headers', '/ua']);
const windowMs = 60_000;
const maxClients = 10_000;
const visibleHeaders = new Set([
  'accept', 'accept-encoding', 'accept-language', 'cache-control', 'connection',
  'content-length', 'content-type', 'host', 'user-agent',
  'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-user',
]);

/** @param {string[]} raw Alternating names and values from IncomingMessage.rawHeaders. */
function formatHeaders(raw) {
  // Keep the original order, spelling and duplicates. Custom credentials can have any name.
  let text = '';
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i];
    const value = visibleHeaders.has(name.toLowerCase()) ? raw[i + 1] : '[redacted]';
    text += `${name}: ${value}\n`;
  }
  return text;
}

// curl's */* and requests without Accept should always get one line.
function wantsPage(accept = '') {
  let html = 0;
  let plain = 0;
  for (const range of accept.toLowerCase().split(',')) {
    const [type, ...params] = range.split(';').map(part => part.trim());
    const quality = Number(params.find(p => p.startsWith('q='))?.slice(2) ?? 1);
    if (type === 'text/html') html = quality;
    if (type === 'text/plain') plain = quality;
  }
  return html > 0 && html >= plain;
}

/**
 * The /json response describes one TCP connection as seen at the public edge.
 * @typedef {{ ip: string, family: 4 | 6, port: number | null }} Visitor
 */

/**
 * @param {import('node:net').Socket} socket
 * @param {boolean} proxied
 * @returns {Visitor | undefined} No result if the visitor cannot be identified.
 */
function visitor(socket, proxied) {
  let ip = socket.remoteAddress;
  let port = socket.remotePort;
  if (proxied) {
    // LOCAL, UNKNOWN and non-IP headers can leave remoteAddress set to the balancer.
    const header = proxyHeader(socket);
    if (header?.command !== 'proxy' || header.transport !== 'tcp') return;
    if (!header.source || !('address' in header.source)) return;
    ip = header.source.address;
    port = header.source.port;
  }
  if (!ip || ip.includes('%')) return;
  if (ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4) ip = ip.slice(7);
  const family = isIP(ip);
  if (family === 4 || family === 6) return { ip, family, port: port ?? null };
}

/**
 * Expand a valid IPv6 address, written in any form, to its eight 16-bit groups.
 * @param {string} ip
 */
function groups(ip) {
  let text = ip;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text = text.slice(0, dotted.index) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  /** @param {string} part */
  const parse = part => part ? part.split(':').map(group => parseInt(group, 16)) : [];
  const [head, tail] = text.split('::');
  if (tail === undefined) return parse(head);
  const left = parse(head);
  const right = parse(tail);
  return [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
}

/**
 * The counter key for a client address: IPv4 as itself, IPv6 by its /64,
 * and an IPv4-mapped IPv6 address as its IPv4 address.
 * @param {string} ip
 */
export function clientKey(ip) {
  if (isIP(ip) === 4) return ip;
  const value = groups(ip);
  if (value.slice(0, 5).every(group => group === 0) && value[5] === 0xffff) {
    return [value[6] >> 8, value[6] & 0xff, value[7] >> 8, value[7] & 0xff].join('.');
  }
  return value.slice(0, 4).map(group => group.toString(16)).join(':') + '::/64';
}

/**
 * Count requests per client in fixed 60-second windows. Keeps nothing past a window's end.
 * @param {number} limit Requests allowed per window.
 * @param {() => number} now Monotonic milliseconds.
 */
export function createLimiter(limit, now) {
  /** @type {Map<string, { start: number, count: number }>} In window-start order. */
  const windows = new Map();
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {number | undefined} */
  let timerEnd;

  function schedule() {
    const first = windows.values().next().value;
    const end = first && first.start + windowMs;
    if (end === timerEnd) return;
    clearTimeout(timer);
    timer = timerEnd = undefined;
    if (end === undefined) return;
    timerEnd = end;
    // A timer can fire a fraction of a millisecond before the clock reaches the end.
    timer = setTimeout(() => {
      timer = timerEnd = undefined;
      prune();
    }, Math.max(1, end - now()));
    timer.unref();
  }

  /** @param {number} [time] The instant to expire windows at; one read of the clock per request. */
  function prune(time = now()) {
    for (const [key, { start }] of windows) {
      if (time < start + windowMs) break;
      windows.delete(key);
    }
    schedule();
  }

  return {
    /**
     * Count one request.
     * @param {string} ip
     * @returns {number} 0 if allowed, otherwise the whole seconds until the window ends.
     */
    hit(ip) {
      // One clock read: the expiry check and the count must agree on the window.
      const time = now();
      prune(time);
      const key = clientKey(ip);
      let entry = windows.get(key);
      if (!entry) {
        if (windows.size >= maxClients) windows.delete(/** @type {string} */ (windows.keys().next().value));
        entry = { start: time, count: 0 };
        windows.set(key, entry);
        schedule();
      }
      entry.count += 1;
      return entry.count > limit ? Math.ceil((entry.start + windowMs - time) / 1000) : 0;
    },
    prune,
    get size() {
      return windows.size;
    },
    close() {
      clearTimeout(timer);
      timer = timerEnd = undefined;
    },
  };
}

/**
 * Create an HTTP server without opening a listening socket.
 * @param {object} [options]
 * @param {string} [options.domain] Dual-stack hostname used for links and browser access.
 * @param {string} [options.proxyFrom] Comma-separated trusted peer IPs or CIDRs.
 *   Omit for direct TCP. If set, every connection must carry a PROXY header.
 * @param {string} [options.rateLimit] Requests per client per minute, in digits. Omit for no limit.
 * @param {() => number} [options.now] Monotonic clock in milliseconds for the rate limit.
 */
export function createService({ domain = 'ip.kldzj.dev', proxyFrom, rateLimit, now = () => performance.now() } = {}) {
  domain = domain.toLowerCase();
  if (domain.length > 250 || !domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new TypeError('IP_DOMAIN must be a DNS name without a scheme, port or path.');
  }

  const hosts = [domain, `v4.${domain}`, `v6.${domain}`];
  const origins = hosts.map(host => `https://${host}`);
  const policy = [
    "default-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
    "script-src 'self'", "style-src 'self'", "font-src 'self'", "img-src 'self'",
    `connect-src 'self' ${origins.join(' ')}`,
  ].join('; ');

  if (rateLimit !== undefined && (!/^\d+$/.test(rateLimit) || Number(rateLimit) < 1)) {
    throw new TypeError('RATE_LIMIT must be a whole number of requests per minute, 1 or more, in digits only.');
  }
  const limiter = rateLimit === undefined ? undefined : createLimiter(Number(rateLimit), now);

  const proxied = proxyFrom !== undefined;
  const served = new WeakSet();
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    /**
     * @param {number} status
     * @param {string | Buffer} body
     */
    function send(status, body, type = 'text/plain; charset=utf-8') {
      res.statusCode = status;
      res.setHeader('Content-Type', type);
      res.setHeader('Content-Length', Buffer.byteLength(body));
      res.end(body);
    }

    // A PROXY address belongs to the connection. Prevent an HTTP pool from
    // reusing it for a different visitor, even for pipelined HTTP/1.0 requests.
    if (proxied) {
      res.setHeader('Connection', 'close');
      if (served.has(req.socket)) return send(421, 'Reconnect and try again.\n');
      served.add(req.socket);
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return send(405, 'Use GET or HEAD.\n');
    }

    const path = (req.url ?? '').split('?', 1)[0];
    const asset = assets.get(path);
    if (asset) {
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return send(200, asset.body, asset.type);
    }
    if (path === '/healthz') return send(200, 'ok\n');
    if (!routes.has(path)) return send(404, 'Not found.\n');

    const client = visitor(req.socket, proxied);
    if (!client) return send(503, 'Could not determine your IP address. Try again later.\n');
    const { ip, family, port } = client;

    function allowOrigin() {
      res.setHeader('Vary', 'Origin');
      const { origin } = req.headers;
      if (origin && origins.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
      }
    }

    const wait = limiter?.hit(ip);
    if (wait) {
      if (path === '/ip') {
        allowOrigin();
        res.setHeader('Access-Control-Expose-Headers', 'Retry-After');
      }
      res.setHeader('Retry-After', wait);
      return send(429, `Too many requests. Try again in ${wait} ${wait === 1 ? 'second' : 'seconds'}.\n`);
    }

    const host = req.headers.host?.toLowerCase().replace(/\.?(?::\d*)?$/, '');
    const selected = host && hosts.includes(host) ? host : domain;
    if ((selected === hosts[1] && family !== 4) || (selected === hosts[2] && family !== 6)) {
      return send(421, 'This connection used the wrong IP version. Try the automatic address.\n');
    }

    if (path === '/headers') return send(200, formatHeaders(req.rawHeaders));
    if (path === '/ua') return send(200, (req.headers['user-agent'] ?? '') + '\n');
    if (path === '/json') return send(200, JSON.stringify(client) + '\n', 'application/json; charset=utf-8');
    if (path === '/port') {
      if (port === null) return send(503, 'Could not determine your source port.\n');
      return send(200, `${port}\n`);
    }

    if (path === '/ip') {
      allowOrigin();
    } else {
      res.setHeader('Vary', 'Accept');
      if (wantsPage(req.headers.accept)) {
        res.setHeader('Content-Security-Policy', policy);
        res.setHeader('X-DNS-Prefetch-Control', 'off');
        /** @type {Record<string, string | number | boolean>} */
        const values = {
          address: ip.replace(/:(?!:)/g, ':<wbr>'),
          family, domain, selected,
          auto: selected === domain, v4: selected === hosts[1], v6: selected === hosts[2],
        };
        return send(200, template.replace(/{{(\w+)}}/g, (_, key) => String(values[key])), 'text/html; charset=utf-8');
      }
    }
    return send(200, `${ip}\n`);
  });

  // An empty or invalid list is a configuration error. Never quietly fall back to direct mode.
  if (proxied) attach(server, { from: proxyFrom.split(',').map(value => value.trim()) });
  server.on('close', () => limiter?.close());
  return server;
}

if (import.meta.main) {
  const { HOST = '127.0.0.1', PORT = '8080', IP_DOMAIN, PROXY_FROM, RATE_LIMIT } = process.env;
  if (!/^\d+$/.test(PORT) || Number(PORT) < 1 || Number(PORT) > 65535) {
    throw new TypeError('PORT must be between 1 and 65535.');
  }
  const server = createService({ domain: IP_DOMAIN, proxyFrom: PROXY_FROM, rateLimit: RATE_LIMIT });
  server.listen(Number(PORT), HOST, () => {
    console.log(`Listening on ${HOST} port ${PORT} (${PROXY_FROM ? 'PROXY protocol' : 'direct'})`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
}
