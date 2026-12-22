import { describe, expect, it } from "vite-plus/test";
import { z } from "zod/mini";

import * as v from "./valibot.js";

/** What a schema makes of a value, in a form that shows the order of the keys. */
function outcome(result: { success: boolean; data?: unknown }): string {
  return result.success ? `accepts ${JSON.stringify(result.data)}` : "refuses";
}

function parseJson(text: string): unknown {
  return JSON.parse(text);
}

const VALUES: unknown[] = [
  undefined,
  null,
  true,
  0,
  1.5,
  -1,
  2 ** 60,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  "",
  "a",
  [],
  ["a"],
  [1],
  {},
  new Date(0),
  new Map([["a", 1]]),
  Object.create(null),
  { a: "x" },
  { a: undefined },
  { a: 1 },
  { b: 1, a: "x" },
  { b: "y", a: "x" },
  { toString: "x", a: "x" },
  { hasOwnProperty: 1 },
  parseJson('{"z":1,"constructor":{"a":1},"a":"x","prototype":"p"}'),
  parseJson('{"constructor":"c","prototype":"p"}'),
  parseJson('{"__proto__":{"a":"x"},"b":"y"}'),
];

describe("valibot", () => {
  // Rulesync used zod before; its verdicts are the reference for what the
  // schemas of our source files accept.
  describe.each([
    ["object", v.object({ a: v.string() }), z.object({ a: z.string() })],
    [
      "object with optional entries",
      v.object({ a: v.optional(v.string()) }),
      z.object({ a: z.optional(z.string()) }),
    ],
    [
      "object with a default",
      v.object({ a: v.optional(v.string(), "d") }),
      z.object({ a: z._default(z.string(), "d") }),
    ],
    [
      "strictObject",
      v.strictObject({ a: v.optional(v.string()) }),
      z.strictObject({ a: z.optional(z.string()) }),
    ],
    [
      "looseObject",
      v.looseObject({ a: v.optional(v.string()) }),
      z.looseObject({ a: z.optional(z.string()) }),
    ],
    [
      "partial",
      v.partial(v.looseObject({ a: v.string() })),
      z.partial(z.looseObject({ a: z.string() })),
    ],
    ["record", v.record(v.string(), v.string()), z.record(z.string(), z.string())],
    ["record of anything", v.record(v.string(), v.unknown()), z.record(z.string(), z.unknown())],
    ["number", v.number(), z.number()],
    ["safe integer", v.pipe(v.number(), v.safeInteger()), z.int()],
    [
      "union",
      v.union([v.array(v.string()), v.record(v.string(), v.number()), v.number()]),
      z.union([z.array(z.string()), z.record(z.string(), z.number()), z.number()]),
    ],
  ])("%s", (_name, schema, reference) => {
    it.each(VALUES.map((value) => [value]))("treats %o as zod did", (value) => {
      expect(outcome(v.safeParse(schema, value))).toBe(outcome(z.safeParse(reference, value)));
    });
  });

  it("checks the entries of a record that Valibot would drop", () => {
    const servers = v.record(v.string(), v.object({ command: v.string() }));

    expect(v.safeParse(servers, { constructor: { command: "a" } }).data).toEqual({
      constructor: { command: "a" },
    });
    expect(v.safeParse(servers, { constructor: { command: 1 } }).error?.issues).toEqual([
      { path: ["constructor", "command"], message: "expected string, received number" },
    ]);
  });

  it("checks the other keys of objectWithRest", () => {
    const schema = v.objectWithRest(
      { limit: v.optional(v.number()) },
      v.looseObject({ name: v.string() }),
    );

    expect(v.safeParse(schema, { limit: 1, role: { name: "a", extra: 1 } }).data).toEqual({
      limit: 1,
      role: { name: "a", extra: 1 },
    });
    expect(v.safeParse(schema, { role: { name: 1 } }).error?.message).toBe(
      "role.name: expected string, received number",
    );
    expect(v.safeParse(schema, { constructor: { name: "a" } }).data).toEqual({
      constructor: { name: "a" },
    });
    expect(v.safeParse(schema, { constructor: { name: 1 } }).error?.issues).toEqual([
      { path: ["constructor", "name"], message: "expected string, received number" },
    ]);
    expect(v.safeParse(schema, []).success).toBe(false);
  });

  describe("error messages", () => {
    const messageOf = (schema: v.GenericSchema, value: unknown) =>
      v.safeParse(schema, value).error?.message;

    it("say where the problem is and what was expected", () => {
      const schema = v.looseObject({
        name: v.string(),
        mode: v.picklist(["a", "b"]),
        rules: v.record(v.string(), v.array(v.number())),
      });

      expect(messageOf(schema, { mode: "c", rules: { "git *": [1, "2"] } })).toBe(
        'name: is required, expected string; mode: expected "a" | "b"; rules["git *"][1]: expected number, received string',
      );
      expect(messageOf(schema, [])).toBe("expected object, received array");
    });

    it("name an unknown key of a strict object", () => {
      const schema = v.strictObject({ a: v.optional(v.string()) });

      expect(messageOf(schema, { b: 1 })).toBe("b: is not a known key");
      expect(messageOf(schema, { toString: 1 })).toBe("toString: is not a known key");
    });

    it("explain a union by the option that came closest", () => {
      const schema = v.union([v.array(v.string()), v.record(v.string(), v.boolean())]);

      expect(messageOf(schema, ["a", 1])).toBe("[1]: expected string, received number");
      expect(messageOf(schema, 1)).toBe("expected array | object, received number");
      expect(
        messageOf(v.union([v.object({ a: v.string() }), v.object({ b: v.string() })]), {}),
      ).toBe(
        "matches none of the accepted forms (a: is required, expected string / b: is required, expected string)",
      );
    });

    it("use the message a schema brings along", () => {
      expect(messageOf(v.pipe(v.string(), v.minLength(1, "must not be blank")), "")).toBe(
        "must not be blank",
      );
      expect(messageOf(v.union([v.string(), v.number()], "must be text or a number"), null)).toBe(
        "must be text or a number",
      );
    });

    it("never quote the value, which can be a credential", () => {
      const secret = "sk-secret";
      const schemas = [
        v.number(),
        v.literal("a"),
        v.picklist(["a"]),
        v.object({}),
        v.array(v.string()),
        v.record(v.string(), v.string()),
        v.pipe(v.string(), v.regex(/^a/)),
        v.pipe(v.string(), v.maxLength(1)),
        v.pipe(
          v.string(),
          v.check(() => false),
        ),
        v.union([v.number(), v.array(v.string())]),
        v.union([v.pipe(v.string(), v.regex(/^a/)), v.pipe(v.string(), v.maxLength(1))]),
        v.tuple([v.number()]),
        v.null(),
        v.boolean(),
      ];

      for (const schema of schemas) {
        for (const value of [secret, [secret], { a: secret }]) {
          const { error } = v.safeParse(v.object({ key: schema }), { key: value });
          expect(`${error?.message}${JSON.stringify(error)}`).not.toContain(secret);
        }
      }
    });
  });

  it("parse throws the error safeParse returns", () => {
    expect(v.parse(v.string(), "a")).toBe("a");
    expect(() => v.parse(v.string(), 1)).toThrow(v.SchemaError);
  });
});
