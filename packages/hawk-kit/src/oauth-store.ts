import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Database } from "./database.ts";

// SQL for MCP OAuth. Every secret is stored as a SHA-256 hash.

const minute = 60_000;
export const PENDING_TTL = 10 * minute;
export const CODE_TTL = minute;
export const ACCESS_TTL = 60 * minute;
/** Counted from approval; refreshing never extends it. Slack membership is
 * checked only at approval, so when someone leaves the team, revoke their
 * connections instead of waiting for this. */
export const GRANT_TTL = 90 * 24 * 60 * minute;
export const UNUSED_CLIENT_TTL = 24 * 60 * minute;

export type StoreOptions = {
  database: () => Database;
  /** Starts every secret this app issues, such as "hsk" for hsk_at_…. */
  tokenPrefix: string;
  /** Starts every client id, such as "hsc". */
  clientPrefix: string;
  /** How the app's oauth_* tables store times: Unix milliseconds in INTEGER
   * columns, or ISO 8601 in TEXT. It must match the app's migration. */
  storedTimes: "milliseconds" | "iso";
};

export type Client = {
  clientId: string;
  clientName: string;
  redirectUris: string[];
};
export type Pending<Scope extends string> = {
  clientId: string;
  subject: string;
  redirectUri: string;
  codeChallenge: string;
  scope: Scope[];
  state: string | null;
};
export type Tokens = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
};
export type TokenFailure = {
  error: "invalid_grant" | "invalid_target" | "invalid_scope";
  description: string;
};
export type OAuthPrincipal<Scope extends string = string> = {
  subject: string;
  scope: Scope[];
  clientId: string;
  grantId: number;
};
/** Times are Unix milliseconds, however the app stores them. */
export type Connection<Scope extends string = string> = {
  grantId: number;
  clientName: string;
  redirectUri: string;
  scope: Scope[];
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
};
export type AuditFields = {
  subject?: string;
  clientId?: string;
  grantId?: number;
  detail?: string;
};

type Time = string | number;
type GrantRow = {
  id: number;
  client_id: string;
  subject: string;
  scope: string;
  expires_at: Time;
  revoked_at: Time | null;
};

export const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");
/** A 256-bit random secret with a readable prefix. */
export const newSecret = (prefix: string): string =>
  prefix + randomBytes(32).toString("base64url");

function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const computed = Buffer.from(
    createHash("sha256").update(verifier).digest("base64url"),
  );
  const expected = Buffer.from(challenge);
  return (
    computed.length === expected.length && timingSafeEqual(computed, expected)
  );
}

