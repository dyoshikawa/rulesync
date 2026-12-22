import { describe, expect, it } from "vite-plus/test";

import { judgeDirectory, parseIgnoreRules, toByteString } from "./gitignore-rules.js";

function judge(
  content: string,
  path: string,
  { ignoreCase = false }: { ignoreCase?: boolean } = {},
): boolean | undefined {
  return judgeDirectory(
    parseIgnoreRules({ content, ignoreCase }),
    path.split("/").map(toByteString),
  );
}

describe("gitignore-rules", () => {
  it.each([
    // Anchoring
    ["build", ["build", "a/build"], ["build2", "a/build/b"]],
    ["build/", ["build", "a/build"], ["builds"]],
    ["/build", ["build"], ["a/build"]],
    ["a/build", ["a/build"], ["b/a/build", "build"]],
    // Wildcards
    ["*", ["a", "a/.b"], []],
    ["b*d", ["build", "bd"], ["builds"]],
    ["b?ild", ["build"], ["builds", "b/ild"]],
    ["/*/x", ["a/x"], ["x", "a/b/x"]],
    ["**/x", ["x", "a/x", "a/b/x"], ["ax"]],
    ["a/**/x", ["a/x", "a/b/x", "a/b/c/x"], ["x", "b/a/x"]],
    ["a/**", ["a/b", "a/b/c"], ["a", "b/a/b"]],
    ["a**b/c", ["ab/c", "axb/c"], ["a/b/c"]],
    // Bracket expressions
    ["[a-c]x", ["ax", "cx"], ["dx", "Bx"]],
    ["[!a-c]x", ["dx"], ["ax"]],
    ["[^a-c]x", ["dx"], ["ax"]],
    ["[]-]x", ["]x", "-x"], ["ax"]],
    ["[[:digit:][:upper:]]x", ["1x", "Ax"], ["ax"]],
    ["[z-a]x", ["zx"], ["ax", "mx"]],
    ["[\\]a]x", ["]x", "ax"], ["\\x"]],
    ["[a/b]x", ["ax", "bx"], ["/x"]],
    ["[ab", [], ["a", "[ab"]],
    ["[[:nope:]]x", [], ["ax", ":x"]],
    // Escapes, comments and spaces
    ["\\#a", ["#a"], ["a"]],
    ["\\!a", ["!a"], ["a"]],
    ["#a", [], ["#a", "a"]],
    ["a\\*", ["a*"], ["ab"]],
    ["a  ", ["a"], ["a  "]],
    ["a\\ ", ["a "], ["a"]],
    ["a\\ \t", ["a \t"], ["a "]],
    ["a\\", [], ["a", "a\\"]],
    ["a\\/b", ["a/b"], ["a"]],
    // Names a wildcard reads byte by byte
    ["??", ["ab", "\u00E9"], ["a", "\u65E5"]],
    // No effect
    ["/", [], ["a"]],
    ["", [], ["a"]],
    ["/...", [], ["..."]],
  ])("should read the rule %j", (rule, ignored, others) => {
    for (const path of ignored) {
      expect({ path, ignored: judge(rule, path) }).toEqual({ path, ignored: true });
    }
    for (const path of others) {
      expect({ path, ignored: judge(rule, path) }).toEqual({ path, ignored: undefined });
    }
  });

  it("should let the last matching rule decide", () => {
    expect(judge("a*\n!ab\n", "ab")).toBe(false);
    expect(judge("!ab\na*\n", "ab")).toBe(true);
  });

  it("should read CRLF line ends, a missing last line end and a byte order mark", () => {
    expect(judge("\uFEFFa\r\nb\r\nc", "a")).toBe(true);
    expect(judge("\uFEFFa\r\nb\r\nc", "b")).toBe(true);
    expect(judge("\uFEFFa\r\nb\r\nc\r", "c")).toBe(true);
  });

  it("should fold ASCII letters only when asked to", () => {
    expect(judge("Build", "build")).toBeUndefined();
    expect(judge("Build", "bUILD", { ignoreCase: true })).toBe(true);
    expect(judge("[A-C]x", "bx", { ignoreCase: true })).toBe(true);
    expect(judge("[[:upper:]]x", "bx", { ignoreCase: true })).toBe(true);
    expect(judge("\u00C9", "\u00E9", { ignoreCase: true })).toBeUndefined();
  });

  it("should not slow down on a hostile rule", () => {
    const start = performance.now();
    expect(judge(`${"*a".repeat(500)}b`, "a".repeat(255))).toBeUndefined();
    expect(judge(`${"**/a/".repeat(200)}b`, Array.from({ length: 500 }, () => "a").join("/"))).toBe(
      undefined,
    );
    expect(judge("[".repeat(20_000), "a")).toBeUndefined();
    expect(judge("[[:a".repeat(20_000), "a")).toBeUndefined();
    expect(judge(`a${" ".repeat(100_000)}b`, "a")).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
