# Reviewed releases

Production ships the four image digests in `releases/production.json`, together with an exact suite commit. Merging an app change publishes a tested image. Promoting it is a suite PR. Merging that PR does not deploy; running the Deploy workflow from main does. The `production` environment has no required reviewers, so starting Deploy is the decision to deploy.

```text
app main → app CI, alongside: build candidate → fresh smoke test
  → upgrade smoke test from the production digest
  → (CI and smoke tests pass) publish sha-<commit> → scripts/promote.py → release PR → review and merge
  → run Deploy on main
  → validate and pull → encrypted backup → apply → verify → receipt
```

## Promoting an image

```bash
python3 scripts/promote.py hawk-eye            # the app's current main
python3 scripts/promote.py hawk-shop@91efbfe   # a specific commit on main
```

The script resolves the app's `sha-<commit>` tag to its digest and edits the release file. That tag is pushed only after the publisher's smoke tests pass, and the commit must be on the app's main. It needs `gh` with the `read:packages` scope (`gh auth refresh -h github.com -s read:packages`, once). Commit the change on a branch and open a PR. In Claude Code, `/ship <app>` runs the whole sequence and leaves the production approval to a reviewer.

The script does not repeat the host's checks. Before changing anything, Deploy verifies each image's revision label and configuration contract.

Deploy never runs on its own. Start it from main with Actions → Deploy → Run workflow, or `gh workflow run deploy.yml --ref main`.

## One-time migration from the old workflow

1. Merge this suite change first. Its initial release file records the existing published digests with `contract: 0`. Those are a baseline, not approved candidates for the new deployment protocol. Deploy refuses them before touching the running stack.
2. Merge the app workflow changes. Each publisher verifies, builds and tests an image. Promote all four apps with `scripts/promote.py` before the first new Deploy run.
3. Generate `BACKUP_ENCRYPTION_KEY` once with `openssl rand -base64 32`. Save it as a suite production secret and retain a copy in the password manager. It is separate from both apps' encryption keys. Keep old backup keys if rotating it.
4. The host owner installs the new forced-command launcher once. Existing hosts can use the launcher-only command below, keeping their existing SSH key and volumes. Use `scripts/provision-host.sh` for a fresh host. The new transport is JSON; the legacy launcher cannot process it. The launcher remains root-owned at `/usr/local/bin/hawk-deploy` and only authorizes an exact revision of main. Runtime deployment code comes from that reviewed revision's worktree.
5. Enable required CI and narrow merge rights on the suite. Deploy runs only when started from main, without a separate approval.

For an existing host, run this in its root console to update only the
launcher. The pinned revision contains the new JSON launcher. This does not
regenerate an SSH key or change GitHub SSH secrets:

```bash
launcher=$(mktemp)
curl -fsSL https://raw.githubusercontent.com/FRC2713/hawk_suite/4dd3aa17402c46357641b419a068da7592b3fdaa/scripts/hawk-deploy -o "$launcher" &&
  install -o root -g root -m 755 "$launcher" /usr/local/bin/hawk-deploy
rm -f "$launcher"
```

The new backup encryption key is separate from SSH and Slack credentials. Keep
all existing deployment and token-encryption keys unchanged during migration.

The source does not configure repository protection. Configure it in GitHub before rollout. To restore a manual approval step, add required reviewers to the `production` environment; the workflow needs no change.

## Secrets and variables

Retain existing credentials. The complete production secret names are:

| Secret | Source |
| --- | --- |
| `DEPLOY_SSH_KEY` | Host provisioning output, PEM or single-line base64 |
| `DEPLOY_KNOWN_HOSTS` | Verified host public key entry |
| `DEPLOY_HOST`, `DEPLOY_USER` | Server address and `deploy` |
| `ONSHAPE_WEBHOOK_SECRET` | Optional random shared secret for Onshape callbacks; enable together with `ONSHAPE_WEBHOOK_BASE_URL` |
| `ONSHAPE_ACCESS_KEY`, `ONSHAPE_SECRET_KEY` | Optional hawk-shop Onshape API key; without it CAD features return 409 |
| `HAWK_SHOP_SLACK_BOT_TOKEN` | Optional bot token for hawk-shop's own Slack app (notifications and problem reports); see hawk-shop `docs/slack-setup.md` |
| `HAWK_SHOP_SLACK_SIGNING_SECRET` | Optional signing secret from the same hawk-shop Slack app; turns release-message links into buttons. Never hawk-mod's or hawk-bot's |
| `SLACK_SIGNING_SECRET`, `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_STATE_SECRET` | hawk-mod's Slack application |
| `TOKEN_ENCRYPTION_KEY` | Existing hawk-mod encryption key; do not regenerate |
| `ALERT_CHANNEL_ID` | hawk-mod findings channel ID |
| `HAWK_MOD_GOOGLE_SERVICE_ACCOUNT_KEY_BASE64` | Optional lifecycle integration, separate Google account |
| `HAWK_BOT_SLACK_SIGNING_SECRET`, `HAWK_BOT_SLACK_CLIENT_ID`, `HAWK_BOT_SLACK_CLIENT_SECRET`, `HAWK_BOT_SLACK_STATE_SECRET` | hawk-bot's separate Slack application |
| `HAWK_BOT_TOKEN_ENCRYPTION_KEY` | hawk-bot's encryption key |
| `HAWK_BOT_GOOGLE_SERVICE_ACCOUNT_KEY_BASE64` | Required hawk-bot Calendar service account key |
| `HAWK_CAD_GOOGLE_SERVICE_ACCOUNT_KEY_BASE64` | Required hawk-cad Drive service account key, separate from the other two; see [hawk-cad.md](hawk-cad.md) |
| `BACKUP_ENCRYPTION_KEY` | Separate backup key, minimum 32 characters |

