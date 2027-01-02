import { redirectLabel, redirectMatches, validRedirectUri } from "./redirect-uris.ts";
import type { Database } from "./database.ts";
import { type StoreOptions } from "./oauth-store.ts";
export { redirectLabel, redirectMatches, validRedirectUri };
export { ACCESS_TTL, CODE_TTL, GRANT_TTL, PENDING_TTL, UNUSED_CLIENT_TTL, newSecret, sha256, type AuditFields, type Connection, type OAuthPrincipal, } from "./oauth-store.ts";
export type { Database } from "./database.ts";
export type OAuthOptions<Scope extends string> = StoreOptions & {
    /** Shown to members and clients, such as "Hawk Shop". */
    appName: string;
    /** Every scope a member can grant, in display order, with its description. */
    scopes: Record<Scope, string>;
    /** The app's public address. It is its own authorization server. */
    appUrl: () => string;
    /** The answer when the endpoints can't serve, such as a 404 while MCP OAuth is
     * turned off. Checked on every request to a public endpoint. */
    unavailable: () => Response | undefined;
    /** Logs an unexpected error. The client only learns that something failed. */
    onError: (error: unknown) => void;
};
export type AuthorizeView<Scope extends string = string> = {
    kind: "error";
    status: number;
    message: string;
} | {
    kind: "redirect";
    location: string;
} | {
    kind: "consent";
    requestId: string;
    clientName: string;
    redirectLabel: string;
    scope: Scope[];
};
/** MCP OAuth for one app: OAuth 2.1 with PKCE, public clients only, for the
 * app's own /mcp and nothing else. Hawk Suite's gateway signs the person in; this
 * issues tokens to someone the gateway has already identified. */
export declare function createOAuth<const Scope extends string>(options: OAuthOptions<Scope>): {
    audit: (event: string, now: number, fields?: import("./oauth-store.ts").AuditFields) => void;
    authorizationServerMetadata: () => Response;
    disconnect: (grantId: number, subject: string, now: number) => boolean;
    finishAuthorization: (requestId: string, subject: string, approve: boolean, now?: number) => string | undefined;
    issuer: () => string;
    listConnections: (subject: string, now: number) => import("./oauth-store.ts").Connection<Scope>[];
    mcpResource: () => string;
    oauthPrincipal: (request: Request, now?: number) => import("./oauth-store.ts").OAuthPrincipal<Scope> | undefined;
    oauthScopes: Scope[];
    parseScope: (value: string | null) => Scope[] | undefined;
    principalForAccessToken: (token: string, now: number) => import("./oauth-store.ts").OAuthPrincipal<Scope> | undefined;
    protectedResourceMetadata: () => Response;
    register: (request: Request, now?: number) => Promise<Response>;
    resourceMetadataUrl: () => string;
    revoke: (request: Request, now?: number) => Promise<Response>;
    revokeGrants: (subject: string | null, now: number) => number;
    signInChallenge: (request: Request) => string;
    startAuthorization: (params: URLSearchParams, subject: string, now?: number) => AuthorizeView<Scope>;
    sweep: (now: number) => void;
    takeRateToken: (bucket: string, capacity: number, refillMs: number, now: number) => boolean;
    token: (request: Request, now?: number) => Promise<Response>;
};
/** The `oauth:revoke` command, for a script that opens the database itself:
 * `--subject slack:<team>:<user>` or `--all`. Returns what to print. */
export declare function revokeConnections(database: Database, storedTimes: StoreOptions["storedTimes"], args: string[], now?: number): string;
