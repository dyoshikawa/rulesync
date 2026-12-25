import { describe, expect, it } from "vite-plus/test";

import {
  capitalizedMatcherNames,
  joinUnmatchableNameList,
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

  it("should not replace part of a hyphenated name", () => {
    expect(replaceMatcherNames("mcp__my-Read|Read|Read-only", NAMES)).toBe(
      "mcp__my-Read|read|Read-only",
    );
    expect(replaceMatcherNames("Read-.*|.*-Read", NAMES)).toBe("Read-.*|.*-Read");
  });

  it("should replace a name whose hyphen is optional", () => {
    expect(replaceMatcherNames("Read-?", NAMES)).toBe("read-?");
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

describe("joinUnmatchableNameList", () => {
  const join = (matcher: string, eventName = "preToolUse") =>
    joinUnmatchableNameList({ matcher, eventName });

  it.each([
    ["Edit, Write", "Edit|Write"],
    ["Edit,Write", "Edit|Write"],
    ["Edit | Write", "Edit|Write"],
    [",Edit", "Edit"],
    ["Edit, my-server", "Edit|my-server"],
    ["Edit,\u00a0Write", "Edit|Write"],
  ])("should join %j, which no regex search matches", (matcher, expected) => {
    expect(join(matcher)).toBe(expected);
  });

  it.each([
    ["Edit, Write|mcp__srv", "(?:Edit|Write)|mcp__srv"],
    ["Edit |Write", "(?:Edit)|Write"],
    ["mcp__a|Edit, Write|mcp__b|Read, Grep", "mcp__a|(?:Edit|Write)|mcp__b|(?:Read|Grep)"],
    ["Edit|,", "(?:Edit)"],
    ["Edit, Write|,|mcp__srv", "(?:Edit|Write)|mcp__srv"],
  ])("should keep %j a regex, since a part of it matched as one", (matcher, expected) => {
    expect(join(matcher)).toBe(expected);
  });

  it("should match what each part of a mixed list names, and nothing else", () => {
    const regex = new RegExp(`^(?:${join("Edit, Write|mcp__srv__x")})$`);
    expect(["Edit", "Write", "mcp__srv__x"].every((name) => regex.test(name))).toBe(true);
    expect(["", "Read", "Edit, Write", "mcp__srv"].some((name) => regex.test(name))).toBe(false);
  });

  it.each([
    "Edit",
    "Edit|Write",
    "Edit|my-server",
    " Edit ",
    "Edit|",
    "Edit, Write|",
    "Edit||Write",
    "mcp__.*",
    "^(Edit|Write)$",
    "Edit, mcp__.*",
    "*",
    "",
  ])("should return %j byte for byte", (matcher) => {
    expect(join(matcher)).toBe(matcher);
  });

  it.each(["beforeShellExecution", "beforeSubmitPrompt", "UserPromptSubmit", "fileChanged"])(
    "should leave a comma on %s, whose matcher is not tested against a name",
    (eventName) => {
      expect(join("rm, mv", eventName)).toBe("rm, mv");
    },
  );
});
