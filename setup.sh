#!/usr/bin/env bash
# First-run setup for hawk_suite: writes .env and starts the stack.
set -euo pipefail
cd "$(dirname "$0")"

if [[ -f .deploy/current.json ]]; then
  echo 'This host uses reviewed releases. Run the Deploy workflow from main.' >&2
  exit 1
fi

if [[ -f .env ]]; then
  echo ".env already exists — edit it directly, or delete it and rerun this script."
  exit 1
fi

prompt() { # prompt <var> <question> <default>
  local var=$1 question=$2 default=${3:-}
  local answer
  read -rp "$question${default:+ [$default]}: " answer
  printf -v "$var" '%s' "${answer:-$default}"
}

require() { # require <var> <question>
  while :; do
    prompt "$1" "$2"
    [[ -n ${!1} ]] && break
    echo "  (required)"
  done
}

command -v openssl >/dev/null 2>&1 || {
  echo "openssl is required to generate the Slack apps' secrets. Install it and rerun."
  exit 1
}

echo "hawk_suite setup"
echo "================"
echo
echo "The suite serves seven hostnames off one domain (the bare domain is"
echo "left alone — it can keep pointing at the team website):"
echo "  https://apps.<domain>  portal"
echo "  https://shop.<domain>  hawk-shop"
echo "  https://mod.<domain>   hawk-mod"
echo "  https://bot.<domain>   hawk-bot"
echo "  https://scout.<domain> hawk-eye"
echo "  https://learn.<domain> hawk-learn"
echo "  https://cad.<domain>   hawk-cad (needs the sign-in gateway)"
echo
echo "hawk-mod and hawk-bot only work on a real, publicly resolvable domain —"
echo "Slack posts to them from Slack's servers over HTTPS."
require DOMAIN "Domain (e.g. team2713.org)"

echo
echo "── hawk-shop ────────────────────────────────────────────────────"
echo "Sign-in is through Hawk Suite. CAD features use an Onshape API key"
echo "(https://dev-portal.onshape.com/keys); without one, the rest of Shop works."
echo "Leave blank to fill in .env later."
prompt ONSHAPE_ACCESS_KEY "Onshape access key" ""
prompt ONSHAPE_SECRET_KEY "Onshape secret key" ""
prompt ONSHAPE_WEBHOOK_SECRET "Onshape webhook secret (optional)" ""
prompt ONSHAPE_WEBHOOK_BASE_URL "Onshape webhook public origin (optional)" ""
prompt HAWK_SHOP_SLACK_BOT_TOKEN "Hawk Shop Slack bot token (optional)" ""
prompt HAWK_SHOP_SLACK_SIGNING_SECRET "Hawk Shop Slack signing secret (optional, enables buttons)" ""

echo
echo "── hawk-mod ─────────────────────────────────────────────────────"
echo "Needs a Slack app created from hawk-mod's docs/slack-app-manifest.yaml,"
echo "with every URL in it pointed at https://mod.${DOMAIN}."
echo "Credentials are on the app's Basic Information page."
echo "Leave blank to fill in .env later."
prompt SLACK_SIGNING_SECRET "Slack signing secret" ""
prompt SLACK_CLIENT_ID "Slack client ID" ""
prompt SLACK_CLIENT_SECRET "Slack client secret" ""
prompt ALERT_CHANNEL_ID "Findings channel ID (C…, private, screened adults only)" ""
prompt LOG_MODE "Log mode (full = store DM text, metadata = who/when only)" "full"

echo
echo "── hawk-bot ─────────────────────────────────────────────────────"
echo "Needs a SECOND Slack app — its own, not hawk-mod's — created from"
echo "hawk-bot's docs/slack-app-manifest.yaml, with every URL in it pointed"
echo "at https://bot.${DOMAIN}."
echo "Leave blank to fill in .env later."
prompt HAWK_BOT_SLACK_SIGNING_SECRET "Hawk Bot signing secret" ""
prompt HAWK_BOT_SLACK_CLIENT_ID "Hawk Bot client ID" ""
prompt HAWK_BOT_SLACK_CLIENT_SECRET "Hawk Bot client secret" ""