Variables are `HAWK_CAD_GOOGLE_DRIVE_FOLDER_ID` (required, see [hawk-cad.md](hawk-cad.md)), `DOMAIN`, `LOG_MODE`, `TZ`, `MANAGED_USERGROUPS`, `REPORT_TIME`, `LIFECYCLE_SHEET_ID` and `ONSHAPE_BASE_URL` (optional, default `https://cad.onshape.com`) and `ONSHAPE_WEBHOOK_BASE_URL` (optional public Shop origin, such as `https://shop.<domain>`). Defaults are defined in the workflow. `REPORT_TIME` is an HH:MM seed, not cron; the saved `/hawkmod config` value wins. `MANAGED_USERGROUPS` is the administrator-editable group allowlist. Student and adult roles come from the lifecycle sheet. The old `STUDENT_USERGROUP`, `ADULT_USERGROUP`, `DIGEST_CRON` and `QUARTERLY_CRON` knobs are retired.

Private GHCR images are pulled using the approved workflow job's short-lived
`GITHUB_TOKEN`, limited to Packages read. The transport sends it through SSH
stdin separately from application environment values. The host uses a private
temporary Docker configuration and deletes it on success or failure. The token
is never saved to `.env`, a release receipt, or the host's existing Docker
configuration. Grant the suite repository Read access under each private
package's Manage Actions access settings. No permanent registry token or
additional host login is required for this deployment path.

Image tags and image overrides are not production variables. Review image changes through the release file. The interactive setup path retains tag aliases for installations without GitHub deployment.

## What deployment does

The plan job records `GITHUB_SHA` and shows the release in the run summary. The host rejects the request if main has moved since the run started; run Deploy again. This also prevents a queued older request from overwriting a newer release.

The root-owned launcher holds a host lock and stages the exact commit in `.deploy/releases/<sha>`. It does not hard-reset or rewrite the active checkout. Staged worktrees are checked for modifications before execution. Deployment writes private staged configuration outside those worktrees, resolves Compose, pulls all images, checks their revision labels, validates each image's configuration contract without production volumes or network, and validates Caddy.

Preflight failure removes staged secret files and leaves active configuration unchanged. `TOKEN_ENCRYPTION_KEY` must match the existing deployment. hawk-bot's encryption key and Google key remain rotatable.

Before applying migrations, deployment takes SQLite backup-API snapshots using the old running containers and copies hawk-shop uploads. It encrypts the archive using AES-256-CBC with PBKDF2 and authenticates the ciphertext with a separate derived HMAC key. Plaintext temporary files are removed on exit. Backups remain host-local under `.deploy/backups`; copy encrypted archives and their `.hmac` files off-site with an appropriate retention policy. This pipeline does not configure an off-site storage account. The first deploy that gives Hawk Learn a volume also copies student progress into it from the old container, which kept it in the container itself. Uploaded files are copied while the old app is running; use a maintenance window when upload-level point-in-time consistency is required.

Compose waits for readiness. Explicit checks then require all five expected services to be running, app health to be healthy, and each running image ID to match the release digest. Caddy reload and public HTTPS checks must succeed. Successful deployment atomically writes `.deploy/current.json`, retains `.deploy/previous.json`, and returns a secret-free receipt to Actions. There is no automatic image pruning during deployment.

## Recovery

A failure after apply records `.deploy/failed.json` with its staged configuration, backup identifier and previous release. Database migrations may already have run. The pipeline deliberately does not restore an old database or start an older image automatically.

