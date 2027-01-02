# hawk-kit

Server code that Hawk Shop, Hawk Eye, Hawk CAD, Hawk Bot and Hawk Mod would
otherwise each keep a copy of. It has no dependencies and holds no credentials.

| Import                       | What it does                                                         | Used by             |
| ---------------------------- | -------------------------------------------------------------------- | ------------------- |
| `@frc2713/hawk-kit/oauth`    | OAuth for an app's `/mcp`: registration, consent, tokens, revocation | Shop, Eye, CAD, Bot |
| `@frc2713/hawk-kit/identity` | Reads the member the suite's gateway signed in                       | all five            |
| `@frc2713/hawk-kit/migrate`  | Applies `NNNN_name.sql` files to SQLite                              | Eye, CAD, Bot, Mod  |

Hawk Shop's migrations are Drizzle's. Hawk Mod has no OAuth server, and must
not use `/oauth`.

## Use it in an app

Add it at a commit that is on `main` here:

```json
"@frc2713/hawk-kit": "github:FRC2713/hawk_suite#<commit>::path:packages/hawk-kit"
```

npm fetches this with Git, which Node's slim images leave out. Install `git` and
`ca-certificates` in the Docker stages that run `npm ci`; the final image needs
neither.

```ts
import { createOAuth } from "@frc2713/hawk-kit/oauth";

export const oauth = createOAuth({
  appName: "Hawk Shop",
  tokenPrefix: "hsk",
  clientPrefix: "hsc",
  storedTimes: "iso",
  scopes: { "shop:read": "Read released work and queues" },
  database: () => db,
  appUrl: () => process.env.APP_URL!,
  unavailable: () =>
    enabled() ? undefined : new Response(null, { status: 404 }),
  onError: console.error,
});
```

An app's `oauth:revoke` script opens the database and prints what
`revokeConnections(db, storedTimes, process.argv.slice(2))` returns.

The app still owns its `oauth_*` tables and migration, its consent page, and the
routes that call these functions. Once people have connected, do not change
`tokenPrefix`, `storedTimes`, or the names of its scopes: that breaks every saved
connection.

## Change it

```bash
npm ci
npm run typecheck
npm test
npm run compile
```

Commit `dist/` with the source. Apps install this straight from Git and get
only what is committed; CI fails when `dist/` is out of date. Don't name a script
`build` or `prepare`: npm would then install this package's development
dependencies and run it in every app's `npm ci`.

Merging a change here changes no app. Each app moves when its own pull request
updates the commit in `package.json`. For a security fix, update all of them.
