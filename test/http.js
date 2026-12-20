import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Duplex } from 'node:stream';

/** @import { Server } from 'node:http' */

/**
 * Pass wire bytes through the PROXY reader and Node's HTTP parser on a fresh connection.
 * @param {Server} server
 * @param {string} peer
 * @param {Buffer} bytes
 * @param {number | null} [port] The peer's port, or null if the socket does not know it.
 */
export async function exchange(server, peer, bytes, port = 54321) {
  /** @type {Buffer[]} */
  const chunks = [];
  const socket = Object.assign(new Duplex({
    read() {},
    write(chunk, encoding, done) {
      chunks.push(Buffer.from(chunk));
      done();
    },
  }), { remoteAddress: peer, remotePort: port ?? undefined });
  const closed = once(socket, 'close');
  // The final request asks for Connection: close. Let Node finish writing all
  // responses before ending the client side, including any queued by pipelining.
  socket.once('finish', () => socket.push(null));
  server.emit('connection', socket);
  socket.push(bytes);
  await closed;
  return Buffer.concat(chunks);
}

/**
 * @typedef {object} RequestOptions
 * @property {string} [peer]
 * @property {string | Buffer} [prefix] PROXY v1 line or binary v2 header.
 * @property {string} [path]
 * @property {string} [method]
 * @property {string} [host]
 * @property {Record<string, string>} [headers]
 * @property {number | null} [remotePort] Defaults to 54321; null for a socket without one.
 */

/**
 * Returns zero bytes if the proxy rejects the connection before HTTP.
 * @param {Server} server
 * @param {RequestOptions} [options]
 */
export function rawRequest(server, {
  peer = '192.0.2.10', prefix = '', path = '/', method = 'GET', host = 'ip.kldzj.dev', headers = {}, remotePort,
} = {}) {
  const head = [`${method} ${path} HTTP/1.1`, `Host: ${host}`, 'Connection: close'];
  for (const [name, value] of Object.entries(headers)) head.push(`${name}: ${value}`);
  const bytes = Buffer.concat([Buffer.from(prefix), Buffer.from(head.join('\r\n') + '\r\n\r\n')]);
  return exchange(server, peer, bytes, remotePort);
}

/**
 * @param {Server} server
 * @param {RequestOptions} [options]
 */
export async function request(server, options) {
  const response = await rawRequest(server, options);
  const split = response.indexOf('\r\n\r\n');
  assert.ok(split > 0, 'Expected an HTTP response with complete headers');
  const [statusLine, ...lines] = response.toString('latin1', 0, split).split('\r\n');
  /** @type {Record<string, string>} */
  const fields = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    fields[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { status: Number(statusLine.split(' ')[1]), headers: fields, body: response.subarray(split + 4) };
}