echo
echo "hawk-bot also reads the team's Google Calendars, as a service account."
echo "Create one in the Google Cloud console (IAM & Admin -> Service Accounts),"
echo "download its JSON key, enable the Google Calendar API in that same"
echo "project, and share each calendar with the account's own email address at"
echo "'See all event details'. Then encode the key onto one line:"
# printf, not echo: the command being quoted contains a backslash escape that
# echo is allowed to interpret rather than print.
printf "  base64 -i service-account.json | tr -d '\\\\n'\n"
echo "See hawk-bot's docs/deploy.md for the whole sequence. Leave blank to fill"
echo "in .env later — hawk-bot will not start without it."
prompt HAWK_BOT_GOOGLE_SERVICE_ACCOUNT_KEY_BASE64 "Hawk Bot Google service account key (base64)" ""

echo
echo "Hawk Eye event feeds use optional server-only TBA and match13 keys."
prompt HAWK_EYE_TBA_API_KEY "Hawk Eye TBA API key (optional)" ""
prompt HAWK_EYE_MATCH13_API_KEY "Hawk Eye match13 API key (optional)" ""

prompt TZ "Timezone (both Slack apps)" "America/New_York"

# Generated, never prompted — there is no reason for a human to pick these.
SLACK_STATE_SECRET=$(openssl rand -hex 32)
TOKEN_ENCRYPTION_KEY=$(openssl rand -base64 32)
HAWK_BOT_SLACK_STATE_SECRET=$(openssl rand -hex 32)
HAWK_BOT_TOKEN_ENCRYPTION_KEY=$(openssl rand -base64 32)

umask 077
cat > .env <<EOF
# Written by setup.sh. See .env.example for every knob and what it does.
DOMAIN=${DOMAIN}
HAWK_SHOP_TAG=latest
HAWK_MOD_TAG=latest
HAWK_BOT_TAG=latest
HAWK_EYE_TAG=sha-535855c59b2d1f290c899ba1c834bdcc3d6db86e
HAWK_LEARN_TAG=latest
HAWK_LEARN_APP_URL=https://learn.${DOMAIN}
HAWK_CAD_TAG=latest
HAWK_CAD_APP_URL=https://cad.${DOMAIN}
HAWK_CAD_GOOGLE_DRIVE_FOLDER_ID=
HAWK_CAD_GOOGLE_SERVICE_ACCOUNT_KEY_BASE64=
HAWK_EYE_APP_URL=https://scout.${DOMAIN}
HAWK_EYE_TBA_API_KEY=${HAWK_EYE_TBA_API_KEY}
HAWK_EYE_MATCH13_API_KEY=${HAWK_EYE_MATCH13_API_KEY}
HAWK_EYE_MATCH13_ACCOUNT=default

# ── hawk-shop ────────────────────────────────────────────────────────
ONSHAPE_ACCESS_KEY=${ONSHAPE_ACCESS_KEY}
ONSHAPE_SECRET_KEY=${ONSHAPE_SECRET_KEY}
ONSHAPE_WEBHOOK_SECRET=${ONSHAPE_WEBHOOK_SECRET}
ONSHAPE_WEBHOOK_BASE_URL=${ONSHAPE_WEBHOOK_BASE_URL}
HAWK_SHOP_SLACK_BOT_TOKEN=${HAWK_SHOP_SLACK_BOT_TOKEN}
HAWK_SHOP_SLACK_SIGNING_SECRET=${HAWK_SHOP_SLACK_SIGNING_SECRET}
APP_URL=https://shop.${DOMAIN}

# ── hawk-mod ─────────────────────────────────────────────────────────
SLACK_SIGNING_SECRET=${SLACK_SIGNING_SECRET}
SLACK_CLIENT_ID=${SLACK_CLIENT_ID}
SLACK_CLIENT_SECRET=${SLACK_CLIENT_SECRET}
SLACK_STATE_SECRET=${SLACK_STATE_SECRET}
PUBLIC_URL=https://mod.${DOMAIN}
ALERT_CHANNEL_ID=${ALERT_CHANNEL_ID}
TOKEN_ENCRYPTION_KEY=${TOKEN_ENCRYPTION_KEY}
LOG_MODE=${LOG_MODE}
MANAGED_USERGROUPS=
REPORT_TIME=
TZ=${TZ}

