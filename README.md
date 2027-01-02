# hawk_suite

Four Red Hawk Robotics apps — [hawk-shop](https://github.com/FRC2713/hawk-shop),
[hawk-mod](https://github.com/FRC2713/hawk-mod),
[hawk-bot](https://github.com/FRC2713/hawk-bot), and
[hawk-eye](https://github.com/FRC2713/hawk-eye) — packaged as one Docker
Compose stack behind automatic HTTPS, so a team can run them on a single cheap
VPS.

Apart from [`packages/hawk-kit`](packages/hawk-kit/README.md), server code the
apps share, this repo contains no application code. It is the orchestration layer: a
compose file that pulls each app's published container image, a Caddy config
that routes a subdomain to each, environment templates, and setup tooling.

| URL | App |
| --- | --- |
| `https://apps.<domain>` | Portal — links to every app |
| `https://shop.<domain>` | **hawk-shop** — manufacturing kanban driven by Onshape |
| `https://mod.<domain>` | **hawk-mod** — youth-protection DM monitoring for Slack |
| `https://bot.<domain>` | **hawk-bot** — team assistant for Slack, `/hawkbot` |
| `https://scout.<domain>` | **hawk-eye** events, provider match data, and design docs |
| `https://learn.<domain>` | **hawk-learn** — interactive Java software training curriculum |
| `https://cad.<domain>` | **hawk-cad** — off-the-shelf parts and their CAD files, for people and agents |
| `https://logs.<domain>` | **hawk-log-server** — robot-log library and queries, hosted at home ([docs/hawk-log-server.md](docs/hawk-log-server.md)) |

Hawk Eye serves read-only events, team provider views, and docs at `scout.<domain>`.
See [its deployment notes](docs/hawk-eye.md).

Hawk CAD keeps its files in Google Drive and opens only behind the gateway.
See [its deployment notes](docs/hawk-cad.md).

Mod, Bot, and Eye's event/team views and docs sit behind a shared Caddy/Slack
authentication gateway; see
[the authentication gateway section](docs/continuous-deployment.md#authentication-gateway-releases).
Eye's partner pick list links bypass Slack sign-in and use a revocable share
code instead. Partners see only the shared board and chat.

## Deploying

Deploys run from GitHub Actions; nobody SSHes into the server to ship. The
host needs one bootstrap, run once by whoever owns it:

```sh
curl -fsSL https://raw.githubusercontent.com/FRC2713/hawk_suite/main/scripts/provision-host.sh | sudo bash
```

That installs Docker, a restricted `deploy` user, and a key that can only
trigger a deploy — then prints the two values to paste into GitHub Secrets.
Everything after it is Actions → **Deploy**, run by hand from main.
[**docs/continuous-deployment.md**](docs/continuous-deployment.md) has the full
list of secrets and variables, and the trust model behind that gate.

[**docs/deploy-linode.md**](docs/deploy-linode.md) covers the rest: Linode
sizing, DNS, temporary domains, the credentials to collect first, and the
post-install steps in each app.

For a one-off or offline install with no GitHub involved, `./setup.sh` still
does the interactive version — it asks for the domain and each app's
credentials, generates both Slack apps' secrets, writes `.env`, and starts the
stack.

DNS: point A records for `apps.<domain>`, `shop.<domain>`, `mod.<domain>`, and
`bot.<domain>`, `scout.<domain>`, `learn.<domain>`, and `cad.<domain>` at the host (or a wildcard `*.<domain>`). The bare domain is
never served, so it can keep pointing at the team website.

[`cloud-init.yaml`](cloud-init.yaml) gets a fresh Linode to the point of that
`./setup.sh` — paste it into the User Data field when creating the instance.

### The domain is not optional

hawk-mod and hawk-bot receive Slack events, slash commands, and OAuth redirects
from Slack's own servers, so `mod.<domain>` and `bot.<domain>` must be publicly
resolvable and serve real HTTPS. `DOMAIN=localhost` still brings the stack up
with Caddy's local certificates, but neither Slack app can function that way,
and hawk-shop signs people in only through the authentication gateway.

## Updating

On the host:

```sh
./update.sh
```

Pulls current images, restarts what changed, prunes old layers. Every app
applies its migrations on boot, so that is the whole procedure. Pin
`HAWK_SHOP_TAG`, `HAWK_MOD_TAG`, and `HAWK_BOT_TAG` in `.env` to released
versions before competition season if you would rather not track each repo's
`main`.

Or from GitHub: Actions → **Deploy**, which does the same thing over SSH.
[docs/continuous-deployment.md](docs/continuous-deployment.md) sets that up.

## Contributing

Most work belongs in the app repos — [hawk-shop](https://github.com/FRC2713/hawk-shop),
[hawk-mod](https://github.com/FRC2713/hawk-mod),
[hawk-bot](https://github.com/FRC2713/hawk-bot), and
[hawk-eye](https://github.com/FRC2713/hawk-eye) — where each has its own
compose file for running that app on a laptop. You do not need access to the
server to write code, and merging there produces a container image rather than
touching the host.

hawk-bot is the friendliest place to start: adding a `/hawkbot` subcommand is one
file and one line in its registry, and nothing it can do touches anyone's
private messages.

This repo is different: merging here means the server runs it. Merge rights
are narrow on purpose. See the trust model in
[docs/continuous-deployment.md](docs/continuous-deployment.md).

## What's where

```
docker-compose.yml     caddy + hawk-shop + hawk-mod + hawk-bot + hawk-eye, from ghcr.io/frc2713/*
Caddyfile              subdomain routing + automatic HTTPS
.env.example           every knob, documented
setup.sh               interactive first run → .env → docker compose up
update.sh              pull, restart, prune
cloud-init.yaml        Linode user-data: Docker, a `hawk` user, this repo
portal/                static landing page served at apps.<domain>
scripts/provision-host.sh  one-time host bootstrap, run by the server's owner
scripts/hawk-deploy    host-side deploy, run by the Deploy workflow over SSH
docs/                  deploy-linode.md, continuous-deployment.md
.github/workflows/     ci.yml validates PRs; deploy.yml ships main
```

All four apps publish `ghcr.io/frc2713/<app>` on pushes to `main` (Hawk Eye's
`image.yml`, the others' `docker.yml`). Each is a thin caller of this repo's
`.github/workflows/publish-app.yml`, which builds and smoke tests the image
while the app's CI runs, then pushes `sha-<commit>` once CI passes. If those packages are private,
`setup.sh` will offer to `docker login ghcr.io` with a `read:packages` token.

## Data

Four named app volumes hold all state; the containers are disposable.
`hawk_mod_data` holds parental-consent records and, at `LOG_MODE=full`,
students' DM text. Read the backup and data-handling sections of
[docs/deploy-linode.md](docs/deploy-linode.md) before running it on a rented
machine. `hawk_bot_data` holds a workspace install token and a few settings —
recreatable by reinstalling, and not sensitive in the same way.

## Pinned production releases

The reviewed deployment path now uses `releases/production.json`, immutable image digests and an exact suite revision. Ship an app with `scripts/promote.py <app>` and a release PR (or `/ship <app>` in Claude Code). Then run the Deploy workflow; merging alone deploys nothing. See [the migration and recovery guide](docs/continuous-deployment.md) before the first rollout: existing images must be replaced by contract-v1 candidates, the host launcher must be upgraded once, and the backup key must be configured.

`python3 scripts/doctor.py --domain <domain>` checks routing and deployed revisions. The interactive `setup.sh` path is still available for installations without Actions; `update.sh` refuses to bypass a host already managed by reviewed releases.

Hawk Eye uses `ghcr.io/frc2713/hawk-eye`, internal port 3000, and the
`hawk_eye_data` volume. Route `scout.<domain>` to the suite host. Production
pins its digest in `releases/production.json` alongside the other apps.
