import { describe, expect, it } from "vite-plus/test";

import { judgeDirectory, parseIgnoreRules, toByteNames } from "./gitignore-rules.js";

function judge(
  content: string,
  path: string,
  { ignoreCase = false }: { ignoreCase?: boolean } = {},
): boolean | undefined {
  return judgeDirectory(parseIgnoreRules({ content, ignoreCase }), toByteNames(path, ignoreCase));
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
    // Only a plain `/` lets the `**` before it stand for no directory
    ["**\\/a", ["b/a", "b/c/a"], ["a"]],
    ["a/**\\/b", ["a/c/b", "a/c/d/b"], ["a/b"]],
    ["**\\/**", ["a/b", "a/b/c"], ["a"]],
    ["x/***\\/ab", ["x/y/ab"], ["x/ab"]],
    ["**/***\\/a", ["b/a"], ["a"]],
    // Git reads a line up to its first NUL
    ["a\0", ["a"], ["a\0"]],
    ["a\0b", ["a"], ["b", "ab"]],
    ["a/\0b", ["a"], ["b"]],
    ["a  \0", ["a"], ["a  "]],
    ["a\r\0", ["a"], ["a\r"]],
    ["\0a", [], ["a", "\0a"]],
    ["[a\0]", [], ["a"]],
    // Other control characters are characters like any other
    ["a\f", ["a\f"], ["a"]],
    ["a\v", ["a\v"], ["a"]],
    ["a\rb", ["a\rb"], ["a", "b"]],
    ["a\r\r", ["a\r"], ["a"]],
    ["\u0001a", ["\u0001a"], ["a"]],
    ["[[:space:]]x", [" x", "\tx", "\rx"], ["\fx", "\vx"]],
    ["[[:cntrl:]]x", ["\fx", "\u007Fx"], [" x"]],
    ["a\uFFFD", ["a\uFFFD"], ["a"]],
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

  it("should read an escaped separator in a negated rule the same way", () => {
    expect(judge("a\n!**\\/a\n", "a")).toBe(true);
    expect(judge("a\n!**\\/a\n", "b/a")).toBe(false);
    expect(judge("b\n!a/**\\/b\n", "a/b")).toBe(true);
    expect(judge("b\n!a/**\\/b\n", "a/c/b")).toBe(false);
  });

  it("should end a negated rule at a NUL as well", () => {
    expect(judge("a\n!a\0b\n", "a")).toBe(false);
    expect(judge("#\0\na\n", "a")).toBe(true);
  });

  it("should look at the last names only when those rule a rule out", () => {
    // Nested ignore files in a deep tree ask about long paths over and over, so
    // the work per rule must not grow with the depth. Reads are counted rather
    // than timed.
    let reads = 0;
    const names = new Proxy(
      Array.from({ length: 1000 }, () => "a"),
      {
        get: (target, key, receiver) => {
          reads += typeof key === "string" && /^\d+$/.test(key) ? 1 : 0;
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const content = Array.from({ length: 100 }, (_, index) =>
      ["/x/b", "b", "*b", "**/a/**/b", "/a/**/a/b"].map((rule) => `${rule}${index}`).join("\n"),
    ).join("\n");
    const rules = parseIgnoreRules({ content, ignoreCase: false });

    expect(rules).toHaveLength(500);
    expect(judgeDirectory(rules, names)).toBeUndefined();
    expect(reads).toBeLessThanOrEqual(rules.length);
    // Every rule here ends in `a`, so the name before that settles it.
    reads = 0;
    const sameLast = Array.from({ length: 100 }, () =>
      ["**/x/a", "/a/**/b/a", "**/a/**/c/a", "/b/a"].join("\n"),
    ).join("\n");
    const sameLastRules = parseIgnoreRules({ content: sameLast, ignoreCase: false });
    expect(sameLastRules).toHaveLength(400);
    expect(judgeDirectory(sameLastRules, names)).toBeUndefined();
    expect(reads).toBeLessThanOrEqual(2 * sameLastRules.length);
    // One that applies at any depth is settled by that name alone.
    reads = 0;
    expect(judgeDirectory(parseIgnoreRules({ content: "a", ignoreCase: false }), names)).toBe(true);
    expect(reads).toBeLessThanOrEqual(2);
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
