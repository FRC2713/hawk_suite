/** The parts of a better-sqlite3 connection this package uses. Apps pass their
 * own, so each keeps its own driver version. */
export type Database = {
    prepare(sql: string): {
        get(...values: unknown[]): unknown;
        all(...values: unknown[]): unknown[];
        run(...values: unknown[]): {
            changes: number;
            lastInsertRowid: number | bigint;
        };
    };
    exec(sql: string): unknown;
    pragma(source: string): unknown;
    transaction<T>(work: () => T): {
        (): T;
        immediate(): T;
    };
};
