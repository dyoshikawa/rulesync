import { describe, expect, it } from "vite-plus/test";

import {
  capitalizedMatcherNames,
  normalizeExactNamesMatcher,
  replaceMatcherNames,
} from "./hook-matcher-tool-names.js";

const NAMES = { Bash: "RunCommand", Read: "read" };

describe("replaceMatcherNames", () => {
  it("should replace whole names in an alternation", () => {
    expect(replaceMatcherNames("Bash|Read|Edit", NAMES)).toBe("RunCommand|read|Edit");
  });

  it("should leave names inside longer identifiers alone", () => {
    expect(replaceMatcherNames("mcp__srv__Bash|BashTool", NAMES)).toBe("mcp__srv__Bash|BashTool");
  });

  it("should replace names next to escapes but not the escapes themselves", () => {
    expect(replaceMatcherNames("\\bBash\\b", NAMES)).toBe("\\bRunCommand\\b");
    expect(replaceMatcherNames("\\Read", NAMES)).toBe("\\Read");
  });

  it("should leave character classes untouched", () => {
    expect(replaceMatcherNames("[Bash]|Bash", NAMES)).toBe("[Bash]|RunCommand");
  });

  it("should not match inherited object keys", () => {
    expect(replaceMatcherNames("toString|constructor", NAMES)).toBe("toString|constructor");
  });
});

describe("normalizeExactNamesMatcher", () => {
  it.each([
    ["Edit, Write", "Edit|Write"],
    ["Edit | Write", "Edit|Write"],
    [" Edit ,mcp__my-server__run| ", "Edit|mcp__my-server__run"],
    ["Edit|Write", "Edit|Write"],
  ])("should join the names of %j with |", (matcher, expected) => {
    expect(normalizeExactNamesMatcher(matcher)).toBe(expected);
  });

  it.each(["*", "^Edit$", "a{1,2}", "Edit, Write.*", ", |"])(
    "should return %j as written",
    (matcher) => {
      expect(normalizeExactNamesMatcher(matcher)).toBe(matcher);
    },
  );
});

describe("capitalizedMatcherNames", () => {
  it("should list each capitalized whole name once", () => {
    expect(capitalizedMatcherNames("Glob|read|Glob|WebFetch")).toEqual(["Glob", "WebFetch"]);
  });

  it("should ignore lowercase names, longer identifiers, escapes and classes", () => {
    expect(capitalizedMatcherNames("run_command|mcp__srv__Bash|\\Bar|[A-Z]+")).toEqual([]);
  });
});

describe("normalizeExactNamesMatcher surroundings", () => {
  it("should trim tabs and no-break spaces around a list of names", () => {
    expect(normalizeExactNamesMatcher("\tEdit")).toBe("Edit");
    expect(normalizeExactNamesMatcher("\u00a0Edit, Write\t")).toBe("Edit|Write");
  });

  it("should trim a no-break space inside a list", () => {
    expect(normalizeExactNamesMatcher("Edit,\u00a0Write")).toBe("Edit|Write");
    expect(normalizeExactNamesMatcher("Edit\u00a0|\u00a0Write")).toBe("Edit|Write");
  });

  it("should keep a hyphenated name in an exact list", () => {
    expect(normalizeExactNamesMatcher("Edit, my-server")).toBe("Edit|my-server");
  });

  it("should keep a name with a space inside in an exact list", () => {
    expect(normalizeExactNamesMatcher("My Tool, Bash")).toBe("My Tool|Bash");
  });

  it("should not let a trailing separator match every tool", () => {
    expect(normalizeExactNamesMatcher("Edit|")).toBe("Edit");
  });
});
