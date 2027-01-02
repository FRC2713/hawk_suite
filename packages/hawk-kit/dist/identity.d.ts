/** The member Hawk Suite's gateway signed in. */
export type SuiteIdentity = {
    /** slack:<team>:<user> */
    subject: string;
    teamId: string;
    userId: string;
    /** Display only. Never authorize with a name or email. */
    name?: string;
    email?: string;
};
type HeaderValues = Headers | Record<string, string | string[] | undefined>;
/** Reads the gateway's identity headers. They are not signed: the gateway clears
 * whatever the caller sent, then sets them, so they mean something only when
 * nothing but the gateway can reach the app.
 *
 * Pass Node's `headersDistinct` where there is one. It keeps repeated headers
 * apart, and a repeated field is refused. */
export declare function readSuiteIdentity(headers: HeaderValues, expectedTeam: string): SuiteIdentity | undefined;
export {};
