import { describe, expect, it } from "vite-plus/test";

import { CLAUDECODE_SETTINGS_SCHEMA_URL } from "../../constants/claudecode-paths.js";
import { PI_MODELS_SCHEMA_URL } from "../../constants/pi-paths.js";
import { deriveSharedFileWriters } from "../../lib/shared-file-derive.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import type { ClaudeSettingsJson } from "../../types/claude-settings.js";
import { formatError } from "../../utils/error.js";
import * as sharedConfigGateway from "./shared-config-gateway.js";
import {
  applyIgnoreReadDenies,
  applyPermissions,
  applySharedConfigPatch,
  buildReadDenyEntry,
  CLAUDE_SETTINGS_LOCAL_SHARED_FILE_KEY,
  CLAUDE_SETTINGS_SHARED_FILE_KEY,
  CODEXCLI_CONFIG_SHARED_FILE_KEY,
  diffSharedConfigOwnedKeys,
  HERMES_CONFIG_SHARED_FILE_KEY,
  isReadDenyEntry,
  Json5EditRefusedError,
  MAX_SHARED_CONFIG_DEPTH,
  MAX_SHARED_CONFIG_STRING_CHARS,
  MAX_SHARED_CONFIG_VALUES,
  mergeSharedConfigDeep,
  mergeSharedConfigShallow,
  parseSharedConfig,
  serializeSharedConfig,
  serializeSharedConfigFile,
  SHARED_CONFIG_OWNERSHIP,
  SHARED_LIST_OWNERSHIP,
  SHARED_MARKDOWN_OWNERSHIP,
  stringifySharedConfig,
  TAKT_CONFIG_SHARED_FILE_KEY,
  VIBE_CONFIG_SHARED_FILE_KEY,
} from "./shared-config-gateway.js";

/**
 * A YAML document whose `metadata` key holds `levels` nested anchors, each an
 * array of `width` aliases to the previous one: `width ** levels` values once
 * every alias is expanded, from a file of a few hundred bytes.
 */
function aliasChain(levels: number, width: number): string {
  const names = "abcdefghijklmnopqrstuvwxyz";
  const lines = ["metadata:"];
  for (let i = 0; i < levels; i += 1) {
    const items = Array.from({ length: width }, () => (i === 0 ? "x" : `*${names[i - 1]}`));
    lines.push(`  ${names[i]}: &${names[i]} [${items.join(", ")}]`);
  }
  lines.push("");
  return lines.join("\n");
}

/** The whole-document fallback warnings `logger` received, in order. */
const wholeRewriteWarnings = (logger: ReturnType<typeof createMockLogger>): string[] =>
  logger.warn.mock.calls
    .map(([message]) => String(message))
    .filter((message) => message.includes("rewritten whole"));

