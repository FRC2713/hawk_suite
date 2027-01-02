import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import Database from "better-sqlite3";
import {
  ACCESS_TTL,
  CODE_TTL,
  GRANT_TTL,
  PENDING_TTL,
  UNUSED_CLIENT_TTL,
  createOAuth,
  redirectLabel,
  redirectMatches,
  revokeConnections,
  validRedirectUri,
} from "../src/oauth.ts";

const base = "https://app.suite.test";
const alice = "slack:TRHR:UALICE";
const bob = "slack:TRHR:UBOB";
const callback = "http://127.0.0.1:34567/callback";
const now = Date.UTC(2027, 0, 2);

/** The oauth_* tables every app's migration creates. Only the time type differs. */
const schema = (time: "integer" | "text") => `
  CREATE TABLE oauth_audit (id integer PRIMARY KEY AUTOINCREMENT, at ${time} NOT NULL, event text NOT NULL, subject text, client_id text, grant_id integer, detail text) STRICT;
  CREATE TABLE oauth_clients (client_id text PRIMARY KEY, client_name text NOT NULL, redirect_uris text NOT NULL, created_at ${time} NOT NULL, first_granted_at ${time}) STRICT;
  CREATE TABLE oauth_grants (id integer PRIMARY KEY AUTOINCREMENT, client_id text NOT NULL REFERENCES oauth_clients(client_id) ON DELETE cascade, subject text NOT NULL, redirect_uri text NOT NULL, scope text NOT NULL, created_at ${time} NOT NULL, expires_at ${time} NOT NULL, last_used_at ${time}, revoked_at ${time}) STRICT;
  CREATE TABLE oauth_codes (code_hash text PRIMARY KEY, grant_id integer NOT NULL REFERENCES oauth_grants(id) ON DELETE cascade, redirect_uri text NOT NULL, code_challenge text NOT NULL, expires_at ${time} NOT NULL, used_at ${time}) STRICT;
  CREATE TABLE oauth_pending (id_hash text PRIMARY KEY, client_id text NOT NULL REFERENCES oauth_clients(client_id) ON DELETE cascade, subject text NOT NULL, redirect_uri text NOT NULL, code_challenge text NOT NULL, scope text NOT NULL, state text, expires_at ${time} NOT NULL) STRICT;
  CREATE TABLE oauth_rate_limits (bucket text PRIMARY KEY, tokens real NOT NULL, updated_at ${time} NOT NULL) STRICT;
  CREATE TABLE oauth_tokens (token_hash text PRIMARY KEY, grant_id integer NOT NULL REFERENCES oauth_grants(id) ON DELETE cascade, kind text NOT NULL CHECK (kind IN ('access','refresh')), expires_at ${time} NOT NULL, used_at ${time}) STRICT;
`;

