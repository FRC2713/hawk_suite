# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repo is

hawk_suite is the **orchestration layer** that packages four FRC 2713 (Red Hawk
Robotics) apps for self-hosting on a single Linode. Apart from one small shared
package, it contains **no application code** — only a Docker Compose stack,
reverse-proxy config, env templates, cloud-init user-data, and shell tooling.

The apps live in their own repos and publish container images to GHCR:

| App | Repo | Image | Purpose |
| --- | --- | --- | --- |
| hawk-shop | `FRC2713/hawk-shop` | `ghcr.io/frc2713/hawk-shop` | Onshape-driven manufacturing kanban |
| hawk-mod | `FRC2713/hawk-mod` | `ghcr.io/frc2713/hawk-mod` | Youth-protection DM monitoring for Slack |
| hawk-bot | `FRC2713/hawk-bot` | `ghcr.io/frc2713/hawk-bot` | Team assistant for Slack (`/hawkbot`) |
| hawk-eye | `FRC2713/hawk-eye` | `ghcr.io/frc2713/hawk-eye` | Scouting construction page and design docs |
| hawk-learn | `FRC2713/software_training` | `ghcr.io/frc2713/hawk-learn` | Interactive Java software training curriculum |
| hawk-cad | `FRC2713/hawk-cad` | `ghcr.io/frc2713/hawk-cad` | Library of off-the-shelf parts and their CAD files, for people and agents |

Hawk Log Server (`FRC2713/hawk-log-server`, robot-log library and queries) is the one
exception to "single Linode": it runs in a container at home and installs its
own releases there. The suite runs the Linode's end of the WireGuard link to it
(the `hawk-log-server-link` service, a pinned WireGuard image) and routes `logs.<domain>`
through that. Read `docs/hawk-log-server.md` before changing either.

The one piece of app code here is `packages/hawk-kit`: the MCP OAuth server,
gateway identity check and migration runner that the apps share. Apps pin it by
commit, so merging a change to it changes no app until that app's own pull
request moves the pin. Read its `README.md` before changing it, and commit its
rebuilt `dist/`.

Otherwise, bugs in an app's *behavior* belong in that app's repo, not here.
This repo owns routing, wiring, env plumbing, and the deploy/update experience.

Scope is deliberately these apps. Read `docs/hawk-cad.md` before changing
Hawk CAD releases or routes. Read `docs/hawk-eye.md` before changing
Hawk Eye releases or public routes. Its construction page and docs are public;
Slack-signed-in members can view scouting and edit the pick list, and on authenticated releases can connect MCP clients to `/mcp` through OAuth to read and add reports (`docs/hawk-eye-mcp-oauth.md`); REST stays blocked. QRScout and rhr-mfg were removed — see
PLAN.md's non-goals before adding anything back.

hawk-mod and hawk-bot are **two separate Slack apps** in one workspace, with
separate credentials, separate installs, and separate volumes. hawk-bot's
variables carry a `HAWK_BOT_` prefix in `.env` and arrive unprefixed inside its
container, because both apps read the same names. Crossing them is the
subtlest failure this stack has: hawk-bot would answer as hawk-mod's app and
Slack would appear to be ignoring it. CI asserts they stay distinct.

## Verification

Run `python3 -m unittest discover -s test -v`, shellcheck on the shell scripts,
and the fixture Compose assertions in `.github/workflows/ci.yml`. Run
`python3 test/backup-integration.py` when changing backups or recovery; it uses
only disposable volumes and a unique project label. Validate Caddy and workflow
syntax before publishing changes.

`./setup.sh` and `./update.sh` are the interactive installation path.
Production uses the reviewed Deploy workflow.

To ship an app change, use the `/ship <app>` skill. By hand, the steps are:
wait for the app's publish run, then `python3 scripts/promote.py <app>[@sha]`
on a branch, then PR and merge, then run the Deploy workflow
(`gh workflow run deploy.yml --ref main`). `python3 scripts/doctor.py
--domain <domain>` performs read-only routing, registry and version checks.

## Architecture

One Docker host runs everything (`docker-compose.yml`):

- **caddy** (`caddy:2-alpine`) — the only container with published ports
  (80/443). Serves the static portal at `apps.` and reverse-proxies by
  subdomain. Automatic Let's Encrypt certificates.
- **hawk-shop** — Node/TanStack Start server on 3000. SQLite + uploaded images
  under `/data` (volume `hawk_shop_data`). Signed in through the Suite gateway's
  identity headers, like Hawk Eye; an optional Onshape API key
  (`ONSHAPE_ACCESS_KEY`/`ONSHAPE_SECRET_KEY`) enables CAD features. Health at
  `/api/health`.
