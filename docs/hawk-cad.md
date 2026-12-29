# Hawk CAD

A library of off-the-shelf parts and their CAD files at `https://cad.<domain>`, for team members and their agents. The app and its own docs are in `FRC2713/hawk-cad`.

It opens only behind the authentication gateway. Without the gateway, `cad.<domain>` answers health checks and nothing else, because anyone who reached the app could edit the library.

## What it needs

| Where                       | Name                                        | Value                                                              |
| --------------------------- | ------------------------------------------- | ------------------------------------------------------------------ |
| DNS                         | `cad.<domain>`                              | The same address as the other apps. Set it before the first deploy |
| Suite repository variable   | `HAWK_CAD_GOOGLE_DRIVE_FOLDER_ID`           | The library's folder in a Google shared drive                      |
| Suite `production` secret   | `HAWK_CAD_GOOGLE_SERVICE_ACCOUNT_KEY_BASE64` | Hawk CAD's own service account key. Never hawk-bot's or hawk-mod's  |
| The `hawk-cad` package      | Manage Actions access                       | Read, for the `hawk_suite` repository                              |

hawk-cad's `docs/DEPLOYMENT.md` explains the shared drive and service account.

A missing or unreadable Drive setting stops Deploy in preflight, before anything changes. That is deliberate: without Drive, CAD files would go in `hawk_cad_data` and fill the host's disk, which every app shares.

## Access

The gateway's public routes for `cad` are health, OAuth discovery, exact `POST /oauth/register`, `/oauth/token`, and `/oauth/revoke`, `/mcp` with the client's bearer token, and the exact download and upload links the app gives agents. They carry no cookie and no identity, and no query string except on health and discovery. Everything else needs a Suite member.

The app checks all of this again in its `src/server/access.ts`. When a route changes there, change `config/authentication/Caddyfile.template` and `scripts/test-auth-routing.py` with it.

Sign-in for agents works as it does for Hawk Eye: see [hawk-eye-mcp-oauth.md](hawk-eye-mcp-oauth.md). End connections with:

```sh
docker compose exec hawk-cad npm run oauth:revoke -- --all
```

When someone leaves the team, [end their connections](hawk-eye-mcp-oauth.md#when-someone-leaves-the-team) in every app.

## Data

`hawk_cad_data` holds `app.db`: names, specs, descriptions, and which member connected which agent. The Suite's encrypted backup includes it. CAD files are in Google Drive and are not in the backup. Deleting a part moves its file to Drive's trash.

Only one library should use a Drive folder. A second copy, such as a developer's, lists the same files, and deleting a part there trashes the file for both.

### Moving an existing library in

The first deploy starts with an empty library and then lists the Drive folder's files with bare names. To keep the descriptions from a library built elsewhere, replace the new database with that library's `app.db`:

1. On the computer that has it, run `npm run db:backup` in hawk-cad, and copy the backup's `app.db` to the host.
2. On the host, stop the app, put the file in the volume, and start it again:

   ```sh
   docker stop hawk-suite-hawk-cad-1
   docker run --rm -v hawk-suite_hawk_cad_data:/data -v "$PWD:/from:ro" --user 0 --entrypoint sh \
     "$(docker inspect -f '{{.Image}}' hawk-suite-hawk-cad-1)" \
     -c 'rm -f /data/app.db-wal /data/app.db-shm && cp /from/app.db /data/app.db && chown node:node /data/app.db'
   docker start hawk-suite-hawk-cad-1
   ```

3. Delete the copy on the host. Take the Drive settings out of the other library's `.env`.

This discards whatever the new library held, so do it before anyone uses it.