describe("parseSharedConfig", () => {
  it.each(["---\n", "---\n# model: x\n", "# model: x\n"])(
    "reads the YAML document %j, which has no content, as empty under the error policy",
    (fileContent) => {
      expect(
        parseSharedConfig({ format: "yaml", fileContent, invalidRootPolicy: "error" }),
      ).toEqual({});
    },
  );

  it.each(["json", "jsonc", "json5"] as const)(
    "refuses a %s root of null only under the error policy",
    (format) => {
      expect(parseSharedConfig({ format, fileContent: "null" })).toEqual({});
      expect(() =>
        parseSharedConfig({
          format,
          fileContent: "null",
          filePath: "a.json",
          invalidRootPolicy: "error",
        }),
      ).toThrow("a.json: expected a mapping at the root");
    },
  );

  it("treats an empty file as an empty document in every format", () => {
    expect(parseSharedConfig({ format: "yaml", fileContent: "  \n" })).toEqual({});
    expect(parseSharedConfig({ format: "json", fileContent: "" })).toEqual({});
    expect(parseSharedConfig({ format: "jsonc", fileContent: "" })).toEqual({});
    expect(parseSharedConfig({ format: "toml", fileContent: "  \n" })).toEqual({});
  });

  it("parses each format into a plain document", () => {
    expect(parseSharedConfig({ format: "yaml", fileContent: "model: hermes-3" })).toEqual({
      model: "hermes-3",
    });
    expect(parseSharedConfig({ format: "json", fileContent: '{"a": 1}' })).toEqual({ a: 1 });
    expect(
      parseSharedConfig({ format: "jsonc", fileContent: '{\n  // comment\n  "a": 1,\n}' }),
    ).toEqual({ a: 1 });
    expect(parseSharedConfig({ format: "toml", fileContent: 'model = "hermes-3"' })).toEqual({
      model: "hermes-3",
    });
  });

  it.each(["yaml", "json", "jsonc", "json5", "toml"] as const)(
    "skips a leading byte order mark in %s",
    (format) => {
      const fileContent = `\uFEFF${stringifySharedConfig({ format, document: { a: 1, b: { c: 2 } } })}`;
      const policies = { invalidRootPolicy: "error", jsoncParseErrors: "error" } as const;

      expect(parseSharedConfig({ format, fileContent })).toEqual({ a: 1, b: { c: 2 } });
      expect(parseSharedConfig({ format, fileContent, ...policies })).toEqual({
        a: 1,
        b: { c: 2 },
      });
    },
  );

  it("still refuses a malformed file that starts with a byte order mark", () => {
    expect(() => parseSharedConfig({ format: "json", fileContent: '\uFEFF{"a": 1' })).toThrow(
      "Failed to parse shared config",
    );
    expect(() =>
      parseSharedConfig({
        format: "jsonc",
        fileContent: '\uFEFF{"a": 1',
        jsoncParseErrors: "error",
      }),
    ).toThrow("CloseBraceExpected");
  });

  it("coerces a non-mapping root to an empty document by default", () => {
    expect(parseSharedConfig({ format: "yaml", fileContent: "- item" })).toEqual({});
    expect(parseSharedConfig({ format: "jsonc", fileContent: "[1, 2]" })).toEqual({});
  });

  it("throws with the file path on a non-mapping root when declared strict", () => {
    expect(() =>
      parseSharedConfig({
        format: "yaml",
        fileContent: "- item",
        filePath: ".takt/config.yaml",
        invalidRootPolicy: "error",
      }),
    ).toThrow(/Failed to parse shared config at \.takt\/config\.yaml/);
  });

  it("throws with the file path on invalid syntax", () => {
    expect(() =>
      parseSharedConfig({
        format: "yaml",
        fileContent: "foo: [unclosed",
        filePath: ".takt/config.yaml",
      }),
    ).toThrow(/Failed to parse shared config at \.takt\/config\.yaml/);
    expect(() =>
      parseSharedConfig({
        format: "json",
        fileContent: "{ not json",
        filePath: ".claude/settings.json",
      }),
    ).toThrow(/Failed to parse shared config at \.claude\/settings\.json/);
  });

  describe("does not echo the file content of a syntax error", () => {
    const secret = "sk-live-SECRET-0123456789";
    const cases = [
      {
        format: "yaml",
        filePath: ".hermes/config.yaml",
        fileContent: `model: hermes-3\nproviders:\n  api_key: ${secret}\n    bad: [\n`,
        line: 4,
      },
      {
        format: "toml",
        filePath: ".codex/config.toml",
        fileContent: `model = "gpt"\napi_key = "${secret}\nnext = 1\n`,
        line: 2,
      },
      {
        format: "json",
        filePath: ".goose/custom_providers/acme.json",
        fileContent: `{\n  "api_key": "${secret}" x\n}`,
        line: 2,
      },
      {
        format: "json",
        filePath: ".goose/custom_providers/acme.json",
        fileContent: `{"api_key": ${secret}}`,
        line: undefined,
      },
    ] as const;

    it.each(cases)(
      "$format: names the file and line but not the secret",
      ({ format, filePath, fileContent, line }) => {
        let thrown: unknown;
        try {
          parseSharedConfig({ format, fileContent, filePath });
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(Error);
        const message = (thrown as Error).message;
        // What a processor logs as its warning is `formatError` of the thrown error.
        const warning = formatError(thrown);

        for (const text of [message, warning]) {
          expect(text).toContain(`Failed to parse shared config at ${filePath}`);
          expect(text).not.toContain(secret);
          expect(text).not.toContain("sk-live");
          if (line !== undefined) {
            expect(text).toMatch(new RegExp(`\\(line ${line}, column \\d+\\)`));
          }
        }
      },
    );
  });

  it("drops prototype-pollution keys recursively", () => {
    const config = parseSharedConfig({
      format: "yaml",
      fileContent: `
model: hermes-3
__proto__:
  polluted: true
mcp_servers:
  docs:
    url: https://example.com/mcp
    constructor:
      polluted: true
plugins:
  enabled:
    - rulesync-subagents
  prototype:
    polluted: true
`,
    });

    expect(config).toEqual({
      model: "hermes-3",
      mcp_servers: {
        docs: {
          url: "https://example.com/mcp",
        },
      },
      plugins: {
        enabled: ["rulesync-subagents"],
      },
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("refuses a YAML alias bomb instead of expanding it", () => {
    expect(() =>
      parseSharedConfig({
        format: "yaml",
        fileContent: aliasChain(6, 10),
        filePath: ".rovodev/config.yml",
      }),
    ).toThrow(
      new RegExp(
        `^Failed to parse shared config at \\.rovodev/config\\.yml: .*Shared config expands to more than ${MAX_SHARED_CONFIG_VALUES} values`,
      ),
    );
  });

  it("refuses a self-referencing YAML anchor instead of overflowing the stack", () => {
    expect(() =>
      parseSharedConfig({ format: "yaml", fileContent: "a: &a\n  keep: 1\n  self: *a\n" }),
    ).toThrow(/circular YAML alias/);
    expect(() =>
      parseSharedConfig({ format: "yaml", fileContent: "items: &a\n  - 1\n  - *a\n" }),
    ).toThrow(/circular YAML alias/);
  });

  it("refuses a long string aliased past the character budget", () => {
    const chunk = "x".repeat(50_000);
    const lines = [`s: &s "${chunk}"`, "many:"];
    for (let i = 0; i < 100; i += 1) {
      lines.push("  - *s");
    }
    expect(() => parseSharedConfig({ format: "yaml", fileContent: lines.join("\n") })).toThrow(
      `Shared config's string values expand to more than ${MAX_SHARED_CONFIG_STRING_CHARS} characters`,
    );
  });

  it("refuses a document nested past the depth cap", () => {
    // Each alias wraps the previous one, so the document stays tiny per
    // level while nesting one container deeper each time.
    const lines = ["a0: &a0 [x]"];
    for (let i = 1; i <= MAX_SHARED_CONFIG_DEPTH + 1; i += 1) {
      lines.push(`a${i}: &a${i} [*a${i - 1}]`);
    }
    expect(() => parseSharedConfig({ format: "yaml", fileContent: lines.join("\n") })).toThrow(
      `Shared config nests more than ${MAX_SHARED_CONFIG_DEPTH} levels deep`,
    );
  });

  it("keeps a shared YAML reference that is not a cycle", () => {
    const config = parseSharedConfig({
      format: "yaml",
      fileContent: "shared: &s\n  k: v\nfirst: *s\nsecond: *s\n",
    });
    expect(config).toEqual({ shared: { k: "v" }, first: { k: "v" }, second: { k: "v" } });
    expect(config.first).not.toBe(config.second);
  });

  it("charges the value under a dropped pollution key so it cannot hide an alias bomb", () => {
    const bomb = aliasChain(6, 10).replace("metadata:", "__proto__:");
    expect(() => parseSharedConfig({ format: "yaml", fileContent: bomb })).toThrow(
      `Shared config expands to more than ${MAX_SHARED_CONFIG_VALUES} values`,
    );
  });

  it("keeps the rest of a JSONC file that states a root-level pollution key", () => {
    // `jsonc-parser` assigns `"__proto__"` with `obj[key] = value`, which
    // replaces the root object's prototype instead of adding a key: the root
    // stops being a plain object. Judging it before sanitizing would coerce
    // the whole document to `{}` and silently drop every setting beside it.
    const config = parseSharedConfig({
      format: "jsonc",
      fileContent: [
        "{",
        '  "model": "gpt",',
        '  "__proto__": { "polluted": true },',
        '  "mcp": { "docs": { "type": "local" } }',
        "}",
      ].join("\n"),
    });

    expect(config).toEqual({ model: "gpt", mcp: { docs: { type: "local" } } });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((config as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("keeps the siblings of a nested JSONC pollution key", () => {
    const config = parseSharedConfig({
      format: "jsonc",
      fileContent: '{ "permission": { "__proto__": { "polluted": true }, "bash": "ask" } }',
    });

    expect(config).toEqual({ permission: { bash: "ask" } });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("preserves the dates a TOML config states", () => {
    // `smol-toml` resolves date-times to `TomlDate`. Sanitizing rebuilds every
    // other object, so dates have to be passed through rather than flattened
    // into an empty mapping.
    const config = parseSharedConfig({
      format: "toml",
      fileContent: "released = 2020-01-02T00:00:00Z\n",
    });

    expect((config as { released: unknown }).released).toBeInstanceOf(Date);
  });
});

describe("json5 format", () => {
  it("parses JSON5 syntax jsonc-parser rejects and drops pollution keys", () => {
    expect(
      parseSharedConfig({
        format: "json5",
        fileContent:
          "{ // c\n  mcp: { servers: { a: { command: 'x' } } }, __proto__: { p: 1 }, n: 0x10, }",
      }),
    ).toEqual({ mcp: { servers: { a: { command: "x" } } }, n: 16 });
    expect(parseSharedConfig({ format: "json5", fileContent: "" })).toEqual({});
  });

  it("wraps a JSON5 syntax error with the file path", () => {
    expect(() =>
      parseSharedConfig({ format: "json5", fileContent: "{ a: }", filePath: "openclaw.json" }),
    ).toThrow("Failed to parse shared config at openclaw.json: SyntaxError: JSON5: unexpected");
  });

  it("edits a JSONC-compatible file in place, keeping its comments", () => {
    const existingContent = '{\n  // keep\n  "a": 1\n}\n';
    const result = serializeSharedConfig({
      format: "json5",
      document: { a: 1, b: 2 },
      existingContent,
    });
    expect(result).toContain("// keep");
    expect(parseSharedConfig({ format: "json5", fileContent: result })).toEqual({ a: 1, b: 2 });
  });

  it.each([
    ["unquoted keys", "{ // keep\n  a: 1 }"],
    ["single quotes", "{ \"a\": 'x' }"],
    ["Infinity", '{ "a": Infinity }'],
    ["hex numbers", '{ "a": 0x10 }'],
  ])("refuses to rewrite a file using %s whole, writing nothing", (_label, existingContent) => {
    const logger = createMockLogger();
    expect(() =>
      serializeSharedConfig({
        format: "json5",
        document: { a: 1, b: 2 },
        existingContent,
        filePath: "openclaw.json",
        logger,
      }),
    ).toThrow(Json5EditRefusedError);
    expect(wholeRewriteWarnings(logger)).toEqual([]);
  });

  it("names the file, the reason and the way out in the refusal", () => {
    expect(() =>
      serializeSharedConfig({
        format: "json5",
        document: { a: 1 },
        existingContent: "{ a: 1 }",
        filePath: "openclaw.json",
      }),
    ).toThrow(
      /Refusing to update .*openclaw\.json.*JSON5-only syntax.*Convert it to JSONC-compatible syntax/s,
    );
  });

  it("refuses the other whole-rewrite fallbacks too, such as a duplicate key", () => {
    expect(() =>
      serializeSharedConfig({
        format: "json5",
        document: { a: 2 },
        existingContent: '{ "a": 1, "a": 1 }',
      }),
    ).toThrow("states the key");
  });

  it("writes a new file as JSON", () => {
    expect(
      serializeSharedConfig({ format: "json5", document: { a: 1 }, existingContent: "" }),
    ).toBe('{\n  "a": 1\n}');
  });
});

describe("stringifySharedConfig", () => {
  it("emits YAML with exactly one trailing newline", () => {
    expect(stringifySharedConfig({ format: "yaml", document: { a: 1 } })).toBe("a: 1\n");
  });

  it("emits 2-space JSON without a trailing newline", () => {
    expect(stringifySharedConfig({ format: "json", document: { a: 1 } })).toBe('{\n  "a": 1\n}');
  });

  it("emits TOML matching smol-toml's stringify shape", () => {
    const toml = stringifySharedConfig({ format: "toml", document: { model: "hermes-3" } });
    expect(toml).toBe('model = "hermes-3"\n');
    // Round-trips back through the toml codec.
    expect(parseSharedConfig({ format: "toml", fileContent: toml })).toEqual({ model: "hermes-3" });
  });
});

const parse = (fileContent: string): Record<string, unknown> =>
  parseSharedConfig({ format: "jsonc", fileContent });

const urlBlock = ({ seed, size }: { seed: number; size: number }): Record<string, unknown> => {
  const entries: Record<string, unknown> = {};
  for (let index = 0; index < size; index += 1) {
    entries[`k${seed}_${index}`] = `https://example.com/${seed}/${index}`;
  }
  return entries;
};

const nestObject = ({
  depth,
  value,
}: {
  depth: number;
  value: Record<string, unknown>;
}): Record<string, unknown> =>
  depth === 0 ? value : { deeper: nestObject({ depth: depth - 1, value }) };

describe("serializeSharedConfig", () => {
  const commented = [
    "{",
    "  // The comment the user wrote about their servers.",
    '  "servers": {',
    '    "kept": { "command": "node" }',
    "  },",
    "  // And the one about inputs.",
    '  "inputs": []',
    "}",
  ].join("\n");

  it("edits a JSONC document in place, keeping comments and untouched keys", () => {
    const document = parse(commented);
    document.servers = { fresh: { command: "bun" } };

    const result = serializeSharedConfig({
      format: "jsonc",
      document,
      existingContent: commented,
    });

    expect(result).toContain("// The comment the user wrote about their servers.");
    expect(result).toContain("// And the one about inputs.");
    expect(parse(result)).toEqual({ servers: { fresh: { command: "bun" } }, inputs: [] });
  });

  it("returns the existing text byte-identically when the document did not change", () => {
    // The regeneration case: rulesync recomputes the same content it wrote last
    // time, so the file must not be rewritten at all.
    expect(
      serializeSharedConfig({
        format: "jsonc",
        document: parse(commented),
        existingContent: commented,
      }),
    ).toBe(commented);
  });

  it.each(["jsonc", "json5"] as const)(
    "edits a %s file that starts with a byte order mark in place, keeping the mark",
    (format) => {
      const logger = createMockLogger();
      const existingContent = `\uFEFF${commented}`;
      const document = parse(commented);

      expect(serializeSharedConfig({ format, document, existingContent, logger })).toBe(
        existingContent,
      );

      document.servers = { kept: { command: "bun" } };
      expect(serializeSharedConfig({ format, document, existingContent, logger })).toBe(
        existingContent.replace('"node"', '"bun"'),
      );

      document.added = true;
      delete document.inputs;
      const result = serializeSharedConfig({ format, document, existingContent, logger });
      expect(result.startsWith("\uFEFF{")).toBe(true);
      expect(result).toContain("// The comment the user wrote about their servers.");
      expect(parse(result.slice(1))).toEqual({
        servers: { kept: { command: "bun" } },
        added: true,
      });
      expect(wholeRewriteWarnings(logger)).toEqual([]);
    },
  );

  it.each([
    ["a one-line file", '\uFEFF{"a": 1}', '\uFEFF{"a": 2}'],
    [
      "a comment right after the mark",
      '\uFEFF// Mine.\n{\n  "a": 1\n}\n',
      '\uFEFF// Mine.\n{\n  "a": 2\n}\n',
    ],
    ["nothing but the mark", "\uFEFF", '{\n  "a": 2\n}'],
    ["an array root", "\uFEFF[1]", '{\n  "a": 2\n}'],
  ])(
    "writes over a JSONC file with a byte order mark and %s",
    (_label, existingContent, result) => {
      expect(
        serializeSharedConfig({
          format: "jsonc",
          document: { a: 2 },
          existingContent,
          logger: createMockLogger(),
        }),
      ).toBe(result);
    },
  );

  it("writes an ordered key's objects in the document's key order", () => {
    const existingContent = [
      "{",
      "  // Kept: outside the reordered objects.",
      '  "model": "x",',
      '  "permission": {',
      '    "bash": { "rm *": "deny", "*": "allow" },',
      "    // Lost with the reordered permission object.",
      '    "read": { "*": "allow", ".env": "deny" },',
      '    "*": { "*": "ask" }',
      "  },",
      '  "mcp": { "b": {}, "a": {} }',
      "}",
    ].join("\n");
    const document = {
      model: "x",
      permission: {
        "*": { "*": "ask" },
        bash: { "*": "allow", "rm *": "deny" },
        read: { "*": "allow", ".env": "deny" },
      },
      mcp: { a: {}, b: {} },
    };
    const keyOrder = (text: string) =>
      JSON.stringify(parse(text), (_key, value: unknown) =>
        value !== null && typeof value === "object" && !Array.isArray(value)
          ? Object.entries(value)
          : value,
      );

    const result = serializeSharedConfig({
      format: "jsonc",
      document,
      existingContent,
      orderedKeys: ["permission"],
    });

    expect(keyOrder(result)).toBe(keyOrder(JSON.stringify({ ...document, mcp: { b: {}, a: {} } })));
    expect(result).toContain("// Kept: outside the reordered objects.");
    expect(result).not.toContain("// Lost with the reordered permission object.");
    // Without `orderedKeys` the same entries in another order are no change.
    expect(serializeSharedConfig({ format: "jsonc", document, existingContent })).toBe(
      existingContent,
    );
  });

  it("recurses into an ordered key's object whose own key order is unchanged", () => {
    const existingContent = [
      "{",
      '  "permission": {',
      "    // Why bash is first.",
      '    "bash": { "rm *": "deny", "*": "allow" },',
      '    "read": { ".env": "deny", "*": "allow" }',
      "  }",
      "}",
    ].join("\n");

    const result = serializeSharedConfig({
      format: "jsonc",
      document: {
        permission: {
          bash: { "rm *": "deny", "*": "allow" },
          read: { "*": "allow", ".env": "deny" },
        },
      },
      existingContent,
      orderedKeys: ["permission"],
    });

    expect(result).toContain("// Why bash is first.");
    expect(parse(result)).toEqual({
      permission: {
        bash: { "rm *": "deny", "*": "allow" },
        read: { "*": "allow", ".env": "deny" },
      },
    });
    expect(result).toMatch(/"read": \{\s*"\*": "allow",\s*"\.env": "deny"\s*\}/);
  });

  it("recurses into a nested object instead of replacing it wholesale", () => {
    const existingContent = [
      "{",
      '  "servers": {',
      "    // Why this one is here.",
      '    "kept": { "command": "node" },',
      '    "stale": { "command": "old" }',
      "  }",
      "}",
    ].join("\n");
    const document = parse(existingContent);
    document.servers = { kept: { command: "node" }, added: { command: "bun" } };

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toContain("// Why this one is here.");
    expect(result).not.toContain("stale");
    expect(parse(result)).toEqual({
      servers: { kept: { command: "node" }, added: { command: "bun" } },
    });
  });

  it("removes a key the document no longer carries", () => {
    const document = parse(commented);
    delete document.inputs;

    const result = serializeSharedConfig({
      format: "jsonc",
      document,
      existingContent: commented,
    });

    expect(parse(result)).toEqual({ servers: { kept: { command: "node" } } });
  });

  it("matches the file's own space indentation when inserting a key", () => {
    const existingContent = ["{", '    "servers": {}', "}"].join("\n");
    const document = parse(existingContent);
    document.inputs = [];

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toContain('\n    "inputs": []');
  });

  it("matches the file's own tab indentation when inserting a key", () => {
    const existingContent = ["{", '\t"servers": {}', "}"].join("\n");
    const document = parse(existingContent);
    document.inputs = [];

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toContain('\n\t"inputs": []');
  });

  it("keeps CRLF line endings when inserting a key", () => {
    const existingContent = ["{", '  "servers": {}', "}"].join("\r\n");
    const document = parse(existingContent);
    document.inputs = [];

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toContain('\r\n  "inputs": []');
    // Every newline is part of a CRLF pair, including a would-be first byte.
    expect(result.replaceAll("\r\n", "")).not.toContain("\n");
  });

  it("keeps CRLF line endings when rewriting a nested value", () => {
    const existingContent = [
      "{",
      '  "servers": {',
      "    // Why this one is here.",
      '    "kept": { "command": "node" }',
      "  }",
      "}",
    ].join("\r\n");
    const document = parse(existingContent);
    document.servers = { kept: { command: "node" }, added: { command: "bun" } };

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toContain("// Why this one is here.");
    expect(result.replaceAll("\r\n", "")).not.toContain("\n");
    expect(parse(result)).toEqual({
      servers: { kept: { command: "node" }, added: { command: "bun" } },
    });
  });

  it("indents against the first property, not a banner comment's own column", () => {
    // The banner sits at column 0, so reading the line after `{` would report "no
    // indentation" and re-indent the whole file with the default two spaces.
    const existingContent = [
      "{",
      "// Managed by hand. Do not reformat.",
      '\t"servers": {}',
      "}",
    ].join("\n");
    const document = parse(existingContent);
    document.inputs = [];

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toContain("// Managed by hand. Do not reformat.");
    expect(result).toContain('\n\t"inputs": []');
    expect(result).toContain('\n\t"servers": {}');
  });

  it("keeps the comment of the key that follows a removed one", () => {
    const existingContent = ["{", '  "gone": 1,', "  // about b", '  "b": 2', "}"].join("\n");
    const document = parse(existingContent);
    delete document.gone;

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toContain("// about b");
    expect(parse(result)).toEqual({ b: 2 });
  });

  it("drops the separating comma when the last property is removed", () => {
    const existingContent = ["{", '  "a": 1, // trailing note about a', '  "gone": 2', "}"].join(
      "\n",
    );
    const document = parse(existingContent);
    delete document.gone;

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toContain("// trailing note about a");
    expect(parse(result)).toEqual({ a: 1 });
  });

  it("keeps a lone comment when the only property is removed", () => {
    const existingContent = ["{", "  // note", '  "gone": 1', "}"].join("\n");
    const document = parse(existingContent);
    delete document.gone;

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toContain("// note");
    expect(parse(result)).toEqual({});
  });

  it("takes the removed key's own trailing note with it", () => {
    // The note describes the key being removed, so leaving it would re-attach it
    // to whichever key now ends that line.
    const existingContent = [
      "{",
      '  "a": 1,',
      '  "gone": 2, // this server was retired',
      '  "b": 3',
      "}",
    ].join("\n");
    const document = parse(existingContent);
    delete document.gone;

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).not.toContain("retired");
    expect(result).toBe(["{", '  "a": 1,', '  "b": 3', "}"].join("\n"));
  });

  it("leaves an inserted key's anchor holding its own trailing note", () => {
    // `modify` computes its insert from the end of the last property, in front
    // of the note written after it: applying that edit unchanged would re-emit
    // the note after the key just inserted, so a note about `a` would read as
    // a note about `b`.
    const existingContent = ["{", '  "a": 1 // note about a', "}"].join("\n");

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { a: 1, b: 2 },
      existingContent,
    });

    expect(result).toBe(["{", '  "a": 1, // note about a', '  "b": 2', "}"].join("\n"));
  });

  it("leaves an inserted key's anchor holding its note across a trailing comma", () => {
    // The note sits after the comma in a file that spells one, so the insert
    // point the note has to be lifted from is past the comma, not at the
    // property's end.
    const existingContent = ["{", '  "a": 1, // note about a', "}"].join("\n");

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { a: 1, b: 2 },
      existingContent,
    });

    expect(result).toBe(["{", '  "a": 1, // note about a', '  "b": 2,', "}"].join("\n"));
  });

  it("leaves an inserted key's anchor holding every note written at the insert point", () => {
    // Two notes around the comma: lifting only the first would leave the
    // second where `modify` inserts, so it would come out describing the key
    // rulesync has only now written.
    const existingContent = [
      "{",
      '  "mcp": {',
      '    "internal": 1 /* audited */, // reviewed, safe',
      "  }",
      "}",
    ].join("\n");

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { mcp: { internal: 1, added: 2 } },
      existingContent,
    });

    expect(result).toBe(
      [
        "{",
        '  "mcp": {',
        '    "internal": 1, /* audited */ // reviewed, safe',
        '    "added": 2,',
        "  }",
        "}",
      ].join("\n"),
    );
  });

  it("leaves an object that had nothing in it yet holding every note it carried", () => {
    const existingContent = ["{", '  "mcp": { /* none yet */ /* ask ops first */ }', "}"].join(
      "\n",
    );

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { mcp: { added: 2 } },
      existingContent,
    });

    expect(result).toBe(
      ["{", '  "mcp": { /* none yet */ /* ask ops first */', '    "added": 2', "  }", "}"].join(
        "\n",
      ),
    );
  });

  it("leaves an object that had nothing in it yet holding a line-comment note", () => {
    const existingContent = ["{", '  "mcp": { // none yet', "  }", "}"].join("\n");

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { mcp: { added: 2 } },
      existingContent,
    });

    expect(result).toBe(["{", '  "mcp": { // none yet', '    "added": 2', "  }", "}"].join("\n"));
  });

  it("ends a note at a lone CR, the way the JSONC scanner does", () => {
    // A file written with old-Mac line endings parses without an error, so it
    // reaches the editing path; a note read to the next "\n" would swallow the
    // rest of the document.
    const existingContent = '{\r  "a": 1 // note about a\r}';

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { a: 1, b: 2 },
      existingContent,
    });

    expect(result).toBe('{\r  "a": 1, // note about a\r  "b": 2\r}');
    expect(parseSharedConfig({ format: "jsonc", fileContent: result })).toEqual({ a: 1, b: 2 });
  });

  it("ends a nested note at a lone CR inside an otherwise LF file", () => {
    const existingContent = '{\n  "s": {\n    "a": 1 // note about a\r  }\n}';

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { s: { a: 1, b: 2 } },
      existingContent,
    });

    expect(result).toBe('{\n  "s": {\n    "a": 1, // note about a\n    "b": 2\r  }\n}');
    expect(parseSharedConfig({ format: "jsonc", fileContent: result })).toEqual({
      s: { a: 1, b: 2 },
    });
  });

  it("finds the comma past a lone-CR note when removing a key", () => {
    // The trivia scan has to end the note where the scanner does too: reading
    // it to the next "\n" hides the comma, and the key goes without it.
    const existingContent = '{\r  "gone": 1 // this server was retired\r  ,\r  "b": 2\r}\r';

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { b: 2 },
      existingContent,
    });

    expect(result).toBe('{\r  "b": 2\r}\r');
    expect(parseSharedConfig({ format: "jsonc", fileContent: result })).toEqual({ b: 2 });
  });

  it("reads the indentation of a lone-CR file", () => {
    const existingContent = '{\r    "a": 1\r}';

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { a: 1, b: { c: 1 } },
      existingContent,
    });

    expect(result).toBe('{\r    "a": 1,\r    "b": {\r        "c": 1\r    }\r}');
  });

  it("writes a file whole once editing it key by key would cost more than it saves", () => {
    // Every changed key re-parses the file, so a large file with a large
    // change is quadratic work. Past the budget the comments are given up
    // rather than the responsiveness.
    const stale: Record<string, unknown> = {};
    for (let index = 0; index < 2000; index += 1) {
      stale[`srv${index}`] = { type: "local", command: ["node", `server-${index}.js`] };
    }
    const existingContent = `{\n  // every server this workspace knows\n  "mcp": ${JSON.stringify(
      stale,
      null,
      2,
    )}\n}`;
    const document = { mcp: { fresh: { type: "local", command: ["node"] } } };

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toBe(JSON.stringify(document, null, 2));
  });

  it("writes a file whole when the editor refuses it", () => {
    // jsonc-parser throws on an indentation width that lands exactly on the
    // last slot of its formatting cache. A file rulesync cannot edit is
    // written whole rather than allowed to stop the command.
    const existingContent = `{\n${" ".repeat(198)}"mcp": {}\n}\n`;
    const document = { mcp: { added: { type: "local" } } };

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toBe(JSON.stringify(document, null, 2));
    expect(parseSharedConfig({ format: "jsonc", fileContent: result })).toEqual(document);
  });

  it("writes a file whole when the document it is taking is the large one", () => {
    // The cost is a parse of the text as it stands when each edit lands, so a
    // small file swelling to a large one is the same quadratic work as a large
    // file being rewritten.
    const servers: Record<string, unknown> = {};
    for (let index = 0; index < 2000; index += 1) {
      servers[`srv${index}`] = { type: "http", url: `https://example.com/${index}` };
    }
    const existingContent = ["{", "  // Server list", '  "servers": {}', "}"].join("\n");
    const document = { servers };

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toBe(JSON.stringify(document, null, 2));
  });

  it("writes a file whole when one key's new value is too large to re-indent", () => {
    // A key the file does not state yet arrives as a single edit, however much
    // of a document it carries, so counting edits alone would let a whole
    // server list through — and `modify` re-indents what it writes in time
    // quadratic in its length.
    const servers: Record<string, unknown> = {};
    for (let index = 0; index < 4000; index += 1) {
      servers[`srv${index}`] = { type: "http", url: `https://example.com/${index}` };
    }
    const existingContent = ["{", "  // shared team config", '  "theme": "dark"', "}"].join("\n");
    const document = { theme: "dark", mcp: servers };

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toBe(JSON.stringify(document, null, 2));
  });

  it("writes a file whole when several keys write too much between them", () => {
    // Each key on its own is a write the file could afford; every edit
    // re-indents against the text the ones before it left, so what has to be
    // budgeted is their sum.
    const document: Record<string, unknown> = { theme: "dark" };
    for (let seed = 0; seed < 3; seed += 1) {
      document[`block${seed}`] = urlBlock({ seed, size: 1800 });
    }
    const existingContent = ["{", "  // shared team config", '  "theme": "dark"', "}"].join("\n");

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toBe(JSON.stringify(document, null, 2));
  });

  it("writes a file whole when what it writes is nested deep enough to be indented wide", () => {
    // The value reads as 100 KB on its own, but every one of its lines is
    // written behind the indentation of the object holding it, so the text
    // that reaches the file is more than twice that.
    const leaf = urlBlock({ seed: 0, size: 2500 });
    const document = nestObject({ depth: 30, value: { leaf } });
    const existingContent = `${JSON.stringify(nestObject({ depth: 30, value: {} }), null, 2)}\n`;

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(JSON.stringify(leaf, null, 2).length).toBeLessThan(200_000);
    expect(result).toBe(JSON.stringify(document, null, 2));
  });

  it("keeps editing a file taking a value it can still re-indent", () => {
    const servers: Record<string, unknown> = {};
    for (let index = 0; index < 200; index += 1) {
      servers[`srv${index}`] = { type: "http", url: `https://example.com/${index}` };
    }
    const existingContent = ["{", "  // shared team config", '  "theme": "dark"', "}"].join("\n");
    const document = { theme: "dark", mcp: servers };

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toContain("// shared team config");
    expect(parse(result)).toEqual(document);
  });

  it("keeps editing a large file when only a few of its keys change", () => {
    const servers: Record<string, unknown> = {};
    for (let index = 0; index < 400; index += 1) {
      servers[`srv${index}`] = { type: "local", command: ["node", `server-${index}.js`] };
    }
    const existingContent = `{\n  // every server this workspace knows\n  "mcp": ${JSON.stringify(
      servers,
      null,
      2,
    )}\n}`;

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { mcp: { ...servers, fresh: { type: "http" } } },
      existingContent,
    });

    expect(result).toContain("// every server this workspace knows");
    expect(result).toContain('"fresh"');
  });

  it("steps an indent too wide to be a style by the default width", () => {
    // The formatter re-emits the indent it is given on every line it writes,
    // so a file opening with a very long one is not a width to match.
    const wide = serializeSharedConfig({
      format: "jsonc",
      document: { a: 1, b: { c: 1 } },
      existingContent: `{\n${" ".repeat(12)}"a": 1\n}`,
    });
    const readable = serializeSharedConfig({
      format: "jsonc",
      document: { a: 1, b: { c: 1 } },
      existingContent: `{\n${" ".repeat(8)}"a": 1\n}`,
    });

    expect(wide).toContain(`\n${" ".repeat(14)}"c": 1`);
    expect(readable).toContain(`\n${" ".repeat(16)}"c": 1`);
  });

  it("gives a single-line document the line ending it has none of yet", () => {
    // The only case the detected `eol` decides: `modify` reads the ending off
    // the document itself as soon as the document states one.
    const result = serializeSharedConfig({
      format: "jsonc",
      document: { a: 1, b: 2 },
      existingContent: '{"a": 1}',
    });

    expect(result).toBe(["{", '  "a": 1,', '  "b": 2', "}"].join("\n"));
  });

  it("takes a removed key's line with it on a lone-CR file", () => {
    const existingContent = '{\r  "a": 1,\r  "gone": 2 // this server was retired\r}';

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { a: 1 },
      existingContent,
    });

    expect(result).toBe('{\r  "a": 1\r}');
  });

  it("takes a removed key's trailing note with it in a trailing-comma file", () => {
    const existingContent = ["{", '  "a": 1,', '  "gone": 2, // this server was retired', "}"].join(
      "\n",
    );

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { a: 1, fresh: 3 },
      existingContent,
    });

    expect(result).not.toContain("retired");
    expect(result).toBe(["{", '  "a": 1,', '  "fresh": 3,', "}"].join("\n"));
  });

  it("leaves the note of an object that had nothing in it yet", () => {
    // `{ /* none yet */ }` says something about the object, not about the
    // first key rulesync puts in it.
    const existingContent = ["{", '  "servers": { /* none yet */ }', "}"].join("\n");

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { servers: { docs: 1 } },
      existingContent,
    });

    expect(result).toBe(
      ["{", '  "servers": { /* none yet */', '    "docs": 1', "  }", "}"].join("\n"),
    );
  });

  it("leaves an inserted key's anchor holding a block-comment note", () => {
    const existingContent = ["{", '  "a": 1 /* note about a */', "}"].join("\n");

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { a: 1, b: 2 },
      existingContent,
    });

    expect(result).toBe(["{", '  "a": 1, /* note about a */', '  "b": 2', "}"].join("\n"));
  });

  it("leaves a nested insert's anchor holding its trailing note", () => {
    const existingContent = [
      "{",
      '  "mcp": {',
      '    "docs": 1 // note about docs',
      "  }",
      "}",
    ].join("\n");

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { mcp: { docs: 1, fresh: 2 } },
      existingContent,
    });

    expect(result).toBe(
      ["{", '  "mcp": {', '    "docs": 1, // note about docs', '    "fresh": 2', "  }", "}"].join(
        "\n",
      ),
    );
  });

  it("leaves an inserted key's anchor holding its trailing note on CRLF files", () => {
    const existingContent = ["{", '  "a": 1 // note about a', "}"].join("\r\n");

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { a: 1, b: 2 },
      existingContent,
    });

    expect(result).toBe(["{", '  "a": 1, // note about a', '  "b": 2', "}"].join("\r\n"));
  });

  it("leaves a comment written on its own line where the author put it", () => {
    // Only the note sharing the anchor's line is claimed: a comment on its own
    // line may describe the object, the key above it, or the key below it.
    const existingContent = ["{", '  "a": 1', "  // own line", "}"].join("\n");

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { a: 1, b: 2 },
      existingContent,
    });

    expect(result).toBe(["{", '  "a": 1,', '  "b": 2', "  // own line", "}"].join("\n"));
  });

  it("takes the trailing spaces of a removed key's line with it", () => {
    const existingContent = ["{", '  "gone": 1,  ', '  "b": 2', "}"].join("\n");

    const result = serializeSharedConfig({ format: "jsonc", document: { b: 2 }, existingContent });

    expect(result).toBe(["{", '  "b": 2', "}"].join("\n"));
  });

  it("keeps a trailing note that a surviving sibling shares the line with", () => {
    const existingContent = ["{", '  "gone": 1, "b": 2 // about this line', "}"].join("\n");
    const document = parse(existingContent);
    delete document.gone;

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toContain("// about this line");
    expect(parse(result)).toEqual({ b: 2 });
  });

  it("keeps a sibling that shares the removed key's line", () => {
    // Taking the newline above would splice `"edit"` onto the comment line and
    // comment out a permission rulesync means to write.
    const existingContent = [
      "{",
      '  "permission": {',
      "    // managed",
      '    "bash": "deny", "edit": "allow"',
      "  }",
      "}",
    ].join("\n");
    const document = parse(existingContent);
    document.permission = { edit: "allow" };

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toContain("// managed");
    expect(parse(result)).toEqual({ permission: { edit: "allow" } });
  });

  it("keeps the object closed when the removed key shares its line with the brace", () => {
    const existingContent = ["{", '  "kept": 0,', "  // note", '  "gone": 1 }'].join("\n");
    const document = parse(existingContent);
    delete document.gone;

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toContain("// note");
    // The brace still closes the object rather than sitting inside the comment.
    expect(result.split("\n").at(-1)?.trim()).toBe("}");
    expect(parse(result)).toEqual({ kept: 0 });
  });

  it("falls back to the whole-document writer when a key is stated twice", () => {
    // `jsonc-parser` edits the first occurrence while the parsed value comes from
    // the last one, so an in-place edit would land on the copy nothing reads and
    // silently leave the effective value untouched.
    const existingContent = [
      "{",
      '  "permission": { "bash": "allow" },',
      '  "permission": { "bash": "deny" }',
      "}",
    ].join("\n");
    const document = parse(existingContent);
    document.permission = { bash: "ask" };

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toBe(
      stringifySharedConfig({ format: "jsonc", document: { permission: { bash: "ask" } } }),
    );
    expect(parse(result)).toEqual({ permission: { bash: "ask" } });
  });

  it("falls back to the whole-document writer when a nested key is stated twice", () => {
    const existingContent = ["{", '  "permission": { "bash": "allow", "bash": "deny" }', "}"].join(
      "\n",
    );
    const document = parse(existingContent);
    document.permission = { bash: "ask" };

    const result = serializeSharedConfig({ format: "jsonc", document, existingContent });

    expect(result).toBe(
      stringifySharedConfig({ format: "jsonc", document: { permission: { bash: "ask" } } }),
    );
  });

  it("falls back to the whole-document writer for an empty file", () => {
    expect(
      serializeSharedConfig({ format: "jsonc", document: { a: 1 }, existingContent: "  \n" }),
    ).toBe(stringifySharedConfig({ format: "jsonc", document: { a: 1 } }));
  });

  it("falls back to the whole-document writer for content that does not parse", () => {
    expect(
      serializeSharedConfig({ format: "jsonc", document: { a: 1 }, existingContent: "{ oops" }),
    ).toBe(stringifySharedConfig({ format: "jsonc", document: { a: 1 } }));
  });

  it("falls back to the whole-document writer for a non-object root", () => {
    expect(
      serializeSharedConfig({ format: "jsonc", document: { a: 1 }, existingContent: "[1, 2]" }),
    ).toBe(stringifySharedConfig({ format: "jsonc", document: { a: 1 } }));
  });

  it("falls back to the whole-document writer when the file uses a prototype-pollution key", () => {
    // Editing would leave the key in the file, because it is absent from every
    // document rulesync parses and so never shows up as a difference. The
    // whole-document writer drops it, which is what it has always done.
    const existingContent = [
      "{",
      "  // kept only by the edit path",
      '  "__proto__": { "a": 1 }',
      "}",
    ].join("\n");

    const result = serializeSharedConfig({ format: "jsonc", document: { a: 1 }, existingContent });

    expect(result).toBe(stringifySharedConfig({ format: "jsonc", document: { a: 1 } }));
    expect(result).not.toContain("__proto__");
  });

  it("keeps the comments of a JSONC file that holds nothing else", () => {
    const logger = createMockLogger();
    const write = (existingContent: string): string =>
      serializeSharedConfig({ format: "jsonc", document: { a: 1 }, existingContent, logger });

    const result = write("// Mine.\n/* Too. */\n");

    expect(result).toBe('// Mine.\n/* Too. */\n{\n  "a": 1\n}');
    expect(write(result)).toBe(result);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  describe("reporting comments lost inside a replaced value", () => {
    const existingContent = `{
  // Kept.
  "permission": {
    // First.
    "bash": { "*": "ask" },
    "read": { "*": "allow" } // see https://example.com
  },
  "url": "https://example.com"
}`;
    const write = (
      document: Record<string, unknown>,
      existing = existingContent,
    ): { result: string; warnings: string[] } => {
      const logger = createMockLogger();
      const result = serializeSharedConfig({
        format: "jsonc",
        document,
        existingContent: existing,
        orderedKeys: ["permission"],
        filePath: "/work/comments.jsonc",
        logger,
      });
      return { result, warnings: logger.warn.mock.calls.map(([message]) => String(message)) };
    };
    const bash = { "*": "ask" };
    const read = { "*": "allow" };
    const url = "https://example.com";

    it("warns, naming the key and the file, when reordering drops them", () => {
      const { result, warnings } = write({ permission: { read, bash }, url });

      expect(Object.keys(JSON.parse(result.replace("// Kept.", "")).permission)).toEqual([
        "read",
        "bash",
      ]);
      expect(result).toContain("// Kept.");
      expect(warnings).toEqual([
        'Comments inside "permission" in "/work/comments.jsonc" are not preserved, because the value was removed, or it or its key order changed.',
      ]);
    });

    it("warns when a removed key had comments inside", () => {
      const existing =
        '{ "mcp": { "old": { /* c */ }, "bare": {}, "new": {} }, "permission": [ // c\n ] }';
      expect(write({ mcp: { new: {} } }, existing).warnings).toEqual([
        expect.stringContaining('Comments inside "mcp" > "old", "permission" in'),
      ]);
      expect(
        write({ permission: undefined, url }, `{ "permission": { /* c */ }, "url": "${url}" }`)
          .warnings,
      ).toEqual([expect.stringContaining('Comments inside "permission" in')]);
    });

    it("says nothing when no comment is lost", () => {
      expect(
        write({ url }, `{ /* kept */ "permission": { "https://a//*": "ask" }, "url": "${url}" }`)
          .warnings,
      ).toEqual([]);
      // Edited in place, with the comments still there.
      const edited = write({ permission: { bash, read, edit: "deny" }, url });
      expect(edited.result).toContain("// First.");
      expect(edited.result).toContain("// see");
      expect(edited.warnings).toEqual([]);
      // Replaced whole, but only the URLs in it look like comments.
      const plain = '{ "permission": { "a": { "https://a//*": "ask" }, "b": "deny" } }';
      expect(
        write({ permission: { b: "deny", a: { "https://a//*": "ask" } } }, plain).warnings,
      ).toEqual([]);
    });

    it("names the innermost replaced value, and only some of many", () => {
      const lists = Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [`k${n}`, [n]]));
      const existing = `{ "m": { ${Object.keys(lists)
        .map((key) => `"${key}": [ /* c */ ]`)
        .join(", ")} } }`;
      expect(write({ m: lists }, existing).warnings).toEqual([
        expect.stringContaining(
          '"m" > "k1", "m" > "k2", "m" > "k3", "m" > "k4", "m" > "k5" and 2 more',
        ),
      ]);
    });
  });

  describe("reporting the whole-document fallback", () => {
    it("warns once, naming the file and the reason, when the file does not parse", () => {
      const logger = createMockLogger();
      const filePath = "/work/opencode.jsonc";

      serializeSharedConfig({
        format: "jsonc",
        document: { a: 1 },
        existingContent: "{ oops",
        filePath,
        logger,
      });
      serializeSharedConfig({
        format: "jsonc",
        document: { a: 2 },
        existingContent: "{ oops",
        filePath,
        logger,
      });

      const warnings = wholeRewriteWarnings(logger);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(JSON.stringify(filePath));
      expect(warnings[0]).toContain("because it could not be parsed");
      expect(warnings[0]).toContain("not preserved");
    });

    it("reports each fallback reason in the warning", () => {
      const cases: {
        existingContent: string;
        document: Record<string, unknown>;
        reason: string;
      }[] = [
        { existingContent: "[1, 2]", document: { a: 1 }, reason: "its root is not an object" },
        {
          existingContent: '{ "a": 1, "a": 2 }',
          document: { a: 3 },
          reason: 'it states the key "a" twice',
        },
        {
          existingContent: '{ "__proto__": { "a": 1 } }',
          document: { a: 1 },
          reason: 'it uses the key "__proto__"',
        },
        {
          // jsonc-parser throws on an indentation width that lands exactly on
          // the last slot of its formatting cache.
          existingContent: `{\n${" ".repeat(198)}"mcp": {}\n}\n`,
          document: { mcp: { added: { type: "local" } } },
          reason: "the editor refused it",
        },
      ];

      for (const [index, { existingContent, document, reason }] of cases.entries()) {
        const logger = createMockLogger();
        serializeSharedConfig({
          format: "jsonc",
          document,
          existingContent,
          filePath: `/work/case-${index}.json`,
          logger,
        });
        const warnings = wholeRewriteWarnings(logger);
        expect(warnings, reason).toHaveLength(1);
        expect(warnings[0]).toContain(reason);
      }
    });

    it("reports the edit budget as the reason when it is exceeded", () => {
      const stale: Record<string, unknown> = {};
      for (let index = 0; index < 2000; index += 1) {
        stale[`srv${index}`] = { type: "local", command: ["node", `server-${index}.js`] };
      }
      const existingContent = `{\n  "mcp": ${JSON.stringify(stale, null, 2)}\n}`;
      const logger = createMockLogger();

      serializeSharedConfig({
        format: "jsonc",
        document: { mcp: { fresh: { type: "local", command: ["node"] } } },
        existingContent,
        filePath: "/work/large.json",
        logger,
      });

      expect(wholeRewriteWarnings(logger)[0]).toContain("too large, with too much of it changing");
    });

    it("reports the write budget as the reason when one key writes too much", () => {
      // A single new key carrying a whole server list is one edit, so only
      // the written-bytes budget stops it.
      const servers: Record<string, unknown> = {};
      for (let index = 0; index < 4000; index += 1) {
        servers[`srv${index}`] = { type: "http", url: `https://example.com/${index}` };
      }
      const existingContent = ["{", "  // shared team config", '  "theme": "dark"', "}"].join("\n");
      const logger = createMockLogger();

      serializeSharedConfig({
        format: "jsonc",
        document: { theme: "dark", mcp: servers },
        existingContent,
        filePath: "/work/wide.json",
        logger,
      });

      expect(wholeRewriteWarnings(logger)[0]).toContain(
        "its changed keys write more new text than editing in place can afford",
      );
    });

    it("truncates a duplicated key that is longer than a warning should carry", () => {
      const key = "k".repeat(10_000);
      const logger = createMockLogger();

      serializeSharedConfig({
        format: "jsonc",
        document: { a: 1 },
        existingContent: `{ "${key}": 1, "${key}": 2 }`,
        filePath: "/work/long-key.json",
        logger,
      });

      const warnings = wholeRewriteWarnings(logger);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("…(truncated)");
      expect(warnings[0]?.length).toBeLessThan(400);
    });

    it("still returns the whole document when the logger itself throws", () => {
      const logger = createMockLogger();
      logger.warn.mockImplementation(() => {
        throw new Error("logger is broken");
      });

      const result = serializeSharedConfig({
        format: "jsonc",
        document: { a: 1 },
        existingContent: "{ oops",
        filePath: "/work/opencode.jsonc",
        logger,
      });

      expect(result).toBe(stringifySharedConfig({ format: "jsonc", document: { a: 1 } }));
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it("strips control characters from the file name it reports", () => {
      const logger = createMockLogger();

      serializeSharedConfig({
        format: "jsonc",
        document: { a: 1 },
        existingContent: "{ oops",
        filePath: "/work/evil\u001b[31m.json",
        logger,
      });

      const [warning] = wholeRewriteWarnings(logger);
      expect(warning).not.toContain("\u001b");
      expect(warning).toContain('"/work/evil[31m.json"');
    });

    it("stays silent when the file is edited in place", () => {
      const logger = createMockLogger();
      const existingContent = '{\n  // keep me\n  "a": 1\n}\n';

      const result = serializeSharedConfig({
        format: "jsonc",
        document: { a: 2 },
        existingContent,
        filePath: "/work/opencode.jsonc",
        logger,
      });

      expect(result).toContain("// keep me");
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("stays silent for an empty file and for the non-JSONC formats", () => {
      const logger = createMockLogger();

      serializeSharedConfig({
        format: "jsonc",
        document: { a: 1 },
        existingContent: "  \n",
        filePath: "/work/empty.json",
        logger,
      });
      serializeSharedConfig({
        format: "json",
        document: { a: 1 },
        existingContent: "{ oops",
        filePath: "/work/settings.json",
        logger,
      });
      serializeSharedConfig({
        format: "yaml",
        document: { a: 1 },
        existingContent: "a: 2\n",
        filePath: "/work/config.yaml",
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("warns through serializeSharedConfigFile, naming the file key when no path is given", () => {
      const logger = createMockLogger();

      serializeSharedConfigFile({
        fileKey: "opencode.json",
        document: { permission: {} },
        existingContent: "{ oops",
        logger,
      });

      const [warning] = wholeRewriteWarnings(logger);
      expect(warning).toContain('"opencode.json"');
      expect(warning).toContain("because it could not be parsed");
    });
  });

  it("re-serializes every non-JSONC format", () => {
    // YAML/TOML/JSON writers are unchanged: the existing content is ignored.
    expect(
      serializeSharedConfig({
        format: "json",
        document: { a: 1 },
        existingContent: '{\n    "a": 2\n}',
      }),
    ).toBe(stringifySharedConfig({ format: "json", document: { a: 1 } }));
    expect(
      serializeSharedConfig({ format: "yaml", document: { a: 1 }, existingContent: "a: 2\n" }),
    ).toBe(stringifySharedConfig({ format: "yaml", document: { a: 1 } }));
  });
});

describe("mergeSharedConfigShallow", () => {
  it("replaces patch keys wholesale and preserves the rest", () => {
    const merged = mergeSharedConfigShallow({
      base: { hooks: { old: true }, model: "hermes-3" },
      patch: { hooks: { new: true } },
    });
    expect(merged).toEqual({ hooks: { new: true }, model: "hermes-3" });
  });
});

describe("mergeSharedConfigDeep", () => {
  it("merges nested plain objects key-by-key (patch wins)", () => {
    const merged = mergeSharedConfigDeep({
      base: { approvals: { deny: ["rm -rf *"] } },
      patch: { approvals: { mode: "smart" } },
    });
    expect(merged).toEqual({ approvals: { deny: ["rm -rf *"], mode: "smart" } });
  });

  it("replaces arrays and scalars wholesale", () => {
    const merged = mergeSharedConfigDeep({
      base: { list: [1, 2], flag: true },
      patch: { list: [3], flag: false },
    });
    expect(merged).toEqual({ list: [3], flag: false });
  });

  it("retracts a key whose patch value is undefined", () => {
    // Same spelling as `replace-owned-keys`. Leaving the key present with an
    // `undefined` value disappears from YAML and JSON output but makes the TOML
    // serializer throw.
    const merged = mergeSharedConfigDeep({
      base: { keep: 1, drop: true },
      patch: { drop: undefined },
    });
    expect(merged).toEqual({ keep: 1 });
    expect(Object.hasOwn(merged, "drop")).toBe(false);
  });

  it("drops prototype-pollution keys from the patch", () => {
    const merged = mergeSharedConfigDeep({
      base: {},
      patch: JSON.parse('{"__proto__":{"polluted":true},"ok":1}'),
    });
    expect(merged).toEqual({ ok: 1 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("SHARED_CONFIG_OWNERSHIP", () => {
  it("declares exactly the writer features the processor registry derives per file", () => {
    // minWriters: 1 so declarations for gateway-managed files with a single
    // writer (e.g. the global kilo config) are validated against the registry
    // too, not just the cross-feature shared ones.
    const derived = new Map(
      deriveSharedFileWriters({ minWriters: 1 }).map((w) => [w.key, [...w.features]]),
    );
    for (const [fileKey, declaration] of Object.entries(SHARED_CONFIG_OWNERSHIP)) {
      expect(
        Object.keys(declaration.features).toSorted(),
        `ownership declaration for '${fileKey}' out of sync with the registry-derived writers`,
      ).toEqual(derived.get(fileKey) ?? []);
    }
  });

  it("declares exactly the writer features the registry derives per shared Markdown file", () => {
    const derived = new Map(deriveSharedFileWriters().map((w) => [w.key, [...w.features]]));
    for (const [fileKey, declaration] of Object.entries(SHARED_MARKDOWN_OWNERSHIP)) {
      expect(
        Object.keys(declaration.features).toSorted(),
        `Markdown ownership declaration for '${fileKey}' out of sync with the registry-derived writers`,
      ).toEqual(derived.get(fileKey) ?? []);
      // A Markdown file is never parsed by the gateway, so it must not also be
      // declared as a config file.
      expect(SHARED_CONFIG_OWNERSHIP[fileKey]).toBeUndefined();
    }
  });

  it("declares exactly the writer features the registry derives per shared list file", () => {
    const derived = new Map(deriveSharedFileWriters().map((w) => [w.key, [...w.features]]));
    for (const [fileKey, declaration] of Object.entries(SHARED_LIST_OWNERSHIP)) {
      expect(
        Object.keys(declaration.features).toSorted(),
        `list ownership declaration for '${fileKey}' out of sync with the registry-derived writers`,
      ).toEqual(derived.get(fileKey) ?? []);
      expect(SHARED_CONFIG_OWNERSHIP[fileKey]).toBeUndefined();
    }
  });

  it("accounts for every registry-derived shared file with an ownership declaration", () => {
    const unaccounted = deriveSharedFileWriters()
      .map((writer) => writer.key)
      .filter(
        (key) =>
          SHARED_CONFIG_OWNERSHIP[key] === undefined &&
          SHARED_MARKDOWN_OWNERSHIP[key] === undefined &&
          SHARED_LIST_OWNERSHIP[key] === undefined,
      );
    expect(
      unaccounted,
      "a shared file appeared without an ownership decision; declare it in SHARED_CONFIG_OWNERSHIP",
    ).toEqual([]);
  });

  it("resolves every custom policyFunction name to an exported function", () => {
    // The `custom` policy references its implementation by string name; a rename
    // that misses the declaration would otherwise stale silently. Pin the names
    // so they must resolve to a real exported function of this module.
    const exports = sharedConfigGateway as Record<string, unknown>;
    for (const [fileKey, declaration] of Object.entries(SHARED_CONFIG_OWNERSHIP)) {
      for (const [feature, policy] of Object.entries(declaration.features)) {
        if (policy?.kind !== "custom") continue;
        expect(
          typeof exports[policy.policyFunction],
          `policyFunction '${policy.policyFunction}' declared for feature '${feature}' on ` +
            `'${fileKey}' does not resolve to an exported function in shared-config-gateway.ts`,
        ).toBe("function");
      }
    }
  });
});

describe("ensured keys", () => {
  it("only the Claude Code settings files and Pi's models.json ensure a key, and it is $schema", () => {
    const expected: Record<string, string> = {
      [CLAUDE_SETTINGS_SHARED_FILE_KEY]: CLAUDECODE_SETTINGS_SCHEMA_URL,
      [CLAUDE_SETTINGS_LOCAL_SHARED_FILE_KEY]: CLAUDECODE_SETTINGS_SCHEMA_URL,
      ".pi/agent/models.json": PI_MODELS_SCHEMA_URL,
    };
    const ensuring = Object.entries(SHARED_CONFIG_OWNERSHIP)
      .filter(([, declaration]) => declaration.ensuredKeys !== undefined)
      .map(([fileKey]) => fileKey)
      .toSorted();
    expect(ensuring).toEqual(Object.keys(expected).toSorted());
    for (const fileKey of ensuring) {
      expect(SHARED_CONFIG_OWNERSHIP[fileKey]?.ensuredKeys).toEqual({
        $schema: expected[fileKey],
      });
    }
  });

  it("adds $schema as the first key of .claude/settings.json when the file lacks it", () => {
    const result = applySharedConfigPatch({
      fileKey: CLAUDE_SETTINGS_SHARED_FILE_KEY,
      feature: "hooks",
      existingContent: JSON.stringify({ permissions: { allow: ["Bash(git *)"] } }, null, 2),
      patch: { hooks: { PreToolUse: [] } },
    });

    const parsed = JSON.parse(result);
    expect(Object.keys(parsed)).toEqual(["$schema", "permissions", "hooks"]);
    expect(parsed.$schema).toBe(CLAUDECODE_SETTINGS_SCHEMA_URL);
  });

  it("adds $schema to a settings file that did not exist yet", () => {
    const result = applySharedConfigPatch({
      fileKey: CLAUDE_SETTINGS_SHARED_FILE_KEY,
      feature: "hooks",
      existingContent: "",
      patch: { hooks: { PreToolUse: [] } },
    });

    expect(JSON.parse(result)).toEqual({
      $schema: CLAUDECODE_SETTINGS_SCHEMA_URL,
      hooks: { PreToolUse: [] },
    });
    expect(result.startsWith(`{\n  "$schema": "${CLAUDECODE_SETTINGS_SCHEMA_URL}",`)).toBe(true);
  });

  it("leaves a $schema the file already states untouched, whatever its value and place", () => {
    const pinned = "https://mirror.example.test/claude-code-settings-v1.json";
    const result = applySharedConfigPatch({
      fileKey: CLAUDE_SETTINGS_SHARED_FILE_KEY,
      feature: "hooks",
      existingContent: JSON.stringify({ permissions: {}, $schema: pinned }, null, 2),
      patch: { hooks: { PreToolUse: [] } },
    });

    const parsed = JSON.parse(result);
    expect(parsed.$schema).toBe(pinned);
    expect(Object.keys(parsed)).toEqual(["permissions", "$schema", "hooks"]);
  });

  it("ensures $schema through the custom-policy writers' serializer, for both settings files", () => {
    const settings: ClaudeSettingsJson = applyIgnoreReadDenies({
      settings: {},
      readDenies: [buildReadDenyEntry(".env")],
    });
    for (const fileKey of [
      CLAUDE_SETTINGS_SHARED_FILE_KEY,
      CLAUDE_SETTINGS_LOCAL_SHARED_FILE_KEY,
    ]) {
      const result = serializeSharedConfigFile({
        fileKey,
        document: settings,
        existingContent: "",
      });
      expect(JSON.parse(result)).toEqual({
        $schema: CLAUDECODE_SETTINGS_SCHEMA_URL,
        permissions: { deny: ["Read(.env)"] },
      });
      expect(Object.keys(JSON.parse(result))[0]).toBe("$schema");
    }
  });

  it("writes nothing extra into a file whose declaration ensures no key", () => {
    const result = serializeSharedConfigFile({
      fileKey: "opencode.json",
      document: { mcp: { srv: { type: "local", command: ["node"] } } },
      existingContent: "",
    });
    expect(JSON.parse(result)).toEqual({ mcp: { srv: { type: "local", command: ["node"] } } });
    expect(result).not.toContain("$schema");
  });

  it("refuses to serialize an undeclared file", () => {
    expect(() =>
      serializeSharedConfigFile({
        fileKey: "nope/unknown.json",
        document: {},
        existingContent: "",
      }),
    ).toThrow(/no SHARED_CONFIG_OWNERSHIP declaration/);
  });

  it("inserts a leading key in front of every property of a JSONC file and keeps its comments", () => {
    // The two Claude Code settings files are plain JSON and are written whole,
    // so this exercises the edit path a JSONC declaration with an ensured key
    // would take: `modify` is asked for index 0, and the notes an author wrote
    // at the top of the file and beside its keys all stay where they were.
    const existingContent = ["{ // header", "  // about a", '  "a": 1, // trailing', "}"].join(
      "\n",
    );

    const result = serializeSharedConfig({
      format: "jsonc",
      document: { $schema: "https://example.test/schema.json", a: 1 },
      existingContent,
      leadingKeys: ["$schema"],
    });

    expect(result).toBe(
      [
        "{ // header",
        '  "$schema": "https://example.test/schema.json",',
        "  // about a",
        '  "a": 1, // trailing',
        "}",
      ].join("\n"),
    );
    expect(Object.keys(parseSharedConfig({ format: "jsonc", fileContent: result }))).toEqual([
      "$schema",
      "a",
    ]);
  });

  it("keeps a leading key a JSONC file already states where the file put it", () => {
    const existingContent = '{\n  "a": 1,\n  "$schema": "https://pinned.test/s.json"\n}';
    const result = serializeSharedConfig({
      format: "jsonc",
      document: { $schema: "https://pinned.test/s.json", a: 2 },
      existingContent,
      leadingKeys: ["$schema"],
    });
    expect(result).toBe('{\n  "a": 2,\n  "$schema": "https://pinned.test/s.json"\n}');
  });
});

describe("applySharedConfigPatch", () => {
  it("executes replace-owned-keys: owned key replaced, user keys preserved", () => {
    const result = applySharedConfigPatch({
      fileKey: HERMES_CONFIG_SHARED_FILE_KEY,
      feature: "hooks",
      existingContent: "model: hermes-large\nhooks:\n  stale: true\n",
      patch: { hooks: { pre_tool_call: [] } },
    });
    expect(parseSharedConfig({ format: "yaml", fileContent: result })).toEqual({
      model: "hermes-large",
      hooks: { pre_tool_call: [] },
    });
  });

  it("retracts an owned key whose patch value is undefined (replace-owned-keys)", () => {
    // A feature retracts a key it owns by setting that key to `undefined` in the
    // patch (e.g. a regeneration that yields no entries). The key is removed from
    // the merged document, while unowned user keys are preserved untouched.
    const result = applySharedConfigPatch({
      fileKey: HERMES_CONFIG_SHARED_FILE_KEY,
      feature: "hooks",
      existingContent: "model: hermes-large\nhooks:\n  stale: true\n",
      patch: { hooks: undefined },
    });
    expect(parseSharedConfig({ format: "yaml", fileContent: result })).toEqual({
      model: "hermes-large",
    });
  });

  it("rejects a patch that strays outside the feature's owned keys", () => {
    expect(() =>
      applySharedConfigPatch({
        fileKey: HERMES_CONFIG_SHARED_FILE_KEY,
        feature: "hooks",
        existingContent: "",
        patch: { hooks: {}, model: "hijacked" },
      }),
    ).toThrow(/undeclared keys \[model\]/);
  });

  it.each([CLAUDE_SETTINGS_LOCAL_SHARED_FILE_KEY, CLAUDE_SETTINGS_SHARED_FILE_KEY])(
    "lets the rules feature own exactly `language` in %s",
    (fileKey) => {
      // The root `language` key of rulesync.jsonc is delivered to Claude Code as
      // its native setting; the sibling keys other features and the user own
      // pass through untouched.
      const result = applySharedConfigPatch({
        fileKey,
        feature: "rules",
        existingContent: JSON.stringify(
          { permissions: { deny: ["Read(.env)"] }, language: "french", model: "opus" },
          null,
          2,
        ),
        patch: { language: "japanese" },
      });
      expect(JSON.parse(result)).toEqual({
        $schema: CLAUDECODE_SETTINGS_SCHEMA_URL,
        permissions: { deny: ["Read(.env)"] },
        language: "japanese",
        model: "opus",
      });

      expect(() =>
        applySharedConfigPatch({
          fileKey,
          feature: "rules",
          existingContent: "",
          patch: { language: "japanese", model: "hijacked" },
        }),
      ).toThrow(/undeclared keys \[model\]/);
    },
  );

  it("rejects an ensured key in a feature patch: ensuring is not ownership", () => {
    // `$schema` is added by the serializer from the declaration, never granted
    // to a feature, so a hooks patch that carries it is still a stray write.
    expect(() =>
      applySharedConfigPatch({
        fileKey: CLAUDE_SETTINGS_SHARED_FILE_KEY,
        feature: "hooks",
        existingContent: "",
        patch: { hooks: {}, $schema: "https://example.com/other.json" },
      }),
    ).toThrow(/undeclared keys \[\$schema\]/);
  });

  it("executes deep-merge with replaceKeys snapshots", () => {
    const result = applySharedConfigPatch({
      fileKey: HERMES_CONFIG_SHARED_FILE_KEY,
      feature: "permissions",
      existingContent: [
        "approvals:",
        "  mode: smart",
        "permissions:",
        "  rulesync:",
        "    stale: true",
      ].join("\n"),
      patch: {
        approvals: { deny: ["rm -rf *"] },
        permissions: { rulesync: { fresh: true } },
      },
    });
    expect(parseSharedConfig({ format: "yaml", fileContent: result })).toEqual({
      // Deep merge: the user's approvals.mode coexists with the generated deny.
      approvals: { mode: "smart", deny: ["rm -rf *"] },
      // Snapshot key: replaced wholesale, the stale entry is not resurrected.
      permissions: { rulesync: { fresh: true } },
    });
  });

  it("preserves nested sibling keys under deep-merge (the takt provider_options regression)", () => {
    const result = applySharedConfigPatch({
      fileKey: TAKT_CONFIG_SHARED_FILE_KEY,
      feature: "permissions",
      existingContent: [
        "provider: codex",
        "provider_options:",
        "  codex:",
        "    base_url: http://127.0.0.1:8080",
      ].join("\n"),
      patch: { provider_options: { codex: { network_access: true } } },
    });
    expect(parseSharedConfig({ format: "yaml", fileContent: result })).toEqual({
      provider: "codex",
      provider_options: {
        codex: { base_url: "http://127.0.0.1:8080", network_access: true },
      },
    });
  });

  it("preserves a JSONC file's comments end-to-end", () => {
    // A JSONC file such as `.xum/mcp.jsonc` may carry comments the user (or
    // the tool's own scaffold) wrote, so a regeneration must not strip them.
    const existingContent = [
      "// For more info, visit https://aka.ms/vscode-add-mcp",
      "{",
      '  "inputs": [{ "id": "api-key", "type": "promptString" }],',
      '  "servers": {',
      "    // Retired, but the note explains why.",
      '    "stale": { "command": "old" }',
      "  }",
      "}",
    ].join("\n");

    const result = applySharedConfigPatch({
      fileKey: ".xum/mcp.jsonc",
      feature: "mcp",
      existingContent,
      patch: { servers: { fresh: { command: "node" } } },
    });

    expect(result).toContain("// For more info, visit https://aka.ms/vscode-add-mcp");
    // The note outlives the entry it describes: removing a key never reaches back
    // over the line above it, so a comment is only ever dropped by the user.
    expect(result).toContain("// Retired, but the note explains why.");
    expect(parseSharedConfig({ format: "jsonc", fileContent: result })).toEqual({
      inputs: [{ id: "api-key", type: "promptString" }],
      servers: { fresh: { command: "node" } },
    });
  });

  it("preserves comments around a dotted owned key", () => {
    // `amp.mcpServers` is one literal key, not a path: the editor must replace
    // the key spelled with the dot and leave the comment beside it alone.
    const existingContent = [
      "{",
      "  // Kept by hand: the editor settings this project shares.",
      '  "amp.notifications.enabled": true,',
      '  "amp.mcpServers": { "stale": { "command": "old" } }',
      "}",
    ].join("\n");

    const result = applySharedConfigPatch({
      fileKey: ".amp/settings.json",
      feature: "mcp",
      existingContent,
      patch: { "amp.mcpServers": { fresh: { command: "node" } } },
    });

    expect(result).toContain("// Kept by hand: the editor settings this project shares.");
    expect(parseSharedConfig({ format: "jsonc", fileContent: result })).toEqual({
      "amp.notifications.enabled": true,
      "amp.mcpServers": { fresh: { command: "node" } },
    });
  });

  it("retracts an owned key from .vscode/settings.json without touching the rest", () => {
    // The file the issue names: a settings file that is mostly the user's, with
    // one dotted key rulesync owns and, this run, no longer has anything to say
    // about.
    const existingContent = [
      "{",
      "  // Editor settings this project shares.",
      '  "editor.formatOnSave": true,',
      '  "chat.tools.terminal.autoApprove": { "ls": true }',
      "}",
    ].join("\n");

    const result = applySharedConfigPatch({
      fileKey: ".vscode/settings.json",
      feature: "permissions",
      existingContent,
      patch: { "chat.tools.terminal.autoApprove": undefined },
    });

    expect(result).toBe(
      ["{", "  // Editor settings this project shares.", '  "editor.formatOnSave": true', "}"].join(
        "\n",
      ),
    );
  });

  it("preserves the comments of opencode.json and kilo.json", () => {
    const existingContent = [
      "{",
      "  // The model this project talks to.",
      '  "model": "x",',
      '  "permission": { "bash": "allow" }',
      "}",
    ].join("\n");

    for (const fileKey of ["opencode.json", "kilo.json"] as const) {
      const result = applySharedConfigPatch({
        fileKey,
        feature: "mcp",
        existingContent,
        patch: { mcp: { fresh: { type: "local", command: ["node"] } } },
      });

      expect(result).toContain("// The model this project talks to.");
      expect(parseSharedConfig({ format: "jsonc", fileContent: result })).toEqual({
        model: "x",
        permission: { bash: "allow" },
        mcp: { fresh: { type: "local", command: ["node"] } },
      });
    }
  });

  it("keeps the user keys of a file that states a prototype-pollution key", () => {
    // The edit path bails out on such a file and the whole document is
    // rewritten, dropping the pollution key — but everything the user
    // legitimately wrote beside it has to survive that rewrite.
    const result = applySharedConfigPatch({
      fileKey: "opencode.json",
      feature: "mcp",
      existingContent: [
        "{",
        '  "model": "x",',
        '  "__proto__": { "polluted": true },',
        '  "permission": { "bash": "allow" }',
        "}",
      ].join("\n"),
      patch: { mcp: { fresh: { type: "local", command: ["node"] } } },
    });

    expect(result).not.toContain("__proto__");
    expect(parseSharedConfig({ format: "jsonc", fileContent: result })).toEqual({
      model: "x",
      permission: { bash: "allow" },
      mcp: { fresh: { type: "local", command: ["node"] } },
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("rejects writes to undeclared files and undeclared writer features", () => {
    expect(() =>
      applySharedConfigPatch({
        fileKey: "unknown.json",
        feature: "mcp",
        existingContent: "",
        patch: {},
      }),
    ).toThrow(/no SHARED_CONFIG_OWNERSHIP declaration/);
    expect(() =>
      applySharedConfigPatch({
        fileKey: TAKT_CONFIG_SHARED_FILE_KEY,
        feature: "hooks",
        existingContent: "",
        patch: {},
      }),
    ).toThrow(/declares no ownership/);
  });

  it("directs custom-policy features to their policy function", () => {
    expect(() =>
      applySharedConfigPatch({
        fileKey: ".claude/settings.json",
        feature: "ignore",
        existingContent: "",
        patch: {},
      }),
    ).toThrow(/applyIgnoreReadDenies/);
  });
});

// ---------------------------------------------------------------------------
// `.claude/settings.json` custom policy
// ---------------------------------------------------------------------------

// The permissions feature parses "Bash(npm *)" into its tool name; the gateway
// is agnostic to the format and takes this extractor as a parameter.
const toolNameOf = (entry: string): string => {
  const parenIndex = entry.indexOf("(");
  return parenIndex === -1 ? entry : entry.slice(0, parenIndex);
};

describe("diffSharedConfigOwnedKeys", () => {
  it("should report a TOML table removed from the file as a key deletion", () => {
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: CODEXCLI_CONFIG_SHARED_FILE_KEY,
        existingContent: 'model = "gpt-5"\n\n[mcp_servers.foo]\ncommand = "foo"\n',
        newContent: 'model = "gpt-5"\n',
      }),
    ).toEqual([{ action: "delete", key: "mcp_servers", keyPath: ["mcp_servers"] }]);
  });

  it("should report a retracted servers key in .xum/mcp.jsonc and mcp_servers in .vibe/config.toml as deletions", () => {
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: ".xum/mcp.jsonc",
        existingContent: JSON.stringify({ inputs: [], servers: { foo: { command: "foo" } } }),
        newContent: JSON.stringify({ inputs: [] }),
      }),
    ).toEqual([{ action: "delete", key: "servers", keyPath: ["servers"] }]);
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: VIBE_CONFIG_SHARED_FILE_KEY,
        existingContent: ['active_model = "a"', "mcp_servers = []", ""].join("\n"),
        newContent: 'active_model = "a"\n',
      }),
    ).toEqual([{ action: "delete", key: "mcp_servers", keyPath: ["mcp_servers"] }]);
  });

  it("should report a key whose order the tool reads when only its order changes", () => {
    // OpenCode applies the last matching rule, so the same rules in another
    // order decide differently and the write changes the key.
    const unsafe = { $schema: "x", permission: { bash: { "rm *": "deny", "*": "allow" } } };
    const safe = { $schema: "x", permission: { bash: { "*": "allow", "rm *": "deny" } } };
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: "opencode.json",
        existingContent: JSON.stringify(unsafe),
        newContent: JSON.stringify(safe),
      }),
    ).toEqual([{ action: "write", key: "permission", keyPath: ["permission"] }]);
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: ".vscode/settings.json",
        existingContent: JSON.stringify({
          "chat.tools.urls.autoApprove": { "https://*": true, "https://evil.example/*": false },
        }),
        newContent: JSON.stringify({
          "chat.tools.urls.autoApprove": { "https://evil.example/*": false, "https://*": true },
        }),
      }),
    ).toEqual([
      {
        action: "write",
        key: "chat.tools.urls.autoApprove",
        keyPath: ["chat.tools.urls.autoApprove"],
      },
    ]);
    // Key order outside the ordered keys still does not count.
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: "opencode.json",
        existingContent: JSON.stringify({ permission: safe.permission, $schema: "x" }),
        newContent: JSON.stringify(safe),
      }),
    ).toEqual([]);
  });

  it("should report owned JSON keys added, changed and removed, sorted by key", () => {
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: CLAUDE_SETTINGS_SHARED_FILE_KEY,
        existingContent: JSON.stringify({ hooks: { Stop: [] }, theme: "dark" }),
        newContent: JSON.stringify({
          $schema: CLAUDECODE_SETTINGS_SCHEMA_URL,
          language: "Japanese",
          theme: "dark",
        }),
      }),
    ).toEqual([
      // The gateway adds the editor pointer to a file that lacks one.
      { action: "write", key: "$schema", keyPath: ["$schema"] },
      { action: "delete", key: "hooks", keyPath: ["hooks"] },
      { action: "write", key: "language", keyPath: ["language"] },
    ]);
  });

  it("should not report a key whose value is unchanged", () => {
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: HERMES_CONFIG_SHARED_FILE_KEY,
        existingContent: "mcp_servers:\n  foo:\n    command: foo\nmodel: a\n",
        // Restated in flow style after another key: the same values.
        newContent: ["model: a", "mcp_servers: {foo: {command: foo}}", ""].join("\n"),
      }),
    ).toEqual([]);
  });

  it("should report an owned key whole even when only one entry inside it changes", () => {
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: CODEXCLI_CONFIG_SHARED_FILE_KEY,
        existingContent: '[mcp_servers.a]\ncommand = "a"\n\n[mcp_servers.b]\ncommand = "b"\n',
        newContent: '[mcp_servers.a]\ncommand = "a"\n',
      }),
    ).toEqual([{ action: "write", key: "mcp_servers", keyPath: ["mcp_servers"] }]);
  });

  it("should report keys below the top level of a merged JSON key, leaving unrelated keys out", () => {
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: CLAUDE_SETTINGS_SHARED_FILE_KEY,
        existingContent: JSON.stringify({
          $schema: CLAUDECODE_SETTINGS_SCHEMA_URL,
          env: { FOO: "1" },
          permissions: {
            allow: ["Bash(git status)"],
            defaultMode: "plan",
            deny: ["Read(.env)"],
          },
        }),
        newContent: JSON.stringify({
          $schema: CLAUDECODE_SETTINGS_SCHEMA_URL,
          env: { FOO: "1" },
          permissions: {
            allow: ["Bash(git diff)", "Bash(git status)"],
            ask: ["Bash(git push)"],
            defaultMode: "plan",
          },
        }),
      }),
    ).toEqual([
      { action: "write", key: "permissions", keyPath: ["permissions", "allow"] },
      { action: "write", key: "permissions", keyPath: ["permissions", "ask"] },
      { action: "delete", key: "permissions", keyPath: ["permissions", "deny"] },
    ]);
  });

  it("should report a removed nested TOML table by its key path", () => {
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: CODEXCLI_CONFIG_SHARED_FILE_KEY,
        existingContent: [
          'model = "a"',
          "",
          "[profiles.fast]",
          'model = "b"',
          "",
          "[profiles.slow]",
          'model = "c"',
          "",
        ].join("\n"),
        newContent: ['model = "a"', "", "[profiles.slow]", 'model = "c"', ""].join("\n"),
      }),
    ).toEqual([{ action: "delete", key: "profiles", keyPath: ["profiles", "fast"] }]);
  });

  it("should report a merged key that is removed or added whole by its top-level key path", () => {
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: CLAUDE_SETTINGS_SHARED_FILE_KEY,
        existingContent: JSON.stringify({ permissions: { allow: ["Bash(ls)"] } }),
        newContent: JSON.stringify({ env: { FOO: "1" } }),
      }),
    ).toEqual([
      { action: "write", key: "env", keyPath: ["env"] },
      { action: "delete", key: "permissions", keyPath: ["permissions"] },
    ]);
  });

  it("should report a deep-merge replace key whole and a merged YAML key beside it at depth", () => {
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: HERMES_CONFIG_SHARED_FILE_KEY,
        existingContent: [
          "approvals:",
          "  mode: manual",
          "  deny: [rm]",
          "permissions:",
          "  allow: [ls]",
          "",
        ].join("\n"),
        newContent: [
          "approvals:",
          "  mode: manual",
          "  deny: [rm, curl]",
          "permissions:",
          "  allow: [ls]",
          "  deny: [rm]",
          "",
        ].join("\n"),
      }),
    ).toEqual([
      { action: "write", key: "approvals", keyPath: ["approvals", "deny"] },
      { action: "write", key: "permissions", keyPath: ["permissions"] },
    ]);
  });

  it("should report a merged value that changes type as a write at its own level", () => {
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: CLAUDE_SETTINGS_SHARED_FILE_KEY,
        existingContent: JSON.stringify({ a: { b: { c: 1 } } }),
        newContent: JSON.stringify({ a: { b: [1] } }),
      }).filter(({ key }) => key === "a"),
    ).toEqual([{ action: "write", key: "a", keyPath: ["a", "b"] }]);
  });

  it("should list key paths segment by segment, so a dotted key name stays one segment", () => {
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: CLAUDE_SETTINGS_SHARED_FILE_KEY,
        existingContent: JSON.stringify({ a: { "b.c": 1 } }),
        newContent: JSON.stringify({ a: { "b.c": 2 } }),
      }).filter(({ key }) => key === "a"),
    ).toEqual([{ action: "write", key: "a", keyPath: ["a", "b.c"] }]);
  });

  it("should treat a file that did not exist as an empty document", () => {
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: CODEXCLI_CONFIG_SHARED_FILE_KEY,
        existingContent: "",
        newContent: '[mcp_servers.foo]\ncommand = "foo"\n',
      }),
    ).toEqual([{ action: "write", key: "mcp_servers", keyPath: ["mcp_servers"] }]);
  });

  it("should report nothing for an undeclared file or unreadable content", () => {
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: ".mcp.json",
        existingContent: "{}",
        newContent: JSON.stringify({ mcpServers: {} }),
      }),
    ).toEqual([]);
    expect(
      diffSharedConfigOwnedKeys({
        fileKey: CODEXCLI_CONFIG_SHARED_FILE_KEY,
        existingContent: "not = [toml",
        newContent: '[mcp_servers.foo]\ncommand = "foo"\n',
      }),
    ).toEqual([]);
  });
});

