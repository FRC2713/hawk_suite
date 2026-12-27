# Hawk Log Server

Hawk Log Server is the team's robot-log library and query server
(`FRC2713/hawk-log-server`). Unlike the other apps it doesn't run on the Linode: its
queries need several gigabytes of memory, so it runs in a Proxmox container at
home. Caddy serves it at `https://logs.<domain>` through the `hawk-log-server-link`
container, which initiates a WireGuard tunnel from the Linode to the home server.
Hawk Log Server's `deploy/README.md` covers the container, backups and settings.

```
Caddy -> hawk-log-server-link -> WireGuard -> 10.88.0.2:8750 (HTTP and MCP)
                                           -> 10.88.0.2:9494 (Quack)
```

## Routing

| Paths | Access |
| --- | --- |
| `/`, `/console.css`, `/console.js`, `/logs.js`, `/preview.mjs`, `/tokens`, `/oauth/authorize` | Suite membership required. The log server receives the signed session cookie. |
| `/logs`, `/catalog`, `/metadata`, `/reprocess`, `/query`, `/build-query`, `/push` | Browser POSTs with a cookie and no Authorization header require Suite membership. The log server checks the signed session and Origin. Explicit Authorization always takes the token path and strips cookies. |
| `/manifest`, `/receive`, `/align`, `/mcp` | The log server checks bearer credentials. Caddy removes cookies. |
| `/health`, `/oauth/token`, `/oauth/register`, `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` | No Suite session. Caddy removes cookies. |
| POST /quack | Caddy removes cookies and identity headers. Quack checks the personal token supplied by DuckDB. |
| Everything else, including `/v1/*` | 404 |

Caddy matches the original request URI and routes only `POST /quack` to TCP 9494.
The other allowed routes use TCP 8750. Both ports are private to the link.
DuckDB clients connect to `quack:logs.<domain>:443` over TLS.
A laptop sends logs to the HTTPS origin with a personal token through the
manifest and receive endpoints.

When the server can't be reached, the site answers 503. The link and the
`logs.` site are deployed only while the Actions variable `HAWK_LOG_WG_PEER`
is set, so a domain without it asks for no certificate. With it set, Deploy
also runs `verify-authentication.py --logs`, which checks that anonymous and
forged requests to `/` and `/tokens` are denied. That check goes no further than Caddy,
so a server that's down at home doesn't fail a deploy.

## The link

`hawk-log-server-link` runs `procustodibus/wireguard`, a small Alpine image that
brings up WireGuard with `wg-quick`, pinned by digest in `scripts/release.py`.
Deploy writes its `wg0.conf` next to the gateway's config, and only this
container mounts it. The link publishes no ports. It
forwards TCP 8750 and 9494 from the `logs` network, which only Caddy shares, to
the same ports on `10.88.0.2`. Nothing arriving over the tunnel is forwarded or accepted, so
the server at home can't reach the suite. It runs read-only with only
`NET_ADMIN`. Health checks require a configured local peer. At startup and
whenever the last handshake is over three minutes old, the check resolves
the home address and starts a 25-second keepalive. If DNS fails it retries
on the next check. Check the handshake separately for remote reachability.

Set these Actions values. The log server prints the two keys when you run
`sudo hawk-log-server-link` for the first time.

| Name | Kind | Value |
| --- | --- | --- |
| `HAWK_LOG_WG_ENDPOINT` | Variable | Home dynamic DNS name and port, e.g. `home.example.org:51820` |
| `HAWK_LOG_WG_PEER` | Variable | The server's public key |
| `HAWK_LOG_WG_PRIVATE_KEY` | Secret | The Linode end's private key, printed once |

To change keys, run `sudo hawk-log-server-link --new-keys` there, update both, and
run Deploy.

## Releases

The suite doesn't install Hawk Log Server. Each push to Hawk Log Server's main publishes a
tested GitHub release, and the server installs it with `sudo hawk-log-server-update`;
see Hawk Log Server's `deploy/README.md`.

The link's image is a third party's. Before moving its pin, read what the new
version changes and runs; CI tests the pinned image against a stand-in server
over a real tunnel on every change.

## One-time setup

1. On the log server, set `HAWK_LOG_PUBLIC_URL` to
   `https://logs.<domain>` and point a `logs` DNS record at the Linode, not
   through a proxy.
2. Run `sudo hawk-log-server-link` there and add the two values it prints.
3. On the home router forward UDP 51820 on the selected WAN to the server's
   UDP 51820, restricted to the Linode's public IPv4 address. Set
   `HAWK_LOG_WG_ENDPOINT` to the DNS name for that WAN with `:51820`.
   The Linode only needs outbound UDP. Keep the public logs record on the Linode.
4. Run Deploy from main. In the successful run's summary, find
   `hawk_log_server.suite_public_key_base64`. Decode it with `base64 -d` into
   `/etc/hawk-log-server/suite-public-key.pem` on the home server. Refresh this
   file if Suite rotates its signing key.
5. Check `hawk_log_server.last_handshake` in the same receipt. It gives the UTC
   time of the last handshake. `never` means no handshake since the link started
   by the time Deploy checked, allowing 30 seconds for a new connection.
   `unavailable` means the check failed. Neither blocks Suite deployments.
   Run `sudo hawk-log-server-link` at home for a fresh reading.
6. Follow the server deployment guide to enable the direct WireGuard listeners
   and verify both firewall rules. Log in at the public hostname and test a
   DuckDB connection with a personal token.

## Trust

The home server accepts only TCP 8750 and 9494 from the gateway.
Hawk Log Server checks the suite's signed session
cookie and its own bearer tokens itself, so Caddy's routing decides what's
reachable, not who is allowed.
