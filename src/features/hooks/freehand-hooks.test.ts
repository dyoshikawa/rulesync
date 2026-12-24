import { chmod, stat, symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { resetRunWarningState } from "../../utils/warned-once.js";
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
    const warnings = logger.warn.mock.calls.map((call) => String(call[0]));
    expect(warnings.filter((message) => message.includes("Edit|Write"))).toHaveLength(1);
    expect(warnings.some((message) => message.includes("edit-guard.sh"))).toBe(false);
  });

  it("should warn once about the pre_bash payload, naming every hook written there", async () => {
    const logger = createMockLogger();
    await FreehandHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: makeRulesyncHooks({
        hooks: {
          preToolUse: [{ command: "a.sh", matcher: "Bash" }, { command: "b.sh" }],
          postToolUse: [{ command: "log.sh" }],
        },
      }),
      global: true,
      logger,
    });

    const payloadWarnings = logger.warn.mock.calls
      .map((call) => String(call[0]))
      .filter((message) => message.includes("only a non-zero exit blocks"));
    expect(payloadWarnings).toHaveLength(1);
    expect(payloadWarnings[0]).toContain('hook(s) "a.sh", "b.sh" as "pre_bash" hooks');
    expect(payloadWarnings[0]).toContain('"event", "session", "cwd", "command"');
  });

  it("should skip async preToolUse hooks", async () => {
    const logger = createMockLogger();
    const hooks = await FreehandHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: makeRulesyncHooks({
        hooks: {
          preToolUse: [
            { command: "bg.sh", async: true },
            { command: "wake.sh", asyncRewake: true },
            { command: "guard.sh" },
          ],
          postToolUse: [{ command: "log.sh", async: true }],
        },
      }),
      global: true,
      logger,
    });

    expect(JSON.parse(hooks.getFileContent())).toEqual({
      hooks: { pre_bash: [{ command: "guard.sh" }], post_bash: [{ command: "log.sh" }] },
    });
    const warnings = logger.warn.mock.calls.map((call) => String(call[0]));
    expect(warnings.some((message) => message.includes('async "preToolUse" hook "bg.sh"'))).toBe(
      true,
    );
    expect(
      warnings.some((message) => message.includes('asyncRewake "preToolUse" hook "wake.sh"')),
    ).toBe(true);
  });

  it("should write the shell execution events to the bash events", async () => {
    const hooks = await FreehandHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: makeRulesyncHooks({
        hooks: {
          preToolUse: [{ command: "tool-guard.sh", matcher: "Bash" }],
          beforeShellExecution: [{ command: "shell-guard.sh" }],
          afterShellExecution: [{ command: "shell-log.sh" }],
        },
      }),
      global: true,
    });

    expect(JSON.parse(hooks.getFileContent())).toEqual({
      hooks: {
        pre_bash: [{ command: "tool-guard.sh" }, { command: "shell-guard.sh" }],
        post_bash: [{ command: "shell-log.sh" }],
      },
    });
  });

  it("should warn when generate replaces hooks that differ from the generated ones", async () => {
    await writeFileContent(
      join(testDir, ".freehand", "config.json"),
      JSON.stringify({ hooks: { pre_bash: ["hand-written-guard.sh"] } }),
    );
    const logger = createMockLogger();
    await FreehandHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: makeRulesyncHooks({ hooks: { stop: [{ command: "notify.sh" }] } }),
      global: true,
      logger,
    });

    const warnings = logger.warn.mock.calls.map((call) => String(call[0]));
    expect(warnings.some((message) => message.includes('Replacing "hooks"'))).toBe(true);
  });

  it("should not warn when the existing hooks equal the generated ones", async () => {
    await writeFileContent(
      join(testDir, ".freehand", "config.json"),
      JSON.stringify({ hooks: { post_turn: [{ command: "notify.sh" }] } }),
    );
    const logger = createMockLogger();
    await FreehandHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: makeRulesyncHooks({ hooks: { stop: [{ command: "notify.sh" }] } }),
      global: true,
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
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

  it.skipIf(process.platform === "win32")(
    "should write config.json with mode 0600, also when it is unchanged",
    async () => {
      const filePath = join(testDir, ".freehand", "config.json");
      const processor = new HooksProcessor({
        outputRoot: testDir,
        toolTarget: "freehand",
        global: true,
        logger: createMockLogger(),
      });
      const generate = async () =>
        processor.writeAiFiles([
          await FreehandHooks.fromRulesyncHooks({
            outputRoot: testDir,
            rulesyncHooks: makeRulesyncHooks({ hooks: { stop: [{ command: "notify.sh" }] } }),
            global: true,
          }),
        ]);

      await generate();
      expect((await stat(filePath)).mode & 0o777).toBe(0o600);
      await chmod(filePath, 0o644);
      expect((await generate()).count).toBe(0);
      expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    },
  );

  it.skipIf(process.platform === "win32")(
    "should leave the mode of a linked config.json alone and warn when others can read it",
    async () => {
      const target = join(testDir, "dotfiles", "freehand.json");
      const filePath = join(testDir, ".freehand", "config.json");
      await writeFileContent(target, "{}");
      await ensureDir(join(testDir, ".freehand"));
      await symlink(target, filePath);
      const run = async (mode: number) => {
        await chmod(target, mode);
        resetRunWarningState();
        const logger = createMockLogger();
        const hooks = await FreehandHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks: makeRulesyncHooks({ hooks: { stop: [{ command: "notify.sh" }] } }),
          global: true,
          logger,
        });
        await new HooksProcessor({
          outputRoot: testDir,
          toolTarget: "freehand",
          global: true,
          logger,
        }).writeAiFiles([hooks]);
        expect((await stat(target)).mode & 0o777).toBe(mode);
        return logger.warn.mock.calls.filter(([message]) =>
          String(message).includes("is a symbolic link to a file that other users"),
        );
      };

      expect(await run(0o644)).toHaveLength(1);
      expect(await run(0o600)).toHaveLength(0);
    },
  );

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
        { type: "command", command: "guard.sh", timeout: 10, matcher: "Bash" },
        { type: "command", command: "audit.sh", matcher: "Bash" },
      ],
      postToolUse: [{ type: "command", command: "log.sh", matcher: "Bash" }],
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
