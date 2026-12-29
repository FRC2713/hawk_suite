# Hawk Shop MCP sign-in

Members add `https://shop.<domain>/mcp` to an MCP client, sign in with Slack, and
approve the client on Shop's consent page. Shop is its own authorization server,
like Hawk Eye: [hawk-eye-mcp-oauth.md](hawk-eye-mcp-oauth.md) explains the design.
The tools and permissions are in hawk-shop's `docs/mcp.md`.

The routes that need no Suite session are in the `mcp-oauth-public` snippet of
`config/authentication/Caddyfile.template`:

- GET/HEAD `/.well-known/oauth-protected-resource`, its `/mcp` form, and
  `/.well-known/oauth-authorization-server`.
- Exact POST `/oauth/register`, `/oauth/token` and `/oauth/revoke`, with no
  query string, cookies or `Authorization`.
- POST, GET and DELETE `/mcp` with no query string. Only here does the client's
  bearer token pass through.

Everything else needs a Suite member. `/oauth/authorize` and `/oauth/connections`
are matched before the embedded Onshape session, so a panel inside Onshape can
never approve a client.

The overlay sets `MCP_OAUTH_ENABLED=true` for Shop. Deploy refuses settings an
image doesn't declare, so the Shop release that goes out with this must have
`MCP_OAUTH_ENABLED` in its `.hawk/app.json`.

After each deploy, `scripts/verify-authentication.py` checks that an MCP client
reaching Eye, CAD, Shop or Bot is refused and told where to sign in.

To end every connection:

```sh
docker compose exec hawk-shop npm run oauth:revoke -- --all
```

When someone leaves the team, [end their connections](hawk-eye-mcp-oauth.md#when-someone-leaves-the-team) in every app.
