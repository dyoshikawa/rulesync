import { decode, encode } from "@toon-format/toon";
import { describe, expect, it } from "vite-plus/test";

import { encodeToonRecords } from "./toon.js";

/** Deterministic pseudo-random numbers in [0, 1), so a failure reproduces. */
function createRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Whole values whose quoting is decided by a rule of its own. */
const NOTABLE_TEXTS = [
  "",
  " ",
  " leading",
  "trailing ",
  "inner  spaces",
  "\tleading tab",
  "trailing tab\t",
  "a, b",
  "key: value",
  'say "hi"',
  "it's",
  "back\\slash",
  "literal \\n",
  "line\nbreak",
  "crlf\r\nbreak",
  "[list]",
  "{braces}",
  "- item",
  "-",
  "--flag",
  "a-b",
  "# heading",
  "a # b",
  "true",
  "false",
  "null",
  "True",
  "NULL",
  "undefined",
  "0",
  "42",
  "-1",
  "+1",
  "007",
  "3.14",
  ".5",
  "5.",
  "1e5",
  "1.5E-3",
  "1e",
  "e5",
  "0x1f",
  "1_000",
  "1.2.3",
  "42\n",
  "NaN",
  "Infinity",
  "\uFF11\uFF12",
  "@packages/api/AGENTS.md",
  "**/*.{ts,tsx}",
  "**/*",
  "!src/[id].ts",
  "a|b",
  "`code`",
  "https://example.com/?a=1&b=2",
  "日本語の説明、句読点。",
  "emoji 👩‍💻",
  "\u00A0no-break\u00A0",
  "\u3000ideographic\u3000",
  "\uFEFFbyte order mark",
  "line\u2028separator",
  "\u202Eoverride",
  "constructor",
  "__proto__",
];

/** Single characters, to cover every control character and ASCII symbol. */
const CHARACTERS = [
  ...Array.from({ length: 0x100 }, (_, code) => String.fromCharCode(code)),
  "\u2028",
  "\u2029",
  "\uFEFF",
  "\uFFFF",
  "漢",
  "😀",
];

type SampleRecord = { path: string; description?: string; applyTo?: string[] };

/** Characters written as an escape here and literally by the library. */
// oxlint-disable-next-line no-control-regex
const ESCAPED_ONLY_HERE = /[\u007F-\u009F\u2028\u2029]/;

function expectSameAsLibrary(records: SampleRecord[]): void {
  const encoded = encodeToonRecords({ name: "rules", records });
  if (ESCAPED_ONLY_HERE.test(JSON.stringify(records))) {
    expect(encoded).not.toMatch(ESCAPED_ONLY_HERE);
    expect(decode(encoded)).toEqual({ rules: records });
  } else {
    expect(encoded).toBe(encode({ rules: records }));
  }
}

describe("encodeToonRecords", () => {
  it("writes uniform records as a table", () => {
    expect(
      encodeToonRecords({
        name: "skillList",
        records: [
          { name: "a", description: "First, with a comma", path: "@.x/a/SKILL.md" },
          { name: "b", description: "Second", path: "@.x/b/SKILL.md" },
        ],
      }),
    ).toBe(
      [
        "skillList[2]{name,description,path}:",
        '  a,"First, with a comma",@.x/a/SKILL.md',
        "  b,Second,@.x/b/SKILL.md",
      ].join("\n"),
    );
  });

  it("orders table cells by the first record's fields", () => {
    expect(
      encodeToonRecords({
        name: "rules",
        records: [
          { path: "@a.md", description: "A" },
          { description: "B", path: "@b.md" },
        ],
      }),
    ).toBe("rules[2]{path,description}:\n  @a.md,A\n  @b.md,B");
  });

  it("writes records with differing fields or lists as items", () => {
    expect(
      encodeToonRecords({
        name: "rules",
        records: [
          { path: "@a.md", description: "A: first", applyTo: ["**/*.ts", "src/{a,b}/**"] },
          { path: "@b.md" },
        ],
      }),
    ).toBe(
      [
        "rules[2]:",
        "  - path: @a.md",
        '    description: "A: first"',
        '    applyTo[2]: **/*.ts,"src/{a,b}/**"',
        "  - path: @b.md",
      ].join("\n"),
    );
  });

  it("keeps a multi-line value on one line", () => {
    expect(
      encodeToonRecords({
        name: "rules",
        records: [{ path: "@a.md", description: "one\ntwo\u001B[31m" }],
      }),
    ).toBe('rules[1]{path,description}:\n  @a.md,"one\\ntwo\\u001b[31m"');
  });

  it("escapes what a reader could take for a line break or a control sequence", () => {
    expect(
      encodeToonRecords({
        name: "rules",
        records: [{ path: "@a.md", description: "a\u0085b\u2028c\u2029d\u009Be\u007F" }],
      }),
    ).toBe('rules[1]{path,description}:\n  @a.md,"a\\u0085b\\u2028c\\u2029d\\u009be\\u007f"');
  });

  it("rejects text that is not valid Unicode, as the reference library does", () => {
    for (const text of ["ab\uD800", "😀\uDC00", "\uDC00\uD800"]) {
      const records = [{ path: "@a.md", description: text }];
      let message = "";
      try {
        encode({ rules: records });
      } catch (error) {
        message = error instanceof Error ? error.message : "";
      }
      expect(message).toContain("unpaired surrogate");
      expect(() => encodeToonRecords({ name: "rules", records })).toThrow(new TypeError(message));
    }
  });
});

describe("encodeToonRecords compared with the reference library", () => {
  it("matches for notable texts in every position", () => {
    for (const text of NOTABLE_TEXTS) {
      expectSameAsLibrary([{ path: text }]);
      expectSameAsLibrary([{ path: "@a.md", description: text }, { path: text }]);
      expectSameAsLibrary([{ path: "@a.md", applyTo: [text] }]);
      expectSameAsLibrary([{ path: "@a.md", description: text, applyTo: ["**/*", text] }]);
    }
  });

  it("matches for each character alone and at each edge", () => {
    for (const character of CHARACTERS) {
      for (const text of [character, `${character}a`, `a${character}`, `a${character}b`]) {
        expectSameAsLibrary([{ path: text }]);
        expectSameAsLibrary([{ path: "@a.md", applyTo: [text] }]);
      }
    }
  });

  it("matches for randomized records", () => {
    const random = createRandom(20261222);
    const pick = <T>(values: T[]): T => values[Math.floor(random() * values.length)]!;
    const pieces = [...NOTABLE_TEXTS, ...CHARACTERS, ..."0123456789.+-eE "];
    const text = () =>
      Array.from({ length: Math.floor(random() * 5) }, () => pick(pieces)).join("");

    for (let iteration = 0; iteration < 10_000; iteration++) {
      // Half of the lists are uniform, so both layouts are exercised.
      const fixedShape = random() < 0.5 ? { description: random() < 0.7, applyTo: false } : null;
      const records = Array.from({ length: 1 + Math.floor(random() * 4) }, () => {
        const shape = fixedShape ?? { description: random() < 0.5, applyTo: random() < 0.5 };
        const record: SampleRecord = { path: text() };
        if (shape.description) record.description = text();
        if (shape.applyTo) {
          record.applyTo = Array.from({ length: 1 + Math.floor(random() * 4) }, text);
        }
        return record;
      });
      expectSameAsLibrary(records);
    }
  });
});
