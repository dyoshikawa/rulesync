import { load as loadYamlV4 } from "js-yaml-v4";
import { parse as parseToml } from "smol-toml";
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
});
