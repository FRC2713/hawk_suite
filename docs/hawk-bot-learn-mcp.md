# Hawk Bot and Hawk Learn MCP

## Hawk Bot

Members add `https://bot.<domain>/mcp` to an MCP client to read the meeting
schedule and who's coming. Sign-in and routes match Shop's
([hawk-shop-mcp.md](hawk-shop-mcp.md)): the same `mcp-oauth-public` snippet, with
the consent pages behind the Suite session. The tools, and who may see whose
answers, are in hawk-bot's `docs/mcp.md`.

The overlay sets `MCP_OAUTH_ENABLED=true`. The Bot release that goes out with it
must declare that setting in its `.hawk/app.json`. To end every connection:

```sh
docker compose exec hawk-bot npm run oauth:revoke -- --all
```

When someone leaves the team, [end their connections](hawk-eye-mcp-oauth.md#when-someone-leaves-the-team) in every app.

## Hawk Learn

`https://learn.<domain>/mcp` needs no sign-in. It serves only the lessons, which
are already public in `FRC2713/software_training`. The gateway drops cookies,
`Authorization` and identity headers, so the app can't tell who is asking.
Everything else on `learn`, including progress and running code, still needs a
Suite member. The OAuth discovery paths answer 404 so clients don't look for a
sign-in.

If lessons ever stop being public, put this route behind OAuth first.

Deploy checks both after each release, so release Bot and Learn images that serve
`/mcp` together with these routes.