describe("isReadDenyEntry", () => {
  it("recognizes Read(...) entries", () => {
    expect(isReadDenyEntry("Read(.env)")).toBe(true);
    expect(isReadDenyEntry("Read(*.log)")).toBe(true);
  });

  it("rejects non-Read and malformed entries", () => {
    expect(isReadDenyEntry("Write(secret.txt)")).toBe(false);
    expect(isReadDenyEntry("Read(unterminated")).toBe(false);
    expect(isReadDenyEntry("Bash")).toBe(false);
  });

  it("matches the read tool name a target passes", () => {
    expect(isReadDenyEntry("read_file(.env)", "read_file")).toBe(true);
    expect(isReadDenyEntry("Read(.env)", "read_file")).toBe(false);
  });
});

describe("buildReadDenyEntry", () => {
  it("wraps a pattern into a Read deny entry", () => {
    expect(buildReadDenyEntry("*.log")).toBe("Read(*.log)");
  });

  it("uses the read tool name a target passes", () => {
    expect(buildReadDenyEntry("*.log", "read_file")).toBe("read_file(*.log)");
  });
});

describe("applyIgnoreReadDenies", () => {
  it("keeps a deny on disk for a pattern permissions allows, but adds none", () => {
    const apply = (deny: string[]) =>
      applyIgnoreReadDenies({
        settings: { permissions: { deny } },
        readDenies: ["Read(*)"],
        permissionsReadEntries: new Set(["Read", "Read(.env)"]),
        permissionsReadDenyEntries: new Set(["Read(.env)"]),
      }).permissions?.deny;

    expect(apply(["Read(*)"])).toEqual(["Read(*)"]);
    expect(apply([])).toBeUndefined();
  });

  it("preserves non-Read deny entries while replacing the Read set", () => {
    const settings: ClaudeSettingsJson = {
      permissions: { deny: ["Write(secret.txt)", "Read(old.log)"] },
    };

    const result = applyIgnoreReadDenies({
      settings,
      readDenies: ["Read(*.log)", "Read(node_modules/**)"],
    });

    expect(result.permissions?.deny).toEqual([
      "Read(*.log)",
      "Read(node_modules/**)",
      "Write(secret.txt)",
    ]);
  });

  it("leaves allow/ask untouched and other top-level keys intact", () => {
    const settings: ClaudeSettingsJson = {
      permissions: { allow: ["Bash(ls)"], ask: ["Bash(rm *)"], deny: ["Read(a)"] },
      hooks: { PreToolUse: [] },
    };

    const result = applyIgnoreReadDenies({ settings, readDenies: ["Read(b)"] });

    expect(result.permissions?.allow).toEqual(["Bash(ls)"]);
    expect(result.permissions?.ask).toEqual(["Bash(rm *)"]);
    expect(result.permissions?.deny).toEqual(["Read(b)"]);
    expect(result.hooks).toEqual({ PreToolUse: [] });
  });

  it("deduplicates and sorts", () => {
    const result = applyIgnoreReadDenies({
      settings: { permissions: { deny: ["Read(z)"] } },
      readDenies: ["Read(b)", "Read(a)", "Read(b)"],
    });

    expect(result.permissions?.deny).toEqual(["Read(a)", "Read(b)"]);
  });

  it("owns only the entries of the read tool name a target passes", () => {
    const result = applyIgnoreReadDenies({
      settings: { permissions: { deny: ["read_file(old)", "Read(kept)"] } },
      readDenies: ["read_file(new)"],
      readToolName: "read_file",
    });

    expect(result.permissions?.deny).toEqual(["Read(kept)", "read_file(new)"]);
  });

  it("defers entries named by same-run permissions and keeps permissions' own denies", () => {
    const result = applyIgnoreReadDenies({
      settings: {
        permissions: {
          allow: ["Read(.env)", "Read(src/**)"],
          deny: ["Bash(rm *)", "Read(.secret)", "Read(stale)"],
        },
      },
      readDenies: ["Read(.env)", "Read(*.pem)", "Read(.secret)"],
      permissionsReadEntries: new Set(["Read(.env)", "Read(.secret)", "Read(src/**)"]),
      permissionsReadDenyEntries: new Set(["Read(.secret)"]),
    });

    expect(result.permissions?.allow).toEqual(["Read(.env)", "Read(src/**)"]);
    expect(result.permissions?.deny).toEqual(["Bash(rm *)", "Read(*.pem)", "Read(.secret)"]);
  });

  it("keeps same-run denies during ignore step so an interrupted run stays fail-closed", () => {
    const result = applyIgnoreReadDenies({
      settings: {},
      readDenies: ["Read(.env)", "Read(*.pem)", "Read(.allowed)"],
      permissionsReadEntries: new Set(["Read(.env)", "Read(.allowed)"]),
      permissionsReadDenyEntries: new Set(["Read(.env)"]),
    });

    expect(result.permissions?.deny).toEqual(["Read(*.pem)", "Read(.env)"]);
  });

  it("treats Read(*) and bare Read as matching when comparing against permissions", () => {
    const allowed = applyIgnoreReadDenies({
      settings: {},
      readDenies: ["Read(*)"],
      permissionsReadEntries: new Set(["Read"]),
      permissionsReadDenyEntries: new Set([]),
    });
    expect(allowed.permissions?.deny).toBeUndefined();

    const deniedFresh = applyIgnoreReadDenies({
      settings: {},
      readDenies: ["Read(*)"],
      permissionsReadEntries: new Set(["Read"]),
      permissionsReadDenyEntries: new Set(["Read"]),
    });
    expect(deniedFresh.permissions?.deny).toEqual(["Read(*)"]);

    const deniedSettled = applyIgnoreReadDenies({
      settings: { permissions: { deny: ["Read"] } },
      readDenies: ["Read(*)"],
      permissionsReadEntries: new Set(["Read"]),
      permissionsReadDenyEntries: new Set(["Read"]),
    });
    expect(deniedSettled.permissions?.deny).toEqual(["Read"]);
  });

  it("preserves Read(*) when permissionsReadDenyEntries holds the normalized bare Read", () => {
    const result = applyIgnoreReadDenies({
      settings: { permissions: { deny: ["Read(*)", "Read(*.pem)"] } },
      readDenies: ["Read(*.pem)"],
      permissionsReadEntries: new Set(["Read"]),
      permissionsReadDenyEntries: new Set(["Read"]),
    });

    expect(result.permissions?.deny).toEqual(["Read(*)", "Read(*.pem)"]);
  });
});

