# Self-hosting

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | HTTP listen address. Use `::` for dual-stack sockets on systems with IPv4-mapped IPv6 enabled. |
| `PORT` | `8080` | HTTP listen port, from 1 to 65535. |
| `IP_DOMAIN` | `ip.kldzj.dev` | Public hostname without a scheme, port, or path. Used for browser links, commands, and allowed origins. |
| `PROXY_FROM` | Unset | Comma-separated IP addresses or CIDRs of trusted TCP proxies. Enables strict PROXY v1/v2. |
| `RATE_LIMIT` | Unset | Requests per client per minute, as a whole number from 1 up. Unset means no limit. Any other value, empty included, stops startup. |

### Rate limiting

Counts are kept per process, so each instance (each Fly Machine, for example) counts on its own, and a restart resets them. The service counts requests to `/`, `/ip`, `/json`, `/port`, `/headers` and `/ua` by client address, with IPv6 counted per /64, in fixed 60-second windows. `/healthz` and the page's own files are not counted. Behind a reverse proxy that doesn't send PROXY protocol, every visitor shares the proxy's single counter, because the service never reads `X-Forwarded-For`. The limiter writes no logs and keeps an address only until its window ends.

### Node.js

Use Node.js 24 LTS. Replace `ip.example.org` with the public hostname.

```sh
npm ci --omit=dev
IP_DOMAIN=ip.example.org npm start
```

### Docker

The [Dockerfile](../Dockerfile) runs as the unprivileged `node` user and listens on `0.0.0.0:8080` inside the container. This example publishes the port on host loopback only.

```sh
docker build -t gimmemyip .
docker run --rm -p 127.0.0.1:8080:8080 -e IP_DOMAIN=ip.example.org gimmemyip
```

For Fly.io, see the [deployment guide](fly.md).

## DNS and TLS

The browser’s IP version selector uses three HTTPS origins. Each hostname serves the [same endpoints](../README.md#http-api).

| Hostname | A | AAAA |
| --- | --- | --- |
| `ip.example.org` | Public IPv4 | Public IPv6 |
| `v4.ip.example.org` | Public IPv4 | — |
| `v6.ip.example.org` | — | Public IPv6 |

- Use DNS-only records. Check that CNAME targets, CDN settings, and HTTPS/SVCB records preserve the address families in the table.
- Terminate TLS for all three names. A certificate for `*.example.org` covers only the first name.
- Preserve the HTTP `Host` header. The IP and diagnostic endpoints return HTTP 421 if the connection uses the wrong family for the hostname.
- Honor `Cache-Control: no-store` on the page and diagnostic endpoints. Only `/ip` allows cross-origin reads from the three configured HTTPS origins.

## Client addresses

**Direct connections** use the TCP peer address and port. Leave `PROXY_FROM` unset. A reverse proxy that supplies only `Forwarded` or `X-Forwarded-For` will appear as the client.

**Proxied connections** require [PROXY protocol v1 or v2](https://proxy-protocol.kldzj.dev/) from a trusted peer. The public listener must see the original client address and send a PROXY header to the backend. The backend connection can use either IP version.

- Restrict backend access to the proxy. Anyone who can connect from a trusted address can supply an arbitrary client IP. Use the narrowest possible `PROXY_FROM` list.
- Reject client-supplied PROXY headers at the public listener. On a TLS-terminating TCP route, advertise only HTTP/1.1.
- Use [one PROXY header per TCP connection](https://github.com/kldzj/proxy-protocol/blob/v2.0.0-rc.2/README.md#one-header-per-connection). Never pool upstream connections across visitors. The app closes each proxied connection after one response. Direct connections support keep-alive.
- Check the proxy’s logging policy separately. The app writes no request logs.

| Condition | Behavior |
| --- | --- |
| Empty or invalid `PROXY_FROM` | Startup fails |
| Untrusted peer, missing header, or malformed header | Connection closes before HTTP |
| Valid header without a usable TCP client, such as `LOCAL` or `UNKNOWN` | IP and diagnostic endpoints return HTTP 503 |
| Client over `RATE_LIMIT` | HTTP 429 with `Retry-After` |
| Health check in PROXY mode | Use a TCP connect probe or send a PROXY header before `GET /healthz` |

### HAProxy

This example uses a dedicated HTTPS listener and a certificate bundle for the three names. HAProxy connects to Node over loopback and sends PROXY v2.

```sh
IP_DOMAIN=ip.example.org PROXY_FROM=127.0.0.1 npm start
```

```haproxy
frontend ip_https
    mode tcp
    bind 0.0.0.0:443 ssl crt /etc/haproxy/ip.pem alpn http/1.1
    bind [::]:443 v6only ssl crt /etc/haproxy/ip.pem alpn http/1.1
    timeout client 30s
    default_backend ip_echo

backend ip_echo
    mode tcp
    timeout connect 5s
    timeout server 30s
    server echo 127.0.0.1:8080 send-proxy-v2
```

## Verification

### Local proxy

With `PROXY_FROM=127.0.0.1`, curl 8.2 or newer can send PROXY v1 directly to the app. Each command should print the address supplied to `--haproxy-clientip`.

```sh
curl --haproxy-clientip 203.0.113.42 http://127.0.0.1:8080/
curl --haproxy-clientip 2001:db8::42 http://127.0.0.1:8080/
```

### Public endpoints

From a dual-stack network, compare the DNS answers with the [DNS table](#dns-and-tls). The two IPv4 requests should report the same address, as should the two IPv6 requests, assuming the same network path.

```sh
domain=ip.example.org
for name in "$domain" "v4.$domain" "v6.$domain"; do
  dig +noall +answer "$name" A
  dig +noall +answer "$name" AAAA
done
curl -4fsS --noproxy '*' "https://$domain/ip"
curl -fsS --noproxy '*' "https://v4.$domain/ip"
curl -6fsS --noproxy '*' "https://$domain/ip"
curl -fsS --noproxy '*' "https://v6.$domain/ip"
```

On DNS64/NAT64 networks, the IPv4-only endpoint may report the translator’s IPv4 address. If a new record is missing, compare the local resolver’s answer with the authoritative nameserver’s. A cached negative answer can outlive the new record’s TTL.
