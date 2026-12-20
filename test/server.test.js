import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { mock, test } from 'node:test';
import { ProtocolError } from '@kldzj/proxy-protocol';
import { clientKey, createLimiter, createService } from '../server.js';
import { exchange, rawRequest, request } from './http.js';

/** @import { Visitor } from '../server.js' */
/** @import { RequestOptions } from './http.js' */

const direct = createService();
const proxy = createService({ proxyFrom: '192.0.2.0/24, 2001:db8:1::1' });
const v1 = 'PROXY TCP4 203.0.113.8 192.0.2.2 12345 443\r\n';
/** @param {string} hex */
const v2 = hex => Buffer.from('0d0a0d0a000d0a515549540a' + hex.replaceAll(' ', ''), 'hex');
const v2IPv6 = v2('2121 0024 20010db8abcd00000000000000000001 20010db8000000000000000000000002 c00101bb');
const spoofedHeaders = {
  'X-Forwarded-For': '203.0.113.199',
  'X-Real-IP': '203.0.113.199',
  'Fly-Client-IP': '203.0.113.199',
  'CF-Connecting-IP': '203.0.113.199',
  Forwarded: 'for=203.0.113.199',
};

/**
 * @param {Awaited<ReturnType<typeof request>>} res
 * @param {string} ip
 */
function expectIP(res, ip) {
  assert.equal(res.status, 200);
  assert.equal(res.body.toString(), ip + '\n');
  assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'no-store');
}

test('direct connections use the peer, including dual-stack IPv4, regardless of HTTP headers', async () => {
  for (const [peer, ip] of [
    ['198.51.100.11', '198.51.100.11'],
    ['::ffff:198.51.100.11', '198.51.100.11'],
    ['2001:db8:1::4', '2001:db8:1::4'],
    ['::1', '::1'],
  ]) {
    expectIP(await request(direct, { peer, headers: spoofedHeaders }), ip);
  }
  await assert.rejects(request(direct, { prefix: v1 }), { code: 'HPE_INVALID_METHOD' });
});

test('PROXY v1 reports the actual source family even across different proxy transports', async () => {
  expectIP(await request(proxy, {
    peer: '2001:db8:1::1', prefix: v1, headers: spoofedHeaders,
  }), '203.0.113.8');
  expectIP(await request(proxy, {
    peer: '::ffff:192.0.2.7', prefix: 'PROXY TCP6 2001:0db8:00AB:0:0:0:0:1 2001:db8::1 5000 443\r\n',
  }), '2001:db8:ab::1');
  expectIP(await request(proxy, {
    prefix: 'PROXY TCP6 ::ffff:cb00:7108 ::1 54321 443\r\n', host: 'v4.ip.kldzj.dev',
  }), '203.0.113.8');
});

test('binary PROXY v2 IPv4 and IPv6 work when followed immediately by the HTTP request', async () => {
  const ipv4 = v2('2111 000c cb007109 c0000201 c00101bb');
  expectIP(await request(proxy, { prefix: ipv4, headers: spoofedHeaders }), '203.0.113.9');
  expectIP(await request(proxy, {
    prefix: v2IPv6, host: 'v6.ip.kldzj.dev', headers: spoofedHeaders,
  }), '2001:db8:abcd::1');
});

test('JSON and port report the visitor endpoint, never the trusted peer or destination port', async () => {
  /** @type {[typeof direct, RequestOptions, Visitor][]} */
  const cases = [
    [direct, { peer: '::ffff:192.0.2.3' }, { ip: '192.0.2.3', family: 4, port: 54321 }],
    [proxy, { prefix: v1 }, { ip: '203.0.113.8', family: 4, port: 12345 }],
    [proxy, { prefix: v2IPv6 }, { ip: '2001:db8:abcd::1', family: 6, port: 49153 }],
  ];
  for (const [server, options, expected] of cases) {
    const headers = { ...spoofedHeaders, 'X-Forwarded-Port': '9999', accept: 'text/html' };
    const json = await request(server, { ...options, headers, path: '/json' });
    assert.equal(json.status, 200);
    assert.match(json.headers['content-type'], /^application\/json/);
    assert.deepEqual(JSON.parse(json.body.toString()), expected);
    const port = await request(server, { ...options, headers, path: '/port' });
    assert.equal(port.body.toString(), expected.port + '\n');
    assert.match(port.headers['content-type'], /^text\/plain/);
  }
});