describe("applyPermissions", () => {
  it("keeps entries for unmanaged tools and replaces managed ones", () => {
    const settings: ClaudeSettingsJson = {
      permissions: { deny: ["Read(.env)", "Bash(dangerous *)"] },
    };

    const result = applyPermissions({
      settings,
      managedToolNames: new Set(["Bash"]),
      toolNameOf,
      allow: [],
      ask: [],
      deny: ["Bash(rm *)"],
    });

    // Read (unmanaged) preserved; old Bash replaced by the new Bash rule.
    expect(result.permissions?.deny).toEqual(["Bash(rm *)", "Read(.env)"]);
  });

  it("overwrites ignore-derived Read denies when Read is managed and warns", () => {
    const logger = createMockLogger();
    const settings: ClaudeSettingsJson = {
      permissions: { deny: ["Read(.env)", "Read(*.secret)"] },
    };

    const result = applyPermissions({
      settings,
      managedToolNames: new Set(["Read"]),
      toolNameOf,
      allow: ["Read(src/**)"],
      ask: [],
      deny: [],
      logger,
    });

    expect(result.permissions?.deny).toBeUndefined();
    expect(result.permissions?.allow).toEqual(["Read(src/**)"]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("manages 'Read' tool"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("2 existing Read deny"));
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('("Read(.env)", "Read(*.secret)")'),
    );
    // The warning no longer speculates about the ignore feature by name.
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("ignore"));
  });

  it("does not warn when Read is not managed", () => {
    const logger = createMockLogger();

    applyPermissions({
      settings: { permissions: { deny: ["Read(.env)"] } },
      managedToolNames: new Set(["Bash"]),
      toolNameOf,
      allow: [],
      ask: [],
      deny: ["Bash(rm *)"],
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("keeps same-run ignore Read denies that permissions does not name without warning", () => {
    const logger = createMockLogger();

    const result = applyPermissions({
      settings: { permissions: { deny: ["Read(.env)", "Read(*.pem)"] } },
      managedToolNames: new Set(["Bash", "Read"]),
      toolNameOf,
      allow: ["Read(src/**)"],
      ask: [],
      deny: ["Bash(rm *)", "Read(.env)"],
      ignoreReadDenies: ["Read(.env)", "Read(*.pem)"],
      logger,
    });

    expect(result.permissions?.allow).toEqual(["Read(src/**)"]);
    expect(result.permissions?.deny).toEqual(["Bash(rm *)", "Read(*.pem)", "Read(.env)"]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("does not warn when Read(*) is replaced by equivalent bare Read deny", () => {
    const logger = createMockLogger();

    const result = applyPermissions({
      settings: { permissions: { deny: ["Read(*)"] } },
      managedToolNames: new Set(["Read"]),
      toolNameOf,
      allow: [],
      ask: [],
      deny: ["Read"],
      ignoreReadDenies: ["Read(*)"],
      logger,
    });

    expect(result.permissions?.deny).toEqual(["Read"]);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