function setup(storedTimes: "milliseconds" | "iso") {
  const conn = new Database(":memory:");
  conn.pragma("foreign_keys = ON");
  conn.exec(schema(storedTimes === "iso" ? "text" : "integer"));
  const errors: unknown[] = [];
  let off = false;
  let broken = false;
  const oauth = createOAuth({
    appName: "Hawk Test",
    tokenPrefix: "hxk",
    clientPrefix: "hxc",
    storedTimes,
    scopes: { "app:read": "Read", "app:write": "Write" },
    database: () => {
      if (broken) throw new Error("the secret database path");
      return conn;
    },
    appUrl: () => `${base}/`,
    unavailable: () => (off ? new Response(null, { status: 404 }) : undefined),
    onError: (error) => errors.push(error),
  });

  const post = (path: string, body: string, type: string, ip = "10.0.0.1") =>
    new Request(`${base}/oauth/${path}`, {
      method: "POST",
      headers: { "content-type": type, "x-forwarded-for": ip },
      body,
    });
  const form = (values: Record<string, string> | string[][], ip?: string) =>
    post(
      "token",
      new URLSearchParams(values).toString(),
      "application/x-www-form-urlencoded",
      ip ?? randomBytes(4).toString("hex"),
    );
  const registration = (body: unknown, ip?: string) =>
    post(
      "register",
      typeof body === "string" ? body : JSON.stringify(body),
      "application/json",
      ip ?? randomBytes(4).toString("hex"),
    );
  const client = async (redirects = [callback]): Promise<string> => {
    const response = await oauth.register(
      registration({ client_name: " Test \n app ", redirect_uris: redirects }),
      now,
    );
    assert.equal(response.status, 201);
    return (await response.json()).client_id;
  };
  const pkce = () => {
    const verifier = randomBytes(32).toString("base64url");
    return {
      verifier,
      challenge: createHash("sha256").update(verifier).digest("base64url"),
    };
  };
  const params = (
    clientId: string,
    challenge: string,
    extra: Record<string, string> = {},
  ) =>
    new URLSearchParams({
      client_id: clientId,
      response_type: "code",
      redirect_uri: callback,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "the-state",
      ...extra,
    });
  const ask = async (scope?: string) => {
    const clientId = await client();
    const { verifier, challenge } = pkce();
    const view = oauth.startAuthorization(
      params(clientId, challenge, scope ? { scope } : {}),
      alice,
      now,
    );
    assert.equal(view.kind, "consent");
    if (view.kind !== "consent") throw new Error("expected consent");
    return { clientId, verifier, requestId: view.requestId, view };
  };
  const approve = async (scope?: string) => {
    const asked = await ask(scope);
    const location = new URL(
      oauth.finishAuthorization(asked.requestId, alice, true, now)!,
    );
    return { ...asked, location, code: location.searchParams.get("code")! };
  };
  const exchange = (
    approved: { clientId: string; verifier: string; code: string },
    extra: Record<string, string> = {},
    at = now,
  ) =>
    oauth.token(
      form({
        grant_type: "authorization_code",
        client_id: approved.clientId,
        redirect_uri: callback,
        code: approved.code,
        code_verifier: approved.verifier,
        ...extra,
      }),
      at,
    );
  const connect = async (scope?: string) => {
    const approved = await approve(scope);
    const response = await exchange(approved);
    assert.equal(response.status, 200);
    return { ...approved, tokens: await response.json() };
  };
  const refresh = (
    clientId: string,
    refreshToken: string,
    extra: Record<string, string> = {},
    at = now,
  ) =>
    oauth.token(
      form({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: refreshToken,
        ...extra,
      }),
      at,
    );
  return {
    conn,
    oauth,
    errors,
    turnOff: () => (off = true),
    breakDatabase: () => (broken = true),
    post,
    form,
    registration,
    client,
    pkce,
    params,
    ask,
    approve,
    exchange,
    connect,
    refresh,
  };
}

const errorOf = async (response: Response) => ({
  status: response.status,
  error: (await response.json()).error,
});