test('headers preserve order, names and duplicates, but reveal only allowlisted values', async () => {
  const headers = {
    'User-Agent': 'diagnostic/1', 'ACCEPT': 'text/html', 'Accept-Language': 'en',
    'X-Example': 'private-a', 'x-Example': 'private-b', 'aUthOriZation': 'private-c',
    Cookie: 'private-d', 'Proxy-Authorization': 'private-e', 'X-API-Key': 'private-f',
    Referer: 'https://example.test/?private-g', 'user-agent-extra': 'private-h',
    Origin: 'https://ip.kldzj.dev',
  };
  const res = await request(proxy, { prefix: v1, path: '/headers?private-i', headers });
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /^text\/plain/);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  const body = res.body.toString();
  assert.match(body, /User-Agent: diagnostic\/1\nACCEPT: text\/html\nAccept-Language: en\n/);
  assert.match(body, /X-Example: \[redacted\]\nx-Example: \[redacted\]\n/);
  for (const name of ['aUthOriZation', 'Cookie', 'Proxy-Authorization', 'X-API-Key', 'Referer', 'user-agent-extra']) {
    assert.ok(body.includes(name + ': [redacted]\n'));
  }
  assert.doesNotMatch(body, /private-/);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
});

test('user agent is plain text, with an empty line when absent', async () => {
  const headers = { 'User-Agent': 'test/1 <example>', accept: 'text/html' };
  const res = await request(direct, { path: '/ua', headers });
  assert.equal(res.body.toString(), 'test/1 <example>\n');
  assert.match(res.headers['content-type'], /^text\/plain/);
  assert.equal((await request(direct, { path: '/ua' })).body.toString(), '\n');
});

test('untrusted peers, missing headers and malformed headers never reach HTTP', async () => {
  /** @type {[RequestOptions, ProtocolError['code']][]} */
  const cases = [
    [{ prefix: v1, peer: '198.51.100.42' }, 'untrusted'],
    [{ headers: spoofedHeaders }, 'missing'],
    [{ prefix: 'PROXY TCP4 nope 192.0.2.1 234 443\r\n' }, 'malformed'],
  ];
  for (const [options, code] of cases) {
    /** @type {unknown} */
    let rejected;
    proxy.once('proxyProtocolError', error => { rejected = error; });
    assert.equal((await rawRequest(proxy, options)).length, 0);
    assert.ok(rejected instanceof ProtocolError);
    assert.equal(rejected.code, code);
  }
});

test('a valid header without a TCP visitor never exposes the balancer', async () => {
  // PROXY v2 UNIX STREAM carries two 108-byte paths, even if a path looks like an IP.
  const unix = Buffer.concat([v2('2131 00d8'), Buffer.from('203.0.113.8'.padEnd(108, '\0')), Buffer.alloc(108)]);
  const udp = v2('2112 000c cb007109 c0000201 c00101bb');
  for (const prefix of ['PROXY UNKNOWN\r\n', v2('2000 0000'), v2('2100 0000'), udp, unix]) {
    const reply = await request(proxy, { prefix, headers: spoofedHeaders });
    assert.equal(reply.status, 503);
    assert.doesNotMatch(reply.body.toString(), /192\.0\.2|203\.0\.113/);
  }
  assert.equal((await request(proxy, { prefix: v2('2000 0000'), path: '/healthz' })).status, 200);
});

