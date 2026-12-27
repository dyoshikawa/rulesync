import { join } from "node:path";

import { describe, expect, it, beforeEach, afterEach, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import {
  HOOKS_OWNERSHIP_LOCK_FILE_NAME,
  serializeHooksOwnershipLock,
} from "./hooks-ownership-lock.js";
import { QwencodeHooks } from "./qwencode-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

function createMockAiFileParams(
  override: Partial<ConstructorParameters<typeof RulesyncHooks>[0]> = {},
) {
  return {
    outputRoot: "/mock",
    relativeDirPath: ".rulesync",
    relativeFilePath: "hooks.json",
    fileContent: "{}",
    ...override,
  };
}

describe("QwencodeHooks", () => {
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

  describe("fromRulesyncHooks", () => {
    it("should emit prompt and model fields on prompt hooks", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              stop: [
                {
                  type: "prompt",
                  prompt: "Decide on $ARGUMENTS",
                  model: "qwen3-coder-flash",
                  name: "guard",
                },
              ],
              // A command hook must not pick up prompt/model.
              preToolUse: [{ type: "command", command: "echo pre" }],
            },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      const promptHook = parsed.hooks.Stop[0].hooks[0];
      expect(promptHook.type).toBe("prompt");
      expect(promptHook.prompt).toBe("Decide on $ARGUMENTS");
      expect(promptHook.model).toBe("qwen3-coder-flash");
      expect(promptHook.name).toBe("guard");
      expect(parsed.hooks.PreToolUse[0].hooks[0].prompt).toBeUndefined();
      expect(parsed.hooks.PreToolUse[0].hooks[0].model).toBeUndefined();
    });

    it("should warn when a prompt hook has no prompt body", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              stop: [{ type: "prompt", name: "empty-guard" }],
            },
          }),
        }),
      );
      const logger = createMockLogger();

      await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
        logger,
      });

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("no 'prompt' field"));
    });

    it("should map canonical events to Qwen Code PascalCase and filter unsupported events", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [
                { command: "echo pre", name: "Pre Hook", description: "Runs before tool" },
              ],
              beforeSubmitPrompt: [{ command: "echo prompt" }],
              postToolUseFailure: [{ command: "echo failure" }],
              sessionDelete: [{ command: "echo deleted" }],
              // Not in QWENCODE_HOOK_EVENTS -> should be dropped.
              afterFileEdit: [{ command: "echo ignored" }],
            },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.hooks).toBeDefined();
      expect(parsed.hooks.PreToolUse).toBeDefined();
      expect(parsed.hooks.PreToolUse[0].hooks[0].command).toBe("echo pre");
      expect(parsed.hooks.PreToolUse[0].hooks[0].name).toBe("Pre Hook");
      expect(parsed.hooks.PreToolUse[0].hooks[0].description).toBe("Runs before tool");
      expect(parsed.hooks.UserPromptSubmit).toBeDefined();
      expect(parsed.hooks.UserPromptSubmit[0].hooks[0].command).toBe("echo prompt");
      expect(parsed.hooks.PostToolUseFailure).toBeDefined();
      expect(parsed.hooks.PostToolUseFailure[0].hooks[0].command).toBe("echo failure");
      // SessionDelete (Qwen Code v0.21.3) carries no matcher.
      expect(parsed.hooks.SessionDelete[0].hooks[0].command).toBe("echo deleted");
      expect(parsed.hooks.SessionDelete[0].matcher).toBeUndefined();
      // Unsupported canonical event must not leak through.
      expect(parsed.hooks.AfterFileEdit).toBeUndefined();
    });

    it("should NOT prefix dot-relative commands with $GEMINI_PROJECT_DIR", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [{ command: "./hooks/start.sh" }],
            },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.hooks.SessionStart[0].hooks[0].command).toBe("./hooks/start.sh");
      expect(parsed.hooks.SessionStart[0].hooks[0].command).not.toContain("GEMINI_PROJECT_DIR");
    });

    it("should group definitions by matcher", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [
                { command: "echo a", matcher: "Edit" },
                { command: "echo b", matcher: "Edit" },
                { command: "echo c", matcher: "Write" },
              ],
            },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      const groups = parsed.hooks.PreToolUse;
      expect(groups).toHaveLength(2);
      const editGroup = groups.find((g: { matcher?: string }) => g.matcher === "Edit");
      const writeGroup = groups.find((g: { matcher?: string }) => g.matcher === "Write");
      expect(editGroup.hooks).toHaveLength(2);
      expect(editGroup.hooks[0].command).toBe("echo a");
      expect(editGroup.hooks[1].command).toBe("echo b");
      expect(writeGroup.hooks).toHaveLength(1);
      expect(writeGroup.hooks[0].command).toBe("echo c");
    });

    it("should merge with existing settings.json", async () => {
      const mockSettings = {
        theme: "dark",
        hooks: {
          OldEvent: [{ hooks: [{ command: "old" }] }],
        },
      };

      const settingsPath = join(testDir, ".qwen", "settings.json");
      await ensureDir(join(testDir, ".qwen"));
      await writeFileContent(settingsPath, JSON.stringify(mockSettings));

      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [{ command: "echo start" }],
            },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.theme).toBe("dark");
      expect(parsed.hooks.SessionStart).toBeDefined();
      expect(parsed.hooks.OldEvent).toBeUndefined();
    });

    it("should process qwencode overrides", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [{ command: "echo start" }],
            },
            qwencode: {
              hooks: {
                sessionStart: [{ command: "echo override" }],
                sessionEnd: [{ command: "echo end" }],
              },
            },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.hooks.SessionStart[0].hooks[0].command).toBe("echo override");
      expect(parsed.hooks.SessionEnd[0].hooks[0].command).toBe("echo end");
    });

    it("should map the new TodoCreated, TodoCompleted, and StopFailure events", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              todoCreated: [{ command: "echo created" }],
              todoCompleted: [{ command: "echo completed" }],
              stopFailure: [{ command: "echo stop-failure" }],
            },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.hooks.TodoCreated[0].hooks[0].command).toBe("echo created");
      expect(parsed.hooks.TodoCompleted[0].hooks[0].command).toBe("echo completed");
      expect(parsed.hooks.StopFailure[0].hooks[0].command).toBe("echo stop-failure");
    });

    it("should round-trip the PostToolBatch, UserPromptExpansion, PermissionDenied, and InstructionsLoaded events", async () => {
      const config = {
        hooks: {
          postToolBatch: [{ type: "command", command: "echo batch" }],
          userPromptExpansion: [{ type: "command", command: "echo expansion" }],
          permissionDenied: [{ type: "command", command: "echo denied" }],
          instructionsLoaded: [{ type: "command", command: "echo loaded" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({ fileContent: JSON.stringify(config) }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      // Emitted under Qwen Code's PascalCase event keys.
      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.hooks.PostToolBatch[0].hooks[0].command).toBe("echo batch");
      expect(parsed.hooks.UserPromptExpansion[0].hooks[0].command).toBe("echo expansion");
      expect(parsed.hooks.PermissionDenied[0].hooks[0].command).toBe("echo denied");
      expect(parsed.hooks.InstructionsLoaded[0].hooks[0].command).toBe("echo loaded");

      // And map back to the canonical camelCase events.
      const canonical = JSON.parse(qwencodeHooks.toRulesyncHooks().getFileContent());
      expect(canonical.hooks).toEqual(config.hooks);
    });

    it("should round-trip the MessageDisplay event (issue #2407)", async () => {
      const config = {
        hooks: {
          messageDisplay: [{ type: "command", command: "echo displayed" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({ fileContent: JSON.stringify(config) }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      // v0.19.10 added hooks.MessageDisplay; the event must no longer be
      // filtered out on generate nor left as raw PascalCase on import.
      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.hooks.MessageDisplay[0].hooks[0].command).toBe("echo displayed");

      const canonical = JSON.parse(qwencodeHooks.toRulesyncHooks().getFileContent());
      expect(canonical.hooks).toEqual(config.hooks);
    });

    it("should round-trip the FileChanged event with its matcher (issue #2668)", async () => {
      const config = {
        hooks: {
          fileChanged: [{ type: "command", command: "direnv reload", matcher: ".envrc|.env" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({ fileContent: JSON.stringify(config) }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      // v0.27.0 added hooks.FileChanged; its matcher filters on the basename.
      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.hooks.FileChanged).toEqual([
        { matcher: ".envrc|.env", hooks: [{ type: "command", command: "direnv reload" }] },
      ]);

      const canonical = JSON.parse(qwencodeHooks.toRulesyncHooks().getFileContent());
      expect(canonical.hooks).toEqual(config.hooks);
      expect(canonical.qwencode).toBeUndefined();
    });

    it("should write command hook timeouts in seconds, or in milliseconds from 1000 seconds up", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [
                { command: "echo short", timeout: 30 },
                { command: "echo edge", timeout: 999 },
                { command: "echo boundary", timeout: 1000 },
                { command: "echo long", timeout: 1800 },
                { type: "http", url: "https://example.com/hook", timeout: 1800 },
                { type: "prompt", prompt: "Check $ARGUMENTS", timeout: 1800 },
              ],
            },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const hooks = JSON.parse(qwencodeHooks.getFileContent()).hooks.PreToolUse[0].hooks;
      expect(hooks.map((hook: { timeout?: number }) => hook.timeout)).toEqual([
        30, 999, 1000000, 1800000, 1800, 1800,
      ]);
    });

    it("should preserve the http hook type and its url", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [{ type: "http", url: "https://example.com/hook", matcher: "Edit" }],
            },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.hooks.PreToolUse[0].hooks[0].type).toBe("http");
      expect(parsed.hooks.PreToolUse[0].hooks[0].url).toBe("https://example.com/hook");
    });

    it("should emit command-only per-hook fields (async/env/shell/statusMessage)", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [
                {
                  type: "command",
                  command: "echo cmd",
                  matcher: "Edit",
                  async: true,
                  env: { FOO: "bar" },
                  shell: "bash",
                  statusMessage: "Running...",
                },
              ],
            },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const hook = JSON.parse(qwencodeHooks.getFileContent()).hooks.PreToolUse[0].hooks[0];
      expect(hook.async).toBe(true);
      expect(hook.env).toEqual({ FOO: "bar" });
      expect(hook.shell).toBe("bash");
      expect(hook.statusMessage).toBe("Running...");
      // Http-only fields must never leak onto command hooks.
      expect(hook.headers).toBeUndefined();
      expect(hook.allowedEnvVars).toBeUndefined();
      expect(hook.once).toBeUndefined();
    });

    it.each([{ global: false }, { global: true }])(
      "should emit exec-form args on a command hook and round-trip them (global: $global)",
      async ({ global }) => {
        const execFormHook = {
          type: "command",
          matcher: "Bash",
          command: "node",
          args: ["${QWEN_PROJECT_DIR}/.qwen/hooks/guard.js", "--mode=strict", "it's `x` $HOME"],
          shell: "bash",
        };
        const rulesyncHooks = new RulesyncHooks(
          createMockAiFileParams({
            fileContent: JSON.stringify({
              hooks: {
                preToolUse: [execFormHook, { type: "command", command: "node", args: [] }],
              },
            }),
          }),
        );

        const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks,
          validate: true,
          global,
        });

        expect(qwencodeHooks.getRelativeDirPath()).toBe(".qwen");
        const parsed = JSON.parse(qwencodeHooks.getFileContent());
        // `command` stays the bare executable and each argument is written as
        // is; an empty list still selects the exec form, so it is kept too.
        expect(parsed.hooks.PreToolUse).toEqual([
          {
            matcher: "Bash",
            hooks: [
              {
                type: "command",
                command: "node",
                args: [
                  "${QWEN_PROJECT_DIR}/.qwen/hooks/guard.js",
                  "--mode=strict",
                  "it's `x` $HOME",
                ],
                shell: "bash",
              },
            ],
          },
          { hooks: [{ type: "command", command: "node", args: [] }] },
        ]);

        const imported = qwencodeHooks.toRulesyncHooks().getJson();
        expect(imported.hooks.preToolUse).toEqual([
          execFormHook,
          { type: "command", command: "node", args: [] },
        ]);
      },
    );

    it("should warn when an exec-form command holds whitespace and is not a path", async () => {
      const logger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [
                { type: "command", command: "node check.js", args: [] },
                { type: "command", command: "/opt/my tools/guard", args: ["x"] },
                { type: "command", command: "node check.js" },
                { type: "command", command: "node", args: ["check.js"] },
              ],
            },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
        logger,
      });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"node check.js"'));
      // The hook is still written; Qwen Code loads it with its own warning.
      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.hooks.PreToolUse[0].hooks).toHaveLength(4);
    });

    it("should not emit args onto non-command hooks", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [
                { type: "http", url: "https://example.com/hook", args: ["x"] },
                { type: "prompt", prompt: "Check $ARGUMENTS", args: ["x"] },
              ],
            },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      const hooks = parsed.hooks.PreToolUse[0].hooks;
      expect(hooks).toHaveLength(2);
      expect(hooks.every((hook: Record<string, unknown>) => !("args" in hook))).toBe(true);
    });

    it("should emit http-only per-hook fields (headers/allowedEnvVars/once/statusMessage)", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [
                {
                  type: "http",
                  url: "https://example.com/hook",
                  matcher: "Edit",
                  headers: { Authorization: "Bearer ${HOOK_API_KEY}" },
                  allowedEnvVars: ["HOOK_API_KEY"],
                  once: true,
                  statusMessage: "Calling remote...",
                },
              ],
            },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const hook = JSON.parse(qwencodeHooks.getFileContent()).hooks.PreToolUse[0].hooks[0];
      expect(hook.headers).toEqual({ Authorization: "Bearer ${HOOK_API_KEY}" });
      expect(hook.allowedEnvVars).toEqual(["HOOK_API_KEY"]);
      expect(hook.once).toBe(true);
      expect(hook.statusMessage).toBe("Calling remote...");
      // Command-only fields must never leak onto http hooks.
      expect(hook.async).toBeUndefined();
      expect(hook.env).toBeUndefined();
      expect(hook.shell).toBeUndefined();
    });

    it("should not emit command-only fields onto http hooks or http-only fields onto command hooks", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [
                // Command hook authored with http-only fields -> dropped on emit.
                { type: "command", command: "echo cmd", matcher: "Edit", once: true },
                // Http hook authored with command-only fields -> dropped on emit.
                {
                  type: "http",
                  url: "https://example.com/hook",
                  matcher: "Edit",
                  async: true,
                },
              ],
            },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const hooks = JSON.parse(qwencodeHooks.getFileContent()).hooks.PreToolUse[0].hooks;
      const commandHook = hooks.find((h: { type: string }) => h.type === "command");
      const httpHook = hooks.find((h: { type: string }) => h.type === "http");
      expect(commandHook.once).toBeUndefined();
      expect(httpHook.async).toBeUndefined();
    });

    it("should emit group-level sequential and top-level disableAllHooks", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [{ command: "echo a", matcher: "Edit", sequential: true }],
            },
            qwencode: {
              disableAllHooks: true,
            },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.disableAllHooks).toBe(true);
      expect(parsed.hooks.PreToolUse[0].sequential).toBe(true);
    });

    it.each([
      { scope: "project", global: false },
      { scope: "global", global: true },
    ])(
      "should write failClosed as onFailure and pass if through, and read both back ($scope)",
      async ({ global }) => {
        const hooks = {
          preToolUse: [
            {
              type: "command",
              matcher: "run_shell_command",
              command: "node ./guard.js",
              failClosed: true,
            },
            {
              type: "command",
              matcher: "run_shell_command",
              command: "node ./rm-guard.js",
              if: "Bash(rm *)",
            },
            {
              type: "http",
              matcher: "run_shell_command",
              url: "https://example.com/hook",
              failClosed: true,
              if: "Bash(git push *)",
            },
            {
              type: "prompt",
              matcher: "run_shell_command",
              prompt: "Check $ARGUMENTS",
              if: "Bash(curl *)",
            },
          ],
        };
        const rulesyncHooks = new RulesyncHooks(
          createMockAiFileParams({ fileContent: JSON.stringify({ hooks }) }),
        );

        const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks,
          validate: true,
          global,
        });

        const parsed = JSON.parse(qwencodeHooks.getFileContent());
        expect(parsed.hooks.PreToolUse[0].hooks).toEqual([
          { type: "command", command: "node ./guard.js", onFailure: "block" },
          { type: "command", command: "node ./rm-guard.js", if: "Bash(rm *)" },
          {
            type: "http",
            url: "https://example.com/hook",
            if: "Bash(git push *)",
            onFailure: "block",
          },
          { type: "prompt", prompt: "Check $ARGUMENTS", if: "Bash(curl *)" },
        ]);

        const roundTripped = qwencodeHooks.toRulesyncHooks().getJson();
        expect(roundTripped.hooks.preToolUse).toEqual(hooks.preToolUse);
      },
    );

    it("should omit failClosed: false and drop failClosed where Qwen Code ignores onFailure", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [
                { command: "echo open", failClosed: false },
                { command: "echo background", async: true, failClosed: true },
                { type: "prompt", prompt: "Check", failClosed: true },
              ],
              stop: [{ command: "echo stop", failClosed: true }],
            },
          }),
        }),
      );
      const logger = createMockLogger();

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
        logger,
      });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      const preToolUse = parsed.hooks.PreToolUse[0].hooks;
      expect(preToolUse.map((hook: Record<string, unknown>) => hook.onFailure)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(parsed.hooks.Stop[0].hooks[0].onFailure).toBeUndefined();
      const messages = logger.warn.mock.calls.map(([message]) => String(message));
      expect(messages.filter((m) => m.includes('Dropping "failClosed"'))).toHaveLength(3);
      expect(messages.some((m) => m.includes('sets "async"'))).toBe(true);
      expect(messages.some((m) => m.includes('"prompt" hook'))).toBe(true);
      expect(messages.some((m) => m.includes('on "stop"'))).toBe(true);
    });

    it("should keep an if condition on an event without a tool, with a warning", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: { stop: [{ command: "echo stop", if: "Bash(rm *)" }] },
          }),
        }),
      );
      const logger = createMockLogger();

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
        logger,
      });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.hooks.Stop[0].hooks[0]).toEqual({
        type: "command",
        command: "echo stop",
        if: "Bash(rm *)",
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("never run it"));
    });

    it("should skip a function hook carrying an if condition instead of emitting it unconditionally", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [
                { type: "function", command: "fn", if: "Bash(rm *)" },
                { command: "echo kept" },
              ],
            },
          }),
        }),
      );
      const logger = createMockLogger();

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
        logger,
      });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.hooks.PreToolUse[0].hooks).toEqual([{ type: "command", command: "echo kept" }]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Skipped a Qwen Code "function" hook'),
      );
    });
  });

  describe("fromRulesyncHooks - preserveUnowned", () => {
    const settingsPath = () => join(testDir, ".qwen", "settings.json");
    const lockPath = () => join(testDir, ".qwen", HOOKS_OWNERSHIP_LOCK_FILE_NAME);

    const foreignSequentialGroup = {
      matcher: "Bash",
      sequential: true,
      hooks: [{ type: "command", command: "echo foreign" }],
    };

    function rulesyncHooksWith(hooks: Record<string, unknown>) {
      return new RulesyncHooks(
        createMockAiFileParams({
          outputRoot: testDir,
          fileContent: JSON.stringify({ version: 1, hooks }),
        }),
      );
    }

    async function writeSettings(settings: Record<string, unknown>) {
      await ensureDir(join(testDir, ".qwen"));
      await writeFileContent(settingsPath(), JSON.stringify(settings, null, 2));
    }

    async function generate({
      hooks,
      preserveUnowned,
    }: {
      hooks: Record<string, unknown>;
      preserveUnowned?: boolean;
    }) {
      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: rulesyncHooksWith(hooks),
        validate: false,
        preserveUnowned,
      });
      const lockFiles = await QwencodeHooks.getAuxiliaryFiles({ toolHooks: qwencodeHooks });
      return { qwencodeHooks, lockFiles };
    }

    it("should support preserving unowned hooks", () => {
      expect(QwencodeHooks.supportsPreserveUnowned()).toBe(true);
    });

    it("should keep unrelated settings and a foreign sequential group apart from the generated one", async () => {
      await writeSettings({
        model: { name: "unchanged" },
        hooks: { PreToolUse: [foreignSequentialGroup] },
      });

      const { qwencodeHooks, lockFiles } = await generate({
        hooks: { preToolUse: [{ command: "echo generated", matcher: "Bash" }] },
        preserveUnowned: true,
      });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.model).toEqual({ name: "unchanged" });
      expect(parsed.hooks.PreToolUse).toEqual([
        foreignSequentialGroup,
        { matcher: "Bash", hooks: [{ type: "command", command: "echo generated" }] },
      ]);
      expect(lockFiles).toHaveLength(1);
      expect(lockFiles[0]?.getRelativeDirPath()).toBe(".qwen");
      expect(lockFiles[0]?.getRelativeFilePath()).toBe(HOOKS_OWNERSHIP_LOCK_FILE_NAME);
      expect(JSON.parse(lockFiles[0]!.getFileContent()).owned).toEqual([
        { event: "PreToolUse", matcher: '"Bash"', identity: "command:echo generated" },
      ]);
    });

    it("should retract a formerly generated hook recorded in the lock and keep the foreign one", async () => {
      await writeSettings({
        hooks: {
          PreToolUse: [
            { matcher: "Bash", hooks: [{ type: "command", command: "echo generated" }] },
            foreignSequentialGroup,
          ],
        },
      });
      await writeFileContent(
        lockPath(),
        serializeHooksOwnershipLock([
          { event: "PreToolUse", matcher: '"Bash"', identity: "command:echo generated" },
        ]),
      );

      const { qwencodeHooks, lockFiles } = await generate({ hooks: {}, preserveUnowned: true });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.hooks.PreToolUse).toEqual([foreignSequentialGroup]);
      expect(JSON.parse(lockFiles[0]!.getFileContent()).owned).toEqual([]);
    });

    it("should be idempotent across repeated generations", async () => {
      await writeSettings({
        model: { name: "unchanged" },
        hooks: { PreToolUse: [foreignSequentialGroup] },
      });
      const hooks = { preToolUse: [{ command: "echo generated", matcher: "Bash" }] };

      const first = await generate({ hooks, preserveUnowned: true });
      await writeFileContent(settingsPath(), first.qwencodeHooks.getFileContent());
      await writeFileContent(lockPath(), first.lockFiles[0]!.getFileContent());

      const second = await generate({ hooks, preserveUnowned: true });
      expect(second.qwencodeHooks.getFileContent()).toBe(first.qwencodeHooks.getFileContent());
      expect(second.lockFiles[0]!.getFileContent()).toBe(first.lockFiles[0]!.getFileContent());
    });

    it("should preserve foreign hooks and write the lock under ~/.qwen in global mode", async () => {
      // In global mode the output root is the home directory, so the settings
      // and the lock live under `<home>/.qwen`.
      await writeSettings({ hooks: { PreToolUse: [foreignSequentialGroup] } });

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: rulesyncHooksWith({
          preToolUse: [{ command: "echo generated", matcher: "Bash" }],
        }),
        validate: false,
        global: true,
        preserveUnowned: true,
      });
      const lockFiles = await QwencodeHooks.getAuxiliaryFiles({ toolHooks: qwencodeHooks });

      expect(qwencodeHooks.getRelativeDirPath()).toBe(".qwen");
      expect(qwencodeHooks.getRelativeFilePath()).toBe("settings.json");
      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.hooks.PreToolUse).toEqual([
        foreignSequentialGroup,
        { matcher: "Bash", hooks: [{ type: "command", command: "echo generated" }] },
      ]);
      expect(lockFiles).toHaveLength(1);
      expect(lockFiles[0]?.getRelativeDirPath()).toBe(".qwen");
      expect(lockFiles[0]?.getRelativeFilePath()).toBe(HOOKS_OWNERSHIP_LOCK_FILE_NAME);
      expect(JSON.parse(lockFiles[0]!.getFileContent()).owned).toEqual([
        { event: "PreToolUse", matcher: '"Bash"', identity: "command:echo generated" },
      ]);
    });

    it("should replace existing hooks and write no lock when preservation is off", async () => {
      await writeSettings({
        model: { name: "unchanged" },
        hooks: { PreToolUse: [foreignSequentialGroup] },
      });

      const { qwencodeHooks, lockFiles } = await generate({
        hooks: { preToolUse: [{ command: "echo generated", matcher: "Bash" }] },
      });

      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.model).toEqual({ name: "unchanged" });
      expect(parsed.hooks.PreToolUse).toEqual([
        { matcher: "Bash", hooks: [{ type: "command", command: "echo generated" }] },
      ]);
      expect(lockFiles).toEqual([]);
    });
  });

  describe("toRulesyncHooks", () => {
    it("should import prompt and model fields from prompt hooks", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              Stop: [
                {
                  hooks: [
                    {
                      type: "prompt",
                      prompt: "Decide on $ARGUMENTS",
                      model: "qwen3-coder-flash",
                    },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks().getJson() as any;
      const def = parsed.hooks.stop[0];
      expect(def.type).toBe("prompt");
      expect(def.prompt).toBe("Decide on $ARGUMENTS");
      expect(def.model).toBe("qwen3-coder-flash");
    });

    it("should import the SessionDelete event instead of rejecting it (issue #2595)", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              SessionDelete: [{ hooks: [{ type: "command", command: "echo deleted" }] }],
            },
          }),
        }),
      );

      const rulesyncHooks = qwencodeHooks.toRulesyncHooks();
      // Validation used to fail with `unknown hook event name(s): SessionDelete`,
      // which made the whole settings.json impossible to import.
      expect(rulesyncHooks.validate().success).toBe(true);
      const parsed = rulesyncHooks.getJson() as any;
      expect(parsed.hooks.sessionDelete[0].command).toBe("echo deleted");
      expect(parsed.hooks.sessionDelete[0].matcher).toBeUndefined();
    });

    it("should carry an event named toString through as a plain string key (#2757)", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          // JSON.parse yields an own enumerable `toString` key, unlike an
          // object literal whose `toString` the lookup map would inherit from
          // Object.prototype.
          fileContent: JSON.stringify({
            hooks: {
              SessionStart: [{ hooks: [{ type: "command", command: "echo start" }] }],
              toString: [{ hooks: [{ type: "command", command: "echo crafted" }] }],
            },
          }),
        }),
      );

      const json = qwencodeHooks.toRulesyncHooks().getJson();
      expect(json.hooks.sessionStart?.[0]?.command).toBe("echo start");
      expect(Object.keys(json.hooks)).toEqual(["sessionStart"]);
      // The unmapped name must fall through verbatim rather than resolving to
      // Object.prototype.toString and landing under its stringified source.
      const overrideHooks = (json as { qwencode?: { hooks?: Record<string, unknown[]> } }).qwencode
        ?.hooks;
      expect(Object.keys(overrideHooks ?? {})).toEqual(["toString"]);
      expect(overrideHooks?.["toString"]?.[0]).toMatchObject({ command: "echo crafted" });
    });

    it("should round-trip Qwen Code PascalCase back to canonical", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  matcher: "Edit",
                  hooks: [
                    {
                      type: "command",
                      command: "echo pre",
                      timeout: 1000,
                      name: "Pre Hook",
                      description: "Runs before tool",
                    },
                  ],
                },
              ],
              UserPromptSubmit: [{ hooks: [{ command: "echo prompt" }] }],
              PostToolUseFailure: [{ hooks: [{ command: "echo failure" }] }],
            },
          }),
        }),
      );

      const rulesyncHooks = qwencodeHooks.toRulesyncHooks();
      const parsed = rulesyncHooks.getJson();

      expect(parsed.hooks.preToolUse).toBeDefined();
      expect(parsed.hooks.preToolUse?.[0]).toEqual({
        type: "command",
        command: "echo pre",
        // Qwen Code reads a command hook timeout of 1000 or more as milliseconds.
        timeout: 1,
        matcher: "Edit",
        name: "Pre Hook",
        description: "Runs before tool",
      });
      expect(parsed.hooks.beforeSubmitPrompt?.[0]).toEqual({
        type: "command",
        command: "echo prompt",
      });
      expect(parsed.hooks.postToolUseFailure?.[0]).toEqual({
        type: "command",
        command: "echo failure",
      });
    });

    it("should NOT strip a $GEMINI_PROJECT_DIR prefix on import", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              SessionStart: [{ hooks: [{ command: "$GEMINI_PROJECT_DIR/echo start" }] }],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.sessionStart?.[0]?.command).toBe("$GEMINI_PROJECT_DIR/echo start");
    });

    it("should import the new TodoCreated, TodoCompleted, and StopFailure events", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              TodoCreated: [{ hooks: [{ command: "echo created" }] }],
              TodoCompleted: [{ hooks: [{ command: "echo completed" }] }],
              StopFailure: [{ hooks: [{ command: "echo stop-failure" }] }],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.todoCreated?.[0]?.command).toBe("echo created");
      expect(parsed.hooks.todoCompleted?.[0]?.command).toBe("echo completed");
      expect(parsed.hooks.stopFailure?.[0]?.command).toBe("echo stop-failure");
    });

    it("should read command hook timeouts of 1000 or more as legacy milliseconds on import", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  hooks: [
                    { type: "command", command: "echo short", timeout: 30 },
                    { type: "command", command: "echo legacy", timeout: 10000 },
                    { type: "command", command: "echo fractional", timeout: 1500 },
                    { type: "http", url: "https://example.com/hook", timeout: 10000 },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.preToolUse?.map((hook) => hook.timeout)).toEqual([30, 10, 1.5, 10000]);
    });

    it("should accept a numeric-string timeout on import without dropping its matcher group (issue #2668)", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  matcher: "Bash",
                  hooks: [
                    { type: "command", command: "echo legacy", timeout: "60000" },
                    { type: "command", command: "echo seconds", timeout: " 30 " },
                    { type: "command", command: "echo fractional", timeout: "1500" },
                    { type: "http", url: "https://example.com/hook", timeout: "10" },
                    { type: "command", command: "echo unusable", timeout: "abc" },
                    { type: "command", command: "echo empty", timeout: "" },
                    { type: "command", command: "echo sibling", timeout: 5 },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks().getJson();
      const hooks = parsed.hooks.preToolUse ?? [];
      expect(hooks.map((hook) => hook.command ?? hook.url)).toEqual([
        "echo legacy",
        "echo seconds",
        "echo fractional",
        "https://example.com/hook",
        "echo unusable",
        "echo empty",
        "echo sibling",
      ]);
      expect(hooks.map((hook) => hook.timeout)).toEqual([60, 30, 1.5, 10, undefined, undefined, 5]);
      expect(hooks.every((hook) => hook.matcher === "Bash")).toBe(true);
    });

    it("should round-trip a command hook timeout of 1000 seconds or more", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: { preToolUse: [{ command: "echo long", timeout: 1800 }] },
          }),
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = qwencodeHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.preToolUse?.[0]?.timeout).toBe(1800);
    });

    it("should preserve the http hook type and its url on import", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  matcher: "Edit",
                  hooks: [{ type: "http", url: "https://example.com/hook" }],
                },
              ],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.preToolUse?.[0]).toEqual({
        type: "http",
        url: "https://example.com/hook",
        matcher: "Edit",
      });
    });

    it("should preserve the function hook type on import instead of collapsing to command", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [{ hooks: [{ type: "function", name: "skillHook" }] }],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.preToolUse?.[0]).toEqual({
        type: "function",
        name: "skillHook",
      });
    });

    it("should drop an unsupported shell value on import instead of failing", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [{ hooks: [{ type: "command", command: "ls", shell: "zsh" }] }],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.preToolUse?.[0]).toEqual({
        type: "command",
        command: "ls",
      });
    });

    it("should import exec-form args from a hand-written command hook", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  matcher: "run_shell_command",
                  hooks: [
                    {
                      type: "command",
                      command: "node",
                      args: ["${QWEN_PROJECT_DIR}/.qwen/hooks dir/guard.js", "--mode=strict"],
                    },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.preToolUse).toEqual([
        {
          type: "command",
          command: "node",
          args: ["${QWEN_PROJECT_DIR}/.qwen/hooks dir/guard.js", "--mode=strict"],
          matcher: "run_shell_command",
        },
      ]);
    });

    it("should skip a command hook whose args Qwen Code would not run, keeping the rest of its group", () => {
      const logger = createMockLogger();
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  hooks: [
                    { type: "command", command: "node", args: "malformed.js" },
                    { type: "command", command: "node", args: ["ok.js", 1] },
                    { type: "command", command: "node", args: ["line\nbreak.js"] },
                    { type: "command", command: "echo kept" },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks({ logger }).getJson();
      expect(parsed.hooks.preToolUse).toEqual([{ type: "command", command: "echo kept" }]);
      expect(logger.warn).toHaveBeenCalledTimes(3);
      const messages = logger.warn.mock.calls.map(([message]) => String(message));
      // Not a list of strings: Qwen Code skips the hook itself.
      expect(messages.filter((m) => m.includes("Qwen Code does not run it"))).toHaveLength(2);
      // A control character: Qwen Code runs it, but Rulesync cannot keep it.
      expect(
        messages.filter((m) => m.includes("Qwen Code runs it, but Rulesync cannot represent it")),
      ).toHaveLength(1);
    });

    it("should not import args from a non-command hook", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [
                { hooks: [{ type: "http", url: "https://example.com/hook", args: "ignored" }] },
              ],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.preToolUse).toEqual([{ type: "http", url: "https://example.com/hook" }]);
    });

    it("should import command-only per-hook fields (async/env/shell/statusMessage)", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  matcher: "Edit",
                  hooks: [
                    {
                      type: "command",
                      command: "echo cmd",
                      async: true,
                      env: { FOO: "bar" },
                      shell: "bash",
                      statusMessage: "Running...",
                    },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.preToolUse?.[0]).toEqual({
        type: "command",
        command: "echo cmd",
        statusMessage: "Running...",
        async: true,
        env: { FOO: "bar" },
        shell: "bash",
        matcher: "Edit",
      });
    });

    it("should import http-only per-hook fields (headers/allowedEnvVars/once/statusMessage)", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  matcher: "Edit",
                  hooks: [
                    {
                      type: "http",
                      url: "https://example.com/hook",
                      headers: { Authorization: "Bearer ${HOOK_API_KEY}" },
                      allowedEnvVars: ["HOOK_API_KEY"],
                      once: true,
                      statusMessage: "Calling remote...",
                    },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.preToolUse?.[0]).toEqual({
        type: "http",
        url: "https://example.com/hook",
        statusMessage: "Calling remote...",
        headers: { Authorization: "Bearer ${HOOK_API_KEY}" },
        allowedEnvVars: ["HOOK_API_KEY"],
        once: true,
        matcher: "Edit",
      });
    });

    it("should not import command-only fields onto http hooks or http-only fields onto command hooks", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  matcher: "Edit",
                  hooks: [
                    // http hook carrying a command-only field upstream rejects.
                    { type: "http", url: "https://example.com/hook", async: true },
                    // command hook carrying an http-only field upstream rejects.
                    { type: "command", command: "echo cmd", once: true },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks().getJson();
      const httpDef = parsed.hooks.preToolUse?.find((d) => d.type === "http");
      const commandDef = parsed.hooks.preToolUse?.find((d) => d.type === "command");
      expect(httpDef?.async).toBeUndefined();
      expect(commandDef?.once).toBeUndefined();
    });

    it("should round-trip group-level sequential and top-level disableAllHooks", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            disableAllHooks: true,
            hooks: {
              PreToolUse: [
                {
                  matcher: "Edit",
                  sequential: true,
                  hooks: [{ type: "command", command: "echo a" }],
                },
              ],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks().getJson();
      expect(parsed.qwencode?.disableAllHooks).toBe(true);
      expect(parsed.hooks.preToolUse?.[0]?.sequential).toBe(true);
    });

    it("should import onFailure keywords and drop an undocumented one", () => {
      const logger = createMockLogger();
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  hooks: [
                    { type: "command", command: "echo block", onFailure: "block" },
                    { type: "command", command: "echo continue", onFailure: "continue" },
                    { type: "command", command: "echo typo", onFailure: "deny" },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks({ logger }).getJson();
      expect(parsed.hooks.preToolUse).toEqual([
        { type: "command", command: "echo block", failClosed: true },
        { type: "command", command: "echo continue", failClosed: false },
        { type: "command", command: "echo typo" },
      ]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"deny"'));
    });

    it("should skip a hook whose if is unusable and treat an empty if as no condition", () => {
      const logger = createMockLogger();
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  hooks: [
                    { type: "command", command: "echo not-string", if: 1 },
                    { type: "command", command: "echo newline", if: "Bash(rm *)\nBash(ls)" },
                    { type: "command", command: "echo empty", if: "" },
                    { type: "command", command: "echo kept", if: "Bash(rm *)" },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks({ logger }).getJson();
      expect(parsed.hooks.preToolUse).toEqual([
        { type: "command", command: "echo empty" },
        { type: "command", command: "echo kept", if: "Bash(rm *)" },
      ]);
      expect(logger.warn).toHaveBeenCalledTimes(2);
    });

    it("should warn when it drops a function hook's if condition", () => {
      const logger = createMockLogger();
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  hooks: [
                    { type: "function", command: "fn", if: "Bash(rm *)" },
                    { type: "function", command: "fn-empty", if: "" },
                    { type: "function", command: "fn-none" },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks({ logger }).getJson();
      expect(parsed.hooks.preToolUse).toEqual([
        { type: "function", command: "fn" },
        { type: "function", command: "fn-empty" },
        { type: "function", command: "fn-none" },
      ]);
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(
          `Dropped the "if" condition ("Bash(rm *)") of a Qwen Code "function" hook on "preToolUse"`,
        ),
      );
    });

    it("should keep an if condition on an event without a tool on import, with the generate warning", () => {
      const logger = createMockLogger();
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              Stop: [{ hooks: [{ type: "command", command: "echo stop", if: "Bash(rm *)" }] }],
              PreToolUse: [{ hooks: [{ type: "command", command: "echo pre", if: "Bash(rm *)" }] }],
              PermissionDenied: [
                { hooks: [{ type: "http", url: "https://x/denied", if: "Bash(rm *)" }] },
              ],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks({ logger }).getJson();
      expect(parsed.hooks.stop).toEqual([
        { type: "command", command: "echo stop", if: "Bash(rm *)" },
      ]);
      expect(parsed.hooks.preToolUse).toEqual([
        { type: "command", command: "echo pre", if: "Bash(rm *)" },
      ]);
      expect(parsed.hooks.permissionDenied).toEqual([
        { type: "http", url: "https://x/denied", if: "Bash(rm *)" },
      ]);
      // Only the tool-less event warns, with the same text generate uses.
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^Qwen Code hook on "stop" has an "if" condition.*never run it\.$/),
      );
    });

    it("should ignore invalid entries", () => {
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: "invalid",
              SessionEnd: ["invalid", { hooks: "invalid" }],
            },
          }),
        }),
      );

      const parsed = qwencodeHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.preToolUse).toBeUndefined();
      expect(parsed.hooks.sessionEnd).toBeUndefined();
    });
  });

  describe("per-hook enabled and hooks.disabled", () => {
    const settingsPath = () => join(testDir, ".qwen", "settings.json");
    // The unnamed command hook of Qwen Code's "Disabling individual hooks"
    // docs example, with the stable key the docs give for it.
    const auditedShell = {
      type: "command",
      matcher: "Bash",
      command: "bash /Users/someone/scripts/audited-shell.sh",
    };
    const auditedShellKey = "v1:PreToolUse:Bash:0ae4d415c175df71";

    async function writeSettings(settings: Record<string, unknown>) {
      await ensureDir(join(testDir, ".qwen"));
      await writeFileContent(settingsPath(), JSON.stringify(settings, null, 2));
    }

    async function generate({
      source,
      global = false,
      preserveUnowned = false,
    }: {
      source: Record<string, unknown>;
      global?: boolean;
      preserveUnowned?: boolean;
    }) {
      const logger = createMockLogger();
      const qwencodeHooks = await QwencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: new RulesyncHooks(
          createMockAiFileParams({ fileContent: JSON.stringify({ version: 1, ...source }) }),
        ),
        validate: true,
        global,
        preserveUnowned,
        logger,
      });
      return { parsed: JSON.parse(qwencodeHooks.getFileContent()), logger };
    }

    function importSettings(settings: Record<string, unknown>) {
      const logger = createMockLogger();
      const qwencodeHooks = new QwencodeHooks(
        createMockAiFileParams({ fileContent: JSON.stringify(settings) }),
      );
      return { config: qwencodeHooks.toRulesyncHooks({ logger }).getJson(), logger };
    }

    it("should write enabled on command, http and prompt hooks and read it back", async () => {
      const hooks = {
        preToolUse: [
          { type: "command", matcher: "Bash", command: "node guard.js", enabled: false },
          { type: "http", matcher: "Bash", url: "https://example.com/hook", enabled: true },
        ],
        stop: [{ type: "prompt", prompt: "Check $ARGUMENTS", enabled: false }],
      };

      const { parsed, logger } = await generate({ source: { hooks } });

      expect(parsed.hooks.PreToolUse[0].hooks).toEqual([
        { type: "command", command: "node guard.js", enabled: false },
        { type: "http", url: "https://example.com/hook", enabled: true },
      ]);
      expect(parsed.hooks.Stop[0].hooks).toEqual([
        { type: "prompt", prompt: "Check $ARGUMENTS", enabled: false },
      ]);
      expect(logger.warn).not.toHaveBeenCalled();

      const { config } = importSettings(parsed);
      expect(config.hooks).toEqual(hooks);
    });

    it("should drop a non-boolean enabled on import with a warning, as Qwen Code runs that hook", () => {
      const { config, logger } = importSettings({
        hooks: {
          PreToolUse: [{ hooks: [{ type: "command", command: "node guard.js", enabled: "no" }] }],
        },
      });

      expect(config.hooks.preToolUse).toEqual([{ type: "command", command: "node guard.js" }]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"enabled" value ("no")'));
    });

    it("should write qwencode.hooksDisabled as hooks.disabled, replacing the existing list", async () => {
      await writeSettings({ hooks: { disabled: ["old-entry"] }, model: { name: "kept" } });

      const { parsed, logger } = await generate({
        source: {
          hooks: { preToolUse: [{ ...auditedShell }, { command: "node audit.js", name: "audit" }] },
          qwencode: { hooksDisabled: ["audit", auditedShellKey] },
        },
      });

      expect(Object.keys(parsed.hooks)[0]).toBe("disabled");
      expect(parsed.hooks.disabled).toEqual(["audit", auditedShellKey]);
      expect(parsed.model).toEqual({ name: "kept" });
      // Both entries switch off a hook the source keeps enabled.
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `"qwencode.hooksDisabled" switches off hook(s) the Rulesync source keeps enabled: "audit", "${auditedShellKey}".`,
        ),
      );
    });

    it("should not warn about an authored entry for a hook the source already disables", async () => {
      const { logger } = await generate({
        source: {
          hooks: { preToolUse: [{ command: "node audit.js", name: "audit", enabled: false }] },
          qwencode: { hooksDisabled: ["audit"] },
        },
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should write an authored empty list, clearing the existing one", async () => {
      await writeSettings({ hooks: { disabled: ["old-entry"] } });

      const { parsed } = await generate({
        source: { hooks: {}, qwencode: { hooksDisabled: [] } },
      });

      expect(parsed.hooks).toEqual({ disabled: [] });
    });

    it("should warn when a project hooksDisabled entry matches no hook in the project file", async () => {
      const { parsed, logger } = await generate({
        source: {
          hooks: { preToolUse: [{ ...auditedShell, enabled: false }] },
          qwencode: { hooksDisabled: [auditedShellKey, "user-only-hook"] },
        },
      });

      expect(parsed.hooks.disabled).toEqual([auditedShellKey, "user-only-hook"]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'matching no hook name or hook key in the project settings.json: "user-only-hook".',
        ),
      );
    });

    it("should warn in user scope that an unmatched entry reaches project and system hooks", async () => {
      const { parsed, logger } = await generate({
        source: { hooks: {}, qwencode: { hooksDisabled: ["project-hook"] } },
        global: true,
      });

      expect(parsed.hooks.disabled).toEqual(["project-hook"]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'matching no hook name or hook key in the user settings.json: "project-hook". A user-scope "hooks.disabled" also switches off project and system hooks',
        ),
      );
    });

    it("should note hooks whose key depends on an environment variable", async () => {
      const { logger } = await generate({
        source: {
          hooks: { postToolUse: [{ type: "http", url: "https://example.com/${HOOK_PATH}" }] },
          qwencode: { hooksDisabled: ["v1:PostToolUse:*:0000000000000000"] },
        },
      });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("The name or key of 1 hook(s) could not be checked"),
      );
    });

    it("should warn about entries of the file's list an authored list drops while they still match", async () => {
      await writeSettings({ hooks: { disabled: ["audit", "third-party", "kept"] } });

      const { parsed, logger } = await generate({
        source: {
          hooks: {
            preToolUse: [
              { command: "node audit.js", name: "audit" },
              { command: "node kept.js", name: "kept", enabled: false },
            ],
          },
          qwencode: { hooksDisabled: ["kept"] },
        },
      });

      expect(parsed.hooks.disabled).toEqual(["kept"]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('which Qwen Code will run again: "audit".'),
      );
    });

    // Keys computed with Qwen Code v0.30.6's own `computeHookKey`
    // (packages/core/src/hooks/hook-key.ts), not with Rulesync's copy.
    it.each([
      {
        name: "an exec-form command hook",
        event: "preToolUse",
        def: { matcher: "Bash", command: "node", args: ["guard.js", "--strict"] },
        key: "v1:PreToolUse:Bash:e3777e0d93104a89",
      },
      {
        name: "an exec-form command hook with an empty args list",
        event: "preToolUse",
        def: { matcher: "Bash", command: "node", args: [] },
        key: "v1:PreToolUse:Bash:ed5b16a778217ddc",
      },
      {
        name: "an http hook",
        event: "postToolUse",
        def: { type: "http", matcher: "Edit", url: "https://example.com/hook" },
        key: "v1:PostToolUse:Edit:8ce79535b1bdcea2",
      },
      {
        name: "a matcher-less prompt hook",
        event: "stop",
        def: { type: "prompt", prompt: "Check the reply" },
        key: "v1:Stop:*:9d16ef449b599e77",
      },
      {
        name: "a matcher-less command hook",
        event: "stop",
        def: { command: "echo stop" },
        key: "v1:Stop:*:ba2c0200cc09c84d",
      },
    ])("should match the hook key Qwen Code gives $name", async ({ event, def, key }) => {
      await writeSettings({ hooks: { disabled: [key] } });

      const { logger } = await generate({ source: { hooks: { [event]: [def] } } });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`the Rulesync source keeps enabled: "${key}".`),
      );
    });

    it("should skip reserved hooks keys authored as qwencode.hooks events", async () => {
      const { parsed, logger } = await generate({
        source: {
          hooks: {},
          qwencode: {
            hooksDisabled: [],
            hooks: { disabled: [{ command: "echo a" }], notifications: [{ command: "echo b" }] },
          },
        },
      });

      expect(parsed.hooks).toEqual({ disabled: [] });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Skipped the "qwencode.hooks" key "disabled"'),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Skipped the "qwencode.hooks" key "notifications"'),
      );
    });

    it("should keep the existing hooks.disabled list and warn when it switches off a generated hook", async () => {
      await writeSettings({
        hooks: {
          disabled: [auditedShellKey, "third-party"],
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo old" }] }],
        },
      });

      const { parsed, logger } = await generate({
        source: { hooks: { preToolUse: [{ ...auditedShell }] } },
      });

      expect(parsed.hooks).toEqual({
        disabled: [auditedShellKey, "third-party"],
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: "bash /Users/someone/scripts/audited-shell.sh" }],
          },
        ],
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `switches off hook(s) the Rulesync source keeps enabled: "${auditedShellKey}".`,
        ),
      );
    });

    it("should keep the existing list without a warning when it names no enabled generated hook", async () => {
      await writeSettings({ hooks: { disabled: ["audit", "third-party"] } });

      const { parsed, logger } = await generate({
        source: {
          hooks: {
            preToolUse: [
              { command: "node audit.js", name: "audit", enabled: false },
              { command: "node other.js", name: "other" },
            ],
          },
        },
      });

      expect(parsed.hooks.disabled).toEqual(["audit", "third-party"]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should warn about a kept entry that may switch off a hook whose key cannot be checked", async () => {
      await writeSettings({ hooks: { disabled: ["guard-prod"] } });
      const hook = { command: "node guard.js", name: "guard-$STAGE" };

      const { parsed, logger } = await generate({ source: { hooks: { preToolUse: [hook] } } });

      expect(parsed.hooks.disabled).toEqual(["guard-prod"]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/"guard-prod" matches no hook name or key .* 1 hook\(s\) could not/),
      );

      // A hook that is off anyway cannot be switched off unnoticed.
      const off = await generate({
        source: { hooks: { preToolUse: [{ ...hook, enabled: false }] } },
      });
      expect(off.logger.warn).not.toHaveBeenCalled();
    });

    it("should not write a stray command on a prompt or http hook", async () => {
      const { parsed } = await generate({
        source: {
          hooks: {
            stop: [
              { type: "prompt", prompt: "Done?", command: "stray.sh" },
              { type: "http", url: "https://example.com/hook", command: "stray.sh" },
            ],
          },
        },
      });

      expect(parsed.hooks.Stop[0].hooks).toEqual([
        { type: "prompt", prompt: "Done?" },
        { type: "http", url: "https://example.com/hook" },
      ]);
    });

    it.each([false, true])(
      "should keep hooks.enabled and hooks.notifications as found (preserveUnowned: %s)",
      async (preserveUnowned) => {
        await writeSettings({
          hooks: { enabled: false, notifications: { sound: true }, disabled: ["audit"] },
        });

        const { parsed, logger } = await generate({
          source: { hooks: { stop: [{ command: "echo stop" }] } },
          preserveUnowned,
        });

        expect(parsed.hooks).toEqual({
          enabled: false,
          notifications: { sound: true },
          disabled: ["audit"],
          Stop: [{ hooks: [{ type: "command", command: "echo stop" }] }],
        });
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('Kept "hooks.enabled": false'),
        );
        expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("disableAllHooks"));
      },
    );

    it("should not warn about a kept hooks.enabled that switches nothing off", async () => {
      const source = { hooks: { stop: [{ command: "echo stop" }] } };

      await writeSettings({ hooks: { enabled: true } });
      expect((await generate({ source })).logger.warn).not.toHaveBeenCalled();
      await writeSettings({ hooks: { enabled: false } });
      expect((await generate({ source: { hooks: {} } })).logger.warn).not.toHaveBeenCalled();
      // Every hook is switched off on purpose, by the source or in the file.
      const off = { ...source, qwencode: { disableAllHooks: true } };
      expect((await generate({ source: off })).logger.warn).not.toHaveBeenCalled();
      await writeSettings({ hooks: { enabled: false }, disableAllHooks: true });
      expect((await generate({ source })).logger.warn).not.toHaveBeenCalled();
      const on = { ...source, qwencode: { disableAllHooks: false } };
      expect((await generate({ source: on })).logger.warn).toHaveBeenCalledTimes(1);
    });

    it("should keep a malformed existing hooks.disabled value as found", async () => {
      await writeSettings({ hooks: { disabled: "audit" } });

      const { parsed, logger } = await generate({
        source: { hooks: { stop: [{ command: "echo stop" }] } },
      });

      expect(parsed.hooks.disabled).toBe("audit");
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should keep the existing list beside preserved third-party hooks", async () => {
      const foreignGroup = {
        matcher: "Bash",
        hooks: [{ type: "command", command: "echo foreign" }],
      };
      await writeSettings({ hooks: { disabled: ["third-party"], PreToolUse: [foreignGroup] } });

      const { parsed, logger } = await generate({
        source: { hooks: { preToolUse: [{ command: "echo generated", matcher: "Bash" }] } },
        preserveUnowned: true,
      });

      expect(parsed.hooks).toEqual({
        disabled: ["third-party"],
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: "echo foreign" },
              { type: "command", command: "echo generated" },
            ],
          },
        ],
      });
      // Only the usual notice about the preserved hook: the list entries are
      // not mistaken for malformed matcher groups.
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Preserving unowned hook"));
    });

    it("should count preserved third-party hooks as project hooks for an authored list", async () => {
      await writeSettings({
        hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "x", name: "foreign" }] }] },
      });

      const { logger } = await generate({
        source: { hooks: {}, qwencode: { hooksDisabled: ["foreign"] } },
        preserveUnowned: true,
      });

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("qwencode.hooksDisabled"),
      );
    });

    it("should import hooks.disabled into qwencode.hooksDisabled, not as an event", () => {
      const { config, logger } = importSettings({
        disableAllHooks: false,
        hooks: {
          disabled: ["audited-shell", auditedShellKey, "", 42],
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo a" }] }],
        },
      });

      expect(config.qwencode).toEqual({
        disableAllHooks: false,
        hooksDisabled: ["audited-shell", auditedShellKey],
      });
      expect(Object.keys(config.hooks)).toEqual(["preToolUse"]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should not import reserved hooks keys as events", () => {
      const matcherGroups = [{ hooks: [{ type: "command", command: "echo a" }] }];
      const { config } = importSettings({
        hooks: { enabled: matcherGroups, notifications: matcherGroups, Stop: matcherGroups },
      });

      expect(Object.keys(config.hooks)).toEqual(["stop"]);
      expect(config.qwencode).toBeUndefined();
    });

    it("should not import a hooks.disabled that is not a list", () => {
      const { config, logger } = importSettings({ hooks: { disabled: "audited-shell" } });

      expect(config.qwencode).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("it is not a list"));
    });

    it("should not import a hooks.disabled list holding an entry Rulesync cannot represent", () => {
      const { config, logger } = importSettings({
        hooks: { disabled: ["ok", "bad\nentry"] },
      });

      expect(config.qwencode).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Generate keeps the list already in settings.json"),
      );
    });
  });

  describe("fromFile", () => {
    it("should load from .qwen/settings.json when it exists", async () => {
      await ensureDir(join(testDir, ".qwen"));
      await writeFileContent(
        join(testDir, ".qwen", "settings.json"),
        JSON.stringify({
          hooks: {
            SessionStart: [{ hooks: [{ type: "command", command: "echo start" }] }],
          },
        }),
      );

      const qwencodeHooks = await QwencodeHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(qwencodeHooks).toBeInstanceOf(QwencodeHooks);
      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.hooks.SessionStart).toHaveLength(1);
    });

    it("should initialize empty hooks when settings.json does not exist", async () => {
      const qwencodeHooks = await QwencodeHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(qwencodeHooks).toBeInstanceOf(QwencodeHooks);
      const parsed = JSON.parse(qwencodeHooks.getFileContent());
      expect(parsed.hooks).toEqual({});
    });
  });

  describe("isDeletable", () => {
    it("should return false", () => {
      const hooks = new QwencodeHooks(createMockAiFileParams());
      expect(hooks.isDeletable()).toBe(false);
    });
  });

  describe("forDeletion", () => {
    it("should create instance with empty hooks", () => {
      const hooks = QwencodeHooks.forDeletion({
        relativeDirPath: ".qwen",
        relativeFilePath: "settings.json",
      });
      const parsed = JSON.parse(hooks.getFileContent());
      expect(parsed.hooks).toEqual({});
    });
  });
});