- **hawk-mod** — Node server on 3000. SQLite under `/data` (volume
  `hawk_mod_data`). Slack events + OAuth **inbound from Slack's servers**.
  Health at `/health`.
- **hawk-bot** — Node server on 3000. SQLite under `/data` (volume
  `hawk_bot_data`). Slash commands + events + OAuth **inbound from Slack's
  servers**. Health at `/health`. Holds a workspace bot token and no user
  tokens at all, which is what keeps it uncontroversial next to hawk-mod.

Routing lives in `Caddyfile`: `apps.` → portal, `shop.` → hawk-shop:3000, `mod.` →
hawk-mod:3000, `bot.` → hawk-bot:3000, `scout.` → hawk-eye:3000, `learn.` → hawk-learn:3000, `cad.` → hawk-cad:3000 (health only without the gateway). `$DOMAIN` is interpolated at container
start. Editing the Caddyfile also means bumping `CADDY_CONFIG_REV` in
`docker-compose.yml` — the comment there says why.

No app has a separate database server. All four apply their own migrations on
boot, which is why `update.sh` is a single step.

### DOMAIN is the single switch

Every URL the apps need is derived from `DOMAIN` via nested compose
interpolation (`${APP_URL:-https://shop.${DOMAIN}}`), with per-variable
overrides in `.env` for when a registered OAuth URL disagrees. `setup.sh` also
writes the derived values explicitly so an operator can see and edit them.

**Both Slack apps require a real public domain.** Slack delivers events, slash
commands, and OAuth redirects from its own servers over HTTPS, so
`mod.<domain>` and `bot.<domain>` must be publicly resolvable with real
certificates. `DOMAIN=localhost` still brings the stack up under Caddy's local
certificates, but neither Slack app can work that way, and hawk-shop needs the
authentication gateway for sign-in.
Don't reintroduce offline/pit mode as a supported path.

Hawk Eye stores SQLite at `/data/app.db` in `hawk_eye_data`, listens on 3000,
and exposes `/health`. Its release contract is `.hawk/app.json` in its app repo.

## Invariants

1. All config via environment variables or mounted files — **never bake
   team-specific config into images**.
2. Containers are stateless; state lives in a named volume.
3. Every app exposes a health endpoint and its image declares a `HEALTHCHECK`.
4. `depends_on` stays start-order only, never `condition: service_healthy` —
   one app missing a credential must not keep Caddy and the other app down.

## Deployment and the trust boundary

Read `docs/continuous-deployment.md` before changing release promotion, the SSH
protocol, bootstrap or recovery. It owns the migration sequence and permission
requirements. The initial contract-0 release is a baseline; production requires
all four contract-v1 images before approval.

The root-owned `scripts/hawk-deploy` launcher is installed outside the checkout.
It accepts a bounded JSON request, locks the host, fetches main and authorizes
an exact current revision. Runtime deployment logic executes from that revision's
clean worktree. Launcher updates require one host-owner provisioning run.

`scripts/deploy.py` validates staged configuration and image contracts before
apply. It refuses a change to hawk-mod's existing `TOKEN_ENCRYPTION_KEY`.
hawk-bot's key and Google credential remain rotatable. Preserve those distinct
policies and their tests. Secret files stay mode 600 outside source worktrees.

A post-apply failure may have run migrations. Retain the failure record,
previous images and authenticated encrypted backup. Database restore is an
explicit maintenance operation; image rollback requires schema compatibility.

Merging never deploys. Deploy runs only when started by hand from main, and the
`production` environment has no required reviewers, so starting it deploys. Merging suite configuration grants host
code execution through Docker; branch protection and narrow merge rights are
the control. Apps retain separate credentials and persistent data.

## Sensitive data

`hawk_mod_data` holds parental-consent records and, at `LOG_MODE=full`, the
message text of students' DMs. `TOKEN_ENCRYPTION_KEY` in `.env` encrypts adults'
Slack tokens at rest and is **not recoverable**. Treat both accordingly:
`.env` is mode 600, backups use SQLite's backup API (not `cp` — WAL), and the
data-handling section of `docs/deploy-linode.md` is not boilerplate.

## Conventions

- `.env` is gitignored and generated by `setup.sh`; `.env.example` documents
  every knob and must stay in sync with what `setup.sh` writes and
  `docker-compose.yml` reads.
- Adding an app = service in `docker-compose.yml`, subdomain block in
  `Caddyfile`, env vars in both `.env.example` and `setup.sh`, a card in
  `portal/index.html`, and a row in the tables here and in README.md.
- `PLAN.md` holds scope, non-goals, remaining work, and open decisions. Consult
  it before adding services or changing the architecture.