For a code regression with a backward-compatible schema, open a suite PR restoring the previous digest entries, merge it, and run Deploy on the new main revision. Do not run an old suite revision directly. The previous images remain available locally.

For schema recovery, stop writes during a maintenance window. Copy the authenticated encrypted archive and HMAC sidecar to a trusted machine. Read the backup key without placing it in a command line:

```bash
read -rs BACKUP_ENCRYPTION_KEY
export BACKUP_ENCRYPTION_KEY
python3 scripts/restore-backup.py snapshot.tar.gz.enc recovered-snapshot
unset BACKUP_ENCRYPTION_KEY
```

The restore helper verifies authentication and decrypts into a new review directory. It never writes production volumes. Verify SQLite integrity, match the snapshot to the appropriate image, account for writes after the snapshot, and have the host owner restore the selected volumes while the services are stopped. Retain hawk-mod's original token encryption key with the restored data.

## Setup diagnostics

From a checkout:

```bash
python3 scripts/doctor.py --domain redhawkrobotics.org
python3 scripts/doctor.py --domain example.org --manifests /tmp/slack-manifests
```

Doctor checks DNS, HTTPS, expected app revisions and access to every pinned image. It reports Slack apps waiting for installation and can produce domain-specific Slack manifests from the pinned source revisions. It does not read production secrets. Run `/hawkbot calendar` and `/hawkmod lifecycle plan` as an administrator to check Google access through the actual integration. Health means the runtime and database work, not that third-party authorization is complete.

## Trust and permissions

Merging a release PR does not deploy it. Running Deploy from main is the deployment authorization, and it ships everything on main. Release digests come from `sha-<commit>` tags that only the app's main publisher pushes, after its smoke tests. The host independently checks every image's revision label and configuration contract before applying.

Anyone who can merge suite configuration can cause code execution on the host. Compose can mount host paths, and the deploy account's Docker membership is root-equivalent. Branch protection and narrow merge rights remain essential. Application-image code can access its own app's production state, so app CI and review remain part of the trust model too. There is no separate production approval.

Hawk Eye is included in the same release, configuration validation, encrypted
backup, container checks, and HTTPS checks. See [hawk-eye.md](hawk-eye.md).

Hawk Eye provider secrets are `HAWK_EYE_TBA_API_KEY` and
`HAWK_EYE_MATCH13_API_KEY`. `HAWK_EYE_MATCH13_ACCOUNT` is an optional repository
variable, default `default`, used for stable account-level cache/quota tracking.
These reach only the Hawk Eye container. Scouting ingestion and REST endpoints
remain outside the proxy allowlist. Authenticated releases open `/mcp` to MCP
clients holding an Eye OAuth token; see [hawk-eye-mcp-oauth.md](hawk-eye-mcp-oauth.md).

## Authentication gateway releases

Caddy gates Shop, Mod, Bot, and Eye's event/team views and docs behind a shared
Slack sign-in. Shop connects an Onshape iframe through a popup authenticated
with the ordinary Suite session. Its proof-bound one-use exchange copies only
the signed access token into a host-only partitioned Shop cookie, valid for up
to eight hours and bounded by token expiry. The shared SameSite=Lax cookie is
unchanged. Caddy validates the embedded token on every request before injecting
identity, using the same signing key, issuer, audience and membership role.
Embedded cookies cannot authorize the popup that issues new codes.

Anonymous embedded GET/HEAD requests to `/onshape_connector` expose only the
connection screen. Static assets and the exact POST `/auth/embed/exchange` also
reach Shop without gateway identity; Shop checks Origin, JSON and the one-use
code's proof before setting the cookie. No data API is exempt. API auth failures
return 401/403. Expired iframe navigation clears identity and returns the
connection screen. Shop sign-out clears the current partition's copy; sign-out
elsewhere does not revoke copied access tokens before expiry. No Suite
membership grants app administrator rights.

Deploy the corresponding Shop image with these gateway changes. Verify popup
permissions, Slack return navigation, cookie partitioning and a part release
inside real Onshape after deployment. The disposable routing and browser tests
cover the local contract, not third-party production settings.

Hawk Shop, Hawk Eye, Hawk Mod, and Hawk Bot consume Caddy's trusted identity headers when
`HAWK_SUITE_TRUST_PROXY=true`. The authentication overlay supplies that flag,
the gateway's workspace as `HAWK_SUITE_TEAM_ID`, and `HAWK_SUITE_ISSUER` for
portal/logout links. Every adapter requires matching subject, team and user IDs,
the configured workspace, and the exact `suite/member` role. They do not verify
the browser's gateway cookie themselves. Public exceptions receive no identity.