for (const storedTimes of ["milliseconds", "iso"] as const)
  describe(`OAuth with times stored as ${storedTimes}`, () => {
    test("a member connects an app, which can then act as them", async () => {
      const { oauth, conn, connect } = setup(storedTimes);
      const { clientId, location, view, tokens } = await connect("app:read");
      assert.deepEqual(view.scope, ["app:read"]);
      assert.equal(view.clientName, "Test app");
      assert.equal(
        view.redirectLabel,
        "An app on this computer (127.0.0.1:34567)",
      );
      assert.equal(location.searchParams.get("state"), "the-state");
      assert.equal(location.searchParams.get("iss"), base);
      assert.match(clientId, /^hxc_/);
      assert.match(tokens.access_token, /^hxk_at_/);
      assert.match(tokens.refresh_token, /^hxk_rt_/);
      assert.equal(tokens.expires_in, ACCESS_TTL / 1000);

      const principal = oauth.principalForAccessToken(tokens.access_token, now);
      assert.equal(principal?.subject, alice);
      assert.deepEqual(principal?.scope, ["app:read"]);
      assert.equal(
        oauth.principalForAccessToken(tokens.access_token, now + ACCESS_TTL),
        undefined,
      );
      assert.equal(
        oauth.principalForAccessToken(tokens.refresh_token, now),
        undefined,
      );
      assert.deepEqual(oauth.listConnections(alice, now), [
        {
          grantId: principal!.grantId,
          clientName: "Test app",
          redirectUri: callback,
          scope: ["app:read"],
          createdAt: now,
          expiresAt: now + GRANT_TTL,
          lastUsedAt: now,
        },
      ]);
      const saved = JSON.stringify(
        ["oauth_tokens", "oauth_codes", "oauth_pending"].map((table) =>
          conn.prepare(`SELECT * FROM ${table}`).all(),
        ),
      );
      for (const secret of [tokens.access_token, tokens.refresh_token])
        assert.ok(!saved.includes(secret));
      assert.deepEqual(
        conn.prepare("SELECT event FROM oauth_audit ORDER BY id").pluck().all(),
        ["grant_created", "tokens_issued"],
      );
    });

    test("a code works once, in time, with its verifier and redirect", async () => {
      const { oauth, pkce, approve, exchange, connect } = setup(storedTimes);
      for (const [extra, at] of [
        [{ code_verifier: pkce().verifier }, now],
        [{ redirect_uri: "http://127.0.0.1:1/other" }, now],
        [{}, now + CODE_TTL],
      ] as const)
        assert.deepEqual(
          await errorOf(await exchange(await approve(), extra, at)),
          { status: 400, error: "invalid_grant" },
        );
      const connected = await connect();
      assert.equal((await exchange(connected)).status, 400);
      assert.equal(
        oauth.principalForAccessToken(connected.tokens.access_token, now),
        undefined,
        "replaying a code revokes what it issued",
      );
    });

    test("refresh tokens rotate, and a replay ends the connection", async () => {
      const { oauth, connect, refresh } = setup(storedTimes);
      const { clientId, tokens } = await connect("app:read");
      assert.deepEqual(
        await errorOf(
          await refresh(clientId, tokens.refresh_token, {
            scope: "app:read app:write",
          }),
        ),
        { status: 400, error: "invalid_scope" },
      );
      const rotated = await (
        await refresh(clientId, tokens.refresh_token)
      ).json();
      assert.ok(oauth.principalForAccessToken(rotated.access_token, now));
      assert.equal((await refresh(clientId, tokens.refresh_token)).status, 400);
      assert.equal(
        oauth.principalForAccessToken(rotated.access_token, now),
        undefined,
      );
    });

    test("refreshing never extends a connection past 90 days", async () => {
      const { connect, refresh } = setup(storedTimes);
      const { clientId, tokens } = await connect();
      const late = now + GRANT_TTL - 60_000;
      const last = await (
        await refresh(clientId, tokens.refresh_token, {}, late)
      ).json();
      assert.equal(last.expires_in, 60);
      assert.equal(
        (await refresh(clientId, last.refresh_token, {}, now + GRANT_TTL))
          .status,
        400,
      );
    });

    test("consent belongs to the person who opened it, once, for ten minutes", async () => {
      const { oauth, ask } = setup(storedTimes);
      const { requestId } = await ask();
      assert.equal(
        oauth.finishAuthorization(requestId, bob, true, now),
        undefined,
      );
      const denied = new URL(
        oauth.finishAuthorization(requestId, alice, false, now)!,
      );
      assert.equal(denied.searchParams.get("error"), "access_denied");
      assert.equal(denied.searchParams.get("code"), null);
      assert.equal(
        oauth.finishAuthorization(requestId, alice, true, now),
        undefined,
      );
      const stale = await ask();
      assert.equal(
        oauth.finishAuthorization(
          stale.requestId,
          alice,
          true,
          now + PENDING_TTL,
        ),
        undefined,
      );
    });

    test("the member, the app or an operator can end a connection", async () => {
      const { oauth, conn, form, connect } = setup(storedTimes);
      const live = (token: string) =>
        oauth.principalForAccessToken(token, now) !== undefined;

      const byMember = (await connect()).tokens.access_token;
      const { grantId } = oauth.principalForAccessToken(byMember, now)!;
      assert.equal(oauth.disconnect(grantId, bob, now), false);
      assert.equal(live(byMember), true);
      assert.equal(oauth.disconnect(grantId, alice, now), true);
      assert.equal(live(byMember), false);

      const byApp = await connect();
      const revoke = (values: Record<string, string>) =>
        oauth.revoke(form(values), now);
      const other = await connect();
      await revoke({
        client_id: other.clientId,
        token: byApp.tokens.refresh_token,
      });
      assert.equal(live(byApp.tokens.access_token), true);
      const response = await revoke({
        client_id: byApp.clientId,
        token: byApp.tokens.refresh_token,
      });
      assert.equal(response.status, 200);
      assert.equal(live(byApp.tokens.access_token), false);

      assert.equal(
        revokeConnections(conn, storedTimes, ["--subject", bob], now),
        "Revoked 0 MCP connections.",
      );
      assert.equal(
        revokeConnections(conn, storedTimes, ["--subject", alice], now),
        "Revoked 1 MCP connection.",
      );
      assert.equal(live(other.tokens.access_token), false);
      for (const args of [
        [],
        ["--subject"],
        ["--subject", "alice"],
        ["--all", alice],
        ["--subject", alice, "--all"],
      ])
        assert.throws(
          () => revokeConnections(conn, storedTimes, args, now),
          /Usage/,
        );
    });

    test("rate limits refill, and cleanup keeps replay detection", async () => {
      const { oauth, conn, client, connect, exchange } = setup(storedTimes);
      const take = (at: number) => oauth.takeRateToken("bucket", 1, 1000, at);
      assert.deepEqual(
        [take(now), take(now), take(now + 999), take(now + 1000)],
        [true, false, false, true],
      );
      const connected = await connect();
      const unused = await client();
      oauth.sweep(now + UNUSED_CLIENT_TTL);
      const clients = conn
        .prepare("SELECT client_id FROM oauth_clients")
        .pluck()
        .all();
      assert.ok(clients.includes(connected.clientId));
      assert.ok(!clients.includes(unused));
      const later = now + UNUSED_CLIENT_TTL;
      assert.equal(oauth.listConnections(alice, later).length, 1);
      await exchange(connected, {}, later);
      assert.equal(oauth.listConnections(alice, later).length, 0);
      oauth.sweep(now + 2 * GRANT_TTL);
      assert.equal(
        conn.prepare("SELECT count(*) FROM oauth_grants").pluck().get(),
        0,
      );
    });
  });

