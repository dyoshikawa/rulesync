import { inspect } from "node:util";

import { YAMLException } from "js-yaml";
import { load as loadYamlV4 } from "js-yaml-v4";
import { parse as parseToml, TomlError } from "smol-toml";
import { describe, expect, it } from "vite-plus/test";

import { formatError } from "./error.js";
import { formatParseErrorSafely, redactParseErrors } from "./parse-error.js";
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

    it("keeps js-yaml 5's binary-keys reason", () => {
      const error = new YAMLException("binary keys are not supported");

      expect(formatParseErrorSafely(error)).toBe("YAMLException: binary keys are not supported");
    });

    it("reports a reason it does not know generically", () => {
      const error = new YAMLException(`some future reason quoting ${SECRET}`);

      expect(formatParseErrorSafely(error)).toBe("YAMLException: YAML syntax error");
    });
  });

  describe("JavaScriptCore (Bun) JSON.parse messages", () => {
    it("drops the identifier JSC quotes", () => {
      const error = new SyntaxError(`JSON Parse error: Unexpected identifier "${SECRET}"`);

      expect(formatParseErrorSafely(error)).toBe("SyntaxError: Unexpected identifier in JSON");
    });

    it("drops the character JSC quotes in an unrecognized-token reason", () => {
      const error = new SyntaxError("JSON Parse error: Unrecognized token 's'");

      expect(formatParseErrorSafely(error)).toBe("SyntaxError: Unrecognized token in JSON");
    });

    it("drops the unquoted character of an invalid-escape reason", () => {
      const error = new SyntaxError("JSON Parse error: Invalid escape character q");

      expect(formatParseErrorSafely(error)).toBe("SyntaxError: Invalid escape character in JSON");
    });

    it("drops the input JSC quotes in an invalid-unicode-escape reason", () => {
      const error = new SyntaxError('JSON Parse error: "\\u12"}" is not a valid unicode escape');

      expect(formatParseErrorSafely(error)).toBe("SyntaxError: Invalid unicode escape in JSON");
    });

    it.each([
      "Unterminated string",
      "Expected '}'",
      "Expected ']'",
      "Expected ':' before value in object property definition",
      "Unexpected EOF",
    ])("keeps the fixed reason %s", (reason) => {
      const error = new SyntaxError(`JSON Parse error: ${reason}`);

      expect(formatParseErrorSafely(error)).toBe(`SyntaxError: ${reason} in JSON`);
    });

    it("does not repeat 'in JSON' after a reason that names JSON", () => {
      const error = new SyntaxError("JSON Parse error: Single quotes (') are not allowed in JSON");

      expect(formatParseErrorSafely(error)).toBe(
        "SyntaxError: Single quotes (') are not allowed in JSON",
      );
    });

    it("reports a reason it does not know generically", () => {
      const error = new SyntaxError("JSON Parse error: Something new about x");

      expect(formatParseErrorSafely(error)).toBe("SyntaxError: Invalid JSON");
    });
  });

  it("drops the token of V8's older unexpected-token message", () => {
    const error = new SyntaxError("Unexpected token s in JSON at position 12");

    expect(formatParseErrorSafely(error)).toBe("SyntaxError: Unexpected token in JSON");
  });

  it("bounds a reason at 200 characters", () => {
    const error = new SyntaxError(`${"r".repeat(300)} in JSON at position 0 (line 1 column 1)`);

    const text = formatParseErrorSafely(error);

    expect(text).toBe(`SyntaxError: ${"r".repeat(200)}… (line 1, column 1)`);
  });

  it("strips control characters from the text it returns", () => {
    const error = new SyntaxError("Bad\u001b[31m\u202e reason in JSON at position 0");

    expect(formatParseErrorSafely(error)).toBe("SyntaxError: Bad[31m reason in JSON");
  });

  it("reports a TOML reason it does not know generically", () => {
    // smol-toml forwards a Temporal date-parse message, which can quote the value.
    const error = new TomlError(`Cannot parse: ${SECRET}`, { toml: "a = 1", ptr: 0 });

    expect(formatParseErrorSafely(error)).toBe("TomlError: TOML syntax error (line 1, column 1)");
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

describe("redactParseErrors", () => {
  function wrap(cause: unknown): Error {
    return new Error("Failed to parse the file", { cause });
  }

  it.each([
    ["js-yaml 5", SECRET, () => loadYaml(`model: x\napi_key: ${SECRET}\n  bad: [\n`)],
    ["js-yaml 4", SECRET, () => loadYamlV4(`model: x\napi_key: ${SECRET}\n  bad: [\n`)],
    ["smol-toml", SECRET, () => parseToml(`api_key = "${SECRET}"\nbad = = 1\n`)],
    // V8 quotes only a short slice of the input around the error.
    ["JSON.parse", "hunter2", () => JSON.parse(`{"k": hunter2}`)],
  ])("removes the input from a %s error in the cause chain", (_name, secret, parse) => {
    const cause = thrownBy(parse);
    const error = wrap(wrap(cause));
    // Guard: inspecting the error prints the cause, input included.
    expect(inspect(error, { depth: 10 })).toContain(secret);
    const before = formatParseErrorSafely(cause);

    redactParseErrors(error);

    expect(inspect(error, { depth: 10 })).not.toContain(secret);
    expect(String((cause as Error).stack)).not.toContain(secret);
    expect(cause).toBeInstanceOf(Error);
    // The stack keeps its frames.
    expect((cause as Error).stack).toMatch(/\n\s+at /);
    expect(formatError(cause)).toBe(before);
  });

  it("does not keep a line of the input that looks like a stack frame", () => {
    // V8 copies the input, newline included, into the message and so into the
    // head of the stack, where `    at sk-PW…` would pass for a frame.
    const cause = thrownBy(() => JSON.parse('{"k": x\n    at sk-PW'));
    expect((cause as Error).stack).toContain("sk-PW");

    redactParseErrors(wrap(cause));

    const stack = String((cause as Error).stack);
    expect(stack).not.toContain("sk-PW");
    expect(stack.split("\n")[0]).toBe("SyntaxError: Unexpected token in JSON");
    expect(stack).toMatch(/\n {4}at JSON\.parse \(<anonymous>\)/);
  });

  it("drops everything before the first frame when the stack does not start with the message", () => {
    const cause = thrownBy(() => JSON.parse('{"k": x\n    at sk-PW'));
    const error = cause as Error;
    error.stack = `Prefixed ${String(error.stack)}`;

    redactParseErrors(error);

    expect(String(error.stack)).not.toContain("sk-PW");
    expect(String(error.stack)).toMatch(/\n {4}at JSON\.parse \(<anonymous>\)/);
  });

  it("skips an error it cannot write and goes on with the rest of the chain", () => {
    const inner = thrownBy(() => parseToml(`api_key = "${SECRET}"\nbad = = 1\n`));
    const frozen = Object.freeze(
      Object.assign(thrownBy(() => JSON.parse('{"k": hunter2}')) as Error, { cause: inner }),
    );

    expect(() => redactParseErrors(wrap(frozen))).not.toThrow();

    expect(frozen.message).toContain("hunter2");
    expect(inspect(inner, { depth: 10 })).not.toContain(SECRET);
  });

  it("walks the errors of an AggregateError", () => {
    const cause = thrownBy(() => parseToml(`api_key = "${SECRET}"\nbad = = 1\n`));
    const error = new AggregateError([new Error("other"), cause], "several failures");

    redactParseErrors(wrap(error));

    expect(inspect(error, { depth: 10 })).not.toContain(SECRET);
  });

  it("replaces a YAML reason that quotes the file", () => {
    const cause = thrownBy(() => loadYaml(`password: !${SECRET} x\n`));

    redactParseErrors(wrap(cause));

    expect((cause as YAMLException).reason).toBe("unknown tag");
    expect(inspect(cause, { depth: 10 })).not.toContain(SECRET);
  });

  it("leaves other errors and non-errors alone", () => {
    const error = wrap(new Error(`not a parser error ${SECRET}`));

    redactParseErrors(error);
    redactParseErrors(SECRET);
    redactParseErrors(undefined);

    expect((error.cause as Error).message).toBe(`not a parser error ${SECRET}`);
  });

  it("stops on a cyclic cause chain", () => {
    const error = new Error("a");
    const other = new Error("b", { cause: error });
    Object.defineProperty(error, "cause", { value: other });

    expect(() => redactParseErrors(error)).not.toThrow();
  });
});
