# gimmemyip

A self-hostable IP echo service that returns your public IPv4 or IPv6 address as plain text, JSON, or a web page.

[Live demo](https://ip.kldzj.dev/) · [Desktop preview](docs/desktop.png) · [Mobile preview](docs/mobile.png)

```console
$ curl https://ip.kldzj.dev
203.0.113.42

$ curl https://v4.ip.kldzj.dev/json
{"ip":"203.0.113.42","family":4,"port":50321}

$ wget -qO- https://v6.ip.kldzj.dev
2001:db8::42
```

## HTTP API

The default hostname supports both IP versions. Use `v4.` for IPv4 only or `v6.` for IPv6 only. All endpoints accept `GET` and `HEAD`.

| Path | Response |
| --- | --- |
| `/` | IP address by default, or the web UI for `Accept: text/html` unless plain text is preferred |
| `/ip` | IP address as plain text regardless of the `Accept` header |
| `/json` | IP address, IP version (`4` or `6`), and TCP source port (`null` if unavailable) |
| `/port` | TCP source port as plain text, or HTTP 503 if unavailable |
| `/ua` | `User-Agent` as plain text, or an empty line if absent |
| `/headers` | Request header names and selected values in their original order |
| `/healthz` | `ok` |

A VPN or NAT gateway can change the address and port. Use `/json` for both values from the same connection.

<details>
<summary>Privacy and header redaction</summary>

The app writes no request logs and serves all assets locally. In the browser, **Hide IP** masks the display only. **Copy IP** still copies the address.

`/headers` preserves header names, casing, and duplicates. It shows values for `Accept`, `Accept-Encoding`, `Accept-Language`, `Cache-Control`, `Connection`, `Content-Length`, `Content-Type`, `Host`, `User-Agent`, `Sec-Fetch-Dest`, `Sec-Fetch-Mode`, `Sec-Fetch-Site`, and `Sec-Fetch-User`. All other values appear as `[redacted]`.

</details>

## Quick start

Use Node.js 24 LTS and npm. No build step is required.

```sh
npm ci
npm start
```

Open [http://127.0.0.1:8080](http://127.0.0.1:8080/) or run `curl http://127.0.0.1:8080/ip`. Local requests show the loopback address. The IPv4 and IPv6 links use the configured public domain.

## Self-hosting

Set `IP_DOMAIN` to the public hostname. The service ignores HTTP forwarding headers when determining the client address.

- **Direct TCP** uses the peer address and port by default.
- **[PROXY protocol v1/v2](https://proxy-protocol.kldzj.dev/)** requires a header on every connection. Enable it by listing trusted proxy IPs or CIDRs in `PROXY_FROM`.

Self-hosters can turn on a per-client request limit with `RATE_LIMIT`; see [Configuration](docs/self-hosting.md#configuration).

[Configuration and deployment](docs/self-hosting.md) · [HAProxy example](docs/self-hosting.md#haproxy) · [Fly.io guide](docs/fly.md)

## Development

```sh
npm run typecheck
npm test
npx playwright install firefox
npm run test:browser
```

## License

[MIT](LICENSE) for the code. [IBM Plex Sans](public/ibm-plex-sans-LICENSE.txt) and [JetBrains Mono](public/jetbrains-mono-LICENSE.txt) are licensed under the SIL Open Font License 1.1.