test("the sign-in page refuses bad requests without redirecting to strangers", async () => {
  const { oauth, client, params, pkce } = setup("iso");
  const clientId = await client();
  const start = (extra: Record<string, string>) =>
    oauth.startAuthorization(
      params(clientId, pkce().challenge, extra),
      alice,
      now,
    );
  const strangers: Record<string, string>[] = [
    { client_id: "unknown" },
    { redirect_uri: "https://attacker.example/cb" },
  ];
  for (const extra of strangers) assert.equal(start(extra).kind, "error");
  for (const [extra, expected] of [
    [{ code_challenge_method: "plain" }, "invalid_request"],
    [{ code_challenge: "short" }, "invalid_request"],
    [{ state: "x".repeat(1025) }, "invalid_request"],
    [{ response_type: "token" }, "unsupported_response_type"],
    [{ resource: "https://other.suite.test/mcp" }, "invalid_target"],
    [{ scope: "app:read admin" }, "invalid_scope"],
  ] as const) {
    const view = start(extra as Record<string, string>);
    assert.equal(view.kind, "redirect");
    if (view.kind === "redirect")
      assert.equal(new URL(view.location).searchParams.get("error"), expected);
  }
  const repeated = params(clientId, pkce().challenge);
  repeated.append("client_id", clientId);
  assert.equal(oauth.startAuthorization(repeated, alice, now).kind, "error");
});

test("registration accepts only public clients with safe redirects", async () => {
  const { oauth, registration, post } = setup("iso");
  const status = async (body: unknown) =>
    errorOf(await oauth.register(registration(body), now));
  const metadata = { status: 400, error: "invalid_client_metadata" };
  for (const body of [
    "{",
    "null",
    {},
    { redirect_uris: [] },
    { redirect_uris: [1] },
    { redirect_uris: Array(6).fill(callback) },
    { redirect_uris: [callback], client_name: 1 },
    { redirect_uris: [callback], grant_types: ["client_credentials"] },
    { redirect_uris: [callback], response_types: ["token"] },
    { redirect_uris: [callback], client_name: "x".repeat(20_000) },
  ])
    assert.deepEqual(await status(body), metadata);
  assert.deepEqual(
    await status({ redirect_uris: ["http://outside.example/cb"] }),
    { status: 400, error: "invalid_redirect_uri" },
  );
  assert.deepEqual(
    await errorOf(await oauth.register(post("register", "{}", "text/plain"))),
    metadata,
  );
  const unnamed = await oauth.register(
    registration({ redirect_uris: [callback, callback] }),
    now,
  );
  const client = await unnamed.json();
  assert.equal(client.client_name, "Unnamed app");
  assert.deepEqual(client.redirect_uris, [callback]);
  assert.equal(client.token_endpoint_auth_method, "none");
  assert.equal(unnamed.headers.get("cache-control"), "no-store");
});

test("the token endpoint refuses malformed requests", async () => {
  const { oauth, connect, form, post } = setup("iso");
  const { clientId } = await connect();
  const send = async (values: Record<string, string> | string[][]) =>
    errorOf(await oauth.token(form(values), now));
  assert.deepEqual(await send({ client_id: "unknown" }), {
    status: 401,
    error: "invalid_client",
  });
  assert.deepEqual(
    await send({ client_id: clientId, grant_type: "password" }),
    {
      status: 400,
      error: "unsupported_grant_type",
    },
  );
  assert.deepEqual(
    await send({ client_id: clientId, resource: "https://other.test/mcp" }),
    { status: 400, error: "invalid_target" },
  );
  for (const values of [
    {},
    { client_id: clientId, grant_type: "authorization_code" },
    [
      ["client_id", clientId],
      ["client_id", clientId],
    ],
    { client_id: clientId, padding: "x".repeat(20_000) },
  ])
    assert.deepEqual(await send(values as Record<string, string>), {
      status: 400,
      error: "invalid_request",
    });
  assert.equal(
    (await oauth.token(post("token", "{}", "application/json"), now)).status,
    400,
  );
});

