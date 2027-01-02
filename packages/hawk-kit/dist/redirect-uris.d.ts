export declare function validRedirectUri(value: string): boolean;
/** Exact match, except that a loopback redirect may use any port. */
export declare function redirectMatches(registered: string[], requested: string): boolean;
/** What the consent page shows as the place the code goes. */
export declare function redirectLabel(value: string): string;
