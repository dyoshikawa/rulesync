import { YAMLException } from "js-yaml";
import { load as loadYamlV4 } from "js-yaml-v4";
import { parse as parseToml, TomlError } from "smol-toml";
import { describe, expect, it } from "vite-plus/test";

import { formatError } from "./error.js";
import { formatParseErrorSafely } from "./parse-error.js";
import { loadYaml } from "./yaml.js";

const SECRET = "sk-live-SECRET-0123456789";

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected the function to throw");
}

describe("formatParseErrorSafely", () => {
  it("keeps the reason and 1-based position of a js-yaml 5 error but not its code frame", () => {
    const error = thrownBy(() => loadYaml(`model: x\napi_key: ${SECRET}\n  bad: [\n`));
    // Guard: the raw message does carry the snippet this helper exists to drop.
    expect((error as Error).message).toContain(SECRET);

    const text = formatParseErrorSafely(error);

    expect(text).toBe("YAMLException: bad indentation of a mapping entry (line 3, column 6)");
  });

  it("handles a js-yaml 4 error (frontmatter) the same way", () => {
    const error = thrownBy(() => loadYamlV4(`api_key: ${SECRET}\n  bad: [\n`));
    expect((error as Error).message).toContain(SECRET);

    const text = formatParseErrorSafely(error);

    expect(text).toMatch(/^YAMLException: .+ \(line 2, column \d+\)$/);
    expect(text).not.toContain(SECRET);
  });

  it("keeps the reason and position of a smol-toml error but not its code frame", () => {
    const error = thrownBy(() => parseToml(`model = "x"\napi_key = "${SECRET}\nnext = 1\n`));
    expect((error as Error).message).toContain(SECRET);

    const text = formatParseErrorSafely(error);

    expect(text).toMatch(/^TomlError: .+ \(line 2, column \d+\)$/);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("Invalid TOML document");
  });

  it("keeps a JSON.parse reason with its position", () => {
    const error = thrownBy(() => JSON.parse(`{\n  "api_key": "${SECRET}" x\n}`));

    const text = formatParseErrorSafely(error);

    expect(text).toBe(
      "SyntaxError: Expected ',' or '}' after property value in JSON (line 2, column 42)",
    );
  });

  it("drops the slice of input V8 quotes in an unexpected-token JSON error", () => {
    const error = thrownBy(() => JSON.parse(`{"api_key": ${SECRET}}`));
    expect((error as Error).message).toContain("sk-live");

    const text = formatParseErrorSafely(error);

    expect(text).toBe("SyntaxError: Unexpected token in JSON");
  });

  it("keeps the fixed unexpected-end JSON message", () => {
    expect(formatParseErrorSafely(thrownBy(() => JSON.parse("")))).toBe(
      "SyntaxError: Unexpected end of JSON input",
    );
  });

  it("returns undefined for anything that is not a parser error", () => {
    expect(formatParseErrorSafely(new Error("boom"))).toBeUndefined();
    expect(formatParseErrorSafely(new SyntaxError("JSON5: unterminated string"))).toBeUndefined();
    expect(formatParseErrorSafely("text")).toBeUndefined();
  });

  it("is what formatError reports for a parser error", () => {
    const error = thrownBy(() => loadYaml(`api_key: ${SECRET}\n  bad: [\n`));

    expect(formatError(error)).toBe(formatParseErrorSafely(error));
    expect(formatError(error)).not.toContain(SECRET);
  });

  describe("YAML reasons that quote the file", () => {
    const loaders = [
      { name: "js-yaml 5", load: (text: string) => loadYaml(text) },
      { name: "js-yaml 4", load: (text: string) => loadYamlV4(text) },
    ];

    it.each(loaders)("$name: replaces an unknown tag's name", ({ load }) => {
      const error = thrownBy(() => load(`user: admin\npassword: !${SECRET} x\n`));
      expect((error as { reason: string }).reason).toContain(SECRET);

      expect(formatParseErrorSafely(error)).toMatch(
        /^YAMLException: unknown tag \(line 2, column \d+\)$/,
      );
    });

    it.each(loaders)("$name: replaces an unidentified alias's name", ({ load }) => {
      const error = thrownBy(() => load(`user: admin\npassword: *${SECRET}\n`));
      expect((error as { reason: string }).reason).toContain(SECRET);

      const text = formatParseErrorSafely(error);

      expect(text).toMatch(/^YAMLException: unidentified alias \(line 2, column \d+\)$/);
    });

    it("reports a reason it does not know generically", () => {
      const error = new YAMLException(`some future reason quoting ${SECRET}`);

      expect(formatParseErrorSafely(error)).toBe("YAMLException: YAML syntax error");
    });
  });

  describe("JavaScriptCore (Bun) JSON.parse messages", () => {
    it("drops a reason that quotes the input", () => {
      const error = new SyntaxError(`JSON Parse error: Unexpected identifier "${SECRET}"`);

      expect(formatParseErrorSafely(error)).toBe("SyntaxError: Invalid JSON");
    });

    it("drops a reason that quotes a character of the input", () => {
      const error = new SyntaxError("JSON Parse error: Unrecognized token 's'");

      expect(formatParseErrorSafely(error)).toBe("SyntaxError: Invalid JSON");
    });

    it("keeps an unquoted reason", () => {
      const error = new SyntaxError("JSON Parse error: Unterminated string");

      expect(formatParseErrorSafely(error)).toBe("SyntaxError: Unterminated string in JSON");
    });
  });

  it("drops the token of V8's older unexpected-token message", () => {
    const error = new SyntaxError("Unexpected token s in JSON at position 12");

    expect(formatParseErrorSafely(error)).toBe("SyntaxError: Unexpected token in JSON");
  });

  it("bounds a reason at 200 characters", () => {
    const error = new TomlError("r".repeat(300), { toml: "a = 1", ptr: 0 });

    const text = formatParseErrorSafely(error);

    expect(text).toBe(`TomlError: ${"r".repeat(200)}… (line 1, column 1)`);
  });

  it("formatError of an error wrapping a parser error does not reach into the cause", () => {
    const cause = thrownBy(() => parseToml(`api_key = "${SECRET}\n`));
    const wrapped = new Error(`Failed to parse .codex/config.toml: ${formatError(cause)}`, {
      cause,
    });

    const text = formatError(wrapped);

    expect(text).toMatch(
      /^Error: Failed to parse \.codex\/config\.toml: TomlError: .+ \(line 1, column \d+\)$/,
    );
    expect(text).not.toContain(SECRET);
  });
});
