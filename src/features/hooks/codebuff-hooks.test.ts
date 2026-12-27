import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { CodebuffHooks } from "./codebuff-hooks.js";
import { HooksProcessor } from "./hooks-processor.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

const buildRulesyncHooks = (testDir: string, config: Record<string, unknown>): RulesyncHooks =>
  new RulesyncHooks({
    outputRoot: testDir,
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: "hooks.json",
    fileContent: JSON.stringify(config),
    validate: false,
  });

const generate = async (
  testDir: string,
  config: Record<string, unknown>,
  { preserveUnowned = false }: { preserveUnowned?: boolean } = {},
) => {
  const logger = createMockLogger();
  const hooks = await CodebuffHooks.fromRulesyncHooks({
    outputRoot: testDir,
    rulesyncHooks: buildRulesyncHooks(testDir, config),
    validate: false,
    global: true,
    preserveUnowned,
    logger,
  });
  const warnings = vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
  return { hooks, parsed: JSON.parse(hooks.getFileContent()), warnings };
};

describe("CodebuffHooks", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  it("should write a comma list of names with |, which Freebuff splits on", async () => {
    const { parsed } = await generate(testDir, {
      version: 1,
      hooks: { preToolUse: [{ command: "guard.sh", matcher: "Edit, Write" }] },
    });

    expect(parsed.hooks.PreToolUse[0].matcher).toBe("Edit|Write");
  });

  it("should rewrite a matcher Freebuff cannot read: a tab or no-break space", async () => {
    const { parsed } = await generate(testDir, {
      version: 1,
      hooks: {
        preToolUse: [
          { command: "tab.sh", matcher: "Read\t|\tWrite" },
          { command: "nbsp.sh", matcher: "Edit,\u00a0Write" },
          { command: "wide.sh", matcher: "\u3000Edit" },
        ],
      },
    });

    expect(parsed.hooks.PreToolUse.map((group: { matcher: string }) => group.matcher)).toEqual([
      "Read|Write",
      "Edit|Write",
      "Edit",
    ]);
  });

  it("should leave a matcher Freebuff already reads as written", async () => {
    const { parsed } = await generate(testDir, {
      version: 1,
      hooks: {
        preToolUse: [
          { command: "spaced.sh", matcher: "Edit | Write" },
          { command: "trailing.sh", matcher: "Edit|" },
        ],
      },
    });

    expect(parsed.hooks.PreToolUse.map((group: { matcher: string }) => group.matcher)).toEqual([
      "Edit | Write",
      "Edit|",
    ]);
  });

  it("writes ~/.agents/hooks.json and never deletes it", async () => {
    expect(CodebuffHooks.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ".agents",
      relativeFilePath: "hooks.json",
    });
    const { hooks } = await generate(testDir, { version: 1, hooks: {} });
    expect(hooks.getFilePath()).toBe(join(testDir, ".agents", "hooks.json"));
    expect(hooks.isDeletable()).toBe(false);
  });

  it("emits only PreToolUse and PostToolUse command hooks in Claude Code's shape", async () => {
    const { parsed } = await generate(testDir, {
      version: 1,
      hooks: {
        sessionStart: [{ command: "start.sh" }],
        stop: [{ command: "stop.sh" }],
        preToolUse: [
          { command: "guard.sh", matcher: "Bash", timeout: 10 },
          { type: "prompt", prompt: "Is this safe?", matcher: "Bash" },
        ],
        postToolUse: [{ command: "fmt.sh", matcher: "Edit|Write" }],
      },
    });

    expect(parsed).toEqual({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "guard.sh", timeout: 10 }] },
        ],
        PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "fmt.sh" }] }],
      },
    });
  });

  it("keeps the wildcard matchers Freebuff accepts", async () => {
    const { parsed, warnings } = await generate(testDir, {
      version: 1,
      hooks: {
        preToolUse: [
          { command: "a.sh", matcher: "*" },
          { command: "b.sh", matcher: ".*" },
          { command: "c.sh" },
        ],
      },
    });

    expect(
      parsed.hooks.PreToolUse.map((group: { matcher?: string }) => group.matcher ?? ""),
    ).toEqual(["*", ".*", ""]);
    expect(warnings).toEqual([]);
  });

  it("skips regex matchers and Claude Code tools Freebuff does not have", async () => {
    const { parsed, warnings } = await generate(testDir, {
      version: 1,
      hooks: {
        preToolUse: [
          { command: "regex.sh", matcher: "Bash.*" },
          { command: "group.sh", matcher: "(Write|Edit)" },
          { command: "web.sh", matcher: "Bash|WebFetch" },
          { command: "case.sh", matcher: "bash" },
          { command: "ok.sh", matcher: "Read|my_integration_tool" },
        ],
      },
    });

    expect(parsed.hooks.PreToolUse).toEqual([
      {
        matcher: "Read|my_integration_tool",
        hooks: [{ type: "command", command: "ok.sh" }],
      },
    ]);
    expect(warnings).toHaveLength(4);
    expect(warnings.filter((message) => message.includes("not regular expressions"))).toHaveLength(
      2,
    );
    expect(warnings.some((message) => message.includes('"WebFetch"'))).toBe(true);
    expect(warnings.some((message) => message.includes('"bash"'))).toBe(true);
  });

  it("cuts a timeout above 60 seconds to 60 with a warning", async () => {
    const { parsed, warnings } = await generate(testDir, {
      version: 1,
      hooks: {
        postToolUse: [
          { command: "slow.sh", timeout: 120 },
          { command: "fast.sh", timeout: 60 },
        ],
      },
    });

    expect(parsed.hooks.PostToolUse[0].hooks).toEqual([
      { type: "command", command: "slow.sh", timeout: 60 },
      { type: "command", command: "fast.sh", timeout: 60 },
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("120s");
  });

  it("warns when the file would hold more hooks than Freebuff loads", async () => {
    const { warnings } = await generate(testDir, {
      version: 1,
      hooks: {
        preToolUse: Array.from({ length: 201 }, (_, index) => ({ command: `h${index}.sh` })),
      },
    });

    expect(warnings.some((message) => message.includes("at most 200"))).toBe(true);
  });

  it("drops override-block events Freebuff does not run", async () => {
    const { parsed } = await generate(testDir, {
      version: 1,
      hooks: {},
      codebuff: {
        hooks: {
          preToolUse: [{ command: "pre.sh", matcher: "Bash" }],
          SessionStart: [{ command: "start.sh" }],
        },
      },
    });

    expect(Object.keys(parsed.hooks)).toEqual(["PreToolUse"]);
  });

  it("keeps other top-level keys of the existing file", async () => {
    await writeFileContent(
      join(testDir, ".agents", "hooks.json"),
      JSON.stringify({ note: "kept", hooks: { PreToolUse: [] } }),
    );

    const { parsed } = await generate(testDir, {
      version: 1,
      hooks: { preToolUse: [{ command: "pre.sh" }] },
    });

    expect(parsed.note).toBe("kept");
    expect(parsed.hooks.PreToolUse).toEqual([{ hooks: [{ type: "command", command: "pre.sh" }] }]);
  });

  it("keeps hooks added in Freebuff with preserveUnownedHooks, stable across runs", async () => {
    const desktopHook = {
      matcher: "Write",
      hooks: [{ type: "command", command: "desktop.sh", timeout: 30 }],
    };
    await writeFileContent(
      join(testDir, ".agents", "hooks.json"),
      JSON.stringify({ hooks: { PreToolUse: [desktopHook] } }),
    );
    const config = { version: 1, hooks: { preToolUse: [{ command: "pre.sh", matcher: "Bash" }] } };

    const first = await generate(testDir, config, { preserveUnowned: true });
    await writeFileContent(first.hooks.getFilePath(), first.hooks.getFileContent());
    const second = await generate(testDir, config, { preserveUnowned: true });

    expect(first.parsed.hooks.PreToolUse).toEqual(
      expect.arrayContaining([
        desktopHook,
        { matcher: "Bash", hooks: [{ type: "command", command: "pre.sh" }] },
      ]),
    );
    expect(second.hooks.getFileContent()).toBe(first.hooks.getFileContent());
  });

  it("imports ~/.agents/hooks.json, mapping Freebuff tool names to Claude Code names", async () => {
    await writeFileContent(
      join(testDir, ".agents", "hooks.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "run_terminal_command|str_replace",
              hooks: [{ type: "command", command: "guard.sh", timeout: 5 }],
            },
          ],
          SessionStart: [{ hooks: [{ type: "command", command: "start.sh" }] }],
        },
      }),
    );

    const hooks = await CodebuffHooks.fromFile({ outputRoot: testDir, global: true });
    const json = hooks.toRulesyncHooks({ logger: createMockLogger() }).getJson();

    // `str_replace` is both Edit and MultiEdit, so the guard stays as wide.
    expect(json.hooks.preToolUse).toEqual([
      { type: "command", command: "guard.sh", timeout: 5, matcher: "Bash|Edit|MultiEdit" },
    ]);
    expect(json.hooks).not.toHaveProperty("sessionStart");
  });

  it("deduplicates names when an imported matcher names both str_replace and Edit", async () => {
    await writeFileContent(
      join(testDir, ".agents", "hooks.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "str_replace|Edit|MultiEdit",
              hooks: [{ type: "command", command: "guard.sh" }],
            },
          ],
        },
      }),
    );

    const hooks = await CodebuffHooks.fromFile({ outputRoot: testDir, global: true });
    const json = hooks.toRulesyncHooks({ logger: createMockLogger() }).getJson();

    expect(json.hooks.preToolUse).toEqual([
      { type: "command", command: "guard.sh", matcher: "Edit|MultiEdit" },
    ]);
  });

  it("returns a regex matcher unchanged on import, duplicates included", async () => {
    await writeFileContent(
      join(testDir, ".agents", "hooks.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Edit|Edit|Write.*",
              hooks: [{ type: "command", command: "guard.sh" }],
            },
          ],
        },
      }),
    );

    const hooks = await CodebuffHooks.fromFile({ outputRoot: testDir, global: true });
    const json = hooks.toRulesyncHooks({ logger: createMockLogger() }).getJson();

    // Only a plain `a|b` name list is deduplicated; splitting a regex on `|`
    // could change what it matches, so it is returned unchanged.
    expect(json.hooks.preToolUse).toEqual([
      { type: "command", command: "guard.sh", matcher: "Edit|Edit|Write.*" },
    ]);
  });

  it("skips hooks whose command Freebuff Desktop cannot show for approval", async () => {
    const { parsed, warnings } = await generate(testDir, {
      version: 1,
      hooks: {
        preToolUse: [
          { command: "echo \u201chi\u201d", matcher: "Bash" },
          { command: "trailing.sh ", matcher: "Bash" },
          { command: "a\n\n\nb", matcher: "Bash" },
          { command: "a          b", matcher: "Bash" },
          { command: "x".repeat(4001), matcher: "Bash" },
          { command: "ok.sh", matcher: "Bash" },
        ],
      },
    });

    expect(parsed.hooks.PreToolUse).toEqual([
      { matcher: "Bash", hooks: [{ type: "command", command: "ok.sh" }] },
    ]);
    expect(warnings).toHaveLength(5);
    expect(warnings.every((message) => message.includes("cannot show it for approval"))).toBe(true);
  });

  it("skips matchers the approval dialog cannot show", async () => {
    const { parsed, warnings } = await generate(testDir, {
      version: 1,
      hooks: {
        preToolUse: [
          {
            command: "long.sh",
            matcher: Array.from({ length: 80 }, (_, i) => `tool_${i}`).join("|"),
          },
          { command: "ok.sh", matcher: "Read" },
        ],
      },
    });

    expect(parsed.hooks.PreToolUse).toEqual([
      { matcher: "Read", hooks: [{ type: "command", command: "ok.sh" }] },
    ]);
    expect(warnings.some((message) => message.includes("512"))).toBe(true);
  });

  it("counts the 200-hook limit over the merged file, kept hooks included", async () => {
    await writeFileContent(
      join(testDir, ".agents", "hooks.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Write",
              hooks: Array.from({ length: 150 }, (_, i) => ({
                type: "command",
                command: `desktop${i}.sh`,
              })),
            },
          ],
        },
      }),
    );

    const { warnings } = await generate(
      testDir,
      {
        version: 1,
        hooks: {
          preToolUse: Array.from({ length: 60 }, (_, i) => ({ command: `h${i}.sh` })),
        },
      },
      { preserveUnowned: true },
    );

    expect(warnings.some((message) => message.includes("210 hooks"))).toBe(true);
  });

  describe("preserveUnownedHooks default", () => {
    const desktopHook = {
      matcher: "Write",
      hooks: [{ type: "command", command: "desktop.sh", timeout: 30 }],
    };

    const runProcessor = async (preserveUnownedHooks: boolean | undefined) => {
      await writeFileContent(
        join(testDir, ".agents", "hooks.json"),
        JSON.stringify({ hooks: { PreToolUse: [desktopHook] } }),
      );
      const processor = new HooksProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "codebuff",
        global: true,
        preserveUnownedHooks,
      });
      const [toolFile] = await processor.convertRulesyncFilesToToolFiles([
        buildRulesyncHooks(testDir, {
          version: 1,
          hooks: { preToolUse: [{ command: "pre.sh", matcher: "Bash" }] },
        }),
      ]);
      return JSON.parse(toolFile?.getFileContent() ?? "{}");
    };

    it("keeps hooks Freebuff wrote when the option is unset", async () => {
      expect(CodebuffHooks.preservesUnownedByDefault()).toBe(true);
      const parsed = await runProcessor(undefined);
      expect(parsed.hooks.PreToolUse).toEqual([
        desktopHook,
        { matcher: "Bash", hooks: [{ type: "command", command: "pre.sh" }] },
      ]);
    });

    it("replaces them when the option is explicitly false", async () => {
      const parsed = await runProcessor(false);
      expect(parsed.hooks.PreToolUse).toEqual([
        { matcher: "Bash", hooks: [{ type: "command", command: "pre.sh" }] },
      ]);
    });
  });
});