Mod and Bot still check their installed workspace and existing administrator
permissions on every config request. Eye still grants only browser reader
permissions and keeps REST authentication separate. Members can approve MCP
clients to read and to add reports; those clients use their own tokens. Shop reaches Onshape
with a server API key, not per-user OAuth.
Without proxy trust enabled, Mod and Bot retain local Slack sign-in and Eye
retains reader-token access.

Sign-in is at `https://apps.<domain>/auth/`. The session cookie is scoped to
the bare domain, Secure, HttpOnly, SameSite=Lax, with a 7-day access
token. This is a fixed lifetime from sign-in; automatic refresh remains disabled.
Client-supplied `X-Hawk-Identity` is stripped before every app proxy.
Shop, Mod, Bot, and Eye receive the browser's cookies unchanged, including the signed
`AUTHP_ACCESS_TOKEN` session. The gateway verifies the session and
injects the identity headers documented below for the app adapters. Eye's and Shop's `Authorization` headers are still stripped.

### Downstream identity contract

Caddy clears caller-supplied identity headers before routing, then AuthCrunch
injects these fields only after successful suite authorization:

| Header | Meaning |
| --- | --- |
| `X-Token-Subject` | Stable `slack:<workspace>:<user>` subject |
| `X-Hawk-Slack-Team` | Verified Slack workspace ID |
| `X-Hawk-Slack-User` | Verified Slack user ID |
| `X-Token-User-Name` | Optional display name |
| `X-Token-User-Email` | Optional email |
| `X-Token-User-Roles` | Space-separated gateway roles, including `suite/member` |

These are trusted-proxy headers, not independently signed credentials. Backends
have no published ports and each shares a separate bridge network with Caddy;
the host and proxy are trusted. Do not expose an app directly or attach untrusted
containers to its network when adopting this contract. Consumers must check the
expected workspace, matching subject/user IDs, and `suite/member`. Display names
and emails are not permission grants; escape them when rendering. Gateway roles
are not Slack user-group memberships.

Public exceptions receive none of these identity headers, even if a
browser sends a suite cookie. Legacy `X-Hawk-Identity` is always removed.
Mod, Bot, and Eye keep their own cookies, OAuth flows and permissions. Shop has
no separate login and relies on these headers. No new Slack scopes are needed.


| Host | Public exceptions | Everything else |
| --- | --- | --- |
| `apps` | Native sign-in/callback routes, public branding | Portal requires login; unknown paths 404 |
| `mod`, `bot` | POST `/slack/events`; GET `/slack/oauth_redirect`; GET/HEAD `/health` | Gateway membership required, then the app's own permission checks |
| `shop` | GET/HEAD `/api/health` and `/health`; GET/HEAD `/onshape_connector` with `Sec-Fetch-Dest: iframe`, static assets, and exact POST `/auth/embed/exchange`, which Shop protects with origin and one-use proof checks | Gateway membership required; Shop verifies the identity headers on every data route |
| `scout` | GET/HEAD `/health`, partner pick list pages and static app assets; exact partner join/leave/chat POSTs, authorized by Eye's share code; MCP OAuth metadata, exact POST `/oauth/register`, `/oauth/token`, `/oauth/revoke`, and `/mcp` with the client's bearer token and no cookies | Event/team views, scouting, the host pick list and its three edit actions, docs, and the MCP consent and connected-apps pages require gateway membership; other routes 503. See [the exact allowlist](hawk-eye.md). |
| `cad` | GET/HEAD `/health` and MCP OAuth metadata; exact POST `/oauth/register`, `/oauth/token`, `/oauth/revoke`; `/mcp` with the client's bearer token; exact GET `/download/<secret>` and PUT `/upload/<secret>` links for agents. None carries a cookie or identity | Gateway membership required; Hawk CAD checks the identity headers again on every route |

The Deploy plan requires an `authentication` entry in the release manifest;
its absence intentionally blocks deployment until a tested gateway image is
published and promoted. Existing app image entries and logins stay unchanged.
An authenticated release adds the generated private configuration and
branding Compose overlay, verifies the gateway source label and running image
ID, and checks anonymous/forged access denial after deployment. An active
authenticated release cannot be replaced with a manifest that removes
authentication.

### Publishing and promoting the gateway image

A candidate is a built and tested image awaiting release review. Publishing it
to GHCR does not deploy it; pinning its digest and running Deploy are separate steps.

1. Run the **Build authentication gateway** workflow with `publish=true` on the
   reviewed revision. It builds and tests native amd64/arm64 images and
   publishes only the tested archives. Record the suite source SHA and the
   published **index** digest from its summary.
