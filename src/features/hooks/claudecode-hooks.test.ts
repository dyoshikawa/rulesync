import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { CLAUDECODE_SETTINGS_SCHEMA_URL } from "../../constants/claudecode-paths.js";
import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { HooksConfigSchema } from "../../types/hooks.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import * as v from "../../utils/valibot.js";
import { ClaudecodeHooks } from "./claudecode-hooks.js";
import {
  HOOKS_OWNERSHIP_LOCK_FILE_NAME,
  serializeHooksOwnershipLock,
} from "./hooks-ownership-lock.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

const logger = createMockLogger();

describe("ClaudecodeHooks", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  describe("getSettablePaths", () => {
    it("should return .claude and settings.json for project mode", () => {
      const paths = ClaudecodeHooks.getSettablePaths({ global: false });
      expect(paths).toEqual({ relativeDirPath: ".claude", relativeFilePath: "settings.json" });
    });

    it("should return .claude and settings.json for global mode", () => {
      const paths = ClaudecodeHooks.getSettablePaths({ global: true });
      expect(paths).toEqual({ relativeDirPath: ".claude", relativeFilePath: "settings.json" });
    });
  });

  describe("fromRulesyncHooks", () => {
    it.each(["[1]", "null"])(
      "refuses to overwrite a settings file that holds %s",
      async (content) => {
        await writeFileContent(join(testDir, ".claude", "settings.json"), content);
        const rulesyncHooks = new RulesyncHooks({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({ hooks: { stop: [{ command: "x" }] } }),
          validate: false,
        });

        await expect(
          ClaudecodeHooks.fromRulesyncHooks({ outputRoot: testDir, rulesyncHooks }),
        ).rejects.toThrow(/settings\.json/);
      },
    );

    it("should warn when a command-only field is authored on a non-command hook", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ type: "prompt", prompt: "Review this", shell: "bash", async: true }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const emitted = JSON.parse(claudecodeHooks.getFileContent()).hooks.PreToolUse[0].hooks[0];
      expect(emitted).not.toHaveProperty("shell");
      expect(emitted).not.toHaveProperty("async");
      for (const field of ["shell", "async"]) {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`Dropping "${field}" from a "prompt" hook`),
        );
      }
    });

    it("should filter shared hooks to Claude-supported events and convert to PascalCase", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
          stop: [{ command: ".rulesync/hooks/audit.sh" }],
          afterFileEdit: [{ command: "format.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = claudecodeHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks.SessionStart).toBeDefined();
      expect(parsed.hooks.Stop).toBeDefined();
      expect(parsed.hooks.afterFileEdit).toBeUndefined();
    });

    it("should emit the documented per-handler fields and the DirectoryAdded event", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          directoryAdded: [{ command: "on-add-dir.sh" }],
          preToolUse: [
            {
              command: "node",
              args: ["./scripts/check.js", "--strict"],
              async: true,
              asyncRewake: true,
              shell: "bash",
              statusMessage: "Checking",
              once: true,
              continueOnBlock: true,
            },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      expect(parsed.hooks.DirectoryAdded).toBeDefined();
      expect(parsed.hooks.PreToolUse[0].hooks[0]).toMatchObject({
        type: "command",
        command: "node",
        args: ["./scripts/check.js", "--strict"],
        async: true,
        asyncRewake: true,
        shell: "bash",
        statusMessage: "Checking",
        once: true,
        continueOnBlock: true,
      });
    });

    it("should write failClosed as onFailure: block on command, http and mcp_tool hooks only", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            { type: "command", command: "check.sh", failClosed: true },
            { type: "http", url: "https://example.com/hook", failClosed: true },
            { type: "prompt", prompt: "Review this", failClosed: true },
            { type: "command", command: "fail-open.sh", failClosed: false },
            // Upstream: onFailure has no effect on background command hooks.
            { type: "command", command: "bg.sh", async: true, failClosed: true },
            { type: "command", command: "rewake.sh", asyncRewake: true, failClosed: true },
            // `async` is command-only and not emitted on http hooks, so it
            // cannot switch onFailure off there.
            { type: "http", url: "https://example.com/bg", async: true, failClosed: true },
            // Upstream: mcp_tool hooks accept onFailure since v2.1.328.
            { type: "mcp_tool", server: "policy", tool: "check", failClosed: true },
            // A hook without the field can block since v2.1.353.
            { type: "mcp_tool", server: "policy", tool: "log", failClosed: false },
            { type: "mcp_tool", server: "policy", tool: "unset" },
            { type: "prompt", prompt: "Review that", failClosed: false },
          ],
          // Upstream: onFailure has no effect on Stop hooks.
          stop: [
            { type: "command", command: "on-stop.sh", failClosed: true },
            { type: "command", command: "on-stop-open.sh", failClosed: false },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      const [
        command,
        http,
        prompt,
        failOpen,
        background,
        rewake,
        httpWithAsync,
        mcpTool,
        mcpFailOpen,
        mcpUnset,
        promptFailOpen,
      ] = parsed.hooks.PreToolUse[0].hooks;
      expect(command.onFailure).toBe("block");
      expect(http.onFailure).toBe("block");
      expect(prompt).not.toHaveProperty("onFailure");
      expect(failOpen.onFailure).toBe("continue");
      expect(mcpFailOpen.onFailure).toBe("continue");
      expect(mcpUnset).not.toHaveProperty("onFailure");
      expect(promptFailOpen).not.toHaveProperty("onFailure");
      expect(background).not.toHaveProperty("onFailure");
      expect(background.async).toBe(true);
      expect(rewake).not.toHaveProperty("onFailure");
      expect(httpWithAsync.onFailure).toBe("block");
      expect(httpWithAsync).not.toHaveProperty("async");
      expect(mcpTool.onFailure).toBe("block");
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('Dropping "failClosed" from a "mcp_tool" hook'),
      );
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('from a "http" hook on "preToolUse": this tool ignores'),
      );
      for (const flag of ["async", "asyncRewake"]) {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`ignores "onFailure" on a hook that sets "${flag}"`),
        );
      }
      expect(parsed.hooks.Stop[0].hooks[0]).not.toHaveProperty("onFailure");
      expect(parsed.hooks.Stop[0].hooks[1]).not.toHaveProperty("onFailure");
      // A `false` the tool ignores is left out without a warning.
      const drops = logger.warn.mock.calls.filter(([m]: unknown[]) =>
        String(m).includes('Dropping "failClosed"'),
      );
      expect(drops).toHaveLength(4);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Dropping "failClosed" from a "prompt" hook on "preToolUse"'),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Dropping "failClosed" from a "command" hook on "stop"'),
      );
    });

    it("should read onFailure back as failClosed on import", () => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                hooks: [
                  { type: "command", command: "block.sh", onFailure: "block" },
                  { type: "http", url: "https://example.com/hook", onFailure: "continue" },
                  { type: "command", command: "typo.sh", onFailure: "Block" },
                  { type: "command", command: "bg.sh", async: true, onFailure: "block" },
                  { type: "command", command: "rewake.sh", asyncRewake: true, onFailure: "block" },
                  { type: "mcp_tool", server: "policy", tool: "check", onFailure: "block" },
                ],
              },
            ],
          },
        }),
        validate: false,
      });

      const parsed = claudecodeHooks.toRulesyncHooks({ logger }).getJson();
      const [block, cont, typo, background, rewake, mcpTool] = parsed.hooks.preToolUse ?? [];
      expect(block?.failClosed).toBe(true);
      expect(cont?.failClosed).toBe(false);
      expect(typo).not.toHaveProperty("failClosed");
      expect(background).not.toHaveProperty("failClosed");
      expect(rewake).not.toHaveProperty("failClosed");
      expect(rewake?.asyncRewake).toBe(true);
      expect(mcpTool?.failClosed).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('ignores "onFailure" on a hook that sets "asyncRewake"'),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"Block" is not a value this tool documents for it'),
      );
    });

    it("should use the braced placeholder for an exec-form command", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            // No shell to strip the quotes the shell form adds, but Claude Code
            // substitutes the braced placeholder itself. An empty `args` selects
            // the exec form too — the docs' own example is `"args": []`.
            { command: "./scripts/exec.sh", args: ["--strict"] },
            { command: "./scripts/empty-args.sh", args: [] },
            { command: "./scripts/shell-form.sh" },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const hooks = JSON.parse(claudecodeHooks.getFileContent()).hooks.PreToolUse[0].hooks;
      expect(hooks[0].command).toBe("${CLAUDE_PROJECT_DIR}/scripts/exec.sh");
      expect(hooks[1].command).toBe("${CLAUDE_PROJECT_DIR}/scripts/empty-args.sh");
      expect(hooks[2].command).toBe('"$CLAUDE_PROJECT_DIR"/scripts/shell-form.sh');
    });

    it("should not anchor later words of a PowerShell hook", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            // PowerShell would expand `$CLAUDE_PROJECT_DIR` as an undefined
            // variable, so the POSIX scanner must leave its words alone.
            { command: "node ./x.js", shell: "powershell" },
            { command: "node ./x.js", shell: "bash" },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const hooks = JSON.parse(claudecodeHooks.getFileContent()).hooks.PreToolUse[0].hooks;
      expect(hooks[0].command).toBe("node ./x.js");
      expect(hooks[1].command).toBe('node "$CLAUDE_PROJECT_DIR"/x.js');
    });

    it("should keep command-only fields off non-command hooks", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          // `args`, `async`, `asyncRewake` and `shell` are documented on command
          // hooks only; `statusMessage` and `once` are common to every type.
          preToolUse: [
            {
              type: "http",
              url: "https://example.com/hook",
              args: ["--strict"],
              async: true,
              asyncRewake: true,
              shell: "bash",
              statusMessage: "Calling",
              once: true,
            },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const hook = JSON.parse(claudecodeHooks.getFileContent()).hooks.PreToolUse[0].hooks[0];
      expect(hook.args).toBeUndefined();
      expect(hook.async).toBeUndefined();
      expect(hook.asyncRewake).toBeUndefined();
      expect(hook.shell).toBeUndefined();
      expect(hook.statusMessage).toBe("Calling");
      expect(hook.once).toBe(true);
    });

    it("should emit http/mcp_tool/agent hooks with their type-specific payload fields", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          postToolUse: [
            {
              type: "http",
              url: "http://localhost:8080/hooks/post-use",
              headers: { Authorization: "Bearer $MY_TOKEN" },
              allowedEnvVars: ["MY_TOKEN"],
              timeout: 10,
              matcher: "Write|Edit",
            },
            {
              type: "mcp_tool",
              server: "my_server",
              tool: "security_scan",
              input: { file_path: "${tool_input.file_path}" },
              matcher: "Write|Edit",
            },
            { type: "agent", prompt: "Review this change: $ARGUMENTS", model: "haiku" },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      const groups = parsed.hooks.PostToolUse;
      const allHooks = groups.flatMap((g: { hooks: Record<string, unknown>[] }) => g.hooks);
      const httpHook = allHooks.find((h: { type?: string }) => h.type === "http");
      expect(httpHook).toMatchObject({
        url: "http://localhost:8080/hooks/post-use",
        headers: { Authorization: "Bearer $MY_TOKEN" },
        allowedEnvVars: ["MY_TOKEN"],
        timeout: 10,
      });
      const mcpHook = allHooks.find((h: { type?: string }) => h.type === "mcp_tool");
      expect(mcpHook).toMatchObject({
        server: "my_server",
        tool: "security_scan",
        input: { file_path: "${tool_input.file_path}" },
      });
      const agentHook = allHooks.find((h: { type?: string }) => h.type === "agent");
      expect(agentHook).toMatchObject({
        prompt: "Review this change: $ARGUMENTS",
        model: "haiku",
      });
    });

    it("should emit the tool-event `if` condition on generate (#2225)", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            {
              type: "command",
              command: "block-rm.sh",
              matcher: "Bash",
              if: "Bash(rm *)",
            },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      const hook = parsed.hooks.PreToolUse[0].hooks[0];
      expect(hook.if).toBe("Bash(rm *)");
      expect(hook.command).toBe("block-rm.sh");
    });

    it("should not leak type-specific fields onto other hook types", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          // A command hook wrongly authored with http/mcp_tool payloads.
          stop: [{ type: "command", command: "audit.sh", url: "https://example.com", server: "s" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      const hook = parsed.hooks.Stop[0].hooks[0];
      expect(hook.command).toBe("audit.sh");
      expect(hook.url).toBeUndefined();
      expect(hook.server).toBeUndefined();
    });

    it("should support the current documented Claude Code hook events (#1628)", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          instructionsLoaded: [{ command: "a.sh" }],
          userPromptExpansion: [{ command: "b.sh" }],
          postToolUseFailure: [{ command: "c.sh" }],
          postToolBatch: [{ command: "d.sh" }],
          permissionDenied: [{ command: "e.sh" }],
          subagentStart: [{ command: "f.sh" }],
          taskCreated: [{ command: "g.sh" }],
          taskCompleted: [{ command: "h.sh" }],
          stopFailure: [{ command: "i.sh" }],
          teammateIdle: [{ command: "j.sh" }],
          configChange: [{ command: "k.sh" }],
          cwdChanged: [{ command: "l.sh" }],
          fileChanged: [{ command: "m.sh" }],
          postCompact: [{ command: "n.sh" }],
          elicitation: [{ command: "o.sh" }],
          elicitationResult: [{ command: "p.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      // Each canonical event is emitted under its documented PascalCase name.
      for (const eventName of [
        "InstructionsLoaded",
        "UserPromptExpansion",
        "PostToolUseFailure",
        "PostToolBatch",
        "PermissionDenied",
        "SubagentStart",
        "TaskCreated",
        "TaskCompleted",
        "StopFailure",
        "TeammateIdle",
        "ConfigChange",
        "CwdChanged",
        "FileChanged",
        "PostCompact",
        "Elicitation",
        "ElicitationResult",
      ]) {
        expect(parsed.hooks[eventName], `missing ${eventName}`).toBeDefined();
      }
    });

    it("omits the matcher for no-matcher events but keeps it for matcher events (#1628)", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          // No-matcher event: matcher must be dropped.
          taskCreated: [{ matcher: "Bash", command: "a.sh" }],
          // Matcher-supporting event: matcher must be preserved.
          postToolUseFailure: [{ matcher: "Bash", command: "b.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      expect(parsed.hooks.TaskCreated[0].matcher).toBeUndefined();
      expect(parsed.hooks.PostToolUseFailure[0].matcher).toBe("Bash");
    });

    it("keeps the matcher on DirectoryAdded", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            directoryAdded: [{ matcher: "slash_command", command: "a.sh" }],
          },
        }),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      expect(parsed.hooks.DirectoryAdded[0].matcher).toBe("slash_command");
    });

    it("keeps the matcher on PreModelSwitch and PostModelSwitch", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preModelSwitch: [{ matcher: ".*opus.*", command: "guard-model.sh" }],
            postModelSwitch: [{ command: "log-model.sh" }],
          },
        }),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      expect(parsed.hooks.PreModelSwitch[0].matcher).toBe(".*opus.*");
      expect(parsed.hooks.PreModelSwitch[0].hooks[0].command).toBe("guard-model.sh");
      expect(parsed.hooks.PostModelSwitch[0].hooks[0].command).toBe("log-model.sh");
    });

    it("should import PreModelSwitch and PostModelSwitch", () => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            PreModelSwitch: [{ matcher: "claude-opus-5", hooks: [{ command: "guard-model.sh" }] }],
            PostModelSwitch: [{ hooks: [{ command: "log-model.sh" }] }],
          },
        }),
        validate: false,
      });

      const parsed = claudecodeHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.preModelSwitch?.[0]).toMatchObject({
        matcher: "claude-opus-5",
        command: "guard-model.sh",
      });
      expect(parsed.hooks.postModelSwitch?.[0]).toMatchObject({ command: "log-model.sh" });
    });

    it("should skip hook types Claude Code does not run on an event, with a warning", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            permissionRequest: [
              { type: "agent", prompt: "Decide" },
              { type: "prompt", prompt: "Allow?" },
            ],
            notification: [{ type: "prompt", prompt: "Summarize" }, { command: "notify.sh" }],
            sessionStart: [
              { type: "mcp_tool", server: "memory", tool: "load" },
              { type: "prompt", prompt: "Greet" },
            ],
            setup: [{ type: "http", url: "https://example.com/setup" }, { command: "setup.sh" }],
            preToolUse: [{ type: "agent", prompt: "Verify" }],
          },
        }),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      const typesOf = (event: string) =>
        parsed.hooks[event].flatMap((group: { hooks: Array<{ type: string }> }) =>
          group.hooks.map((hook) => hook.type),
        );
      expect(typesOf("PermissionRequest")).toEqual(["prompt"]);
      expect(typesOf("Notification")).toEqual(["command"]);
      expect(typesOf("SessionStart")).toEqual(["mcp_tool"]);
      expect(typesOf("Setup")).toEqual(["command"]);
      expect(typesOf("PreToolUse")).toEqual(["agent"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("does not run http hooks on this event (supported types: command)"),
      );
      for (const [event, type] of [
        ["permissionRequest", "agent"],
        ["notification", "prompt"],
        ["sessionStart", "prompt"],
        ["setup", "http"],
      ]) {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`Skipping a "${event}" ${type} hook`),
        );
      }
    });

    it("should drop an event whose only hooks Claude Code would not run on it", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { sessionEnd: [{ type: "agent", prompt: "Wrap up" }] },
          claudecode: {
            hooks: { PreCompact: [{ type: "prompt", prompt: "Keep the plan" }] },
          },
        }),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      expect(parsed.hooks ?? {}).not.toHaveProperty("SessionEnd");
      expect(parsed.hooks ?? {}).not.toHaveProperty("PreCompact");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Skipping a "preCompact" prompt hook`),
      );
    });

    it("should round-trip PreSkillShellCommand with its tool matcher, keeping a fail-closed prompt hook", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preSkillShellCommand: [
              { matcher: "Bash|PowerShell", command: "block-rm.sh", failClosed: true },
              { matcher: "Bash|PowerShell", type: "prompt", prompt: "Is this safe?" },
            ],
          },
        }),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      // Claude Code blocks every command a prompt/agent hook matches on this
      // event, so the hook is kept (dropping it would leave commands unchecked).
      expect(parsed.hooks.PreSkillShellCommand).toEqual([
        {
          matcher: "Bash|PowerShell",
          hooks: [
            { type: "command", command: "block-rm.sh", onFailure: "block" },
            { type: "prompt", prompt: "Is this safe?" },
          ],
        },
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `Keeping a "preSkillShellCommand" prompt hook ("Is this safe?") although this tool cannot run prompt hooks`,
        ),
      );
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining(`Skipping a "preSkillShellCommand"`),
      );

      const imported = claudecodeHooks.toRulesyncHooks().getJson();
      expect(imported.hooks.preSkillShellCommand).toEqual([
        { type: "command", matcher: "Bash|PowerShell", command: "block-rm.sh", failClosed: true },
        { type: "prompt", matcher: "Bash|PowerShell", prompt: "Is this safe?" },
      ]);
    });

    it("should round-trip stopCancelled as Interrupt with its source matcher, skipping prompt hooks", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            stopCancelled: [
              { matcher: "user", command: "log-interrupt.sh" },
              { type: "prompt", prompt: "Why was this stopped?" },
            ],
          },
        }),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      expect(parsed.hooks.Interrupt).toEqual([
        { matcher: "user", hooks: [{ type: "command", command: "log-interrupt.sh" }] },
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Skipping a "stopCancelled" prompt hook`),
      );

      const imported = claudecodeHooks.toRulesyncHooks().getJson();
      expect(imported.hooks.stopCancelled).toEqual([
        { type: "command", matcher: "user", command: "log-interrupt.sh" },
      ]);
    });

    it("should only prefix dot-relative commands with $CLAUDE_PROJECT_DIR", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [
            { type: "command", command: ".rulesync/hooks/session-start.sh" },
            { type: "command", command: "npx prettier --write ./src/hooks/format.ts" },
            { type: "command", command: "npx eslint --fix" },
            { type: "command", command: ". ./env.sh && run" },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = claudecodeHooks.getFileContent();
      const parsed = JSON.parse(content);
      const sessionStartEntry = parsed.hooks.SessionStart[0];
      expect(sessionStartEntry).toBeDefined();
      expect(sessionStartEntry.matcher).toBeUndefined();
      expect(sessionStartEntry.hooks[0].command).toContain("$CLAUDE_PROJECT_DIR");
      expect(sessionStartEntry.hooks[0].command).toContain(".rulesync/hooks/session-start.sh");
      // A data argument keeps its meaning relative to the working directory.
      expect(sessionStartEntry.hooks[1].command).toBe("npx prettier --write ./src/hooks/format.ts");
      expect(sessionStartEntry.hooks[2].command).toBe("npx eslint --fix");
      // A lone `.` is the `source` builtin, so only its script is anchored.
      expect(sessionStartEntry.hooks[3].command).toBe('. "$CLAUDE_PROJECT_DIR"/env.sh && run');
    });

    it("should quote only the $CLAUDE_PROJECT_DIR variable so it survives word-splitting on project paths with spaces", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "./.rulesync/hooks/session-start.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      expect(parsed.hooks.SessionStart[0].hooks[0].command).toBe(
        '"$CLAUDE_PROJECT_DIR"/.rulesync/hooks/session-start.sh',
      );
    });

    it("should keep trailing arguments outside the quotes so they still split as separate words", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "./scripts/format.sh --fix --quiet" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      expect(parsed.hooks.SessionStart[0].hooks[0].command).toBe(
        '"$CLAUDE_PROJECT_DIR"/scripts/format.sh --fix --quiet',
      );
    });

    it("should merge config.claudecode.hooks on top of shared hooks", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "shared.sh" }],
        },
        claudecode: {
          hooks: {
            notification: [
              {
                matcher: "permission_prompt",
                command: "$CLAUDE_PROJECT_DIR/.claude/hooks/notify.sh",
              },
            ],
            sessionStart: [{ type: "command", command: "claude-override.sh" }],
          },
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = claudecodeHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks.SessionStart[0].hooks[0].command).toContain("claude-override.sh");
      expect(parsed.hooks.Notification).toBeDefined();
      expect(parsed.hooks.Notification[0].matcher).toBe("permission_prompt");
    });

    it("should throw error with descriptive message when existing settings.json contains invalid JSON", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), "invalid json {");

      const config = { version: 1, hooks: {} };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      await expect(
        ClaudecodeHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks,
          validate: false,
        }),
      ).rejects.toThrow(/Failed to parse shared config at .*settings\.json/);
    });

    it("should merge rulesync hooks into existing .claude/settings.json content", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(
        join(testDir, ".claude", "settings.json"),
        JSON.stringify({ otherKey: "preserved" }),
      );

      const config = {
        version: 1,
        hooks: { sessionStart: [{ command: "echo" }] },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = claudecodeHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.otherKey).toBe("preserved");
      expect(parsed.hooks).toBeDefined();
      expect(parsed.hooks.SessionStart).toBeDefined();
    });

    it("should keep an existing third-party command on regenerate", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(
        join(testDir, ".claude", "settings.json"),
        JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  { type: "command", command: "echo start" },
                  { type: "command", command: "other-tool-hook claude-hook" },
                ],
              },
            ],
          },
        }),
      );

      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { sessionStart: [{ command: "echo start" }] },
        }),
        validate: false,
      });

      const parsed = JSON.parse(
        (
          await ClaudecodeHooks.fromRulesyncHooks({
            outputRoot: testDir,
            rulesyncHooks,
            preserveUnowned: true,
            validate: false,
          })
        ).getFileContent(),
      );
      const commands = parsed.hooks.SessionStart[0].hooks.map(
        (handler: { command: string }) => handler.command,
      );
      expect(commands).toEqual(["echo start", "other-tool-hook claude-hook"]);
    });

    it.each([
      ["", ""],
      [" (lock file with a byte order mark)", "\uFEFF"],
    ])("should retract its own hook that the sources no longer define%s", async (_label, bom) => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(
        join(testDir, ".claude", "settings.json"),
        JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  { type: "command", command: "echo start" },
                  { type: "command", command: "other-tool-hook claude-hook" },
                ],
              },
            ],
          },
        }),
      );
      await writeFileContent(
        join(testDir, ".claude", HOOKS_OWNERSHIP_LOCK_FILE_NAME),
        bom +
          serializeHooksOwnershipLock([
            { event: "SessionStart", matcher: "", identity: "command:echo start" },
          ]),
      );

      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({ version: 1, hooks: {} }),
        validate: false,
      });

      const parsed = JSON.parse(
        (
          await ClaudecodeHooks.fromRulesyncHooks({
            outputRoot: testDir,
            rulesyncHooks,
            preserveUnowned: true,
            validate: false,
          })
        ).getFileContent(),
      );
      const commands = parsed.hooks.SessionStart[0].hooks.map(
        (handler: { command: string }) => handler.command,
      );
      expect(commands).toEqual(["other-tool-hook claude-hook"]);
    });

    it("should write an ownership lock only when preserving", async () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { sessionStart: [{ command: "echo start" }] },
        }),
        validate: false,
      });

      const preserving = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        preserveUnowned: true,
        validate: false,
      });
      const lockFiles = await ClaudecodeHooks.getAuxiliaryFiles({ toolHooks: preserving });
      expect(lockFiles).toHaveLength(1);
      expect(lockFiles[0]?.getRelativeFilePath()).toBe(HOOKS_OWNERSHIP_LOCK_FILE_NAME);
      expect(JSON.parse(lockFiles[0]!.getFileContent()).owned).toEqual([
        { event: "SessionStart", matcher: "", identity: "command:echo start" },
      ]);

      const replacing = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });
      expect(await ClaudecodeHooks.getAuxiliaryFiles({ toolHooks: replacing })).toEqual([]);
    });

    it("should replace existing third-party commands unless preserveUnowned is set", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(
        join(testDir, ".claude", "settings.json"),
        JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  { type: "command", command: "echo start" },
                  { type: "command", command: "other-tool-hook claude-hook" },
                ],
              },
            ],
          },
        }),
      );

      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { sessionStart: [{ command: "echo start" }] },
        }),
        validate: false,
      });

      const parsed = JSON.parse(
        (
          await ClaudecodeHooks.fromRulesyncHooks({
            outputRoot: testDir,
            rulesyncHooks,
            validate: false,
          })
        ).getFileContent(),
      );
      const commands = parsed.hooks.SessionStart[0].hooks.map(
        (handler: { command: string }) => handler.command,
      );
      expect(commands).toEqual(["echo start"]);
    });
  });

  describe("$schema", () => {
    const rulesyncHooks = () =>
      new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { preToolUse: [{ command: "echo hi" }] },
        }),
        validate: false,
      });

    it.each([{ global: false }, { global: true }])(
      "adds $schema first when hooks alone writes a settings file (global: $global)",
      async ({ global }) => {
        const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks: rulesyncHooks(),
          validate: false,
          global,
        });

        const content = JSON.parse(claudecodeHooks.getFileContent());
        expect(Object.keys(content)).toEqual(["$schema", "hooks"]);
        expect(content.$schema).toBe(CLAUDECODE_SETTINGS_SCHEMA_URL);
      },
    );

    it("keeps a $schema the settings file already states", async () => {
      const pinned = "https://mirror.example.test/claude-code-settings.json";
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(
        join(testDir, ".claude", "settings.json"),
        JSON.stringify({ $schema: pinned, model: "opus" }, null, 2),
      );

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: rulesyncHooks(),
        validate: false,
      });

      const content = JSON.parse(claudecodeHooks.getFileContent());
      expect(content.$schema).toBe(pinned);
      expect(Object.keys(content)).toEqual(["$schema", "model", "hooks"]);
    });
  });

  describe("toRulesyncHooks", () => {
    it("should round-trip a hand-written fail-closed ${CLAUDE_PROJECT_DIR:?} command as written", async () => {
      const command = '"${CLAUDE_PROJECT_DIR:?}"/scripts/guard.sh';
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] },
        }),
        validate: false,
      });

      const imported = claudecodeHooks.toRulesyncHooks();
      expect(imported.getJson().hooks.preToolUse?.[0]?.command).toBe(command);

      const regenerated = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: imported,
      });
      expect(JSON.parse(regenerated.getFileContent()).hooks.PreToolUse[0].hooks[0].command).toBe(
        command,
      );
    });

    it.each([
      ["a newline", "Bash(git status *)\n"],
      ["a non-string value", 42],
    ])(
      "should skip a hook whose if condition holds %s instead of importing it unconditionally",
      (_label, condition) => {
        const warnLogger = createMockLogger();
        const claudecodeHooks = new ClaudecodeHooks({
          outputRoot: testDir,
          relativeDirPath: ".claude",
          relativeFilePath: "settings.json",
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  matcher: "Bash",
                  hooks: [
                    { type: "command", command: "./approve.sh", if: condition },
                    { type: "command", command: "./audit.sh" },
                  ],
                },
              ],
            },
          }),
          validate: false,
        });

        const hooks = claudecodeHooks.toRulesyncHooks({ logger: warnLogger }).getJson().hooks;
        expect(hooks.preToolUse).toEqual([
          { type: "command", command: "./audit.sh", matcher: "Bash" },
        ]);
        expect(warnLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining('Skipping a hook while importing: its "if"'),
        );
      },
    );

    it("should import a hook with an empty if condition as unconditional", () => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: "Bash", hooks: [{ type: "command", command: "./audit.sh", if: "" }] },
            ],
          },
        }),
        validate: false,
      });

      expect(claudecodeHooks.toRulesyncHooks().getJson().hooks.preToolUse).toEqual([
        { type: "command", command: "./audit.sh", matcher: "Bash" },
      ]);
    });

    it("should throw error with descriptive message when content contains invalid JSON", () => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: "invalid json {",
        validate: false,
      });

      expect(() => claudecodeHooks.toRulesyncHooks()).toThrow(
        /Failed to parse Claude hooks content/,
      );
    });

    it("should refuse a root that is not a mapping and name the file once", () => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: "[]",
        validate: false,
      });

      expect(() => claudecodeHooks.toRulesyncHooks()).toThrow(
        "Failed to parse Claude hooks content in .claude/settings.json: Error: expected a mapping at the root",
      );
    });

    it("should import an empty file as no hooks and drop a root-level __proto__", () => {
      const empty = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: "",
        validate: false,
      });
      expect(empty.toRulesyncHooks().getJson().hooks).toEqual({});

      const polluted = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: '{"__proto__":{"polluted":true},"hooks":{}}',
        validate: false,
      });
      const json = polluted.toRulesyncHooks().getJson();
      expect(json.hooks).toEqual({});
      expect(Object.hasOwn(json, "__proto__")).toBe(false);
    });

    it("should import DirectoryAdded and the per-handler fields, undoing the exec-form prefix", () => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            DirectoryAdded: [{ hooks: [{ command: "on-add-dir.sh" }] }],
            PreToolUse: [
              {
                hooks: [
                  {
                    type: "command",
                    command: "${CLAUDE_PROJECT_DIR}/scripts/check.js",
                    args: ["--strict"],
                    async: true,
                    asyncRewake: true,
                    shell: "bash",
                    statusMessage: "Checking",
                    once: true,
                    continueOnBlock: true,
                  },
                ],
              },
            ],
          },
        }),
        validate: false,
      });

      const parsed = claudecodeHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.directoryAdded).toBeDefined();
      expect(parsed.hooks.preToolUse?.[0]).toMatchObject({
        type: "command",
        // The braced placeholder generate wrote comes back as the relative path.
        command: "./scripts/check.js",
        args: ["--strict"],
        async: true,
        asyncRewake: true,
        shell: "bash",
        statusMessage: "Checking",
        once: true,
        continueOnBlock: true,
      });
    });

    it("should convert Claude PascalCase hooks to canonical camelCase", () => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            SessionStart: [
              { hooks: [{ type: "command", command: "$CLAUDE_PROJECT_DIR/echo.sh" }] },
            ],
            Stop: [{ hooks: [{ command: "audit.sh" }] }],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = claudecodeHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks.sessionStart).toHaveLength(1);
      expect(json.hooks.sessionStart?.[0]?.command).toContain("echo.sh");
      expect(json.hooks.stop).toHaveLength(1);
    });

    it("should read the tool-event `if` condition back on import (#2225)", () => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: "block-rm.sh", if: "Bash(rm *)" }],
              },
            ],
          },
        }),
        validate: false,
      });

      const json = claudecodeHooks.toRulesyncHooks().getJson();
      expect(json.hooks.preToolUse?.[0]?.if).toBe("Bash(rm *)");
      expect(json.hooks.preToolUse?.[0]?.matcher).toBe("Bash");
    });

    it("should round-trip the tool-event `if` condition through generate then import (#2225)", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            { type: "command", command: "block-rm.sh", matcher: "Bash", if: "Bash(rm *)" },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const generated = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const reimported = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: generated.getFileContent(),
        validate: false,
      });

      const json = reimported.toRulesyncHooks().getJson();
      expect(json.hooks.preToolUse?.[0]?.if).toBe("Bash(rm *)");
    });

    it("should strip the quoted $CLAUDE_PROJECT_DIR prefix back to a ./-relative command", () => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            SessionStart: [
              { hooks: [{ type: "command", command: '"$CLAUDE_PROJECT_DIR"/echo.sh' }] },
            ],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = claudecodeHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks.sessionStart?.[0]?.command).toBe("./echo.sh");
    });

    it("should strip the quoted $CLAUDE_PROJECT_DIR prefix while preserving trailing arguments", () => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: "command",
                    command: '"$CLAUDE_PROJECT_DIR"/scripts/format.sh --fix --quiet',
                  },
                ],
              },
            ],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = claudecodeHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks.sessionStart?.[0]?.command).toBe("./scripts/format.sh --fix --quiet");
    });

    // https://github.com/dyoshikawa/rulesync/issues/3171 — the variable must be
    // normalized wherever a path starts with it, not only as the first token,
    // or it leaks into targets (e.g. Codex CLI) that never set it.
    const importCommand = (command: string): string | undefined => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }],
          },
        }),
        validate: false,
      });
      return claudecodeHooks.toRulesyncHooks().getJson().hooks.preToolUse?.[0]?.command;
    };

    it("should strip only the leading word of a PowerShell hook", () => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [
                  {
                    type: "command",
                    command: '"$CLAUDE_PROJECT_DIR"/a.ps1 --config $CLAUDE_PROJECT_DIR/c.json',
                    shell: "powershell",
                  },
                ],
              },
            ],
          },
        }),
        validate: false,
      });
      const command = claudecodeHooks.toRulesyncHooks().getJson().hooks.preToolUse?.[0]?.command;
      expect(command).toBe("./a.ps1 --config $CLAUDE_PROJECT_DIR/c.json");
    });

    it.each([
      ['"$CLAUDE_PROJECT_DIR"/.claude/hooks/a.sh', "./.claude/hooks/a.sh"],
      ['"$CLAUDE_PROJECT_DIR/.claude/hooks/b.sh"', '"./.claude/hooks/b.sh"'],
      ["$CLAUDE_PROJECT_DIR/.claude/hooks/c.sh", "./.claude/hooks/c.sh"],
      ["${CLAUDE_PROJECT_DIR}/.claude/hooks/d.sh", "./.claude/hooks/d.sh"],
      ['python3 "$CLAUDE_PROJECT_DIR/.claude/hooks/e.py"', 'python3 "./.claude/hooks/e.py"'],
      ['python3 "$CLAUDE_PROJECT_DIR"/.claude/hooks/f.py', "python3 ./.claude/hooks/f.py"],
      ["node $CLAUDE_PROJECT_DIR/.claude/hooks/g.js", "node ./.claude/hooks/g.js"],
      ['python3 "${CLAUDE_PROJECT_DIR}/.claude/hooks/h.py"', 'python3 "./.claude/hooks/h.py"'],
      ['python3 "${CLAUDE_PROJECT_DIR}"/.claude/hooks/i.py', "python3 ./.claude/hooks/i.py"],
      ['uv run "$CLAUDE_PROJECT_DIR/my hooks/j.py" --flag', 'uv run "./my hooks/j.py" --flag'],
      [
        "$CLAUDE_PROJECT_DIR/lint.sh && node $CLAUDE_PROJECT_DIR/check.js",
        "./lint.sh && node ./check.js",
      ],
      // The form generate writes for a quoted path.
      ['"$CLAUDE_PROJECT_DIR"/"my hooks/k.sh" --fix', '"./my hooks/k.sh" --fix'],
      ["\"$CLAUDE_PROJECT_DIR\"/'my hooks/k.sh'", "'./my hooks/k.sh'"],
      // A variable closing a double-quoted string keeps that quote in place.
      ['echo "$CLAUDE_PROJECT_DIR/"', 'echo "./"'],
      // An inner shell expands the variable inside single quotes.
      ["bash -c 'test -x $CLAUDE_PROJECT_DIR/k.sh'", "bash -c 'test -x ./k.sh'"],
      [
        "bash -c '$CLAUDE_PROJECT_DIR/k.sh && node \"$CLAUDE_PROJECT_DIR/l.js\"'",
        `bash -c './k.sh && node "./l.js"'`,
      ],
      // After a `cd`, only the leading variable is normalized.
      [
        "$CLAUDE_PROJECT_DIR/a.sh && cd sub && $CLAUDE_PROJECT_DIR/b.sh",
        "./a.sh && cd sub && $CLAUDE_PROJECT_DIR/b.sh",
      ],
    ])("should normalize %s to %s on import", (command, expected) => {
      expect(importCommand(command)).toBe(expected);
    });

    it.each([
      // A longer variable name is a different variable.
      "$CLAUDE_PROJECT_DIR2/hook.sh",
      "python3 ${CLAUDE_PROJECT_DIR_OLD}/hook.py",
      // An escaped `$` is a literal, not an expansion.
      'echo "\\$CLAUDE_PROJECT_DIR/hook.sh"',
      // A bare variable that does not start a path.
      'cd "$CLAUDE_PROJECT_DIR" && ./hook.sh',
      // The value of an option or assignment, which generate never anchors.
      "tool --config=$CLAUDE_PROJECT_DIR/c.json",
      // Another tool's variable is not Claude Code's to rewrite.
      "$CLAUDE_PLUGIN_ROOT/hook.sh",
    ])("should leave %s untouched on import", (command) => {
      expect(importCommand(command)).toBe(command);
    });

    it.each([
      ["npx prettier --write $CLAUDE_PROJECT_DIR/src", true],
      ['x > "$CLAUDE_PROJECT_DIR"/out.log', true],
      ['node ./a.js "$CLAUDE_PROJECT_DIR"/data', true],
      ['node "$CLAUDE_PROJECT_DIR"/x.js', false],
      ["$CLAUDE_PROJECT_DIR/a.sh && cd sub && $CLAUDE_PROJECT_DIR/b.sh", false],
    ])(
      "should warn about %s only when generate cannot restore the variable: %s",
      (command, warns) => {
        const warnSpy = vi.spyOn(logger, "warn").mockClear();
        const claudecodeHooks = new ClaudecodeHooks({
          outputRoot: testDir,
          relativeDirPath: ".claude",
          relativeFilePath: "settings.json",
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }],
            },
          }),
          validate: false,
        });
        claudecodeHooks.toRulesyncHooks({ logger });
        const warned = warnSpy.mock.calls.some(([message]) =>
          String(message).includes("is not restored on generate"),
        );
        expect(warned).toBe(warns);
      },
    );

    it.each([
      ["PATH=$CLAUDE_PROJECT_DIR/bin:$PATH ./x.sh", true],
      ["node ./x.js --config=$CLAUDE_PROJECT_DIR/c.json", true],
      ["$CLAUDE_PROJECT_DIR/a.sh && cd sub && $CLAUDE_PROJECT_DIR/b.sh", true],
      ['node "$CLAUDE_PROJECT_DIR"/x.js', false],
      ['env FOO=1 "$CLAUDE_PROJECT_DIR"/x.sh', false],
    ])("should warn about %s only when the variable is kept: %s", (command, warns) => {
      const warnSpy = vi.spyOn(logger, "warn").mockClear();
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }],
          },
        }),
        validate: false,
      });
      claudecodeHooks.toRulesyncHooks({ logger });
      const warned = warnSpy.mock.calls.some(([message]) =>
        String(message).includes("keeps $CLAUDE_PROJECT_DIR"),
      );
      expect(warned).toBe(warns);
    });

    // Generate re-anchors the `./` paths that name a file the command runs, so
    // a hook keeps resolving against the project root. Other positions come
    // back cwd-relative, resolved against the hook's working directory, which
    // need not be the project root (a worktree, or the target of a `cd`);
    // import warns about those. Either way a second import is stable.
    it.each([
      ['"$CLAUDE_PROJECT_DIR"/.claude/hooks/a.sh', '"$CLAUDE_PROJECT_DIR"/.claude/hooks/a.sh'],
      ['"$CLAUDE_PROJECT_DIR/.claude/hooks/b.sh"', '"$CLAUDE_PROJECT_DIR"/".claude/hooks/b.sh"'],
      ["$CLAUDE_PROJECT_DIR/.claude/hooks/c.sh", '"$CLAUDE_PROJECT_DIR"/.claude/hooks/c.sh'],
      ["${CLAUDE_PROJECT_DIR}/.claude/hooks/d.sh", '"$CLAUDE_PROJECT_DIR"/.claude/hooks/d.sh'],
      [
        'python3 "$CLAUDE_PROJECT_DIR/.claude/hooks/e.py"',
        'python3 "$CLAUDE_PROJECT_DIR/.claude/hooks/e.py"',
      ],
      [
        'python3 "$CLAUDE_PROJECT_DIR"/.claude/hooks/f.py',
        'python3 "$CLAUDE_PROJECT_DIR"/.claude/hooks/f.py',
      ],
      [
        "node $CLAUDE_PROJECT_DIR/.claude/hooks/g.js",
        'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/g.js',
      ],
      [
        'uv run "$CLAUDE_PROJECT_DIR/my hooks/j.py" --flag',
        'uv run "$CLAUDE_PROJECT_DIR/my hooks/j.py" --flag',
      ],
      ["npx tsx $CLAUDE_PROJECT_DIR/x.ts", 'npx tsx "$CLAUDE_PROJECT_DIR"/x.ts'],
      [
        "node -r $CLAUDE_PROJECT_DIR/r.js $CLAUDE_PROJECT_DIR/a.js",
        'node -r "$CLAUDE_PROJECT_DIR"/r.js "$CLAUDE_PROJECT_DIR"/a.js',
      ],
      [
        "$CLAUDE_PROJECT_DIR/lint.sh && node $CLAUDE_PROJECT_DIR/check.js",
        '"$CLAUDE_PROJECT_DIR"/lint.sh && node "$CLAUDE_PROJECT_DIR"/check.js',
      ],
      ["bash -c 'test -x $CLAUDE_PROJECT_DIR/k.sh'", "bash -c 'test -x ./k.sh'"],
      [
        "bash -c '$CLAUDE_PROJECT_DIR/k.sh && node \"$CLAUDE_PROJECT_DIR/l.js\"'",
        `bash -c '"$CLAUDE_PROJECT_DIR"/k.sh && node "$CLAUDE_PROJECT_DIR/l.js"'`,
      ],
      [
        "$CLAUDE_PROJECT_DIR/a.sh && cd sub && $CLAUDE_PROJECT_DIR/b.sh",
        '"$CLAUDE_PROJECT_DIR"/a.sh && cd sub && $CLAUDE_PROJECT_DIR/b.sh',
      ],
    ])("should round-trip %s through import and generate", async (command, expected) => {
      const canonical = importCommand(command);
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { preToolUse: [{ type: "command", matcher: "Bash", command: canonical }] },
        }),
        validate: false,
      });
      const generated = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });
      const regenerated: string = JSON.parse(generated.getFileContent()).hooks.PreToolUse[0]
        .hooks[0].command;
      expect(regenerated).toBe(expected);
      expect(importCommand(regenerated)).toBe(canonical);
    });

    it.each([
      // `../` and bare `.name` words are never anchored after the first word.
      "cat ../shared/notes.txt",
      "git add .gitignore",
      // Mid-word `./` is not a path start.
      "ls a/./b",
      // A command that changes directory keeps its later `./` paths relative.
      "./build.sh && cd dist && ./post.sh",
      // Data arguments, and paths handed to a container or another host.
      "./build.sh ./dist",
      "./fmt.sh > ./out.log",
      "docker compose exec -T app ./vendor/bin/pint",
      "ssh host ./deploy.sh",
      "kubectl exec pod -- ./x",
    ])("should not anchor later data or post-cd paths in %s", async (command) => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { preToolUse: [{ type: "command", matcher: "Bash", command }] },
        }),
        validate: false,
      });
      const generated = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });
      const regenerated: string = JSON.parse(generated.getFileContent()).hooks.PreToolUse[0]
        .hooks[0].command;
      expect(regenerated).toBe(command.replace(/^\.\//, '"$CLAUDE_PROJECT_DIR"/'));
    });

    it("should preserve http/mcp_tool/agent hooks with their payload fields on import", () => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            PostToolUse: [
              {
                matcher: "Write|Edit",
                hooks: [
                  {
                    type: "http",
                    url: "http://localhost:8080/hooks/post-use",
                    headers: { Authorization: "Bearer $MY_TOKEN" },
                    allowedEnvVars: ["MY_TOKEN"],
                  },
                  {
                    type: "mcp_tool",
                    server: "my_server",
                    tool: "security_scan",
                    input: { file_path: "${tool_input.file_path}" },
                  },
                  { type: "agent", prompt: "Review: $ARGUMENTS", model: "haiku" },
                ],
              },
            ],
          },
        }),
        validate: false,
      });

      const json = claudecodeHooks.toRulesyncHooks().getJson();
      const defs = json.hooks.postToolUse ?? [];
      expect(defs[0]).toMatchObject({
        type: "http",
        url: "http://localhost:8080/hooks/post-use",
        headers: { Authorization: "Bearer $MY_TOKEN" },
        allowedEnvVars: ["MY_TOKEN"],
        matcher: "Write|Edit",
      });
      expect(defs[1]).toMatchObject({
        type: "mcp_tool",
        server: "my_server",
        tool: "security_scan",
        input: { file_path: "${tool_input.file_path}" },
      });
      expect(defs[2]).toMatchObject({
        type: "agent",
        prompt: "Review: $ARGUMENTS",
        model: "haiku",
      });
    });

    it("should coerce unknown hook types to command on import", () => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            Stop: [{ hooks: [{ type: "webhook", command: "audit.sh" }] }],
          },
        }),
        validate: false,
      });

      const json = claudecodeHooks.toRulesyncHooks().getJson();
      expect(json.hooks.stop?.[0]).toMatchObject({ type: "command", command: "audit.sh" });
    });

    it("should route unmapped native event names into the claudecode override block", () => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            SessionStart: [{ hooks: [{ type: "command", command: "echo start" }] }],
            // A hypothetical event Claude Code ships before rulesync maps it.
            BrandNewEvent: [{ hooks: [{ type: "command", command: "echo new" }] }],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = claudecodeHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks.sessionStart?.[0]?.command).toBe("echo start");
      // The unmapped key must not land in the top-level hooks record (whose
      // keys are restricted to canonical event names)...
      expect(json.hooks.BrandNewEvent).toBeUndefined();
      // ...but under the claudecode override block, so the imported file still
      // passes canonical validation on the next generate run.
      const overrideHooks = (json as { claudecode?: { hooks?: Record<string, unknown[]> } })
        .claudecode?.hooks;
      expect(overrideHooks?.BrandNewEvent).toHaveLength(1);
      expect(v.safeParse(HooksConfigSchema, json).success).toBe(true);
    });
  });

  describe("fromFile", () => {
    it("should load from .claude/settings.json when it exists", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(
        join(testDir, ".claude", "settings.json"),
        JSON.stringify({ hooks: { SessionStart: [] } }),
      );

      const claudecodeHooks = await ClaudecodeHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(claudecodeHooks).toBeInstanceOf(ClaudecodeHooks);
      const content = claudecodeHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks.SessionStart).toEqual([]);
    });

    it("should initialize empty hooks when .claude/settings.json does not exist", async () => {
      const claudecodeHooks = await ClaudecodeHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(claudecodeHooks).toBeInstanceOf(ClaudecodeHooks);
      const content = claudecodeHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks).toEqual({});
    });
  });

  describe("isDeletable", () => {
    it("should return false", () => {
      const hooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: "{}",
        validate: false,
      });
      expect(hooks.isDeletable()).toBe(false);
    });
  });

  describe("fromRulesyncHooks - worktree events", () => {
    it("should generate WorktreeCreate and WorktreeRemove events", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          worktreeCreate: [{ type: "command", command: ".rulesync/hooks/worktree-create.sh" }],
          worktreeRemove: [{ type: "command", command: ".rulesync/hooks/worktree-remove.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = claudecodeHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks.WorktreeCreate).toBeDefined();
      expect(parsed.hooks.WorktreeRemove).toBeDefined();
      expect(parsed.hooks.WorktreeCreate[0].hooks[0].command).toContain("worktree-create.sh");
      expect(parsed.hooks.WorktreeRemove[0].hooks[0].command).toContain("worktree-remove.sh");
    });

    it("should NOT emit matcher for worktreeCreate and worktreeRemove even if defined in config", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          worktreeCreate: [{ type: "command", command: "create.sh", matcher: "*.js" }],
          worktreeRemove: [{ type: "command", command: "remove.sh", matcher: "*.ts" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = claudecodeHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks.WorktreeCreate).toBeDefined();
      expect(parsed.hooks.WorktreeCreate[0].matcher).toBeUndefined();
      expect(parsed.hooks.WorktreeRemove).toBeDefined();
      expect(parsed.hooks.WorktreeRemove[0].matcher).toBeUndefined();
    });

    it("should NOT emit matcher for messageDisplay even if defined in config", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          messageDisplay: [{ type: "command", command: "display.sh", matcher: "*.md" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = claudecodeHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks.MessageDisplay).toBeDefined();
      expect(parsed.hooks.MessageDisplay[0].matcher).toBeUndefined();
    });

    it("should drop a matcher on UserPromptSubmit and Stop, which take none", async () => {
      // Both are in the docs' no-matcher table; before, a matcher authored on
      // them was written into settings.json and silently ignored upstream.
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const warnSpy = vi.spyOn(logger, "warn");

      const config = {
        version: 1,
        hooks: {
          beforeSubmitPrompt: [{ command: "prompt.sh", matcher: "*.js" }],
          stop: [{ command: "stop.sh", matcher: "*.ts" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const parsed = JSON.parse(claudecodeHooks.getFileContent());
      expect(parsed.hooks.UserPromptSubmit[0].matcher).toBeUndefined();
      expect(parsed.hooks.Stop[0].matcher).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('matcher "*.js" on "beforeSubmitPrompt" hook will be ignored'),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('matcher "*.ts" on "stop" hook will be ignored'),
      );
    });

    it("should warn when matcher is defined on worktree events", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const warnSpy = vi.spyOn(logger, "warn");

      const config = {
        version: 1,
        hooks: {
          worktreeCreate: [{ type: "command", command: "create.sh", matcher: "*.js" }],
          worktreeRemove: [{ type: "command", command: "remove.sh", matcher: "*.ts" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('matcher "*.js" on "worktreeCreate" hook will be ignored'),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('matcher "*.ts" on "worktreeRemove" hook will be ignored'),
      );
    });

    it("should NOT emit matcher for worktree events in claudecode-specific config", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {},
        claudecode: {
          hooks: {
            worktreeCreate: [
              { type: "command", command: "create-claude.sh", matcher: "should-be-ignored" },
            ],
          },
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = claudecodeHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks.WorktreeCreate).toBeDefined();
      expect(parsed.hooks.WorktreeCreate[0].matcher).toBeUndefined();
    });

    it("should keep matcher for non-worktree events", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "session.sh", matcher: "*.js" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claudecodeHooks = await ClaudecodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = claudecodeHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks.SessionStart).toBeDefined();
      expect(parsed.hooks.SessionStart[0].matcher).toBe("*.js");
    });
  });

  describe("toRulesyncHooks - worktree events", () => {
    it("should import WorktreeCreate and WorktreeRemove back to canonical names", () => {
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            WorktreeCreate: [
              { hooks: [{ type: "command", command: "$CLAUDE_PROJECT_DIR/create.sh" }] },
            ],
            WorktreeRemove: [
              { hooks: [{ type: "command", command: "$CLAUDE_PROJECT_DIR/remove.sh" }] },
            ],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = claudecodeHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks.worktreeCreate).toHaveLength(1);
      expect(json.hooks.worktreeCreate?.[0]?.command).toContain("create.sh");
      expect(json.hooks.worktreeRemove).toHaveLength(1);
      expect(json.hooks.worktreeRemove?.[0]?.command).toContain("remove.sh");
    });
  });

  describe("forDeletion", () => {
    it("should return ClaudecodeHooks instance with empty hooks for deletion path", () => {
      const hooks = ClaudecodeHooks.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
      });
      expect(hooks).toBeInstanceOf(ClaudecodeHooks);
      const parsed = JSON.parse(hooks.getFileContent());
      expect(parsed.hooks).toEqual({});
    });
  });
});
