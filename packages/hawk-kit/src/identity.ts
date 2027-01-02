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
export function readSuiteIdentity(
  headers: HeaderValues,
  expectedTeam: string,
): SuiteIdentity | undefined {
  const single = (name: string): string | undefined => {
    if (headers instanceof Headers) return headers.get(name) ?? undefined;
    const value = headers[name];
    if (Array.isArray(value)) return value.length === 1 ? value[0] : undefined;
    return value;
  };
  const subject = single("x-token-subject");
  const teamId = single("x-hawk-slack-team");
  const userId = single("x-hawk-slack-user");
  const roles = single("x-token-user-roles");
  if (!teamId || !/^T[A-Z0-9]+$/.test(teamId) || teamId !== expectedTeam)
    return undefined;
  if (!userId || !/^[UW][A-Z0-9]+$/.test(userId)) return undefined;
  if (subject !== `slack:${teamId}:${userId}`) return undefined;
  if (
    !roles ||
    roles.length > 2048 ||
    !/^[a-zA-Z0-9_:/.-]+(?: +[a-zA-Z0-9_:/.-]+)*$/.test(roles) ||
    !roles.split(/ +/).includes("suite/member")
  )
    return undefined;
  const display = (name: string): string | undefined => {
    const value = single(name)?.trim();
    if (!value || value.length > 256) return undefined;
    // Headers joins repeats with a comma, so one with a comma may be two.
    return headers instanceof Headers && value.includes(",")
      ? undefined
      : value;
  };
  return {
    subject,
    teamId,
    userId,
    name: display("x-token-user-name"),
    email: display("x-token-user-email"),
  };
}
