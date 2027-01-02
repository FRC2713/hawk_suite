import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { findMigrations, migrate } from "../src/migrate.ts";

const root = mkdtempSync(join(tmpdir(), "hawk-kit-"));
after(() => rmSync(root, { recursive: true, force: true }));

function directory(files: Record<string, string>): string {
  const path = mkdtempSync(join(root, "migrations-"));
  for (const [name, sql] of Object.entries(files))
    writeFileSync(join(path, name), sql);
  return path;
}
function open() {
  const conn = new Database(":memory:");
  conn.pragma("foreign_keys = ON");
  return conn;
}

test("applies each migration once, in name order", () => {
  const conn = open();
  const path = directory({
    "0002_b.sql": "INSERT INTO a VALUES (1);",
    "0001_a.sql": "CREATE TABLE a (id integer);",
    "README.md": "not SQL",
  });
  const applied: string[] = [];
  const run = () =>
    migrate(conn, { directory: path, onApplied: (name) => applied.push(name) });
  run();
  run();
  assert.deepEqual(applied, ["0001_a.sql", "0002_b.sql"]);
  assert.equal(conn.prepare("SELECT count(*) FROM a").pluck().get(), 1);
});

test("a migration that fails changes nothing", () => {
  const conn = open();
  const path = directory({
    "0001_a.sql":
      "CREATE TABLE a (id integer); INSERT INTO missing VALUES (1);",
  });
  assert.throws(() => migrate(conn, { directory: path }), /missing/);
  assert.deepEqual(
    conn
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .pluck()
      .all(),
    ["schema_migrations"],
  );
});

test("checksums refuse a migration edited after it ran", () => {
  const conn = open();
  const path = directory({ "0001_a.sql": "CREATE TABLE a (id integer);" });
  const options = { directory: path, checksums: true };
  migrate(conn, options);
  migrate(conn, options);
  writeFileSync(join(path, "0001_a.sql"), "CREATE TABLE a (id text);");
  assert.throws(() => migrate(conn, options), /changed after it was applied/);
});

const family = {
  "0001_family.sql": `
    CREATE TABLE parent (id integer PRIMARY KEY);
    CREATE TABLE child (parent_id integer REFERENCES parent(id) ON DELETE cascade);
    INSERT INTO parent VALUES (1);
    INSERT INTO child VALUES (1);`,
};
const rebuild = (copy: string) => `-- foreign_keys: off
    CREATE TABLE new_parent (id integer PRIMARY KEY, name text);
    ${copy}
    DROP TABLE parent;
    ALTER TABLE new_parent RENAME TO parent;`;

test("rebuilding a referenced table keeps the rows that point at it", () => {
  const conn = open();
  migrate(conn, {
    directory: directory({
      ...family,
      "0002_rebuild.sql": rebuild(
        "INSERT INTO new_parent (id) SELECT id FROM parent;",
      ),
    }),
  });
  assert.equal(conn.prepare("SELECT count(*) FROM child").pluck().get(), 1);
  assert.equal(conn.pragma("foreign_keys", { simple: true }), 1);
});

test("a rebuild that loses rows rolls back and turns foreign keys back on", () => {
  const conn = open();
  const path = directory({ ...family, "0002_rebuild.sql": rebuild("") });
  assert.throws(
    () => migrate(conn, { directory: path }),
    /1 broken foreign key/,
  );
  assert.equal(conn.prepare("SELECT count(*) FROM parent").pluck().get(), 1);
  assert.equal(conn.pragma("foreign_keys", { simple: true }), 1);
});

test("finds migrations above a module, and MIGRATIONS_DIR wins", () => {
  const app = join(root, "app");
  mkdirSync(join(app, "migrations"), { recursive: true });
  const module = pathToFileURL(join(app, "dist", "server", "db.js")).href;
  assert.equal(findMigrations(module), join(app, "migrations"));
  process.env.MIGRATIONS_DIR = root;
  try {
    assert.equal(findMigrations(module), root);
  } finally {
    delete process.env.MIGRATIONS_DIR;
  }
});
