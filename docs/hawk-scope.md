# Hawk Scope

Hawk Scope is the team's robot-log library and query server
(`FRC2713/hawk-scope`). Unlike the other apps it doesn't run on the Linode: its
queries need several gigabytes of memory, so it runs in a Proxmox container at
home. Caddy serves it at `https://scope.<domain>` and reaches the container over a
WireGuard link, `10.88.0.1` (Linode host) to `10.88.0.2` (container). Hawk
Scope's `deploy/README.md` covers the container, the link, backups and settings.

## Routing

| Paths | Access |
| --- | --- |
| `/tokens`, `/oauth/authorize` | Suite membership required; the browser's signed `AUTHP_ACCESS_TOKEN` cookie passes through, and Hawk Scope verifies it itself. `Authorization` is stripped. |
| `/health`, `/v1/*`, `/mcp`, `/oauth/token`, `/oauth/register`, OAuth metadata under `/.well-known/` | No suite session; Hawk Scope checks bearer tokens. `Cookie` is stripped, so a browser session can't authorize them. |
| Everything else | 404 |

When the container can't be reached, the site answers 503. The block is rendered
only while the Actions variable `HAWK_SCOPE_ADDRESS` is set (the container's
WireGuard address, `10.88.0.2`), so a domain without it asks for no certificate.
With it set, Deploy also runs `verify-authentication.py --scope`, which checks that
anonymous and forged requests to `/tokens` are denied.

## Releases

The suite doesn't install Hawk Scope. Each push to Hawk Scope's main publishes a
tested GitHub release, and the container installs it with
`sudo hawk-scope-update`; see Hawk Scope's `deploy/README.md`. Nothing on the
Linode connects to the container except Caddy.

## One-time setup

1. Set up the WireGuard link as Hawk Scope's `deploy/README.md` describes.
2. Point a `scope` DNS record at the Linode.
3. Set the Actions variable `HAWK_SCOPE_ADDRESS` to `10.88.0.2` and run Deploy.

## Trust

The container's WireGuard firewall accepts only port 8750 from the Linode. Hawk
Scope checks the suite's signed session cookie and its own bearer tokens itself,
so Caddy's routing decides what's reachable, not who is allowed.