# ── hawk-bot ─────────────────────────────────────────────────────────
HAWK_BOT_SLACK_SIGNING_SECRET=${HAWK_BOT_SLACK_SIGNING_SECRET}
HAWK_BOT_SLACK_CLIENT_ID=${HAWK_BOT_SLACK_CLIENT_ID}
HAWK_BOT_SLACK_CLIENT_SECRET=${HAWK_BOT_SLACK_CLIENT_SECRET}
HAWK_BOT_SLACK_STATE_SECRET=${HAWK_BOT_SLACK_STATE_SECRET}
HAWK_BOT_PUBLIC_URL=https://bot.${DOMAIN}
HAWK_BOT_TOKEN_ENCRYPTION_KEY=${HAWK_BOT_TOKEN_ENCRYPTION_KEY}
HAWK_BOT_GOOGLE_SERVICE_ACCOUNT_KEY_BASE64=${HAWK_BOT_GOOGLE_SERVICE_ACCOUNT_KEY_BASE64}
EOF
chmod 600 .env

echo
echo "Wrote .env (mode 600)."
echo
echo "!! Back up TOKEN_ENCRYPTION_KEY from .env, somewhere off this host."
echo "!! It is not recoverable. Without it every adult must re-authorize"
echo "!! hawk-mod and previously stored tokens are unreadable."
echo "   (HAWK_BOT_TOKEN_ENCRYPTION_KEY is worth copying too, but losing it"
echo "    costs only one reinstall of hawk-bot by a workspace admin.)"

# Said here rather than left to be discovered: hawk-bot's config schema has no
# default for this, so a blank one is a restart loop rather than a missing
# feature — and a container that never comes up reads as an unrelated outage.
if [[ -z ${HAWK_BOT_GOOGLE_SERVICE_ACCOUNT_KEY_BASE64} ]]; then
  echo
  echo "!! HAWK_BOT_GOOGLE_SERVICE_ACCOUNT_KEY_BASE64 is blank, so hawk-bot will"
  echo "!! restart in a loop until you fill it in — its config schema requires it."
  echo "   Everything else in the stack comes up regardless."
fi

if ! command -v docker >/dev/null 2>&1; then
  echo
  echo "Docker not found — install it, then run: docker compose up -d"
  exit 0
fi

# The GHCR packages are private unless the org has made them public, and the
# host cannot pull without a credential. Existing logins are reused.
if ! docker manifest inspect "ghcr.io/frc2713/hawk-mod:latest" >/dev/null 2>&1; then
  echo
  echo "Can't read ghcr.io/frc2713/hawk-mod — the packages are private to this host."
  echo "Either make them public (GitHub → package → Package settings → Change"
  echo "visibility), or paste a GitHub token with read:packages here."
  echo "The token is passed to 'docker login' and is NOT written to .env."
  prompt GHCR_USER "GitHub username (blank to skip)" ""
  if [[ -n ${GHCR_USER} ]]; then
    read -rsp "GitHub token (read:packages): " GHCR_TOKEN
    echo
    printf '%s' "$GHCR_TOKEN" | docker login ghcr.io -u "$GHCR_USER" --password-stdin
    unset GHCR_TOKEN
  fi
fi

echo
echo "Starting the stack..."
docker compose pull
docker compose up -d

echo
echo "Up. Give Caddy a minute to get certificates, then:"
echo "  Portal:    https://apps.${DOMAIN}"
echo "  hawk-shop: https://shop.${DOMAIN}"
echo "  hawk-mod:  https://mod.${DOMAIN}/health"
echo "  hawk-bot:  https://bot.${DOMAIN}/health"
echo "  hawk-eye:  https://scout.${DOMAIN}"
echo "  hawk-learn: https://learn.${DOMAIN}"
echo "  hawk-cad:  https://cad.${DOMAIN}/health"
echo
echo "Next: a Lead Coach opens https://mod.${DOMAIN}/slack/install to install"
echo "hawk-mod's Slack app, then every adult opens the same URL to authorize."
echo "A workspace admin opens https://bot.${DOMAIN}/slack/install once to"
echo "install hawk-bot; nobody else has to do anything."
