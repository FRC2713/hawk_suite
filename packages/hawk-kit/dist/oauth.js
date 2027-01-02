import { redirectLabel, redirectMatches, validRedirectUri, } from "./redirect-uris.js";
import { createStore } from "./oauth-store.js";
export { redirectLabel, redirectMatches, validRedirectUri };
export { ACCESS_TTL, CODE_TTL, GRANT_TTL, PENDING_TTL, UNUSED_CLIENT_TTL, newSecret, sha256, } from "./oauth-store.js";
class OAuthError extends Error {
    status;
    error;
    headers;
    constructor(status, error, description, headers = {}) {
        super(description);
        this.status = status;
        this.error = error;
        this.headers = headers;
    }
}
const json = (value, status = 200, headers = {}) => Response.json(value, {
    status,
    headers: { "cache-control": "no-store", pragma: "no-cache", ...headers },
});
const MAX_BODY = 16_384;
/** Reads a body of the expected type, and stops as soon as it is too large. */
async function readBody(request, type, error) {
    const sent = request.headers.get("content-type")?.split(";")[0]?.trim();
    if (sent?.toLowerCase() !== type)
        throw new OAuthError(400, error, `Use ${type}.`);
    const chunks = [];
    let size = 0;
    for await (const chunk of request.body ?? []) {
        size += chunk.byteLength;
        if (size > MAX_BODY)
            throw new OAuthError(400, error, "The request body is too large.");
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}
/** RFC 6749 form bodies. Repeated parameters are refused. */
async function readForm(request) {
    const form = new URLSearchParams(await readBody(request, "application/x-www-form-urlencoded", "invalid_request"));
    if (new Set(form.keys()).size !== [...form.keys()].length)
        throw new OAuthError(400, "invalid_request", "Send each parameter once.");
    return form;
}
function required(form, name) {
    const value = form.get(name);
    if (!value || value.length > 2048)
        throw new OAuthError(400, "invalid_request", `${name} is required.`);
    return value;
}
/** The registration fields this server reads (RFC 7591 section 2). */
function parseRegistration(text) {
    const invalid = () => new OAuthError(400, "invalid_client_metadata", "Send JSON with redirect_uris as an array of one to five URLs.");
    let body;
    try {
        body = JSON.parse(text);
    }
    catch {
        throw invalid();
    }
    if (typeof body !== "object" || body === null)
        throw invalid();
    const fields = body;
    const strings = (value) => {
        if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
            throw invalid();
        return value;
    };
    const redirectUris = strings(fields.redirect_uris);
    const { client_name: name } = fields;
    if (redirectUris.length < 1 || redirectUris.length > 5)
        throw invalid();
    if (name !== undefined && typeof name !== "string")
        throw invalid();
    return {
        redirectUris,
        clientName: name?.replace(/\s+/g, " ").trim().slice(0, 100) || "Unnamed app",
        grantTypes: strings(fields.grant_types ?? []),
        responseTypes: strings(fields.response_types ?? []),
    };
}
/** Behind Caddy, X-Forwarded-For holds only the peer Caddy saw. */
const clientIp = (request) => request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || "direct";
/** MCP OAuth for one app: OAuth 2.1 with PKCE, public clients only, for the
 * app's own /mcp and nothing else. Hawk Suite's gateway signs the person in; this
 * issues tokens to someone the gateway has already identified. */
export function createOAuth(options) {
    const { appName, appUrl, unavailable, onError } = options;
    const store = createStore(options);
    const oauthScopes = Object.keys(options.scopes);
    const issuer = () => new URL(appUrl()).origin;
    const mcpResource = () => `${issuer()}/mcp`;
    const resourceMetadataUrl = () => `${issuer()}/.well-known/oauth-protected-resource/mcp`;
    /** Every scope when none is asked for. Undefined when one is unknown. */
    function parseScope(value) {
        const requested = new Set(value?.split(" ").filter(Boolean));
        if (requested.size === 0)
            return [...oauthScopes];
        const known = oauthScopes.filter((scope) => requested.has(scope));
        return known.length === requested.size ? known : undefined;
    }
    // The authorization endpoint's logic. The consent page calls these; the
    // gateway has already signed the person in.
    /** Sends the result back to the client, with RFC 9207's iss parameter. */
    function back(redirectUri, values) {
        const url = new URL(redirectUri);
        for (const [key, value] of Object.entries(values))
            if (value !== null)
                url.searchParams.set(key, value);
        url.searchParams.set("iss", issuer());
        return url.href;
    }
    function startAuthorization(params, subject, now = Date.now()) {
        const stop = (message) => ({
            kind: "error",
            status: 400,
            message,
        });
        if (new Set(params.keys()).size !== [...params.keys()].length)
            return stop("This sign-in link repeats a parameter. Start again from the app.");
        // Until the client and redirect URI check out, never redirect anywhere.
        const client = store.findClient(params.get("client_id") ?? "");
        if (!client)
            return stop(`${appName} doesn't recognize this app. Remove the connection in the app and add it again.`);
        const redirectUri = params.get("redirect_uri") ?? "";
        if (!redirectMatches(client.redirectUris, redirectUri))
            return stop("This app asked to return to an address it didn't register.");
        const state = params.get("state");
        const fail = (error, description) => ({
            kind: "redirect",
            location: back(redirectUri, {
                error,
                error_description: description,
                state,
            }),
        });
        if (state !== null && state.length > 1024)
            return fail("invalid_request", "state is too long.");
        if (params.get("response_type") !== "code")
            return fail("unsupported_response_type", "Use response_type=code.");
        if (params.get("code_challenge_method") !== "S256")
            return fail("invalid_request", "PKCE with S256 is required.");
        const codeChallenge = params.get("code_challenge") ?? "";
        if (!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge))
            return fail("invalid_request", "code_challenge must be an S256 value.");
        const resource = params.get("resource");
        if (resource !== null && resource !== mcpResource())
            return fail("invalid_target", `Request access to ${mcpResource()}.`);
        const scope = parseScope(params.get("scope"));
        if (!scope)
            return fail("invalid_scope", `Members can grant only ${oauthScopes.join(", ")}.`);
        const requestId = store.insertPending({
            clientId: client.clientId,
            subject,
            redirectUri,
            codeChallenge,
            scope,
            state,
        }, now);
        return {
            kind: "consent",
            requestId,
            clientName: client.clientName,
            redirectLabel: redirectLabel(redirectUri),
            scope,
        };
    }
    /** Approves or denies a pending request, and returns where to send the browser.
     * Undefined when it expired or belongs to someone else. */
    function finishAuthorization(requestId, subject, approve, now = Date.now()) {
        const pending = store.takePending(requestId, subject, now);
        if (!pending)
            return undefined;
        if (!approve)
            return back(pending.redirectUri, {
                error: "access_denied",
                error_description: "The member declined.",
                state: pending.state,
            });
        const code = store.approvePending(pending, now);
        return back(pending.redirectUri, { code, state: pending.state });
    }
    // Public endpoints for MCP clients. The gateway passes these through without a
    // session, so each one stands on its own checks.
    const failed = (error) => {
        if (error instanceof OAuthError)
            return json({ error: error.error, error_description: error.message }, error.status, error.headers);
        onError(error);
        return json({
            error: "server_error",
            error_description: "The request could not be answered.",
        }, 500);
    };
    const answer = async (work) => {
        try {
            return unavailable() ?? (await work());
        }
        catch (error) {
            return failed(error);
        }
    };
    const metadata = (values) => {
        try {
            return (unavailable() ??
                Response.json(values(), {
                    headers: { "cache-control": "public, max-age=300" },
                }));
        }
        catch (error) {
            return failed(error);
        }
    };
    function limit(request, kind, capacity, refillMs, now) {
        const bucket = `${kind}:${clientIp(request)}`;
        if (!store.takeRateToken(bucket, capacity, refillMs, now))
            throw new OAuthError(429, "temporarily_unavailable", "Too many requests. Wait a few minutes and try again.", { "retry-after": String(Math.ceil(refillMs / 1000)) });
    }
    function publicClient(form) {
        const client = store.findClient(required(form, "client_id"));
        if (!client)
            throw new OAuthError(401, "invalid_client", "Register this client again.");
        return client;
    }
    /** RFC 9728. Serve it at the root and at the /mcp-suffixed path. */
    const protectedResourceMetadata = () => metadata(() => ({
        resource: mcpResource(),
        authorization_servers: [issuer()],
        scopes_supported: oauthScopes,
        bearer_methods_supported: ["header"],
        resource_name: appName,
    }));
    /** RFC 8414. */
    const authorizationServerMetadata = () => metadata(() => {
        const base = issuer();
        return {
            issuer: base,
            authorization_endpoint: `${base}/oauth/authorize`,
            token_endpoint: `${base}/oauth/token`,
            registration_endpoint: `${base}/oauth/register`,
            revocation_endpoint: `${base}/oauth/revoke`,
            scopes_supported: oauthScopes,
            response_types_supported: ["code"],
            response_modes_supported: ["query"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
            revocation_endpoint_auth_methods_supported: ["none"],
            authorization_response_iss_parameter_supported: true,
        };
    });
    /** RFC 7591 dynamic registration, public clients only. */
    const register = (request, now = Date.now()) => answer(async () => {
        limit(request, "register", 10, 6 * 60_000, now);
        store.sweep(now);
        const fields = parseRegistration(await readBody(request, "application/json", "invalid_client_metadata"));
        if (!fields.redirectUris.every(validRedirectUri))
            throw new OAuthError(400, "invalid_redirect_uri", "Redirect URIs must use HTTPS, or HTTP on a loopback address, with no fragment.");
        if (fields.grantTypes.some((type) => type !== "authorization_code" && type !== "refresh_token") ||
            fields.responseTypes.some((type) => type !== "code"))
            throw new OAuthError(400, "invalid_client_metadata", "Only the authorization_code and refresh_token grants are supported.");
        const client = store.insertClient(fields.clientName, [...new Set(fields.redirectUris)], now);
        return json({
            client_id: client.clientId,
            client_id_issued_at: Math.floor(now / 1000),
            client_name: client.clientName,
            redirect_uris: client.redirectUris,
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
        }, 201);
    });
    const token = (request, now = Date.now()) => answer(async () => {
        limit(request, "token", 60, 1000, now);
        const form = await readForm(request);
        const client = publicClient(form);
        const resource = form.get("resource");
        if (resource !== null && resource !== mcpResource())
            throw new OAuthError(400, "invalid_target", `This server issues tokens only for ${mcpResource()}.`);
        let result;
        switch (form.get("grant_type")) {
            case "authorization_code":
                result = store.exchangeCode({
                    code: required(form, "code"),
                    clientId: client.clientId,
                    redirectUri: required(form, "redirect_uri"),
                    verifier: required(form, "code_verifier"),
                }, now);
                break;
            case "refresh_token": {
                const scope = form.has("scope")
                    ? parseScope(form.get("scope"))
                    : null;
                if (scope === undefined)
                    throw new OAuthError(400, "invalid_scope", "Unknown scope.");
                result = store.refreshTokens({
                    refreshToken: required(form, "refresh_token"),
                    clientId: client.clientId,
                    scope,
                }, now);
                break;
            }
            default:
                throw new OAuthError(400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
        }
        if ("error" in result)
            throw new OAuthError(400, result.error, result.description);
        return json(result);
    });
    /** RFC 7009. Always 200 for a known client, whatever the token was. */
    const revoke = (request, now = Date.now()) => answer(async () => {
        limit(request, "token", 60, 1000, now);
        const form = await readForm(request);
        const client = publicClient(form);
        store.revokeToken(required(form, "token"), client.clientId, now);
        return new Response(null, {
            status: 200,
            headers: { "cache-control": "no-store" },
        });
    });
    /** The member behind an access token in an Authorization header. Undefined
     * when there is none, or it has expired or been revoked. */
    const oauthPrincipal = (request, now = Date.now()) => {
        const [, sent] = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(request.headers.get("authorization") ?? "") ?? [];
        return sent?.startsWith(`${options.tokenPrefix}_at_`)
            ? store.principalForAccessToken(sent, now)
            : undefined;
    };
    /** WWW-Authenticate for a 401 from /mcp. It tells the client where to sign in
     * (RFC 9728 section 5.1), and whether the token it sent was refused. */
    const signInChallenge = (request) => `Bearer resource_metadata="${resourceMetadataUrl()}", scope="${oauthScopes.join(" ")}"` +
        (request.headers.has("authorization") ? ', error="invalid_token"' : "");
    return {
        audit: store.audit,
        authorizationServerMetadata,
        disconnect: store.disconnect,
        finishAuthorization,
        issuer,
        listConnections: store.listConnections,
        mcpResource,
        oauthPrincipal,
        oauthScopes,
        parseScope,
        principalForAccessToken: store.principalForAccessToken,
        protectedResourceMetadata,
        register,
        resourceMetadataUrl,
        revoke,
        revokeGrants: store.revokeGrants,
        signInChallenge,
        startAuthorization,
        sweep: store.sweep,
        takeRateToken: store.takeRateToken,
        token,
    };
}
/** The `oauth:revoke` command, for a script that opens the database itself:
 * `--subject slack:<team>:<user>` or `--all`. Returns what to print. */
export function revokeConnections(database, storedTimes, args, now = Date.now()) {
    const [flag, subject, ...rest] = args;
    const everyone = flag === "--all" && subject === undefined;
    const one = flag === "--subject" &&
        /^slack:T[A-Z0-9]+:[UW][A-Z0-9]+$/.test(subject ?? "");
    if (rest.length || !(everyone || one))
        throw new Error("Usage: npm run oauth:revoke -- --subject slack:<team>:<user> | --all");
    const { revokeGrants } = createStore({
        database: () => database,
        storedTimes,
        tokenPrefix: "",
        clientPrefix: "",
    });
    const count = revokeGrants(everyone ? null : subject, now);
    return `Revoked ${count} MCP connection${count === 1 ? "" : "s"}.`;
}
