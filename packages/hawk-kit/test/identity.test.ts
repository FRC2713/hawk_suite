import assert from "node:assert/strict";
import { test } from "node:test";
import { readSuiteIdentity } from "../src/identity.ts";

const valid = {
  "x-token-subject": "slack:TRHR:UALICE",
  "x-hawk-slack-team": "TRHR",
  "x-hawk-slack-user": "UALICE",
  "x-token-user-roles": "authp/user suite/member",
  "x-token-user-name": "Alice",
  "x-token-user-email": "alice@example.org",
};
const identity = {
  subject: "slack:TRHR:UALICE",
  teamId: "TRHR",
  userId: "UALICE",
  name: "Alice",
  email: "alice@example.org",
};
const distinct = (values: Record<string, string>) =>
  Object.fromEntries(Object.entries(values).map(([k, v]) => [k, [v]]));

test("reads the same member from every kind of headers", () => {
  for (const headers of [valid, new Headers(valid), distinct(valid)])
    assert.deepEqual(readSuiteIdentity(headers, "TRHR"), identity);
});

test("refuses anything but one complete identity from the right team", () => {
  const refused: [string, string | undefined][] = [
    ["x-token-subject", undefined],
    ["x-token-subject", "slack:TRHR:UBOB"],
    ["x-hawk-slack-team", "TOTHER"],
    ["x-hawk-slack-team", undefined],
    ["x-hawk-slack-user", "ualice"],
    ["x-hawk-slack-user", undefined],
    ["x-token-user-roles", undefined],
    ["x-token-user-roles", "authp/user"],
    ["x-token-user-roles", "suite/member-not"],
    ["x-token-user-roles", "suite/member, authp/admin"],
    ["x-token-user-roles", `suite/member ${"x".repeat(2048)}`],
  ];
  for (const [name, value] of refused) {
    const headers: Record<string, string> = { ...valid };
    if (value === undefined) delete headers[name];
    else headers[name] = value;
    assert.equal(
      readSuiteIdentity(new Headers(headers), "TRHR"),
      undefined,
      `${name}: ${value}`,
    );
  }
  assert.equal(readSuiteIdentity(valid, "TOTHER"), undefined);
  assert.equal(readSuiteIdentity(valid, ""), undefined);
});

test("refuses repeated headers", () => {
  for (const name of Object.keys(valid).slice(0, 4)) {
    const repeated = distinct(valid);
    repeated[name]!.push(repeated[name]![0]!);
    assert.equal(readSuiteIdentity(repeated, "TRHR"), undefined, name);
    const joined = new Headers(valid);
    joined.append(name, joined.get(name)!);
    assert.equal(readSuiteIdentity(joined, "TRHR"), undefined, name);
  }
});

test("an unusable name or email is left out, not refused", () => {
  const headers = new Headers(valid);
  headers.append("x-token-user-name", "Mallory");
  headers.set("x-token-user-email", "x".repeat(257));
  assert.deepEqual(readSuiteIdentity(headers, "TRHR"), {
    ...identity,
    name: undefined,
    email: undefined,
  });
});