test('one PROXY header never supplies an IP to a second request on a pooled connection', async () => {
  for (const version of ['1.0', '1.1']) {
    const service = createService({ proxyFrom: '192.0.2.10' });
    /** @type {number[]} */
    const statuses = [];
    service.on('request', (_, response) => statuses.push(response.statusCode));
    const get = `GET /ip HTTP/${version}\r\nHost: ip.kldzj.dev\r\n`;
    const bytes = Buffer.from(v1 + get + 'Connection: keep-alive\r\n\r\n' + get + 'Connection: close\r\n\r\n');
    const reply = await exchange(service, '192.0.2.10', bytes);
    assert.equal(statuses.filter(status => status === 200).length, 1);
    assert.match(reply.toString(), /Connection: close/i);
    assert.equal(reply.toString().match(/203\.0\.113\.8/g)?.length, 1);
    service.close();
  }
});

test('separate connections from one proxy keep each visitor’s IP and port together', async () => {
  const peer = '192.0.2.10';
  const [a, b] = await Promise.all([v1, v2IPv6].map(prefix =>
    request(proxy, { peer, prefix, path: '/json' })
  ));
  assert.deepEqual(JSON.parse(a.body.toString()), { ip: '203.0.113.8', family: 4, port: 12345 });
  assert.deepEqual(JSON.parse(b.body.toString()), { ip: '2001:db8:abcd::1', family: 6, port: 49153 });
});

test('direct connections still allow HTTP keep-alive', async () => {
  const first = 'GET /ip HTTP/1.1\r\nHost: ip.kldzj.dev\r\n\r\n';
  const second = 'GET /port HTTP/1.1\r\nHost: ip.kldzj.dev\r\nConnection: close\r\n\r\n';
  const reply = await exchange(direct, '192.0.2.42', Buffer.from(first + second));
  const responses = reply.toString().split(/(?=HTTP\/1\.1 )/);
  assert.equal(responses.length, 2);
  assert.match(responses[0], /^HTTP\/1\.1 200 OK.*\r\n\r\n192\.0\.2\.42\n$/s);
  assert.match(responses[1], /^HTTP\/1\.1 200 OK.*\r\n\r\n54321\n$/s);
});

test('family hostnames confirm the observed family and reject a misrouted connection', async () => {
  expectIP(await request(proxy, { prefix: v1, host: 'V4.IP.kldzj.dev.:443' }), '203.0.113.8');
  expectIP(await request(direct, { host: 'v6.ip.kldzj.dev', peer: '2001:db8::5' }), '2001:db8::5');
  for (const [host, peer] of [
    ['v6.ip.kldzj.dev:443', '192.0.2.8'],
    ['v6.ip.kldzj.dev:', '192.0.2.8'],
    ['v6.ip.kldzj.dev.:', '192.0.2.8'],
    ['v4.ip.kldzj.dev', '2001:db8::9'],
  ]) {
    for (const path of ['/', '/ip', '/headers', '/json', '/port', '/ua']) {
      const wrong = await request(direct, { host, peer, path });
      assert.equal(wrong.status, 421);
      assert.ok(!wrong.body.includes(peer));
    }
  }
});

