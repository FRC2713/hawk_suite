# Hawk Scope

Hawk Scope is the team's robot-log library and query server
(`FRC2713/hawk-scope`). Unlike the other apps it doesn't run on the Linode: its
queries need several gigabytes of memory, so it runs in a Proxmox container at
home. Caddy serves it at `https://scope.<domain>` through the `hawk-scope-link`
container, the Linode's end of a WireGuard tunnel that the server at home dials
into. Hawk Scope's `deploy/README.md` covers the container, backups and settings.

```
Caddy â”€â–¶ hawk-scope-link:8750 â”€â–¶ WireGuard 10.88.0.1 â—€â”€ dials in â”€ 10.88.0.2 nginx :8750
```

## Routing

| Paths | Access |
| --- | --- |
| `/`, `/console.css`, `/console.js`, `/logs.js`, `/preview.mjs`, `/tokens`, `/oauth/authorize` | Suite membership required. Scope receives the signed session cookie. |
| `/logs`, `/catalog`, `/metadata`, `/reprocess`, `/query`, `/build-query`, `/push` | Browser POSTs with a cookie and no Authorization header require Suite membership. Scope checks the signed session and Origin. Explicit Authorization always takes the token path and strips cookies. |
| `/manifest`, `/receive`, `/align`, `/mcp` | Scope checks bearer credentials. Caddy removes cookies. |
| `/health`, `/oauth/token`, `/oauth/register`, `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` | No Suite session. Caddy removes cookies. |
| POST /quack | Caddy removes cookies and identity headers. Quack checks the personal token supplied by DuckDB. |
| Everything else, including `/v1/*` | 404 |

On the Scope host, nginx accepts traffic from the Suite peer at
`10.88.0.2:8750` and routes only POST `/quack` to loopback port 9494.
All other allowed paths go to the HTTP server on loopback port 8787.
DuckDB clients connect to `quack:scope.<domain>:443` over TLS.
A laptop sends logs to the HTTPS origin with a personal token through the
manifest and receive endpoints.

When the server can't be reached, the site answers 503. The link and the
`scope.` site are deployed only while the Actions variable `HAWK_SCOPE_WG_PEER`
is set, so a domain without it asks for no certificate. With it set, Deploy
also runs `verify-authentication.py --scope`, which checks that anonymous and
forged requests to `/` and `/tokens` are denied. That check goes no further than Caddy,
so a server that's down at home doesn't fail a deploy.

## The link

`hawk-scope-link` runs `procustodibus/wireguard`, a small Alpine image that
brings up WireGuard with `wg-quick`, pinned by digest in `scripts/release.py`.
Deploy writes its `wg0.conf` next to the gateway's config, and only this
container mounts it. The config listens on UDP 51820 (published on the host) and
forwards TCP 8750 from the `scope` network, which only Caddy shares, to
`10.88.0.2:8750`. Nothing arriving over the tunnel is forwarded or accepted, so
the server at home can't reach the suite. It runs read-only with only
`NET_ADMIN`, and it's healthy once the tunnel is up.

Its two values come from `sudo hawk-scope-link` on the Hawk Scope server:

| Name | Kind | Value |
| --- | --- | --- |
| `HAWK_SCOPE_WG_PEER` | Variable | The server's public key |
| `HAWK_SCOPE_WG_PRIVATE_KEY` | Secret | The Linode end's private key, printed once |

To change keys, run `sudo hawk-scope-link --new-keys` there, update both, and
run Deploy.

## Releases

The suite doesn't install Hawk Scope. Each push to Hawk Scope's main publishes a
tested GitHub release, and the server installs it with `sudo hawk-scope-update`;
see Hawk Scope's `deploy/README.md`.

The link's image is a third party's. Before moving its pin, read what the new
version changes and runs; CI tests the pinned image against a stand-in server
over a real tunnel on every change.

## One-time setup

1. On the Hawk Scope server, set `HAWK_SCOPE_PUBLIC_URL` to
   `https://scope.<domain>` and point a `scope` DNS record at the Linode, not
   through a proxy.
2. Run `sudo hawk-scope-link` there and add the two values it prints.
3. If the Linode has a Cloud Firewall, allow UDP 51820 in. Docker opens it on the
   host itself.
4. Run Deploy.

## Trust

The link forwards only port 8750 to the server, and the server's side of the
tunnel accepts only port 8750 from it. Hawk Scope checks the suite's signed session
cookie and its own bearer tokens itself, so Caddy's routing decides what's
reachable, not who is allowed.
