import { describe, expect, it } from "vite-plus/test";

import {
  fromKiroAgentConfigMatcher,
  fromKiroMatcher,
  settleDoubledHooks,
  toKiroAgentConfigMatchers,
  toKiroMatchers,
} from "./kiro-hook-matchers.js";

const BASH = "execute_bash|execute_pwsh|control_bash_process|control_pwsh_process";

function write(matcher: string, trigger = "PreToolUse") {
  const warnings: string[] = [];
  const matchers = toKiroMatchers({ matcher, trigger, warn: (message) => warnings.push(message) });
  return { matchers, warnings };
}

type Tool = { id: string; tags: string[] };

/**
 * Kiro's own rules, copied from the documentation and Kiro IDE 1.7.76
 * (`compileMatcher`, `hookMatchesTrigger`, `matchesPattern`).
 */
function kiroMatches(matcher: string, tool: Tool): boolean {
  const isGlob = /[*?]/.test(matcher);
  const equals = (value: string) =>
    isGlob
      ? new RegExp(
          `^${matcher
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replaceAll("*", ".*")
            .replaceAll("?", ".")}$`,
        ).test(value)
      : value === matcher;
  if (!/[\\^$()[\]{}|+]/.test(matcher) && [tool.id, ...tool.tags].some(equals)) return true;
  try {
    return new RegExp(matcher).test(tool.id);
  } catch {
    return false;
  }
}

const TOOLS: Tool[] = [
  ...["read_file", "read_files", "list_directory", "grep_search", "file_search"].map((id) => ({
    id,
    tags: ["read", "@builtin"],
  })),
  ...["fs_write", "fs_append", "str_replace", "delete_file"].map((id) => ({
    id,
    tags: ["write", "@builtin"],
  })),
  ...["execute_bash", "execute_pwsh"].map((id) => ({ id, tags: ["shell", "@builtin"] })),
  { id: "createHook", tags: ["@builtin"] },
  { id: "mcp_git_status", tags: ["@mcp", "@git", "@git/status"] },
  { id: "mcp_db_read_rows", tags: ["@mcp", "@db", "@db/read_rows"] },
  { id: "mcp_bash_run", tags: ["@mcp", "@Bash", "@Bash/run"] },
];

