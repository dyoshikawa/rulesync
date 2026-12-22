import { describe, expect, it } from "vite-plus/test";

import {
  advanceMatch,
  contentsOf,
  isMatch,
  literalPrefix,
  parseSearchPattern,
  type SearchPattern,
  startMatch,
} from "./search-pattern.js";

function matchesOne(pattern: SearchPattern, path: string, isDirectory: boolean): boolean {
  const state = path
    .split("/")
    .reduce((reached, name) => advanceMatch(pattern, reached, name), startMatch(pattern));
  return isMatch(pattern, state, { isDirectory });
}

function matches(
  pattern: string,
  path: string,
  { dot = false, isDirectory = false }: { dot?: boolean; isDirectory?: boolean } = {},
): boolean {
  return parseSearchPattern({ pattern, dot }).some((one) => matchesOne(one, path, isDirectory));
}

describe("search-pattern", () => {
  it.each([
    ["*.md", ["a.md", "a b.md", "[a].md", "a.b.md"], ["a.mdc", "A.MD", "d/a.md", ".a.md", ".md"]],
    ["**/*.md", ["a.md", "d/a.md", "d/e/a.md"], [".d/a.md", "d/.e/a.md", "d/.a.md"]],
    ["*/*.md", ["d/a.md"], ["a.md", "d/e/a.md", ".d/a.md"]],
    ["a*b*c", ["abc", "a-b-c", "a-b-b-c"], ["ab", "abcd", "acb"]],
    ["ab*ba", ["abba", "ab-ba"], ["aba"]],
    ["rules-*", ["rules-", "rules-x"], ["rules", "x-rules-"]],
    [
      "**/.agents/rules/*.md",
      [".agents/rules/a.md", "d/.agents/rules/a.md"],
      ["d/agents/rules/a.md"],
    ],
    ["*/**/.claude/skills", ["d/.claude/skills", "d/e/.claude/skills"], [".claude/skills"]],
    ["**/*.{md,mdc}", ["a.md", "d/a.mdc"], ["a.m", "a.{md,mdc}"]],
    ["{*,*/*,*/*/*}.md", ["a.md", "d/a.md", "d/e/a.md"], ["d/e/f/a.md", ".d/a.md"]],
    ["{a,b}*{c,d}", ["ac", "b-d"], ["ab", "cd"]],
    ["constructor/*", ["constructor/a"], ["toString/a"]],
    ["$a+b^@#%,~&=;:<>", ["$a+b^@#%,~&=;:<>"], ["$a+b"]],
  ])("should match %s", (pattern, matching, others) => {
    for (const path of matching) {
      expect({ path, matches: matches(pattern, path) }).toEqual({ path, matches: true });
    }
    for (const path of others) {
      expect({ path, matches: matches(pattern, path) }).toEqual({ path, matches: false });
    }
  });

  it("should match hidden names with a wildcard only when dot is set", () => {
    expect(matches("**/node_modules/**", ".d/node_modules/a", { dot: true })).toBe(true);
    expect(matches("**/node_modules/**", ".d/node_modules/a")).toBe(false);
    expect(matches("**/.*/**", "d/.e/f", { dot: true })).toBe(true);
    expect(matches("**/.*/**", "d/e/f", { dot: true })).toBe(false);
  });

  it("should let a trailing `**` match the directory it hangs on", () => {
    expect(matches("dist/**", "dist")).toBe(true);
    expect(matches("dist/**", "dist/a/b")).toBe(true);
    expect(matches("dist/**", "dist2")).toBe(false);
    expect(matches("**/dist/**", "a/dist")).toBe(true);
    // After a `*` that holds for directories only.
    expect(matches("rules-*/**", "rules-x")).toBe(false);
    expect(matches("rules-*/**", "rules-x", { isDirectory: true })).toBe(true);
  });

  it("should leave out names holding a line terminator below a `**`", () => {
    expect(matches("*/*.md", "a\nb/c.md")).toBe(true);
    expect(matches("**/*.md", "a\nb/c.md")).toBe(false);
    expect(matches("**/*.md", "a\nb.md")).toBe(true);
    expect(matches("*.md", "\nb.md")).toBe(false);
  });

  it("should build the pattern for the contents of a directory", () => {
    const [pattern] = parseSearchPattern({ pattern: "AGENTS.md", dot: false });
    expect(pattern && matchesOne(contentsOf(pattern), "AGENTS.md/a/b", false)).toBe(true);
    expect(pattern && matchesOne(contentsOf(pattern), "AGENTS.md/.a", false)).toBe(false);
  });

  it.each([
    "a?.md",
    "[ab].md",
    "a]",
    "(a|b).md",
    "@(a).md",
    "a|b",
    "!a",
    "a!b",
    "a\\*b",
    "a**",
    "**a/b",
    "**.md",
    "a/***",
    "**/**",
    "a/**/**/b",
    "",
    "a//b",
    "a/",
    "./a",
    "a/../b",
    "../a",
    "..a",
    "{a,b",
    "a,b}",
    "{a}",
    "{a,}*",
    "{a,{b,c}}*",
    "{a,b}",
    "{*.txt,d/*.md}",
    '"a"',
    "a\0b",
    "a\nb",
    "a\u007F",
    "\uFEFFa",
    "a /b",
    " a",
    "'a'",
    "`a`",
    `${"{a,b}".repeat(7)}*`,
  ])("should refuse %j instead of guessing what it means", (pattern) => {
    expect(() => parseSearchPattern({ pattern, dot: false })).toThrow(
      /^Unsupported file search pattern /,
    );
  });

  it.each([
    ["linux", "/a/b/*.md", "/", ["a", "b"]],
    ["linux", "C:/a/*.md", "", ["C:", "a"]],
    ["win32", "C:/a/b/*.md", "C:/", ["a", "b"]],
    ["win32", "//server/share/a/*.md", "//server/share/", ["a"]],
    ["win32", "/a/*.md", "/", ["a"]],
    ["win32", "a/*.md", "", ["a"]],
  ] as const)("should split the root off an absolute pattern (%s, %s)", (...args) => {
    const [platform, pattern, root, prefix] = args;
    const [parsed] = parseSearchPattern({ pattern, dot: false, platform });
    expect(parsed?.root).toBe(root);
    expect(parsed && literalPrefix(parsed)).toEqual(prefix);
  });

  it("should refuse a drive-relative pattern on Windows", () => {
    expect(() =>
      parseSearchPattern({ pattern: "C:a/*.md", dot: false, platform: "win32" }),
    ).toThrow("drive-relative");
  });

  it("should not slow down on a hostile name", () => {
    const start = performance.now();
    expect(matches(`${"*a".repeat(200)}b`, "a".repeat(50_000))).toBe(false);
    const deep = Array.from({ length: 2000 }, () => "a").join("/");
    expect(matches(`${"**/a/".repeat(20)}b`, deep)).toBe(false);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
