import type { Database } from "./database.ts";
export type MigrateOptions = {
    /** Holds NNNN_name.sql files, applied in name order. */
    directory: string;
    /** Record each file's SHA-256, and refuse one that changed after it ran. The
     * app's schema_migrations table must have been created this way. */
    checksums?: boolean;
    onApplied?: (name: string) => void;
};
/** Applies every migration not yet recorded, each in its own transaction. */
export declare function migrate(conn: Database, options: MigrateOptions): void;
export declare function ensureMigrationsTable(conn: Database, checksums?: boolean): void;
/** Applies one migration and records it, or changes nothing.
 *
 * Dropping a table that others reference runs every ON DELETE CASCADE, which
 * deletes the rows that pointed at it. A migration that rebuilds such a table
 * starts with "-- foreign_keys: off". SQLite ignores that pragma inside a
 * transaction, so it is set around the migration, and foreign_key_check must
 * then come back empty or the whole migration rolls back. */
export declare function applyMigration(conn: Database, name: string, sql: string, checksums?: boolean): void;
/** Finds migrations/ by walking up from a module, so the same code works from
 * src/ and from wherever the build puts it. MIGRATIONS_DIR overrides it. */
export declare function findMigrations(moduleUrl: string): string;