describe("toKiroMatchers", () => {
  it.each([
    // Claude Code names become the IDs of the matching Kiro tools, in one entry.
    ["Bash", [`^(?:${BASH})$`]],
    ["Read", ["^read_file$"]],
    ["Edit|Write", ["^(?:str_replace|fs_write|fs_append)$"]],
    ["Edit, Write", ["^(?:str_replace|fs_write|fs_append)$"]],
    ["Edit | Write", ["^(?:str_replace|fs_write|fs_append)$"]],
    ["Read|Grep|Glob", ["^(?:read_file|grep_search|file_search)$"]],
    ["WebFetch, WebSearch", ["^(?:web_fetch|remote_web_search|web_search)$"]],
    ["^(Edit|Write)$", ["^(str_replace|(?:fs_write|fs_append))$"]],
    [".*Read.*", [".*read_file.*"]],
    ["Bash|fs_write", [`^(?:${BASH})$|fs_write`]],
    // Every other name of a list that never matched gets its own entry.
    ["read, write", ["read", "write"]],
    ["read | write", ["read", "write"]],
    ["fs_write, str_replace", ["fs_write", "str_replace"]],
    ["@git|@db/read_rows", ["@git", "@db/read_rows"]],
    ["Bash|@git", [`^(?:${BASH})$`, "@git"]],
    ["fs_write,", ["fs_write"]],
    // A name another one covers would only run the hook twice.
    ["write, Edit, Write, delete_file", ["write"]],
    ["read, read_file", ["read"]],
    ["@mcp, @git, @git/status", ["@mcp"]],
    ["Read, *", ["*"]],
    ["Bash, execute_bash", [`^(?:${BASH})$`]],
  ])("writes %j as %j", (matcher, expected) => {
    expect(write(matcher)).toEqual({ matchers: expected, warnings: [] });
  });

  it.each([
    "*",
    "read",
    "@mcp",
    "@Bash",
    "@Bash/Read",
    "fs_*",
    "execute_bash",
    "fs_write|str_replace",
    "^(fs_write|fs_append|str_replace|delete_file)$",
    "^mcp_git_status$",
    "mcp_git_.*|fs_write",
    "Edit|",
    "|",
  ])("keeps %j as it is, without a warning", (matcher) => {
    expect(write(matcher)).toEqual({ matchers: [matcher], warnings: [] });
  });

  it.each(["^(?!Bash$).*", "Bash?", "(Edit|Write)|Read*"])(
    "keeps the regex %j, where a translation could change what it matches today",
    (matcher) => {
      const { matchers, warnings } = write(matcher);
      expect(matchers).toEqual([matcher]);
      expect(warnings).toEqual([expect.stringContaining("Kiro has no tool with that name")]);
    },
  );

  it.each([
    ["read|write", '"read", "write"'],
    ["shell|write", '"shell", "write"'],
    ["^shell$", '"shell"'],
    ["fs_write|@mcp", '"@mcp"'],
    ["^(read|str_replace)$", '"read"'],
  ])("keeps %j and warns about the categories in it", (matcher, names) => {
    const { matchers, warnings } = write(matcher);
    expect(matchers).toEqual([matcher]);
    expect(warnings).toEqual([
      expect.stringContaining(`holds ${names}, which Kiro does not read as a category`),
    ]);
  });

  it.each([
    ["Task", ["Task"], '"Task"'],
    ["Task, Agent", ["Task, Agent"], '"Task", "Agent"'],
    ["Edit|MultiEdit", ["^str_replace$|MultiEdit"], '"MultiEdit"'],
    ["mcp__git__status, read", ["mcp__git__status", "read"], '"mcp__git__status"'],
  ])("warns about the names in %j that Kiro does not have", (matcher, expected, names) => {
    const { matchers, warnings } = write(matcher);
    expect(matchers).toEqual(expected);
    expect(warnings).toEqual([
      expect.stringContaining(`names ${names}, and Kiro has no tool with that name`),
    ]);
  });

  it("does not split a list with a wildcard right after a comma, which matches today", () => {
    const { matchers, warnings } = write("read,*");
    expect(matchers).toEqual(["read,*"]);
    expect(warnings).toEqual([expect.stringContaining("put a space after the comma")]);
  });

  it("only joins a comma list on the triggers whose matcher is a plain regex", () => {
    expect(write("reviewer, Bash", "SubagentStop").matchers).toEqual(["reviewer|Bash"]);
    expect(write("auto, manual", "PreCompact").matchers).toEqual(["auto|manual"]);
    expect(write("a, b", "PostFileSave").matchers).toEqual(["a, b"]);
  });

  it("selects every tool the authored matcher selects, and reads back to the same file", () => {
    const names =
      "Bash Edit Write Read MultiEdit read write @mcp @git @builtin fs_write read_file execute_bash mcp_git_* * Write.*".split(
        " ",
      );
    const pairs = names.flatMap((a) =>
      names.flatMap((b) => ["|", ",", ", ", " | ", " ", "|,"].map((sep) => `${a}${sep}${b}`)),
    );
    const forms = [
      (list: string) => list,
      (list: string) => `^(${list})$`,
      (list: string) => `(?!${list})`,
      (list: string) => `${list}|`,
    ];
    const failures: string[] = [];
    for (const matcher of [...names, ...pairs].flatMap((list) => forms.map((form) => form(list)))) {
      const warnings: string[] = [];
      const warn = (message: string) => warnings.push(message);
      const written = settleDoubledHooks({
        hooks: toKiroMatchers({ matcher, trigger: "PreToolUse", warn }).map((entry) => ({
          entry,
          trigger: "PreToolUse",
          matcher: entry,
          action: "a",
          rewritten: entry !== matcher,
        })),
        format: "standalone",
        warn,
      });
      for (const tool of TOOLS) {
        const runs = written.filter((entry) => kiroMatches(entry, tool)).length;
        if (runs === 0 && kiroMatches(matcher, tool)) failures.push(`${matcher}: lost ${tool.id}`);
        if (runs > 1 && !warnings.some((message) => message.includes("runs twice"))) {
          failures.push(`${matcher}: runs twice for ${tool.id}`);
        }
      }
      for (const entry of written) {
        const imported = fromKiroMatcher({ matcher: entry, trigger: "PreToolUse" });
        const again = toKiroMatchers({ matcher: imported, trigger: "PreToolUse" });
        if (again.length !== 1 || again[0] !== entry) failures.push(`${matcher}: ${entry} changed`);
      }
    }
    expect(failures).toEqual([]);
  }, 30_000);
});