export function createStore<Scope extends string>(options: StoreOptions) {
  const { database: db, tokenPrefix, clientPrefix } = options;
  const stored = (time: number): Time =>
    options.storedTimes === "iso" ? new Date(time).toISOString() : time;
  const millis = (time: Time): number =>
    typeof time === "number" ? time : Date.parse(time);
  const atomically = <T>(work: () => T): T =>
    db().transaction(work).immediate();
  const get = <Row>(sql: string, ...values: unknown[]) =>
    db()
      .prepare(sql)
      .get(...values) as Row | undefined;
  const all = <Row>(sql: string, ...values: unknown[]) =>
    db()
      .prepare(sql)
      .all(...values) as Row[];
  const run = (sql: string, ...values: unknown[]) =>
    db()
      .prepare(sql)
      .run(...values);
  const scopes = (value: string) => value.split(" ") as Scope[];

  function audit(event: string, now: number, fields: AuditFields = {}): void {
    run(
      "INSERT INTO oauth_audit (at,event,subject,client_id,grant_id,detail) VALUES (?,?,?,?,?,?)",
      stored(now),
      event,
      fields.subject ?? null,
      fields.clientId ?? null,
      fields.grantId ?? null,
      fields.detail ?? null,
    );
  }

  function insertClient(
    clientName: string,
    redirectUris: string[],
    now: number,
  ): Client {
    const clientId = newSecret(`${clientPrefix}_`);
    run(
      "INSERT INTO oauth_clients (client_id,client_name,redirect_uris,created_at) VALUES (?,?,?,?)",
      clientId,
      clientName,
      JSON.stringify(redirectUris),
      stored(now),
    );
    return { clientId, clientName, redirectUris };
  }

  function findClient(clientId: string): Client | undefined {
    const row = get<{
      client_id: string;
      client_name: string;
      redirect_uris: string;
    }>(
      "SELECT client_id,client_name,redirect_uris FROM oauth_clients WHERE client_id=?",
      clientId,
    );
    return (
      row && {
        clientId: row.client_id,
        clientName: row.client_name,
        redirectUris: JSON.parse(row.redirect_uris) as string[],
      }
    );
  }

  /** Returns the request id the consent form posts back. */
  function insertPending(pending: Pending<Scope>, now: number): string {
    const id = newSecret("");
    run(
      "INSERT INTO oauth_pending (id_hash,client_id,subject,redirect_uri,code_challenge,scope,state,expires_at) VALUES (?,?,?,?,?,?,?,?)",
      sha256(id),
      pending.clientId,
      pending.subject,
      pending.redirectUri,
      pending.codeChallenge,
      pending.scope.join(" "),
      pending.state,
      stored(now + PENDING_TTL),
    );
    return id;
  }

  /** Removes and returns a live request, only for the person who opened it. */
  const takePending = (id: string, subject: string, now: number) =>
    atomically((): Pending<Scope> | undefined => {
      const row = get<{
        client_id: string;
        subject: string;
        redirect_uri: string;
        code_challenge: string;
        scope: string;
        state: string | null;
      }>(
        "SELECT client_id,subject,redirect_uri,code_challenge,scope,state FROM oauth_pending WHERE id_hash=? AND subject=? AND expires_at>?",
        sha256(id),
        subject,
        stored(now),
      );
      if (!row) return undefined;
      run("DELETE FROM oauth_pending WHERE id_hash=?", sha256(id));
      return {
        clientId: row.client_id,
        subject: row.subject,
        redirectUri: row.redirect_uri,
        codeChallenge: row.code_challenge,
        scope: scopes(row.scope),
        state: row.state,
      };
    });

  /** Creates the grant and its one-use code. Returns the code. */
  function approvePending(pending: Pending<Scope>, now: number): string {
    const code = newSecret(`${tokenPrefix}_ac_`);
    atomically(() => {
      const grantId = Number(
        run(
          "INSERT INTO oauth_grants (client_id,subject,redirect_uri,scope,created_at,expires_at) VALUES (?,?,?,?,?,?)",
          pending.clientId,
          pending.subject,
          pending.redirectUri,
          pending.scope.join(" "),
          stored(now),
          stored(now + GRANT_TTL),
        ).lastInsertRowid,
      );
      run(
        "UPDATE oauth_clients SET first_granted_at=? WHERE client_id=? AND first_granted_at IS NULL",
        stored(now),
        pending.clientId,
      );
      run(
        "INSERT INTO oauth_codes (code_hash,grant_id,redirect_uri,code_challenge,expires_at) VALUES (?,?,?,?,?)",
        sha256(code),
        grantId,
        pending.redirectUri,
        pending.codeChallenge,
        stored(now + CODE_TTL),
      );
      audit("grant_created", now, {
        subject: pending.subject,
        clientId: pending.clientId,
        grantId,
        detail: pending.scope.join(" "),
      });
    });
    return code;
  }

  const grantById = (id: number) =>
    get<GrantRow>(
      "SELECT id,client_id,subject,scope,expires_at,revoked_at FROM oauth_grants WHERE id=?",
      id,
    );
  const grantLive = (grant: GrantRow, now: number) =>
    grant.revoked_at === null && millis(grant.expires_at) > now;
  const auditFields = (grant: GrantRow): AuditFields => ({
    subject: grant.subject,
    clientId: grant.client_id,
    grantId: grant.id,
  });

  function revokeGrant(grant: GrantRow, now: number, event: string): void {
    const { changes } = run(
      "UPDATE oauth_grants SET revoked_at=? WHERE id=? AND revoked_at IS NULL",
      stored(now),
      grant.id,
    );
    run("DELETE FROM oauth_tokens WHERE grant_id=?", grant.id);
    if (changes) audit(event, now, auditFields(grant));
  }

  function issueTokens(grant: GrantRow, now: number): Tokens {
    const access = newSecret(`${tokenPrefix}_at_`);
    const refresh = newSecret(`${tokenPrefix}_rt_`);
    const accessExpires = Math.min(now + ACCESS_TTL, millis(grant.expires_at));
    const insert =
      "INSERT INTO oauth_tokens (token_hash,grant_id,kind,expires_at) VALUES (?,?,?,?)";
    run(insert, sha256(access), grant.id, "access", stored(accessExpires));
    run(insert, sha256(refresh), grant.id, "refresh", grant.expires_at);
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.max(1, Math.floor((accessExpires - now) / 1000)),
      refresh_token: refresh,
      scope: grant.scope,
    };
  }

  const exchangeCode = (
    input: {
      code: string;
      clientId: string;
      redirectUri: string;
      verifier: string;
    },
    now: number,
  ) =>
    atomically((): Tokens | TokenFailure => {
      const invalid: TokenFailure = {
        error: "invalid_grant",
        description: "The authorization code is invalid or expired.",
      };
      const row = get<{
        grant_id: number;
        redirect_uri: string;
        code_challenge: string;
        expires_at: Time;
        used_at: Time | null;
      }>(
        "SELECT grant_id,redirect_uri,code_challenge,expires_at,used_at FROM oauth_codes WHERE code_hash=?",
        sha256(input.code),
      );
      const grant = row && grantById(row.grant_id);
      if (!grant) return invalid;
      if (row.used_at !== null) {
        // RFC 6749 section 4.1.2: a replayed code revokes what it issued.
        revokeGrant(grant, now, "code_replayed");
        return invalid;
      }
      run(
        "UPDATE oauth_codes SET used_at=? WHERE code_hash=?",
        stored(now),
        sha256(input.code),
      );
      if (
        millis(row.expires_at) <= now ||
        !grantLive(grant, now) ||
        grant.client_id !== input.clientId ||
        row.redirect_uri !== input.redirectUri
      )
        return invalid;
      if (!pkceMatches(input.verifier, row.code_challenge))
        return {
          error: "invalid_grant",
          description: "The PKCE code verifier does not match.",
        };
      audit("tokens_issued", now, auditFields(grant));
      return issueTokens(grant, now);
    });

  const refreshTokens = (
    input: { refreshToken: string; clientId: string; scope: Scope[] | null },
    now: number,
  ) =>
    atomically((): Tokens | TokenFailure => {
      const invalid: TokenFailure = {
        error: "invalid_grant",
        description: "The refresh token is invalid or expired.",
      };
      const row = get<{
        grant_id: number;
        expires_at: Time;
        used_at: Time | null;
      }>(
        "SELECT grant_id,expires_at,used_at FROM oauth_tokens WHERE token_hash=? AND kind='refresh'",
        sha256(input.refreshToken),
      );
      const grant = row && grantById(row.grant_id);
      if (!grant || grant.client_id !== input.clientId) return invalid;
      if (row.used_at !== null) {
        // A rotated refresh token came back: assume it leaked.
        revokeGrant(grant, now, "refresh_replayed");
        return invalid;
      }
      if (millis(row.expires_at) <= now || !grantLive(grant, now))
        return invalid;
      const granted = scopes(grant.scope);
      if (input.scope?.some((scope) => !granted.includes(scope)))
        return {
          error: "invalid_scope",
          description: "A refresh cannot add access the grant does not have.",
        };
      run(
        "UPDATE oauth_tokens SET used_at=? WHERE token_hash=?",
        stored(now),
        sha256(input.refreshToken),
      );
      audit("tokens_refreshed", now, auditFields(grant));
      return issueTokens(grant, now);
    });

  /** RFC 7009. Unknown tokens and other clients' tokens are ignored silently. */
  const revokeToken = (token: string, clientId: string, now: number) =>
    atomically((): void => {
      const row = get<{ grant_id: number; kind: string }>(
        "SELECT grant_id,kind FROM oauth_tokens WHERE token_hash=?",
        sha256(token),
      );
      const grant = row && grantById(row.grant_id);
      if (!grant || grant.client_id !== clientId) return;
      if (row.kind === "refresh")
        revokeGrant(grant, now, "grant_revoked_by_client");
      else run("DELETE FROM oauth_tokens WHERE token_hash=?", sha256(token));
    });

  function principalForAccessToken(
    token: string,
    now: number,
  ): OAuthPrincipal<Scope> | undefined {
    const row = get<{
      id: number;
      client_id: string;
      subject: string;
      scope: string;
      last_used_at: Time | null;
    }>(
      `SELECT g.id,g.client_id,g.subject,g.scope,g.last_used_at
       FROM oauth_tokens t JOIN oauth_grants g ON g.id=t.grant_id
       WHERE t.token_hash=? AND t.kind='access' AND t.expires_at>?
         AND g.revoked_at IS NULL AND g.expires_at>?`,
      sha256(token),
      stored(now),
      stored(now),
    );
    if (!row) return undefined;
    // Last-used is for the connections page; a minute of precision is plenty.
    if (row.last_used_at === null || now - millis(row.last_used_at) > minute)
      run(
        "UPDATE oauth_grants SET last_used_at=? WHERE id=?",
        stored(now),
        row.id,
      );
    return {
      subject: row.subject,
      scope: scopes(row.scope),
      clientId: row.client_id,
      grantId: row.id,
    };
  }

  const listConnections = (subject: string, now: number): Connection<Scope>[] =>
    all<{
      id: number;
      client_name: string;
      redirect_uri: string;
      scope: string;
      created_at: Time;
      expires_at: Time;
      last_used_at: Time | null;
    }>(
      `SELECT g.id,c.client_name,g.redirect_uri,g.scope,g.created_at,g.expires_at,g.last_used_at
       FROM oauth_grants g JOIN oauth_clients c ON c.client_id=g.client_id
       WHERE g.subject=? AND g.revoked_at IS NULL AND g.expires_at>?
       ORDER BY g.created_at DESC`,
      subject,
      stored(now),
    ).map((row) => ({
      grantId: row.id,
      clientName: row.client_name,
      redirectUri: row.redirect_uri,
      scope: scopes(row.scope),
      createdAt: millis(row.created_at),
      expiresAt: millis(row.expires_at),
      lastUsedAt: row.last_used_at === null ? null : millis(row.last_used_at),
    }));

  /** A member disconnects one of their own clients. */
  const disconnect = (grantId: number, subject: string, now: number) =>
    atomically((): boolean => {
      const grant = grantById(grantId);
      if (!grant || grant.subject !== subject || !grantLive(grant, now))
        return false;
      revokeGrant(grant, now, "grant_revoked_by_member");
      return true;
    });

  /** Operator revocation, for one subject or everyone. Returns how many live
   * grants it ended. */
  const revokeGrants = (subject: string | null, now: number) =>
    atomically((): number => {
      const grants = all<GrantRow>(
        "SELECT id,client_id,subject,scope,expires_at,revoked_at FROM oauth_grants WHERE (? IS NULL OR subject=?) AND revoked_at IS NULL AND expires_at>?",
        subject,
        subject,
        stored(now),
      );
      for (const grant of grants)
        revokeGrant(grant, now, "grant_revoked_by_operator");
      return grants.length;
    });

  /** Token bucket for the public endpoints. Returns false when empty. */
  const takeRateToken = (
    bucket: string,
    capacity: number,
    refillMs: number,
    now: number,
  ) =>
    atomically((): boolean => {
      const row = get<{ tokens: number; updated_at: Time }>(
        "SELECT tokens,updated_at FROM oauth_rate_limits WHERE bucket=?",
        bucket,
      );
      const tokens = row
        ? Math.min(
            capacity,
            row.tokens + Math.max(0, now - millis(row.updated_at)) / refillMs,
          )
        : capacity;
      if (tokens < 1) return false;
      run(
        "INSERT INTO oauth_rate_limits (bucket,tokens,updated_at) VALUES (?,?,?) ON CONFLICT(bucket) DO UPDATE SET tokens=excluded.tokens,updated_at=excluded.updated_at",
        bucket,
        tokens - 1,
        stored(now),
      );
      return true;
    });

  /** Drops expired rows, old grants, and clients that never got a grant.
   * Audit rows stay. */
  const sweep = (now: number) =>
    atomically((): void => {
      run("DELETE FROM oauth_pending WHERE expires_at<=?", stored(now));
      run("DELETE FROM oauth_tokens WHERE expires_at<=?", stored(now));
      // Keep used codes until their grant goes, so a late replay still revokes.
      run(
        "DELETE FROM oauth_grants WHERE expires_at<=? OR revoked_at<=?",
        stored(now - GRANT_TTL),
        stored(now - GRANT_TTL),
      );
      run(
        "DELETE FROM oauth_clients WHERE first_granted_at IS NULL AND created_at<=?",
        stored(now - UNUSED_CLIENT_TTL),
      );
      run(
        "DELETE FROM oauth_rate_limits WHERE updated_at<=?",
        stored(now - UNUSED_CLIENT_TTL),
      );
    });

  return {
    approvePending,
    audit,
    disconnect,
    exchangeCode,
    findClient,
    insertClient,
    insertPending,
    listConnections,
    principalForAccessToken,
    refreshTokens,
    revokeGrants,
    revokeToken,
    sweep,
    takePending,
    takeRateToken,
  };
}
