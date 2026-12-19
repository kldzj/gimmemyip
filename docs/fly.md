# Deploy on Fly.io

[fly.toml](../fly.toml) targets Frankfurt (`fra`). The app uses one shared-CPU Machine with 256 MB of RAM and no volumes. It can stop when idle, so the first request after a pause may take longer. HTTP redirects to HTTPS. On port 443, Fly terminates TLS with HTTP/1.1 and sends PROXY v2 to the app on port 8080.

## Choose the app and domain

Set `app` and `IP_DOMAIN` in `fly.toml` to your unique app name and dual-stack hostname. Set the same values in your shell and use your Fly organization slug. Run the examples from the project root in that shell.

```sh
app=your-unique-app-name
domain=ip.example.org
org=personal
```

Run the [development checks](../README.md#development) before deploying. For an existing app, skip to [updating the deployment](#update-an-existing-app).

## First deployment

Check your organization’s [Fly pricing](https://docs.fly.io/about/pricing) and any [legacy plan allowances](https://docs.fly.io/about/discontinued-plans) first. Machines, root filesystems, traffic and certificates can incur charges. Other apps in the organization can consume the same allowances. Auto-stop alone does not guarantee a zero bill.

```sh
flyctl auth whoami
flyctl orgs list
flyctl billing show --org "$org"
```

This block stops if the app name is already taken. Explicit address allocation and `--no-public-ips` avoid automatically allocating a paid dedicated IPv4 address.

```sh
(
  set -eu
  flyctl config validate --strict --app "$app"
  flyctl apps create "$app" --org "$org"
  flyctl ips allocate-v4 --shared --app "$app"
  flyctl ips allocate-v6 --app "$app"
  flyctl deploy --app "$app" --remote-only --depot=true --wg=false --ha=false --no-public-ips
  flyctl status --app "$app"
  flyctl ips list --app "$app"
  flyctl services list --app "$app"
)
```

## Check Fly before moving DNS

Confirm that the deployed service lists `tls` and `proxy_proto` on 443, a redirect on 80 and no public port 8080. From a dual-stack network without an HTTP proxy, test the assigned hostname first. Confirm the returned IP matches your public exit for each family, `family` is respectively 4 and 6, and the source port is present. The example forwarding headers must have no effect.

```sh
curl -4fsS --noproxy '*' --max-time 30 -H 'Fly-Client-IP: 192.0.2.10' "https://$app.fly.dev/json"
curl -6fsS --noproxy '*' --max-time 30 -H 'X-Forwarded-For: 2001:db8::10' "https://$app.fly.dev/json"
```

The config assumes Fly Proxy reaches the Machine over private IPv4 in `172.16.0.0/12`. Only use that trust range on an isolated Fly backend. Keep the listener IPv4-only and port 8080 private. A passing TCP check only confirms that the listener is open. If either request fails, check [Fly's port handlers](https://fly.io/docs/reference/configuration/), shared IPv4 support and the proxy peer range before changing DNS. Keep the existing service in place until both families work.

Request all three single-hostname certificates after checking the cost.

```sh
for name in "$domain" "v4.$domain" "v6.$domain"; do
  flyctl certs add "$name" --app "$app"
  flyctl certs setup "$name" --app "$app"
done
```

**Keep the IPv4-only name A-only.** Fly needs a separate way to verify a name without an AAAA record. Add the DNS-only CNAME from the **ACME DNS Challenge** section of `flyctl certs setup "v4.$domain" --app "$app"`. For the example domain, the CNAME belongs at `_acme-challenge.v4.ip.example.org`. Leave it in place for renewal. The generic recommendation to add both A and AAAA records would defeat the split.

To issue certificates before moving traffic, add the corresponding challenge CNAME for each of the other names as well. If the main and IPv6 names already point directly to Fly, their AAAA records can establish ownership. See [Fly custom domain validation](https://docs.fly.io/networking/custom-domain#dns-challenge).

Once the certificates are active, test the three custom hostnames on Fly before changing the address records. Curl's `--connect-to` keeps the original TLS name, certificate verification and HTTP host while directing the connection to Fly.

```sh
for name in "$domain" "v4.$domain" "v6.$domain"; do
  flyctl certs check "$name" --app "$app"
done
for family in 4 6; do
  for name in "$domain" "v$family.$domain"; do
    curl "-$family" -fsS --noproxy '*' --max-time 30 \
      --connect-to "${name}:443:${app}.fly.dev:443" "https://$name/json"
  done
done
```

Only move DNS after all three certificates are active and all four lookups succeed. Save the current DNS values for rollback. Follow the [DNS table](self-hosting.md#dns-and-tls) with the addresses from `flyctl ips list --app "$app"`, then [verify the public endpoints](self-hosting.md#public-endpoints).

## Update an existing app

Use the existing app name and domain from `fly.toml`. Deploy with the remote builder to keep the current IPs and certificates.

```sh
npm run typecheck &&
  npm test &&
  flyctl config validate --strict --app "$app" &&
  flyctl deploy --app "$app" --remote-only --depot=true --wg=false --ha=false --no-public-ips
```
