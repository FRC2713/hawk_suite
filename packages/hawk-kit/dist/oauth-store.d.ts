import type { Database } from "./database.ts";
export declare const PENDING_TTL: number;
export declare const CODE_TTL = 60000;
export declare const ACCESS_TTL: number;
/** Counted from approval; refreshing never extends it. Slack membership is
 * checked only at approval, so when someone leaves the team, revoke their
 * connections instead of waiting for this. */
export declare const GRANT_TTL: number;
export declare const UNUSED_CLIENT_TTL: number;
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
export declare const sha256: (value: string) => string;
/** A 256-bit random secret with a readable prefix. */
export declare const newSecret: (prefix: string) => string;
export declare function createStore<Scope extends string>(options: StoreOptions): {
    approvePending: (pending: Pending<Scope>, now: number) => string;
    audit: (event: string, now: number, fields?: AuditFields) => void;
    disconnect: (grantId: number, subject: string, now: number) => boolean;
    exchangeCode: (input: {
        code: string;
        clientId: string;
        redirectUri: string;
        verifier: string;
    }, now: number) => Tokens | TokenFailure;
    findClient: (clientId: string) => Client | undefined;
    insertClient: (clientName: string, redirectUris: string[], now: number) => Client;
    insertPending: (pending: Pending<Scope>, now: number) => string;
    listConnections: (subject: string, now: number) => Connection<Scope>[];
    principalForAccessToken: (token: string, now: number) => OAuthPrincipal<Scope> | undefined;
    refreshTokens: (input: {
        refreshToken: string;
        clientId: string;
        scope: Scope[] | null;
    }, now: number) => Tokens | TokenFailure;
    revokeGrants: (subject: string | null, now: number) => number;
    revokeToken: (token: string, clientId: string, now: number) => void;
    sweep: (now: number) => void;
    takePending: (id: string, subject: string, now: number) => Pending<Scope> | undefined;
    takeRateToken: (bucket: string, capacity: number, refillMs: number, now: number) => boolean;
};
