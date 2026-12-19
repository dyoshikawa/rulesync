import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { FreehandHooks } from "./freehand-hooks.js";
import { HooksProcessor } from "./hooks-processor.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

describe("FreehandHooks", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  const originalFreehandHome = process.env.FREEHAND_HOME;
  const originalHomeDir = process.env.HOME_DIR;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
    if (originalFreehandHome === undefined) delete process.env.FREEHAND_HOME;
    else process.env.FREEHAND_HOME = originalFreehandHome;
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
  });

  const makeRulesyncHooks = (config: Record<string, unknown>) =>
    new RulesyncHooks({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({ version: 1, ...config }),
    });

  it("should use ~/.freehand/config.json, or config.json under FREEHAND_HOME", () => {
    expect(FreehandHooks.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ".freehand",
      relativeFilePath: "config.json",
    });

    process.env.FREEHAND_HOME = join(testDir, "custom-freehand");
    expect(FreehandHooks.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ".",
      relativeFilePath: "config.json",
    });
  });

  it("should be a global-only hooks target", () => {
    expect(HooksProcessor.getToolTargets({ global: true })).toContain("freehand");
    expect(HooksProcessor.getToolTargets()).not.toContain("freehand");
  });

  it("should map the canonical events onto Freehand's and keep other settings", async () => {
    await writeFileContent(
      join(testDir, ".freehand", "config.json"),
      JSON.stringify({ model: "gpt-6.1-sol", hooks: { post_turn: ["old.sh"] } }),
    );

    const hooks = await FreehandHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: makeRulesyncHooks({
        hooks: {
          sessionStart: [{ command: "start.sh" }],
          preToolUse: [
            { command: "guard.sh", matcher: "Bash", timeout: 10 },
            { command: "any.sh" },
          ],
          postToolUse: [{ command: "log.sh", matcher: "*" }],
          stop: [{ command: "notify.sh" }],
          beforeSubmitPrompt: [{ command: "unsupported.sh" }],
        },
      }),
      global: true,
    });

    expect(hooks.isDeletable()).toBe(false);
    expect(JSON.parse(hooks.getFileContent())).toEqual({
      model: "gpt-6.1-sol",
      hooks: {
        on_session_start: [{ command: "start.sh" }],
        pre_bash: [{ command: "guard.sh", timeout_s: 10 }, { command: "any.sh" }],
        post_bash: [{ command: "log.sh" }],
        post_turn: [{ command: "notify.sh" }],
      },
    });
  });

  it("should skip a tool hook whose matcher does not select the shell", async () => {
    const logger = createMockLogger();
    const hooks = await FreehandHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: makeRulesyncHooks({
        hooks: {
          preToolUse: [
            { command: "edit-guard.sh", matcher: "Edit|Write" },
            { command: "shell-guard.sh", matcher: "Bash|Edit" },
          ],
        },
      }),
      global: true,
      logger,
    });

    expect(JSON.parse(hooks.getFileContent())).toEqual({
      hooks: { pre_bash: [{ command: "shell-guard.sh" }] },
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain("Edit|Write");
  });

  it("should warn when a timeout exceeds Freehand's cap", async () => {
    const logger = createMockLogger();
    await FreehandHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: makeRulesyncHooks({
        hooks: { stop: [{ command: "slow.sh", timeout: 300 }] },
      }),
      global: true,
      logger,
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain("120 seconds");
  });

  it("should read the freehand override block", async () => {
    const hooks = await FreehandHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: makeRulesyncHooks({
        hooks: { stop: [{ command: "shared.sh" }] },
        freehand: { hooks: { stop: [{ command: "freehand-only.sh" }] } },
      }),
      global: true,
    });

    expect(JSON.parse(hooks.getFileContent()).hooks).toEqual({
      post_turn: [{ command: "freehand-only.sh" }],
    });
  });

  it("should retract the hooks key when nothing is generated", async () => {
    await writeFileContent(
      join(testDir, ".freehand", "config.json"),
      JSON.stringify({ theme: "dark", hooks: { pre_bash: ["guard.sh"] } }),
    );

    const hooks = await FreehandHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: makeRulesyncHooks({ hooks: {} }),
      global: true,
    });

    expect(JSON.parse(hooks.getFileContent())).toEqual({ theme: "dark" });
  });

  it("should refuse to overwrite a config.json that is not valid JSON", async () => {
    await writeFileContent(join(testDir, ".freehand", "config.json"), "[1, 2");

    await expect(
      FreehandHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: makeRulesyncHooks({ hooks: { stop: [{ command: "notify.sh" }] } }),
        global: true,
      }),
    ).rejects.toThrow();
  });

  it("should import every form Freehand accepts", async () => {
    await writeFileContent(
      join(testDir, ".freehand", "config.json"),
      JSON.stringify({
        model: "gpt-6.1-sol",
        hooks: {
          on_session_start: "start.sh",
          pre_bash: [{ command: "guard.sh", timeout_s: 10 }, "audit.sh", { timeout_s: 5 }],
          post_bash: { command: "log.sh" },
          post_turn: ["notify.sh"],
          unknown_event: ["ignored.sh"],
        },
      }),
    );

    const hooks = await FreehandHooks.fromFile({ outputRoot: testDir, global: true });
    const imported = hooks.toRulesyncHooks().getJson();

    expect(imported.hooks).toEqual({
      sessionStart: [{ type: "command", command: "start.sh" }],
      preToolUse: [
        { type: "command", command: "guard.sh", timeout: 10 },
        { type: "command", command: "audit.sh" },
      ],
      postToolUse: [{ type: "command", command: "log.sh" }],
      stop: [{ type: "command", command: "notify.sh" }],
    });
    expect(imported.freehand).toBeUndefined();
  });

  it("should import from FREEHAND_HOME into the rulesync home", async () => {
    const freehandHome = join(testDir, "custom-freehand");
    process.env.FREEHAND_HOME = freehandHome;
    process.env.HOME_DIR = testDir;
    await writeFileContent(
      join(freehandHome, "config.json"),
      JSON.stringify({ hooks: { post_turn: ["notify.sh"] } }),
    );

    const hooks = await FreehandHooks.fromFile({ outputRoot: freehandHome, global: true });
    const rulesyncHooks = hooks.toRulesyncHooks();

    expect(rulesyncHooks.getOutputRoot()).toBe(testDir);
    expect(rulesyncHooks.getJson().hooks.stop).toEqual([{ type: "command", command: "notify.sh" }]);
  });
});