test("registration is limited per address, as the last proxy saw it", async () => {
  const { oauth, registration } = setup("iso");
  const from = (ip: string) =>
    oauth.register(registration({ redirect_uris: [callback] }, ip), now);
  for (let count = 0; count < 10; count++)
    assert.equal((await from(`${count}, 10.0.0.9`)).status, 201);
  const limited = await from("spoofed, 10.0.0.9");
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "360");
  assert.equal((await from("10.0.0.10")).status, 201);
});

test("metadata describes this app and nothing else", async () => {
  const { oauth } = setup("iso");
  const resource = oauth.protectedResourceMetadata();
  assert.equal(resource.headers.get("cache-control"), "public, max-age=300");
  assert.deepEqual(await resource.json(), {
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: ["app:read", "app:write"],
    bearer_methods_supported: ["header"],
    resource_name: "Hawk Test",
  });
  const server = await oauth.authorizationServerMetadata().json();
  assert.equal(server.issuer, base);
  assert.equal(server.registration_endpoint, `${base}/oauth/register`);
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(oauth.parseScope(null), ["app:read", "app:write"]);
  assert.deepEqual(oauth.parseScope("app:write app:read"), [
    "app:read",
    "app:write",
  ]);
  assert.equal(oauth.parseScope("app:read nope"), undefined);
});

test("bearer tokens are read only from a well-formed header", async () => {
  const { oauth, connect } = setup("iso");
  const { tokens } = await connect();
  const principal = (authorization?: string) =>
    oauth.oauthPrincipal(
      new Request(`${base}/mcp`, {
        headers: authorization ? { authorization } : {},
      }),
      now,
    );
  assert.equal(principal(`Bearer ${tokens.access_token}`)?.subject, alice);
  for (const value of [
    undefined,
    tokens.access_token,
    `Bearer ${tokens.refresh_token}`,
    `Bearer ${tokens.access_token} extra`,
    "Bearer hxk_at_unknown",
  ])
    assert.equal(principal(value), undefined);
  const challenge = (headers: Record<string, string>) =>
    oauth.signInChallenge(new Request(`${base}/mcp`, { headers }));
  assert.equal(
    challenge({}),
    `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="app:read app:write"`,
  );
  assert.match(
    challenge({ authorization: "Bearer x" }),
    /error="invalid_token"$/,
  );
});

test("turned off, every public endpoint answers what the app chose", async () => {
  const { oauth, form, registration, turnOff } = setup("iso");
  turnOff();
  for (const response of [
    oauth.protectedResourceMetadata(),
    oauth.authorizationServerMetadata(),
    await oauth.register(registration({ redirect_uris: [callback] })),
    await oauth.token(form({})),
    await oauth.revoke(form({})),
  ])
    assert.equal(response.status, 404);
});

test("an unexpected error is logged, and its message never reaches the client", async () => {
  const { oauth, form, errors, breakDatabase } = setup("iso");
  breakDatabase();
  const response = await oauth.token(form({}));
  assert.equal(response.status, 500);
  assert.ok(!(await response.text()).includes("secret"));
  assert.equal(errors.length, 1);
});

test("redirects are HTTPS or loopback, and only a loopback port may differ", () => {
  for (const invalid of [
    "http://outside.example/cb",
    "https://user:pass@client.example/cb",
    "myapp://cb",
    "https://client.example/cb#fragment",
    "not a url",
    `https://client.example/${"x".repeat(2048)}`,
  ])
    assert.equal(validRedirectUri(invalid), false, invalid);
  assert.ok(validRedirectUri("https://client.example/cb"));
  assert.ok(validRedirectUri("http://[::1]:5000/cb"));
  assert.ok(redirectMatches([callback], "http://127.0.0.1:54321/callback"));
  for (const other of [
    "http://localhost:34567/callback",
    "http://127.0.0.1:34567/other",
    "http://127.0.0.1:34567/callback?x=1",
  ])
    assert.ok(!redirectMatches([callback], other));
  assert.ok(
    !redirectMatches(["https://a.example/cb"], "https://a.example:8443/cb"),
  );
  assert.equal(redirectLabel("https://claude.ai/cb"), "claude.ai");
});
