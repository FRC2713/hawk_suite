# hawk_suite — Plan

hawk_suite packages [hawk-shop](https://github.com/FRC2713/hawk-shop),
[hawk-mod](https://github.com/FRC2713/hawk-mod),
[hawk-bot](https://github.com/FRC2713/hawk-bot), and
[hawk-eye](https://github.com/FRC2713/hawk-eye) into one Docker Compose stack,
deploys it to a single Linode, and puts every app behind real HTTPS on
subdomains of one domain.

That is the whole scope. This repo contains no app code — it is the thin
orchestration layer: a compose file, a Caddy config, environment templates, and
setup tooling. Each app lives in its own repo and publishes its own container
image; hawk_suite composes them.

## Goals

- One command on a fresh Linode gets every app running with automatic HTTPS.
- Every team-specific value (domain, API keys, secrets) is injected via `.env`,
  never baked into an image.
- Upgrades are `./update.sh` — pull, restart, done, with migrations applied by
  the apps themselves on boot — or a reviewed GitHub Actions run that does the
  same thing, so shipping does not require SSH access.
- Students and mentors can develop the apps without being handed the server.
  Contribution happens in the app repos, where merging produces an image;
  merge rights on this repo, which is effectively root on the host, stay narrow.
- Both apps' state lives in named volumes with a documented backup procedure.
  hawk-mod's volume holds minors' data, so this is not a nice-to-have.

## Non-goals

- **Other apps.** Hawk Eye is explicitly included,
  with deployment gates described in [docs/hawk-eye.md](docs/hawk-eye.md). QRScout and rhr-mfg were in an earlier version of this repo
  and were removed. QRScout is a static site with no server-side state and no
  reason to live in this stack; rhr-mfg was superseded by hawk-shop. hawk-bot
  was added deliberately, and it earns the slot the same way the others do: a
  server-side app with state, an inbound webhook that needs a public HTTPS
  hostname, and no home other than this host. Hawk Log Server is the exception that
  proves the rule: it needs the gateway's sign-in and public HTTPS, but its
  queries need more memory than this host has, so it runs at home, installs its
  own releases, and the suite only routes to it ([docs/hawk-log-server.md](docs/hawk-log-server.md)).
- **Offline / pit mode.** It was a goal when QRScout was in scope. hawk-mod
  requires public HTTPS reachability by construction, so the suite is now a
  public-internet deployment. `DOMAIN=localhost` still brings the stack up;
  it is not a supported operating mode.
- **Kubernetes.** Two containers on one host. If the suite ever gets a hosted
  multi-tenant story, the compose stack is the thing to port — but nothing here
  should be shaped by that possibility today.
- **A shared database.** Both apps use embedded SQLite in their own volume. A
  Postgres container would be a service to run, back up, and upgrade, in
  exchange for nothing either app asked for.

## The apps

| App | Image | Port | State | External dependency |
| --- | --- | --- | --- | --- |
| [hawk-shop](https://github.com/FRC2713/hawk-shop) | `ghcr.io/frc2713/hawk-shop` | 3000 | SQLite + uploaded images in `/data` | Hawk Suite sign-in; optional Onshape API key |
| [hawk-mod](https://github.com/FRC2713/hawk-mod) | `ghcr.io/frc2713/hawk-mod` | 3000 | SQLite in `/data` | Slack (events, OAuth) |
| [hawk-bot](https://github.com/FRC2713/hawk-bot) | `ghcr.io/frc2713/hawk-bot` | 3000 | SQLite in `/data` | Slack (commands, events, OAuth) |
| [hawk-eye](https://github.com/FRC2713/hawk-eye) | `ghcr.io/frc2713/hawk-eye` | 3000 | SQLite in `/data` | Reviewed release; event/team views and docs require Slack sign-in |

All four apps publish `linux/amd64` images on every push to `main` through the
shared `.github/workflows/publish-app.yml` (called from each app's `docker.yml`,
or `image.yml` for Hawk Eye), carry their own `HEALTHCHECK`, run as a non-root
user, and apply migrations on boot.

hawk-mod and hawk-bot are separate Slack apps sharing one workspace. hawk-bot
requests no user scopes and holds no per-person tokens: everything it does, it
does as itself, in public. Keeping that line is what lets a bot with real
capabilities live next to a youth-protection tool without inheriting its
review burden.

## Architecture

One Linode, one compose stack:

- **Caddy** is the only container binding host ports (80/443). It serves the
  static portal at `apps.` and reverse-proxies `shop.`, `mod.`, and
  `bot.`, and `scout.` to the app containers by service name. Let's Encrypt certificates are
  automatic.
- **The apps** publish no ports and are reachable only through Caddy.
- **State** is four named app Docker volumes including Hawk Eye. Containers are disposable; the
  volumes are not.
- **Deployment** is a GitHub Actions job that SSHes in as a restricted `deploy`
  user whose key can only run `/usr/local/bin/hawk-deploy`, started by hand
  from main. See `docs/continuous-deployment.md` — in
  particular its trust model, which is the thing to read before granting anyone
  merge rights here.
- **Authentication gateway.** A Caddy/caddy-security layer gates Shop, Mod, Bot,
  and Eye's event/team views and docs behind a shared Slack sign-in. Shop reads
  the gateway's identity headers and reaches Onshape with a server API key; its
  Onshape iframe gets only a top-level sign-in continuation. See `docs/continuous-deployment.md#authentication-gateway-releases`
  for the release/recovery contract.

`DOMAIN` is the single switch: every URL any app needs is derived from it
(`https://shop.$DOMAIN`, `https://mod.$DOMAIN`, `https://bot.$DOMAIN`, `https://scout.$DOMAIN`), with
per-variable overrides in `.env` for the cases where a registered OAuth URL
disagrees.

## Constraints worth keeping

1. Config comes from environment variables and mounted files only — nothing
   team-specific inside an image.
2. Containers are stateless; everything durable is in a volume.
3. Every app exposes a health endpoint and the image declares a `HEALTHCHECK`.
4. Each app owns its own migrations and applies them on boot, so an upgrade is
   never a two-step procedure for the operator.

## Status

The suite composes four apps. Hawk Eye exposes event/team views and docs, and
on authenticated releases an MCP endpoint that members connect through OAuth
to read and add reports; tablet ingestion remains unimplemented. Authenticated releases require Slack sign-in
for Shop, Mod, Bot, and Eye. See
[docs/hawk-eye.md](docs/hawk-eye.md) and
[docs/continuous-deployment.md](docs/continuous-deployment.md#authentication-gateway-releases).
Remaining work:

- [ ] Run the whole thing on a real Linode with real DNS and confirm every
      app's OAuth round trip completes (the redirect URIs are the likely
      failure).
- [ ] Create hawk-bot's Slack app from its manifest and set the five
      `HAWK_BOT_*` GitHub secrets **before the next deploy**. Like hawk-mod,
      the container refuses to start on a blank credential, and the deploy
      workflow fails the run when a service does not go healthy. Then an admin
      installs it once from `https://bot.<domain>/slack/install`.
- [ ] Confirm GHCR package visibility — the packages currently reject
      anonymous pulls, so either make them public or the host needs a
      `read:packages` token at `docker login` time.
- [ ] Wire up the deploy workflow's host side (deploy user, forced-command key,
      GitHub secrets, `production` environment) — `docs/continuous-deployment.md`
      is the checklist. Nothing works until the Linode exists.
- [ ] Turn on branch protection here and on both app repos before opening
      contribution up. The workflow's safety rests on it.
- [ ] Automate the hawk-mod backup rather than leaving it a documented manual
      command. A nightly `docker compose exec` from cron on the host is
      probably enough; a sidecar is probably too much.
- [ ] Decide whether to pin image tags for competition season, and write down
      the version-bump procedure if so.

## Open decisions

1. **Off-site backups.** The volumes live on the Linode. hawk-mod's data
   should not only exist there. Linode Object Storage with a rotation policy is
   the obvious answer; it needs encryption at rest, given the contents.
2. **Alerting.** Nothing currently notices if a container is unhealthy or the
   host is down. Uptime Kuma on the same host would be self-defeating; an
   external ping service is the honest option.
3. **Tag policy.** `latest` tracks each app's `main` — fine off-season,
   probably wrong during competition.

## Reviewed release implementation

The release pipeline is implemented in `scripts/promote.py`,
`.github/workflows/deploy.yml`, `scripts/hawk-deploy` and `scripts/deploy.py`.
Production uses digest entries in `releases/production.json`. The initial
contract-0 entries are a historical baseline; promote all four contract-v1
images and complete the migration in `docs/continuous-deployment.md` before
running the new workflow. Database recovery remains an explicit maintenance
operation. Host-local encrypted backups are automated; off-site copying,
retention and external uptime monitoring remain operational work.
