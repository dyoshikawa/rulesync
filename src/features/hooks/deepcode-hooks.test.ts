import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { DeepcodeHooks } from "./deepcode-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

const buildRulesyncHooks = (testDir: string, config: Record<string, unknown>): RulesyncHooks =>
  new RulesyncHooks({
    outputRoot: testDir,
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: "hooks.json",
    fileContent: JSON.stringify(config),
    validate: false,
  });

const generate = async (testDir: string, config: Record<string, unknown>) => {
  const logger = createMockLogger();
  const warnSpy = vi.spyOn(logger, "warn");
  const hooks = await DeepcodeHooks.fromRulesyncHooks({
    outputRoot: testDir,
    rulesyncHooks: buildRulesyncHooks(testDir, config),
    validate: false,
    global: true,
    logger,
  });
  return { hooks, parsed: JSON.parse(hooks.getFileContent()), warnSpy };
};

describe("DeepcodeHooks", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  it("should use .deepcode/hooks.json", () => {
    expect(DeepcodeHooks.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ".deepcode",
      relativeFilePath: "hooks.json",
    });
  });

  it("should emit DeepCode's eleven events in PascalCase and drop the rest", async () => {
    const { parsed } = await generate(testDir, {
      version: 1,
      hooks: {
        preToolUse: [{ command: "pre.sh" }],
        permissionRequest: [{ command: "perm.sh" }],
        postToolUse: [{ command: "post.sh" }],
        preCompact: [{ command: "pre-compact.sh", matcher: "auto" }],
        postCompact: [{ command: "post-compact.sh" }],
        sessionStart: [{ command: "start.sh", matcher: "startup" }],
        sessionEnd: [{ command: "end.sh", matcher: "other" }],
        beforeSubmitPrompt: [{ command: "prompt.sh" }],
        subagentStart: [{ command: "subagent-start.sh" }],
        subagentStop: [{ command: "subagent-stop.sh" }],
        stop: [{ command: "stop.sh", timeout: 60 }],
        notification: [{ command: "notify.sh" }],
      },
    });

    expect(Object.keys(parsed.hooks).toSorted()).toEqual([
      "PermissionRequest",
      "PostCompact",
      "PostToolUse",
      "PreCompact",
      "PreToolUse",
      "SessionEnd",
      "SessionStart",
      "Stop",
      "SubagentStart",
      "SubagentStop",
      "UserPromptSubmit",
    ]);
    expect(parsed.hooks.SessionStart[0].matcher).toBe("startup");
    expect(parsed.hooks.SessionEnd[0].matcher).toBe("other");
    expect(parsed.hooks.PreCompact[0].matcher).toBe("auto");
    expect(parsed.hooks.Stop[0].hooks[0]).toEqual({
      type: "command",
      command: "stop.sh",
      timeout: 60,
    });
  });

  it("should translate canonical tool names to DeepCode's lowercase names in tool matchers", async () => {
    const { parsed, warnSpy } = await generate(testDir, {
      version: 1,
      hooks: {
        preToolUse: [{ command: "guard.sh", matcher: "Bash|Edit|Write|mcp__srv__Bash" }],
        postToolUse: [{ command: "post.sh", matcher: "WebFetch|WebSearch|NotebookEdit" }],
        permissionRequest: [{ command: "perm.sh", matcher: "Agent" }],
      },
    });

    expect(parsed.hooks.PreToolUse[0].matcher).toBe("bash|edit|apply_patch|write|mcp__srv__Bash");
    expect(parsed.hooks.PostToolUse[0].matcher).toBe("web_fetch|web_search|notebook_edit");
    expect(parsed.hooks.PermissionRequest[0].matcher).toBe("spawn_agent");
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("should translate a comma list of names as alternatives", async () => {
    const { parsed } = await generate(testDir, {
      version: 1,
      hooks: { preToolUse: [{ command: "guard.sh", matcher: "Bash, Edit" }] },
    });

    expect(parsed.hooks.PreToolUse[0].matcher).toBe("bash|edit|apply_patch");
  });

  it("should read a no-break space inside a list as names rather than a regex", async () => {
    const { parsed, warnSpy } = await generate(testDir, {
      version: 1,
      hooks: { preToolUse: [{ command: "guard.sh", matcher: "Edit,\u00a0Write" }] },
    });

    expect(parsed.hooks.PreToolUse[0].matcher).toBe("edit|apply_patch|write");
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it.each(["Edit, my-server", "Edit|my-server"])(
    "should write %s as the regex DeepCode reads a hyphenated name as",
    async (matcher) => {
      const { parsed, warnSpy } = await generate(testDir, {
        version: 1,
        hooks: { preToolUse: [{ command: "guard.sh", matcher }] },
      });

      expect(parsed.hooks.PreToolUse[0].matcher).toBe("(?:edit|apply_patch)|my-server");
      expect(warnSpy).not.toHaveBeenCalled();
    },
  );

  it("should write a comma list on a lifecycle event with |", async () => {
    const { parsed } = await generate(testDir, {
      version: 1,
      hooks: { sessionStart: [{ command: "start.sh", matcher: "startup, resume" }] },
    });

    expect(parsed.hooks.SessionStart[0].matcher).toBe("startup|resume");
  });

  it("should cover apply_patch for Edit, Write and MultiEdit, grouping it inside a regex", async () => {
    const { parsed } = await generate(testDir, {
      version: 1,
      hooks: {
        preToolUse: [
          { command: "exact.sh", matcher: "MultiEdit" },
          { command: "regex.sh", matcher: "^(Write|Read)$" },
        ],
      },
    });

    expect(parsed.hooks.PreToolUse.map((g: { matcher: string }) => g.matcher)).toEqual([
      "edit|apply_patch",
      "^((?:write|apply_patch)|read)$",
    ]);
  });

  it("should accept Task as a generate-only alias of the subagent tool", async () => {
    const { hooks, parsed } = await generate(testDir, {
      version: 1,
      hooks: { preToolUse: [{ command: "guard.sh", matcher: "Task" }] },
    });

    expect(parsed.hooks.PreToolUse[0].matcher).toBe("spawn_agent");
    expect(hooks.toRulesyncHooks().getJson().hooks.preToolUse?.[0]?.matcher).toBe("Agent");
  });

  it("should warn about a capitalized tool name DeepCode has no tool for", async () => {
    const { parsed, warnSpy } = await generate(testDir, {
      version: 1,
      hooks: { preToolUse: [{ command: "guard.sh", matcher: "Bash|TodoWrite" }] },
    });

    expect(parsed.hooks.PreToolUse[0].matcher).toBe("bash|TodoWrite");
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('"TodoWrite"'));
  });

  it("should not translate lifecycle matchers", async () => {
    const { parsed } = await generate(testDir, {
      version: 1,
      hooks: { sessionStart: [{ command: "start.sh", matcher: "Read" }] },
    });

    expect(parsed.hooks.SessionStart[0].matcher).toBe("Read");
  });

  it("should drop matchers on UserPromptSubmit, Stop and SubagentStop", async () => {
    const { parsed, warnSpy } = await generate(testDir, {
      version: 1,
      hooks: {
        beforeSubmitPrompt: [{ command: "prompt.sh", matcher: "x" }],
        stop: [{ command: "stop.sh", matcher: "x" }],
        subagentStop: [{ command: "subagent-stop.sh", matcher: "x" }],
      },
    });

    expect(parsed.hooks.UserPromptSubmit[0].matcher).toBeUndefined();
    expect(parsed.hooks.Stop[0].matcher).toBeUndefined();
    expect(parsed.hooks.SubagentStop[0].matcher).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('matcher "x" on "subagentStop" hook will be ignored'),
    );
  });

  it("should write commands verbatim and pass statusMessage and async through", async () => {
    const { parsed, warnSpy } = await generate(testDir, {
      version: 1,
      hooks: {
        postToolUse: [
          { command: "./run.sh", statusMessage: "Checking", async: true },
          { type: "prompt", prompt: "Safe?" },
        ],
      },
    });

    expect(parsed.hooks.PostToolUse.flatMap((g: { hooks: unknown[] }) => g.hooks)).toEqual([
      { type: "command", command: "./run.sh", statusMessage: "Checking", async: true },
    ]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("DeepCode 2.4.0 and earlier skip them"),
    );
  });

  it("should keep other top-level keys of an existing file and replace hooks", async () => {
    await ensureDir(join(testDir, ".deepcode"));
    await writeFileContent(
      join(testDir, ".deepcode", "hooks.json"),
      JSON.stringify({ note: "mine", hooks: { Stop: [{ hooks: [{ command: "stale.sh" }] }] } }),
    );

    const { parsed } = await generate(testDir, {
      version: 1,
      hooks: { sessionStart: [{ command: "start.sh" }] },
    });

    expect(parsed.note).toBe("mine");
    expect(parsed.hooks.SessionStart).toHaveLength(1);
    expect(parsed.hooks.Stop).toBeUndefined();
  });

  it("should import DeepCode hooks, mapping tool names back to canonical ones", () => {
    const hooks = new DeepcodeHooks({
      outputRoot: testDir,
      relativeDirPath: ".deepcode",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "bash|apply_patch|edit|web_search|notebook_edit",
              hooks: [{ type: "command", command: "guard.sh", timeout: 10 }],
            },
          ],
          SubagentStart: [{ hooks: [{ type: "command", command: "sub.sh" }] }],
        },
      }),
      validate: false,
    });

    const json = hooks.toRulesyncHooks().getJson();
    expect(json.hooks.preToolUse?.[0]).toMatchObject({
      command: "guard.sh",
      matcher: "Bash|Edit|WebSearch|NotebookEdit",
      timeout: 10,
    });
    expect(json.hooks.subagentStart?.[0]).toMatchObject({ command: "sub.sh" });
  });

  it("should read DeepCode-only hooks from the deepcode override block", async () => {
    const { parsed } = await generate(testDir, {
      version: 1,
      hooks: { stop: [{ command: "shared.sh" }] },
      deepcode: { hooks: { postCompact: [{ command: "only-deepcode.sh" }] } },
    });

    expect(parsed.hooks.Stop[0].hooks[0].command).toBe("shared.sh");
    expect(parsed.hooks.PostCompact[0].hooks[0].command).toBe("only-deepcode.sh");
  });

  it.each([
    ["Write", "write|apply_patch", "Write"],
    ["Edit|Write", "edit|apply_patch|write", "Edit|Write"],
    ["Edit|my-server", "(?:edit|apply_patch)|my-server", "Edit|my-server"],
    ["MultiEdit", "edit|apply_patch", "Edit"],
    ["^(Write|Read)$", "^((?:write|apply_patch)|read)$", "^(Write|Read)$"],
    ["^Edit$", "^(?:edit|apply_patch)$", "^Edit$"],
  ])("should round-trip the %s matcher without widening it", async (matcher, written, imported) => {
    const { hooks, parsed } = await generate(testDir, {
      version: 1,
      hooks: { preToolUse: [{ command: "guard.sh", matcher }] },
    });

    expect(parsed.hooks.PreToolUse[0].matcher).toBe(written);
    expect(hooks.toRulesyncHooks().getJson().hooks.preToolUse?.[0]?.matcher).toBe(imported);
  });

  it("should keep a comma list a regex when a part of it already matched as one", async () => {
    const { parsed } = await generate(testDir, {
      version: 1,
      hooks: { preToolUse: [{ command: "guard.sh", matcher: "Bash, Read|mcp__srv" }] },
    });

    const matcher = parsed.hooks.PreToolUse[0].matcher;
    expect(matcher).toBe("(?:bash|read)|mcp__srv");
    expect(new RegExp(matcher).test("mcp__srv__run")).toBe(true);
  });

  it("should import apply_patch alone as Edit", () => {
    const hooks = new DeepcodeHooks({
      outputRoot: testDir,
      relativeDirPath: ".deepcode",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: "apply_patch|bash", hooks: [{ type: "command", command: "a.sh" }] },
          ],
        },
      }),
      validate: false,
    });

    expect(hooks.toRulesyncHooks().getJson().hooks.preToolUse?.[0]?.matcher).toBe("Edit|Bash");
  });

  it("should round-trip through generate and import", async () => {
    const { hooks } = await generate(testDir, {
      version: 1,
      hooks: { preToolUse: [{ command: "pre.sh", matcher: "Bash", timeout: 5 }] },
    });

    expect(hooks.toRulesyncHooks().getJson().hooks.preToolUse?.[0]).toMatchObject({
      command: "pre.sh",
      matcher: "Bash",
      timeout: 5,
    });
  });
});