test('the default and curl response are plain, explicit HTML is rendered with no caching', async () => {
  for (const accept of ['*/*', 'text/plain', 'text/html;q=0, */*', 'text/html;q=0.3, text/plain']) {
    expectIP(await request(direct, { headers: { accept } }), '192.0.2.10');
  }
  const headers = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' };
  const page = await request(proxy, { prefix: v1, headers, host: 'v4.ip.kldzj.dev', path: '/?test' });
  assert.equal(page.status, 200);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers.vary, 'Accept');
  assert.match(page.headers['content-type'], /^text\/html/);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(page.body.toString(), />203\.0\.113\.8<\/p>/);
  assert.match(page.body.toString(), /aria-current="true">IPv4/);
  assert.match(page.body.toString(), /id="url">https:\/\/v4\.ip\.kldzj\.dev<\/span>/);
  assert.doesNotMatch(page.body.toString(), /{{|undefined/);
  expectIP(await request(direct, { path: '/ip', headers }), '192.0.2.10');
});

test('only configured HTTPS origins can read cross-origin /ip, independent of Host', async () => {
  const service = createService({ domain: 'ip.example.org' });
  for (const origin of ['https://ip.example.org', 'https://v4.ip.example.org', 'https://v6.ip.example.org']) {
    const reply = await request(service, { path: '/ip', headers: { origin } });
    assert.equal(reply.headers['access-control-allow-origin'], origin);
    assert.equal(reply.headers.vary, 'Origin');
    assert.equal((await request(service, { headers: { origin } })).headers['access-control-allow-origin'], undefined);
  }
  for (const origin of ['http://ip.example.org', 'https://ip.example.org.attacker.test', 'null']) {
    const reply = await request(service, { host: 'attacker.test', path: '/ip', headers: { origin } });
    assert.equal(reply.headers['access-control-allow-origin'], undefined);
  }
  const page = await request(service, { host: 'attacker.test', headers: { accept: 'text/html' } });
  assert.doesNotMatch(page.body.toString(), /attacker\.test/);
  assert.match(page.body.toString(), /https:\/\/v6.ip.example.org\//);
});

test('HEAD, method restrictions, health checks and the static file allowlist', async () => {
  for (const path of ['/', '/ip', '/headers', '/json', '/port', '/ua', '/style.css', '/app.js', '/day.png', '/healthz']) {
    const get = await request(direct, { path });
    const head = await request(direct, { path, method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(Number(head.headers['content-length']), get.body.length);
    if (['/headers', '/json', '/port', '/ua'].includes(path)) {
      assert.equal(get.headers['cache-control'], 'no-store');
      assert.equal(get.headers['access-control-allow-origin'], undefined);
    }
  }
  assert.equal((await request(direct, { path: '/healthz' })).body.toString(), 'ok\n');
  for (const path of ['/unknown', '/index.html', '/server.js', '/tsconfig.json', '/../package.json']) {
    assert.equal((await request(direct, { path })).status, 404);
  }
  const post = await request(direct, { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET, HEAD');
});

test('both bundled fonts have a publicly readable license notice', async () => {
  for (const face of ['ibm-plex-sans', 'jetbrains-mono']) {
    const notice = await request(direct, { path: `/${face}-LICENSE.txt` });
    assert.equal(notice.status, 200);
    assert.match(notice.headers['content-type'], /^text\/plain/);
    assert.match(notice.body.toString(), /SIL OPEN FONT LICENSE Version 1\.1/);
  }
});

test('bad configuration fails at startup', () => {
  for (const proxyFrom of ['', 'anywhere', '192.0.2.10,', 'invalid', '10.0.1.1/8']) {
    assert.throws(() => createService({ proxyFrom }), TypeError);
  }
  for (const domain of ['', 'https://example.test', 'bad..test', 'bad"domain.test', 'evil.test/path']) {
    assert.throws(() => createService({ domain }), TypeError);
  }
});

/** A clock the tests move forward by hand. */
function fakeClock(start = 1_000) {
  const clock = { time: start, now: () => clock.time };
  return clock;
}

/**
 * Nothing but a 429's Retry-After ever tells a client about its limit.
 * @param {Awaited<ReturnType<typeof request>>} res
 */
function noLimitHeaders(res) {
  for (const name of Object.keys(res.headers)) assert.doesNotMatch(name, /ratelimit/i);
  if (res.status !== 429) assert.equal(res.headers['retry-after'], undefined);
  return res;
}

/**
 * @param {import('node:http').Server} server
 * @param {RequestOptions} [options]
 */
const limited = async (server, options) => noLimitHeaders(await request(server, options));

/**
 * @param {Awaited<ReturnType<typeof request>>} res
 * @param {number} seconds
 */
function expectTooMany(res, seconds) {
  assert.equal(res.status, 429);
  assert.equal(res.headers['retry-after'], String(seconds));
  assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  const unit = seconds === 1 ? 'second' : 'seconds';
  if (res.body.length) assert.equal(res.body.toString(), `Too many requests. Try again in ${seconds} ${unit}.\n`);
  assert.equal(Number(res.headers['content-length']), Buffer.byteLength(`Too many requests. Try again in ${seconds} ${unit}.\n`));
}

test('a client over the limit gets 429 until its 60-second window ends', async () => {
  const clock = fakeClock();
  const service = createService({ rateLimit: '3', now: clock.now });
  for (const path of ['/', '/json', '/ua']) assert.equal((await limited(service, { path })).status, 200);
  const over = await limited(service, { path: '/port' });
  expectTooMany(over, 60);
  assert.equal(over.body.toString(), 'Too many requests. Try again in 60 seconds.\n');
  for (const [elapsed, seconds] of [
    [1, 60], [999, 60], [1_000, 59], [1_500, 59], [30_000, 30], [58_999, 2], [59_000, 1], [59_999.5, 1],
  ]) {
    clock.time = 1_000 + elapsed;
    const res = await limited(service, { path: '/headers' });
    expectTooMany(res, seconds);
    if (seconds === 1) assert.equal(res.body.toString(), 'Too many requests. Try again in 1 second.\n');
  }
  // The rejected requests above counted but did not stretch the window.
  clock.time = 61_000;
  expectIP(await limited(service), '192.0.2.10');
  clock.time = 61_000 + 59_999;
  assert.equal((await limited(service)).status, 200);
  assert.equal((await limited(service)).status, 200);
  expectTooMany(await limited(service), 1);
  service.close();
});

test('the limit counts IPv6 per /64 and IPv4 per address, including mapped IPv4', async () => {
  const clock = fakeClock();
  const service = createService({ rateLimit: '2', now: clock.now });
  /** @param {string} peer */
  const status = async peer => (await limited(service, { peer, path: '/ip' })).status;
  assert.equal(await status('2001:db8:1:2::1'), 200);
  assert.equal(await status('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff'), 200);
  assert.equal(await status('2001:db8:1:2:0:0:0:9'), 429);
  assert.equal(await status('2001:db8:1:3::1'), 200);
  assert.equal(await status('2001:db8:2:2::1'), 200);
  assert.equal(await status('192.0.2.1'), 200);
  assert.equal(await status('::ffff:192.0.2.1'), 200);
  assert.equal(await status('::ffff:c000:201'), 429);
  assert.equal(await status('192.0.2.2'), 200);
  assert.equal(await status('192.0.2.1'), 429);
  service.close();

  for (const form of ['::ffff:203.0.113.8', '::ffff:cb00:7108', '0:0:0:0:0:ffff:cb00:7108',
    '0000:0000:0000:0000:0000:FFFF:203.0.113.8', '::FFFF:CB00:7108']) {
    assert.equal(clientKey(form), '203.0.113.8');
  }
  assert.equal(clientKey('2001:db8::1'), clientKey('2001:0db8:0:0:ffff::'));
  assert.equal(clientKey('2001:db8:0:0:1:2:3.4.5.6'), clientKey('2001:db8::'));
  assert.notEqual(clientKey('2001:db8::1'), clientKey('2001:db8:0:1::1'));
  assert.notEqual(clientKey('::203.0.113.8'), '203.0.113.8');
  assert.equal(clientKey('::'), clientKey('::1'));
});

test('in PROXY mode the PROXY source is counted, never the proxy or forwarding headers', async () => {
  const clock = fakeClock();
  const service = createService({ proxyFrom: '192.0.2.0/24, 2001:db8:1::1', rateLimit: '2', now: clock.now });
  /**
   * @param {string | Buffer} prefix
   * @param {string} [peer]
   */
  const status = async (prefix, peer = '192.0.2.10') =>
    (await limited(service, { prefix, peer, path: '/json', headers: spoofedHeaders })).status;
  assert.equal(await status(v1), 200);
  assert.equal(await status(v1, '2001:db8:1::1'), 200);
  assert.equal(await status('PROXY TCP6 ::ffff:cb00:7108 ::1 54321 443\r\n', '192.0.2.77'), 429);
  // Same trusted proxy, same forwarding headers, other visitors.
  assert.equal(await status('PROXY TCP4 203.0.113.9 192.0.2.2 12345 443\r\n'), 200);
  assert.equal(await status(v2IPv6), 200);
  assert.equal(await status(v2('2121 0024 20010db8abcd0000ffff000000000009 20010db8000000000000000000000002 c00101bb')), 200);
  assert.equal(await status(v2IPv6), 429);
  service.close();
});

test('requests turned away before an address is known are never limited and never counted', async () => {
  const clock = fakeClock();
  const service = createService({ rateLimit: '2', now: clock.now });
  const free = async () => {
    for (let i = 0; i < 3; i++) {
      for (const path of ['/healthz', '/style.css', '/app.js', '/ibm-plex-sans.woff2', '/day.png', '/icon.svg']) {
        assert.equal((await limited(service, { path })).status, 200);
        assert.equal((await limited(service, { path, method: 'HEAD' })).status, 200);
      }
      assert.equal((await limited(service, { path: '/missing' })).status, 404);
      assert.equal((await limited(service, { method: 'POST', path: '/ip' })).status, 405);
    }
  };
  await free();
  assert.equal((await limited(service)).status, 200);
  assert.equal((await limited(service)).status, 200);
  expectTooMany(await limited(service), 60);
  await free();
  service.close();

  const proxied = createService({ proxyFrom: '192.0.2.10', rateLimit: '2', now: clock.now });
  for (let i = 0; i < 4; i++) {
    assert.equal((await limited(proxied, { prefix: 'PROXY UNKNOWN\r\n' })).status, 503);
  }
  /** @type {number[]} */
  const statuses = [];
  proxied.on('request', (_, response) => statuses.push(response.statusCode));
  const get = 'GET /ip HTTP/1.1\r\nHost: ip.kldzj.dev\r\n';
  const pooled = Buffer.from(v1 + get + 'Connection: keep-alive\r\n\r\n' + get + 'Connection: keep-alive\r\n\r\n' + get + 'Connection: close\r\n\r\n');
  await exchange(proxied, '192.0.2.10', pooled);
  assert.deepEqual(statuses, [200, 421, 421]);
  // The reused-connection 421s used nothing up: one request left, then 429.
  assert.equal((await limited(proxied, { prefix: v1 })).status, 200);
  assert.equal((await limited(proxied, { prefix: v1 })).status, 429);
  statuses.length = 0;
  await exchange(proxied, '192.0.2.10', pooled);
  assert.deepEqual(statuses, [429, 421, 421]);
  proxied.close();
});

test('a wrong-family 421 and the /port 503 still count, then turn into 429', async () => {
  const clock = fakeClock();
  const service = createService({ rateLimit: '2', now: clock.now });
  const wrong = { host: 'v6.ip.kldzj.dev', path: '/ip' };
  assert.equal((await limited(service, wrong)).status, 421);
  assert.equal((await limited(service, wrong)).status, 421);
  expectTooMany(await limited(service, wrong), 60);
  service.close();

  const unknownPort = createService({ rateLimit: '2', now: clock.now });
  const noPort = { path: '/port', remotePort: null };
  assert.equal((await limited(unknownPort, noPort)).status, 503);
  assert.equal((await limited(unknownPort, noPort)).status, 503);
  expectTooMany(await limited(unknownPort, noPort), 60);
  unknownPort.close();
});

test('HEAD counts, and its 429 has the same headers with no body', async () => {
  const clock = fakeClock();
  const service = createService({ rateLimit: '1', now: clock.now });
  assert.equal((await limited(service, { method: 'HEAD', path: '/ip' })).status, 200);
  const head = await limited(service, { method: 'HEAD', path: '/ip' });
  const get = await limited(service, { path: '/ip' });
  expectTooMany(head, 60);
  expectTooMany(get, 60);
  assert.equal(head.body.length, 0);
  assert.ok(get.body.length > 0);
  const { date: _a, ...headHeaders } = head.headers;
  const { date: _b, ...getHeaders } = get.headers;
  assert.deepEqual(headHeaders, getHeaders);
  service.close();
});

test('a cross-origin 429 from /ip keeps the CORS headers and exposes Retry-After', async () => {
  const clock = fakeClock();
  const service = createService({ domain: 'ip.example.org', rateLimit: '1', now: clock.now });
  const origin = 'https://v6.ip.example.org';
  const first = await limited(service, { path: '/ip', headers: { origin } });
  assert.equal(first.headers['access-control-allow-origin'], origin);
  assert.equal(first.headers['access-control-expose-headers'], undefined);
  for (const allowed of ['https://ip.example.org', 'https://v4.ip.example.org', origin]) {
    const res = await limited(service, { path: '/ip', headers: { origin: allowed } });
    expectTooMany(res, 60);
    assert.equal(res.headers['access-control-allow-origin'], allowed);
    assert.equal(res.headers.vary, 'Origin');
    assert.equal(res.headers['access-control-expose-headers'], 'Retry-After');
  }
  /** @type {Record<string, string>[]} */
  const others = [{ origin: 'https://attacker.test' }, { origin: 'http://ip.example.org' }, {}];
  for (const headers of others) {
    const res = await limited(service, { path: '/ip', headers });
    expectTooMany(res, 60);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.equal(res.headers.vary, 'Origin');
    assert.equal(res.headers['access-control-expose-headers'], 'Retry-After');
  }
  const other = await limited(service, { path: '/json', headers: { origin } });
  expectTooMany(other, 60);
  assert.equal(other.headers['access-control-allow-origin'], undefined);
  assert.equal(other.headers['access-control-expose-headers'], undefined);
  service.close();
});

test('the limiter tracks at most 10,000 clients and drops the earliest window first', () => {
  const clock = fakeClock();
  const limiter = createLimiter(1, clock.now);
  /** @param {number} i */
  const ip = i => `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`;
  for (let i = 0; i < 10_000; i++) {
    clock.time += 1;
    assert.equal(limiter.hit(ip(i)), 0);
  }
  assert.equal(limiter.size, 10_000);
  assert.ok(limiter.hit(ip(0)) > 0);
  clock.time += 1;
  assert.equal(limiter.hit(ip(10_000)), 0);
  assert.equal(limiter.size, 10_000);
  // ip(0) had the earliest window, so it starts fresh; that in turn drops ip(1).
  assert.equal(limiter.hit(ip(0)), 0);
  assert.equal(limiter.size, 10_000);
  assert.equal(limiter.hit(ip(1)), 0);
  assert.ok(limiter.hit(ip(3)) > 0);
  assert.equal(limiter.size, 10_000);
  limiter.close();
});

test('a request at a window boundary reads the clock once, so it is counted where it is checked', () => {
  const clock = fakeClock();
  /** @type {number[]} Readings the clock returns before it goes back to clock.time. */
  const readings = [];
  const limiter = createLimiter(1, () => readings.shift() ?? clock.time);
  assert.equal(limiter.hit('192.0.2.1'), 0);
  // The window ends at 61,000. A second read of the clock during this hit would
  // land on the end itself: the old window would survive its expiry check and
  // then let the request through, counted into a window that is already over.
  clock.time = 61_000;
  readings.push(60_999.5);
  assert.equal(limiter.hit('192.0.2.1'), 1);
  assert.deepEqual(readings, []);
  // At the end itself the window is over, and the client starts a new one.
  assert.equal(limiter.hit('192.0.2.1'), 0);
  assert.ok(limiter.hit('192.0.2.1') > 0);
  limiter.close();
});

test('an expired counter is dropped by its timer without new traffic', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const clock = fakeClock();
    const limiter = createLimiter(1, clock.now);
    limiter.hit('192.0.2.1');
    clock.time += 30_000;
    mock.timers.tick(30_000);
    limiter.hit('2001:db8::1');
    limiter.hit('2001:db8::2');
    assert.equal(limiter.size, 2);
    clock.time += 29_999;
    mock.timers.tick(29_999);
    assert.equal(limiter.size, 2);
    clock.time += 1;
    mock.timers.tick(1);
    assert.equal(limiter.size, 1);
    clock.time += 30_000;
    mock.timers.tick(30_000);
    assert.equal(limiter.size, 0);
    // The counter really is gone: the client starts a new window.
    assert.equal(limiter.hit('2001:db8::3'), 0);
    limiter.close();
    clock.time += 60_000;
    mock.timers.tick(60_000);
    assert.equal(limiter.size, 1);
    limiter.prune();
    assert.equal(limiter.size, 0);
  } finally {
    mock.timers.reset();
  }
});

test('the limiter timer is unref\'d and cleared when the server closes', async () => {
  const set = mock.method(globalThis, 'setTimeout');
  const clear = mock.method(globalThis, 'clearTimeout');
  try {
    const clock = fakeClock();
    const service = createService({ rateLimit: '1', now: clock.now });
    await limited(service);
    const calls = set.mock.calls.filter(call => call.arguments[1] === 60_000);
    assert.equal(calls.length, 1);
    const timer = /** @type {NodeJS.Timeout} */ (calls[0].result);
    assert.equal(timer.hasRef(), false);
    service.close();
    await once(service, 'close');
    assert.ok(clear.mock.calls.some(call => call.arguments[0] === timer));
  } finally {
    set.mock.restore();
    clear.mock.restore();
  }
});

test('every invalid RATE_LIMIT fails at startup', async () => {
  for (const rateLimit of ['', '0', '00', '-5', '1.5', '60/min', 'abc', ' 60', '60 ', '+5', '1e3', '0x10', '６０']) {
    assert.throws(() => createService({ rateLimit }), { name: 'TypeError', message: /RATE_LIMIT/ });
  }
  for (const rateLimit of ['1', '060', '100000']) createService({ rateLimit }).close();

  const server = fileURLToPath(new URL('../server.js', import.meta.url));
  await Promise.all(['abc', ''].map(RATE_LIMIT => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [server], { env: { RATE_LIMIT, PORT: '1' }, timeout: 4_000 }, (error, stdout, stderr) => {
      try {
        assert.ok(error);
        assert.notEqual(child.exitCode, 0);
        assert.equal(child.signalCode, null, 'the server must exit on its own');
        assert.match(stderr, /TypeError: RATE_LIMIT must be/);
        assert.equal(stdout, '');
        resolve(undefined);
      } catch (failure) {
        reject(failure);
      }
    });
  })));
});

test('without RATE_LIMIT one client is never limited', async () => {
  const clock = fakeClock();
  const service = createService({ now: clock.now });
  for (let i = 0; i < 200; i++) {
    const res = await limited(service, { path: i % 2 ? '/ip' : '/json', method: i % 3 ? 'GET' : 'HEAD' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-expose-headers'], undefined);
  }
  clock.time += 60_000 * 1000;
  assert.equal((await limited(service)).status, 200);
});