2. Add this entry to `releases/production.json`, keeping all four app entries
   unchanged:

   ```json
   "authentication": {
     "revision": "<40-character suite SHA from the build workflow>",
     "digest": "sha256:<64-character published index digest>"
   }
   ```

   The image is allowlisted to `ghcr.io/frc2713/hawk-auth`. The host validates
   its `io.hawk.suite-source-revision` label and exact running image ID.
3. Add the production Slack redirect URL to the dedicated sign-in app:
   `https://apps.<domain>/auth/oauth2/slack/authorization-code-callback`.
   Sign-in scopes are `openid profile email`.
4. Set Actions variables `HAWK_AUTH_SLACK_CLIENT_ID` and
   `HAWK_AUTH_SLACK_TEAM_ID`; set secrets `HAWK_AUTH_SLACK_CLIENT_SECRET` and
   `HAWK_AUTH_SIGNING_KEY_BASE64` (a fresh unencrypted RSA key, at least 3072
   bits, base64-encoded PEM on one line). Never reuse Mod's or Bot's keys for
   this, and never paste any of these into an issue, chat, or command line.
5. Merge the pinned release, then run **Deploy** from main.
6. In a fresh browser session, confirm Mod, Bot, and Eye redirect anonymous
   users to the portal; sign in with Slack and confirm you land back on the
   app you started from, not the portal, and that each app's own login still
   works; sign out of the gateway and confirm Mod/Bot/Eye are gated
   again. Confirm Shop also redirects to the portal, and that its Onshape
   panel offers "Open Hawk Shop" and works after signing in.

### Private runtime configuration and recovery

The root `Caddyfile` is the base configuration for interactive setup and local
Compose. Authenticated production releases use a complete replacement:

1. `scripts/auth_config.py` renders `config/authentication/Caddyfile.template`
   with the domain and Actions credentials into the private release directory.
2. `scripts/deploy.py` adds `config/authentication/compose.yaml` to the base
   Compose configuration. It selects the pinned gateway image and replaces the
   `/etc/caddy/Caddyfile` bind mount with the rendered file.
3. Deployment validates that configuration before applying it, then reloads
   Caddy and checks the protected routes.

Nothing is appended to or rewritten in the root `Caddyfile`. The maintenance
file is rendered alongside the production configuration for emergency use.

Each release stores mode-600 auth files (signing keys, rendered Caddyfile,
portal templates) under `.deploy/config/<release-id>/auth`, outside the clean
source worktree, mounted read-only into the gateway. Gateway logs are
discarded (`logging: driver: none`) because the pinned upstream can log token
contents; use deployment checks and container state for diagnostics instead
of turning that logging on against real sessions.

Do not recover by removing the `authentication` manifest entry or reverting
to an unprotected Caddyfile. For an emergency, the host owner:

1. Identifies the running `hawk-suite` Caddy container and inspects its mounts
   to find the **host source** mounted at `/etc/caddy/Caddyfile`. This is
   `<stack>/.deploy/config/<release-id>/auth/Caddyfile`. Use the actual running
   mount, since a failed deployment may differ from `current.json`.
2. Validates the rendered maintenance file inside that container with
   `caddy validate --config /etc/hawk-auth/Caddyfile.maintenance --adapter caddyfile`.
   Stop if validation fails.
3. On the **host**, saves the current private Caddyfile in a root-only backup,
   then copies the sibling `Caddyfile.maintenance` contents into that host
   Caddyfile **in place**, retaining mode 600. Do not rename or replace the file:
   the running bind mount must continue referencing the same inode. Neither
   `/etc/caddy/Caddyfile` nor `/etc/hawk-auth` is writable inside the container.
4. Runs `caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile` inside
   the same container, then verifies all five hosts return 503. Keep the
   maintenance content at the host startup path until a reviewed authenticated
   release is restored, so restarting the container retains maintenance mode.

All five hosts return 503, including integrations, until an authenticated
release is restored. Existing encrypted backup/schema recovery rules still
apply; do not delete volumes or restore databases for a routing failure.

### Local verification

- `python3 scripts/build-authentication.py`
- `python3 scripts/test-authentication.py`
- Install Python `cryptography==46.0.4`, then run
  `python3 scripts/test-auth-routing.py` (Docker required).

The routing probe substitutes HTTP termination and mock provider metadata,
uses synthetic keys/JWTs and disposable echo backends, and removes its
containers and network afterward. It verifies routing and app-cookie
preservation, not real app permissions, Slack delivery, browser cookie
storage, or Onshape iframe compatibility.
