import { describe, expect, it } from "vite-plus/test";

import {
  isCodewhaleProfileToken,
  markdownProfileId,
  markdownToolsRole,
  parseCodewhaleMarkdownProfile,
  unsupportedMarkdownProfileKeys,
} from "./codewhale-markdown-profile.js";

describe("parseCodewhaleMarkdownProfile", () => {
  it("should return undefined for plain Markdown", () => {
    expect(parseCodewhaleMarkdownProfile("# Notes\n---\n")).toBeUndefined();
  });

  it("should throw without a closing fence", () => {
    expect(() => parseCodewhaleMarkdownProfile("---\nname: a\n")).toThrow(
      "missing frontmatter closing delimiter",
    );
  });

  it("should read keys case-insensitively and every value as a string", () => {
    const profile = parseCodewhaleMarkdownProfile(
      [
        "﻿---",
        "Name: 123",
        "description: 'Use when: reviewing'",
        "model: true",
        "# a comment",
        "---",
        "Body",
      ].join("\n"),
    );

    expect(Object.fromEntries(profile?.metadata ?? [])).toEqual({
      name: "123",
      description: "Use when: reviewing",
      model: "true",
    });
    expect(profile?.body).toBe("Body");
  });

  it("should join block and flow sequences with commas", () => {
    const profile = parseCodewhaleMarkdownProfile(
      ["---", "tools:", "  - Read", '  - "Grep"', "other: [a, 'b']", "---", ""].join("\n"),
    );

    expect(profile?.metadata.get("tools")).toBe("Read, Grep");
    expect(profile?.metadata.get("other")).toBe("a, b");
  });

  it("should read literal and folded block scalars and plain continuations", () => {
    const profile = parseCodewhaleMarkdownProfile(
      [
        "---",
        "description: |-",
        "  line one",
        "    indented",
        "",
        "summary: >",
        "  folded",
        "  text",
        "note: wrapped",
        "  value: here",
        "---",
        "",
      ].join("\n"),
    );

    expect(profile?.metadata.get("description")).toBe("line one\n  indented");
    expect(profile?.metadata.get("summary")).toBe("folded text");
    expect(profile?.metadata.get("note")).toBe("wrapped value: here");
  });

  it("should read unindented description continuation lines like Codewhale's lenient pre-pass", () => {
    const profile = parseCodewhaleMarkdownProfile(
      [
        "---",
        "name: reviewer",
        "description: Use this agent when",
        "the user asks.",
        "# a comment",
        "<example>Context: foo</example>",
        "tools: Read",
        "---",
        "Body",
      ].join("\n"),
    );

    expect(Object.fromEntries(profile?.metadata ?? [])).toEqual({
      name: "reviewer",
      description: "Use this agent when\nthe user asks.\n<example>Context: foo</example>",
      tools: "Read",
    });
    expect(profile && unsupportedMarkdownProfileKeys(profile)).toEqual([]);
  });

  it("should end an unindented description at an identifier key with a value", () => {
    const profile = parseCodewhaleMarkdownProfile(
      ["---", 'description: "First"', "more text", "custom_key: x", "---", ""].join("\n"),
    );

    expect(profile?.metadata.get("description")).toBe("First\nmore text");
    expect(profile?.metadata.get("custom_key")).toBe("x");
  });

  it("should leave a description alone when it is a block scalar or has no unindented continuation", () => {
    const profile = parseCodewhaleMarkdownProfile(
      ["---", "description: one", "  two", "name: a", "---", ""].join("\n"),
    );

    expect(profile?.metadata.get("description")).toBe("one two");
  });

  it("should strip only the first content line's indent from block scalar lines", () => {
    const profile = parseCodewhaleMarkdownProfile(
      ["---", "description: |", "    deep", "  shallow", "      deeper", "---", ""].join("\n"),
    );

    expect(profile?.metadata.get("description")).toBe("deep\nshallow\n  deeper");
  });

  it("should ignore a trailing comment after a flow sequence", () => {
    const profile = parseCodewhaleMarkdownProfile(
      ["---", "tools: [Read] # c", "---", ""].join("\n"),
    );

    expect(profile?.metadata.get("tools")).toBe("Read");
    expect(profile?.problems).toEqual([]);
  });

  it("should read a quoted scalar as YAML", () => {
    const profile = parseCodewhaleMarkdownProfile(
      [
        "---",
        "name: 'reviewer' # the id",
        String.raw`description: "Run \"deploy\" first"`,
        "model: 'it''s'",
        // Not valid YAML: only the surrounding quotes are dropped.
        String.raw`color: "C:\dir"`,
        "---",
        "body",
      ].join("\n"),
    );

    // The first three match Codewhale's own
    // `quoted_scalars_follow_yaml_escapes_and_trailing_comments` test (v0.10.6).
    expect(Object.fromEntries(profile?.metadata ?? [])).toEqual({
      name: "reviewer",
      description: 'Run "deploy" first',
      model: "it's",
      color: String.raw`C:\dir`,
    });
  });

  it("should keep a quoted flow item whole, commas and all", () => {
    // The same list as Codewhale's own `flow_list_parsed` test (v0.10.5).
    const profile = parseCodewhaleMarkdownProfile(
      [
        "---",
        `allowed-tools: [Read, 'Bash(ls *)', "Grep, Glob"]`,
        `other: ["a, 1", 'it''s, fine', "say \\"hi\\"", "]"] # c`,
        "dates: [2001-12-14, 1_000]",
        "---",
        "",
      ].join("\n"),
    );

    expect(profile?.metadata.get("allowed-tools")).toBe("Read, Bash(ls *), Grep, Glob");
    expect(profile?.metadata.get("dates")).toBe("2001-12-14, 1_000");
    expect(profile?.metadata.get("other")).toBe('a, 1, it\'s, fine, say "hi", ]');
    expect(profile?.problems).toEqual([]);
  });

  it.each([
    ["[Read, Grep", "is not a valid flow sequence"],
    ['[Read, "Grep]', "is not a valid flow sequence"],
    ["[Read] trailing", "is not a valid flow sequence"],
    ["[Read,,Grep]", "is not a valid flow sequence"],
    ["[Bash(ls [a-z]*)]", "is not a valid flow sequence"],
    ["[Read, 1]", "sequence items must be strings"],
    ["[Read, true]", "sequence items must be strings"],
    ["[Read, [Grep]]", "sequence items must be strings"],
    ["[Read: Grep]", "sequence items must be strings"],
  ])("should report %j as a problem Codewhale refuses", (value, problem) => {
    const profile = parseCodewhaleMarkdownProfile(["---", `tools: ${value}`, "---", ""].join("\n"));

    expect(profile?.problems).toEqual([expect.stringContaining(problem)]);
  });

  it("should keep nested keys under their parent path", () => {
    const profile = parseCodewhaleMarkdownProfile(
      ["---", "metadata:", "  name: nested", "name: top", "---", ""].join("\n"),
    );

    expect(profile?.metadata.get("metadata.name")).toBe("nested");
    expect(profile?.metadata.get("name")).toBe("top");
    expect(profile && unsupportedMarkdownProfileKeys(profile)).toEqual([
      "metadata",
      "metadata.name",
    ]);
  });
});

describe("isCodewhaleProfileToken", () => {
  it.each([
    ["reviewer", true],
    ["a.b_c-1", true],
    [".", false],
    ["..", false],
    ["a/b", false],
    ["", false],
    [" a", false],
  ])("%j -> %s", (value, expected) => {
    expect(isCodewhaleProfileToken(value)).toBe(expected);
  });
});

describe("markdownProfileId", () => {
  it("should use the name, else the stem, and the stem for an unreadable file", () => {
    expect(markdownProfileId({ relativeFilePath: "a.md", content: "---\nname: b\n---\n" })).toBe(
      "b",
    );
    expect(markdownProfileId({ relativeFilePath: "a.md", content: "---\n---\n" })).toBe("a");
    expect(markdownProfileId({ relativeFilePath: "a.md", content: "---\nname: b\n" })).toBe("a");
  });
});

describe("markdownToolsRole", () => {
  it.each([
    [undefined, undefined],
    ["", undefined],
    ["Read, Grep", "explore"],
    ["Read, Write", "implement"],
    ["Bash", "test"],
  ])("%j -> %j", (tools, role) => {
    expect(markdownToolsRole(tools)).toBe(role);
  });
});
