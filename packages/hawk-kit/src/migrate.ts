import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Database } from "./database.ts";

export type MigrateOptions = {
  /** Holds NNNN_name.sql files, applied in name order. */
  directory: string;
  /** Record each file's SHA-256, and refuse one that changed after it ran. The
   * app's schema_migrations table must have been created this way. */
  checksums?: boolean;
  onApplied?: (name: string) => void;
};

/** The first line of a migration that rebuilds a table others reference. */
const FOREIGN_KEYS_OFF = "-- foreign_keys: off";

/** Applies every migration not yet recorded, each in its own transaction. */
export function migrate(conn: Database, options: MigrateOptions): void {
  const { directory, checksums = false, onApplied } = options;
  ensureMigrationsTable(conn, checksums);
  const applied = new Map(
    (
      conn.prepare("SELECT * FROM schema_migrations").all() as {
        name: string;
        checksum?: string;
      }[]
    ).map((row) => [row.name, row.checksum]),
  );
  const files = readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const name of files) {
    const sql = readFileSync(join(directory, name), "utf8");
    if (applied.has(name)) {
      if (checksums && applied.get(name) !== sha256(sql))
        throw new Error(
          `Migration ${name} was changed after it was applied. Restore the original file and add a new migration.`,
        );
      continue;
    }
    applyMigration(conn, name, sql, checksums);
    onApplied?.(name);
  }
}

export function ensureMigrationsTable(conn: Database, checksums = false): void {
  conn.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       name TEXT PRIMARY KEY,
       ${checksums ? "checksum TEXT NOT NULL," : ""}
       applied_at TEXT NOT NULL
     )`,
  );
}

/** Applies one migration and records it, or changes nothing.
 *
 * Dropping a table that others reference runs every ON DELETE CASCADE, which
 * deletes the rows that pointed at it. A migration that rebuilds such a table
 * starts with "-- foreign_keys: off". SQLite ignores that pragma inside a
 * transaction, so it is set around the migration, and foreign_key_check must
 * then come back empty or the whole migration rolls back. */
export function applyMigration(
  conn: Database,
  name: string,
  sql: string,
  checksums = false,
): void {
  const foreignKeysOff = sql.startsWith(FOREIGN_KEYS_OFF);
  if (foreignKeysOff) conn.pragma("foreign_keys = OFF");
  try {
    conn.transaction(() => {
      conn.exec(sql);
      if (foreignKeysOff) {
        const broken = conn.pragma("foreign_key_check") as unknown[];
        if (broken.length)
          throw new Error(
            `${name} left ${broken.length} broken foreign key(s)`,
          );
      }
      const now = new Date().toISOString();
      if (checksums)
        conn
          .prepare(
            "INSERT INTO schema_migrations (name, checksum, applied_at) VALUES (?, ?, ?)",
          )
          .run(name, sha256(sql), now);
      else
        conn
          .prepare(
            "INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)",
          )
          .run(name, now);
    })();
  } finally {
    if (foreignKeysOff) conn.pragma("foreign_keys = ON");
  }
}

/** Finds migrations/ by walking up from a module, so the same code works from
 * src/ and from wherever the build puts it. MIGRATIONS_DIR overrides it. */
export function findMigrations(moduleUrl: string): string {
  if (process.env.MIGRATIONS_DIR) return resolve(process.env.MIGRATIONS_DIR);
  let directory = dirname(fileURLToPath(moduleUrl));
  for (;;) {
    const candidate = join(directory, "migrations");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error(
    "Could not locate the migrations directory; set MIGRATIONS_DIR",
  );
}

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");