describe("fromKiroMatcher", () => {
  it.each([
    [`^(?:${BASH})$`, "Bash"],
    ["^read_file$", "Read"],
    ["^(?:str_replace|fs_write|fs_append)$", "Edit|Write"],
    ["^(?:fs_write|fs_append|str_replace)$", "Write|Edit"],
    [`^(?:${BASH})$|fs_write`, "Bash|fs_write"],
    ["^(str_replace|(?:fs_write|fs_append))$", "^(Edit|Write)$"],
    // Hand-written matchers that no Claude Code name stands for.
    ["shell", "shell"],
    ["read_file", "read_file"],
    ["^(fs_write|str_replace)$", "^(fs_write|str_replace)$"],
    ["^(?:fs_write|str_replace)$", "^(?:fs_write|str_replace)$"],
    ["Bash", "Bash"],
  ])("reads %j as %j", (matcher, expected) => {
    expect(fromKiroMatcher({ matcher, trigger: "PreToolUse" })).toBe(expected);
  });

  it("leaves the matchers of other triggers alone", () => {
    expect(fromKiroMatcher({ matcher: "^read_file$", trigger: "SubagentStop" })).toBe(
      "^read_file$",
    );
  });
});

describe("settleDoubledHooks", () => {
  const settle = (
    hooks: { matcher: string | undefined; rewritten: boolean; action?: string }[],
    format: "standalone" | "agent-config" = "standalone",
  ) => {
    const warnings: string[] = [];
    const kept = settleDoubledHooks({
      hooks: hooks.map(({ action = "a.sh", ...hook }, entry) => ({
        ...hook,
        entry,
        action,
        trigger: "PreToolUse",
      })),
      format,
      warn: (message) => warnings.push(message),
    });
    return { kept, warnings };
  };

  it("warns when a rewritten hook shares a tool with another hook of the same action", () => {
    const { kept, warnings } = settle([
      { matcher: `^(?:${BASH})$`, rewritten: true },
      { matcher: "shell", rewritten: false },
    ]);
    expect(kept).toEqual([0, 1]);
    expect(warnings).toEqual([expect.stringContaining('such as "execute_bash", so the action')]);
  });

  it("warns that a category and an MCP selector can select the same tool", () => {
    const { warnings } = settle([
      { matcher: "read", rewritten: true },
      { matcher: "@mcp", rewritten: true },
    ]);
    expect(warnings).toEqual([expect.stringContaining('such as "mcp_server_read"')]);
  });

  it("drops a rewritten hook equal to another one, and no authored one", () => {
    expect(
      settle(
        [
          { matcher: "fs_write", rewritten: true },
          { matcher: "fs_write", rewritten: false },
          { matcher: "fs_write", rewritten: false },
        ],
        "agent-config",
      ),
    ).toEqual({ kept: [1, 2], warnings: [] });
  });

  it("says nothing about different actions or hooks written as authored", () => {
    expect(
      settle([
        { matcher: "read", rewritten: true },
        { matcher: "read_file", rewritten: true, action: "b.sh" },
        { matcher: undefined, rewritten: false, action: "c.sh" },
        { matcher: "write", rewritten: false, action: "c.sh" },
      ]).warnings,
    ).toEqual([]);
  });
});

describe("toKiroAgentConfigMatchers", () => {
  it.each([
    ["Bash", ["shell"]],
    ["Edit|Write", ["fs_write"]],
    ["Read, Grep", ["fs_read", "grep"]],
    ["read|write", ["read", "write"]],
    ["shell, execute_bash", ["shell"]],
    ["read, *", ["*"]],
    ["fs_read", ["fs_read"]],
    ["@git/status", ["@git/status"]],
    ["mcp_*", ["mcp_*"]],
  ])("writes %j as %j", (matcher, expected) => {
    const warnings: string[] = [];
    const warn = (message: string) => warnings.push(message);
    expect(toKiroAgentConfigMatchers({ matcher, eventName: "preToolUse", warn })).toEqual(expected);
    expect(warnings).toEqual([]);
  });

  it.each([
    ["^Bash$", "is a regular expression"],
    ["mcp_.*", "is a regular expression"],
    ["Task", "has no tool with that name"],
  ])("keeps %j and warns", (matcher, message) => {
    const warnings: string[] = [];
    const warn = (text: string) => warnings.push(text);
    expect(toKiroAgentConfigMatchers({ matcher, eventName: "postToolUse", warn })).toEqual([
      matcher,
    ]);
    expect(warnings).toEqual([expect.stringContaining(message)]);
  });

  it("leaves other events alone", () => {
    expect(toKiroAgentConfigMatchers({ matcher: "a, b", eventName: "agentSpawn" })).toEqual([
      "a, b",
    ]);
  });

  it.each([
    ["shell", "Bash"],
    ["fs_write", "Edit|Write"],
    ["fs_read", "Read"],
    ["execute_bash", "execute_bash"],
    ["read", "read"],
  ])("reads %j back as %j, which is written as before", (matcher, expected) => {
    const imported = fromKiroAgentConfigMatcher({ matcher, eventName: "preToolUse" });
    expect(imported).toBe(expected);
    expect(toKiroAgentConfigMatchers({ matcher: imported, eventName: "preToolUse" })).toEqual([
      matcher,
    ]);
  });
});
