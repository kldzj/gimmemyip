import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProtocolError } from '@kldzj/proxy-protocol';
import { createService } from '../server.js';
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
