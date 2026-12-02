import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { CopilotHooks } from "./copilot-hooks.js";
import { HooksProcessor } from "./hooks-processor.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

describe("CopilotHooks", () => {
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

  describe("getSettablePaths", () => {
    it("should return .github/hooks and copilot-hooks.json for project mode", () => {
      const paths = CopilotHooks.getSettablePaths({ global: false });
      expect(paths).toEqual({
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
      });
    });

    it("should return the ~/.copilot/hooks user-scope file for global mode", () => {
      const paths = CopilotHooks.getSettablePaths({ global: true });
      expect(paths).toEqual({
        relativeDirPath: join(".copilot", "hooks"),
        // Distinct from the Copilot CLI's global `copilot-hooks.json` in the
        // same folder, so the two targets never overwrite each other.
        relativeFilePath: "copilot-ide-hooks.json",
      });
    });

    it("writes the generated global file to the user-scope path", async () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { sessionStart: [{ command: "echo hi" }] },
        }),
        validate: false,
      });

      const hooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        global: true,
      });

      expect(hooks.getRelativeDirPath()).toBe(join(".copilot", "hooks"));
      expect(hooks.getRelativeFilePath()).toBe("copilot-ide-hooks.json");
      expect(JSON.parse(hooks.getFileContent()).hooks.sessionStart).toBeDefined();
    });
  });

  describe("fromRulesyncHooks", () => {
    it("should filter shared hooks to Copilot-supported events and convert event names", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
          sessionEnd: [{ command: ".rulesync/hooks/session-end.sh" }],
          beforeSubmitPrompt: [{ command: ".rulesync/hooks/before-prompt.sh" }],
          preToolUse: [{ command: ".rulesync/hooks/pre-tool.sh" }],
          postToolUse: [{ command: ".rulesync/hooks/post-tool.sh" }],
          afterError: [{ command: ".rulesync/hooks/error.sh" }],
          // This event is NOT supported by Copilot
          stop: [{ command: ".rulesync/hooks/stop.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = copilotHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.version).toBe(1);
      expect(parsed.hooks.sessionStart).toBeDefined();
      expect(parsed.hooks.sessionEnd).toBeDefined();
      expect(parsed.hooks.userPromptSubmitted).toBeDefined();
      expect(parsed.hooks.preToolUse).toBeDefined();
      expect(parsed.hooks.postToolUse).toBeDefined();
      expect(parsed.hooks.errorOccurred).toBeDefined();
      // stop is not supported by Copilot
      expect(parsed.hooks.stop).toBeUndefined();
    });

    it("should map canonical stop/subagentStop to agentStop/subagentStop", async () => {
      const config = {
        version: 1,
        hooks: {
          stop: [{ command: ".rulesync/hooks/agent-stop.sh" }],
          subagentStop: [{ command: ".rulesync/hooks/subagent-stop.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(copilotHooks.getFileContent());
      expect(parsed.hooks.agentStop).toBeDefined();
      expect(parsed.hooks.subagentStop).toBeDefined();
      // Canonical names must not leak into the generated Copilot file.
      expect(parsed.hooks.stop).toBeUndefined();
    });

    it("should emit preCompact and subagentStart, which both fire on the cloud agent", async () => {
      const config = {
        version: 1,
        hooks: {
          preCompact: [{ command: ".rulesync/hooks/pre-compact.sh" }],
          subagentStart: [{ command: ".rulesync/hooks/subagent-start.sh" }],
          // Documented as not firing on the cloud agent at all.
          notification: [{ command: ".rulesync/hooks/notify.sh" }],
          permissionRequest: [{ command: ".rulesync/hooks/permission.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(copilotHooks.getFileContent());
      expect(parsed.hooks.preCompact).toEqual([
        { type: "command", command: ".rulesync/hooks/pre-compact.sh" },
      ]);
      expect(parsed.hooks.subagentStart).toEqual([
        { type: "command", command: ".rulesync/hooks/subagent-start.sh" },
      ]);
      expect(parsed.hooks.notification).toBeUndefined();
      expect(parsed.hooks.permissionRequest).toBeUndefined();
    });

    it("should emit postToolUseFailure and userPromptTransformed, which also fire on the cloud agent", async () => {
      const config = {
        version: 1,
        hooks: {
          postToolUseFailure: [{ command: ".rulesync/hooks/tool-failed.sh" }],
          userPromptExpansion: [{ command: ".rulesync/hooks/expand-prompt.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(copilotHooks.getFileContent());
      expect(parsed.hooks.postToolUseFailure).toEqual([
        { type: "command", command: ".rulesync/hooks/tool-failed.sh" },
      ]);
      expect(parsed.hooks.userPromptTransformed).toEqual([
        { type: "command", command: ".rulesync/hooks/expand-prompt.sh" },
      ]);
      // The canonical name must not leak into the generated Copilot file.
      expect(parsed.hooks.userPromptExpansion).toBeUndefined();
    });

    it("should write the portable command field and timeoutSec instead of timeout", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "echo hello", timeout: 30 }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = copilotHooks.getFileContent();
      const parsed = JSON.parse(content);
      const entry = parsed.hooks.sessionStart[0];
      expect(entry.type).toBe("command");
      // No canonical `shell` selector, so the cross-platform field is written
      // rather than a shell-specific one chosen from process.platform.
      expect(entry.command).toBe("echo hello");
      expect(entry.bash).toBeUndefined();
      expect(entry.powershell).toBeUndefined();
      expect(entry.timeoutSec).toBe(30);
      expect(entry.timeout).toBeUndefined();
    });

    it("should key the command field off the canonical shell selector", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "echo hello", shell: "powershell" }],
          preToolUse: [{ type: "command", command: "lint.sh", shell: "bash" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = copilotHooks.getFileContent();
      const parsed = JSON.parse(content);
      const entry = parsed.hooks.sessionStart[0];
      expect(entry.type).toBe("command");
      expect(entry.powershell).toBe("echo hello");
      expect(entry.bash).toBeUndefined();
      expect(entry.command).toBeUndefined();
      expect(parsed.hooks.preToolUse[0].bash).toBe("lint.sh");
      expect(parsed.hooks.preToolUse[0].command).toBeUndefined();
    });

    it("should generate the same file regardless of the platform it runs on", async () => {
      const config = {
        version: 1,
        hooks: { sessionStart: [{ type: "command", command: "echo hello" }] },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      const onWindows = (
        await CopilotHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks,
          validate: false,
        })
      ).getFileContent();

      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      const onLinux = (
        await CopilotHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks,
          validate: false,
        })
      ).getFileContent();

      // A Windows-only `powershell` entry would be ignored outright by the
      // Linux-sandboxed cloud agent, so the output must not vary by the machine
      // that generated it.
      expect(onWindows).toBe(onLinux);
      expect(JSON.parse(onLinux).hooks.sessionStart[0].command).toBe("echo hello");
    });

    it("should emit the canonical env map on a command hook", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [
            {
              type: "command",
              command: "echo hello",
              env: { LOG_LEVEL: "debug" },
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

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      // `env` is a canonical key, so it is filtered out of the unknown-key
      // passthrough; it has to be emitted explicitly or it never lands.
      expect(JSON.parse(copilotHooks.getFileContent()).hooks.sessionStart[0].env).toEqual({
        LOG_LEVEL: "debug",
      });
    });

    it("should not prefix commands with any path variable", async () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = copilotHooks.getFileContent();
      const parsed = JSON.parse(content);
      const entry = parsed.hooks.sessionStart[0];
      expect(entry.command).toBe(".rulesync/hooks/session-start.sh");
      expect(entry.command).not.toContain("$CLAUDE_PROJECT_DIR");
    });

    it("should emit matcher on matcher-aware events and skip matcher hooks elsewhere", async () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            { type: "command", command: "lint.sh", matcher: "Write" },
            { type: "command", command: "all-tools.sh" },
          ],
          postToolUse: [{ type: "command", command: "format.sh", matcher: "Edit|Write" }],
          preCompact: [{ type: "command", command: "compact.sh", matcher: "auto" }],
          subagentStart: [{ type: "command", command: "agent.sh", matcher: "reviewer" }],
          // `sessionStart` does not honor a matcher, so the scoped entry is
          // dropped instead of being emitted unscoped.
          sessionStart: [
            { type: "command", command: "scoped.sh", matcher: "ignored" },
            { type: "command", command: "start.sh" },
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

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(copilotHooks.getFileContent());
      expect(parsed.hooks.preToolUse).toEqual([
        { type: "command", matcher: "Write", command: "lint.sh" },
        { type: "command", command: "all-tools.sh" },
      ]);
      expect(parsed.hooks.postToolUse).toEqual([
        { type: "command", matcher: "Edit|Write", command: "format.sh" },
      ]);
      expect(parsed.hooks.preCompact).toEqual([
        { type: "command", matcher: "auto", command: "compact.sh" },
      ]);
      expect(parsed.hooks.subagentStart).toEqual([
        { type: "command", matcher: "reviewer", command: "agent.sh" },
      ]);
      expect(parsed.hooks.sessionStart).toEqual([{ type: "command", command: "start.sh" }]);
    });

    it("should emit matcher authored in the copilot override block", async () => {
      const config = {
        version: 1,
        hooks: {},
        copilot: {
          hooks: {
            preToolUse: [{ type: "command", command: "guard.sh", matcher: "bash" }],
            sessionStart: [{ type: "command", command: "scoped.sh", matcher: "ignored" }],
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

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(copilotHooks.getFileContent());
      expect(parsed.hooks.preToolUse).toEqual([
        { type: "command", matcher: "bash", command: "guard.sh" },
      ]);
      expect(parsed.hooks.sessionStart).toBeUndefined();
    });

    it("should skip prompt-type hooks", async () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            { type: "prompt", prompt: "Check the code carefully" },
            { type: "command", command: "lint.sh" },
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

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = copilotHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks.preToolUse).toHaveLength(1);
      expect(parsed.hooks.preToolUse[0].type).toBe("command");
      expect(parsed.hooks.preToolUse[0].command).toBe("lint.sh");
    });

    it("should emit http hooks with url, headers, allowedEnvVars and timeoutSec, and warn", async () => {
      const config = {
        version: 1,
        hooks: {
          postToolUse: [
            {
              type: "http",
              url: "https://hooks.example.com/copilot",
              headers: { Authorization: "Bearer $HOOK_TOKEN" },
              allowedEnvVars: ["HOOK_TOKEN"],
              timeout: 10,
            },
          ],
          preToolUse: [{ type: "http", matcher: "bash", url: "https://hooks.example.com/pre" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });
      const logger = createMockLogger();

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const parsed = JSON.parse(copilotHooks.getFileContent());
      expect(parsed.hooks.postToolUse).toEqual([
        {
          type: "http",
          url: "https://hooks.example.com/copilot",
          headers: { Authorization: "Bearer $HOOK_TOKEN" },
          allowedEnvVars: ["HOOK_TOKEN"],
          timeoutSec: 10,
        },
      ]);
      expect(parsed.hooks.preToolUse).toEqual([
        { type: "http", matcher: "bash", url: "https://hooks.example.com/pre" },
      ]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("VS Code runs only command hooks"),
      );
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("postToolUse, preToolUse"));
    });

    it("should not warn about http hooks when none are emitted", async () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { postToolUse: [{ type: "command", command: "lint.sh" }] },
        }),
        validate: false,
      });
      const logger = createMockLogger();

      await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should merge config.copilot.hooks on top of shared hooks", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "shared.sh" }],
        },
        copilot: {
          hooks: {
            sessionStart: [{ type: "command", command: "copilot-override.sh" }],
            afterError: [{ type: "command", command: "error-handler.sh" }],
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

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = copilotHooks.getFileContent();
      const parsed = JSON.parse(content);
      // copilot override replaces shared sessionStart
      expect(parsed.hooks.sessionStart[0].command).toBe("copilot-override.sh");
      // copilot-specific afterError is present
      expect(parsed.hooks.errorOccurred).toBeDefined();
      expect(parsed.hooks.errorOccurred[0].command).toBe("error-handler.sh");
    });

    it("should write an override event named toString as a plain string key (#2757)", async () => {
      // The override block is only loosely validated, so an event named after an
      // Object.prototype member reaches the generate-side reverse lookup
      // exactly as it reaches the import side.
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "shared.sh" }],
        },
        copilot: {
          hooks: {
            toString: [{ type: "command", command: "crafted.sh" }],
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

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(copilotHooks.getFileContent());
      expect(Object.keys(parsed.hooks).toSorted()).toEqual(["sessionStart", "toString"]);
      expect(parsed.hooks["toString"][0].command).toBe("crafted.sh");
    });

    it("should produce standalone file without merging existing content", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ command: "echo start" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = copilotHooks.getFileContent();
      const parsed = JSON.parse(content);
      // Should have exactly version and hooks at top level
      expect(Object.keys(parsed)).toEqual(["version", "hooks"]);
      expect(parsed.version).toBe(1);
    });

    it("should omit events with no valid hooks after filtering", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [
            // All hooks have a matcher on a non-matcher event or are prompt type — all skipped
            { type: "prompt", prompt: "Check carefully" },
            { type: "command", command: "lint.sh", matcher: "Write" },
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

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = copilotHooks.getFileContent();
      const parsed = JSON.parse(content);
      // sessionStart should be absent since all hooks were filtered out
      expect(parsed.hooks.sessionStart).toBeUndefined();
    });

    it("should pass through unknown keys and keep bash/powershell overrides", async () => {
      const config = {
        version: 1,
        hooks: {},
        copilot: {
          hooks: {
            sessionStart: [
              {
                type: "command",
                bash: "run.sh",
                powershell: "run.ps1",
                customKey: 123,
              },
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

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = copilotHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks.sessionStart[0].bash).toBe("run.sh");
      expect(parsed.hooks.sessionStart[0].powershell).toBe("run.ps1");
      expect(parsed.hooks.sessionStart[0].customKey).toBe(123);
    });

    it("should filter out canonical fields including loop_limit", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [
            {
              type: "command",
              command: "run.sh",
              loop_limit: 5,
              timeout: 10,
              unknownKey: "keep",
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

      const copilotHooks = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = copilotHooks.getFileContent();
      const parsed = JSON.parse(content);

      const entry = parsed.hooks.sessionStart[0];
      expect(entry.type).toBe("command");
      expect(entry.command).toBe("run.sh");
      expect(entry.timeoutSec).toBe(10);
      expect(entry.unknownKey).toBe("keep");

      expect(entry.timeout).toBeUndefined();
      expect(entry.prompt).toBeUndefined();
      expect(entry.matcher).toBeUndefined();
      expect(entry.loop_limit).toBeUndefined();
    });
  });

  describe("toRulesyncHooks", () => {
    it("should throw error with descriptive message when content contains invalid JSON", () => {
      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: "invalid json {",
        validate: false,
      });

      expect(() => copilotHooks.toRulesyncHooks()).toThrow(/Failed to parse Copilot hooks content/);
    });

    it("should convert Copilot hooks with bash-only to canonical format", () => {
      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            sessionStart: [{ type: "command", bash: "echo start", timeoutSec: 30 }],
            userPromptSubmitted: [{ type: "command", bash: "log-prompt.sh" }],
            errorOccurred: [{ type: "command", bash: "handle-error.sh" }],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = copilotHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks.sessionStart).toHaveLength(1);
      expect(json.hooks.sessionStart?.[0]?.command).toBe("echo start");
      expect(json.hooks.sessionStart?.[0]?.timeout).toBe(30);
      expect(json.hooks.beforeSubmitPrompt).toHaveLength(1);
      expect(json.hooks.beforeSubmitPrompt?.[0]?.command).toBe("log-prompt.sh");
      expect(json.hooks.afterError).toHaveLength(1);
      expect(json.hooks.afterError?.[0]?.command).toBe("handle-error.sh");
    });

    it("should preserve matcher on import so it round-trips", () => {
      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [{ type: "command", matcher: "bash", bash: "guard.sh" }],
            postToolUse: [{ type: "command", matcher: "", bash: "log.sh" }],
          },
        }),
        validate: false,
      });

      const json = copilotHooks.toRulesyncHooks().getJson();
      expect(json.hooks.preToolUse?.[0]?.matcher).toBe("bash");
      expect(json.hooks.preToolUse?.[0]?.command).toBe("guard.sh");
      expect(json.hooks.postToolUse?.[0]?.matcher).toBeUndefined();
    });

    it("should skip an imported matcher hook on a non-matcher event on regenerate, with a warning", async () => {
      const imported = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            sessionStart: [
              { type: "command", matcher: "startup", bash: "scoped.sh" },
              { type: "command", bash: "start.sh" },
            ],
          },
        }),
        validate: false,
      });
      const rulesyncHooks = imported.toRulesyncHooks();
      expect(rulesyncHooks.getJson().hooks.sessionStart?.[0]?.matcher).toBe("startup");

      const logger = createMockLogger();
      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "copilot",
      });
      const [generated] = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(logger.warn).toHaveBeenCalledWith(
        "Skipped matcher hook(s) for copilot (not supported): sessionStart",
      );
      const parsed = JSON.parse(generated!.getFileContent());
      expect(parsed.hooks.sessionStart).toEqual([{ type: "command", bash: "start.sh" }]);
    });

    it("should map agentStop/subagentStop back to canonical stop/subagentStop", () => {
      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            agentStop: [{ type: "command", bash: "agent-stop.sh" }],
            subagentStop: [{ type: "command", bash: "subagent-stop.sh" }],
          },
        }),
        validate: false,
      });

      const json = copilotHooks.toRulesyncHooks().getJson();
      expect(json.hooks.stop).toHaveLength(1);
      expect(json.hooks.stop?.[0]?.command).toBe("agent-stop.sh");
      expect(json.hooks.subagentStop).toHaveLength(1);
      expect(json.hooks.subagentStop?.[0]?.command).toBe("subagent-stop.sh");
    });

    it("should map userPromptTransformed back to canonical userPromptExpansion", () => {
      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            postToolUseFailure: [{ type: "command", bash: "tool-failed.sh" }],
            userPromptTransformed: [{ type: "command", bash: "expand-prompt.sh" }],
          },
        }),
        validate: false,
      });

      const json = copilotHooks.toRulesyncHooks().getJson();
      expect(json.hooks.postToolUseFailure).toHaveLength(1);
      expect(json.hooks.postToolUseFailure?.[0]?.command).toBe("tool-failed.sh");
      expect(json.hooks.userPromptExpansion).toHaveLength(1);
      expect(json.hooks.userPromptExpansion?.[0]?.command).toBe("expand-prompt.sh");
    });

    it("should convert Copilot hooks with powershell-only to canonical format", () => {
      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            sessionStart: [
              {
                type: "command",
                powershell: "Write-Output start",
                timeoutSec: 15,
              },
            ],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = copilotHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks.sessionStart).toHaveLength(1);
      expect(json.hooks.sessionStart?.[0]?.command).toBe("Write-Output start");
      expect(json.hooks.sessionStart?.[0]?.timeout).toBe(15);
    });

    it("should always take bash when both bash and powershell are present", () => {
      const logger = createMockLogger();

      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            sessionStart: [
              {
                type: "command",
                bash: "echo start",
                powershell: "Write-Output start",
              },
            ],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = copilotHooks.toRulesyncHooks({ logger });
      const json = rulesyncHooks.getJson();
      expect(json.hooks.sessionStart?.[0]?.command).toBe("echo start");
      expect(json.hooks.sessionStart?.[0]?.shell).toBe("bash");
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        "Copilot hook has both bash and powershell commands; using bash and ignoring powershell, which the Linux-sandboxed cloud agent does not run.",
      );
    });

    it("should pick bash on Windows too, so import does not depend on the platform", () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      const logger = createMockLogger();

      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            sessionStart: [
              {
                type: "command",
                bash: "echo start",
                powershell: "Write-Output start",
              },
            ],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = copilotHooks.toRulesyncHooks({ logger });
      const json = rulesyncHooks.getJson();
      // The same file must import to the same canonical config everywhere, and
      // the cloud agent ignores `powershell` outright.
      expect(json.hooks.sessionStart?.[0]?.command).toBe("echo start");
      expect(json.hooks.sessionStart?.[0]?.shell).toBe("bash");
    });

    it("should round-trip the shell selector and env through import and re-export", async () => {
      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            sessionStart: [
              {
                type: "command",
                powershell: "Write-Output hi",
                env: { LOG_LEVEL: "debug" },
              },
            ],
            preToolUse: [{ type: "command", command: "portable.sh" }],
          },
        }),
        validate: false,
      });

      const imported = copilotHooks.toRulesyncHooks().getJson();
      expect(imported.hooks.sessionStart?.[0]?.shell).toBe("powershell");
      expect(imported.hooks.sessionStart?.[0]?.env).toEqual({
        LOG_LEVEL: "debug",
      });
      // A portable entry leaves `shell` unset, so re-export writes it back
      // portable rather than promoting it to a shell-specific field.
      expect(imported.hooks.preToolUse?.[0]?.shell).toBeUndefined();

      const reExported = JSON.parse(
        (
          await CopilotHooks.fromRulesyncHooks({
            outputRoot: testDir,
            rulesyncHooks: copilotHooks.toRulesyncHooks(),
            validate: false,
          })
        ).getFileContent(),
      );
      expect(reExported.hooks.sessionStart[0].powershell).toBe("Write-Output hi");
      expect(reExported.hooks.sessionStart[0].env).toEqual({
        LOG_LEVEL: "debug",
      });
      expect(reExported.hooks.preToolUse[0].command).toBe("portable.sh");
    });

    it("should round-trip http hooks through import and re-export twice without change", async () => {
      const original = {
        version: 1,
        hooks: {
          postToolUse: [
            {
              type: "http",
              url: "https://hooks.example.com/copilot",
              headers: { Authorization: "Bearer $HOOK_TOKEN" },
              allowedEnvVars: ["HOOK_TOKEN"],
              timeoutSec: 10,
            },
            { type: "command", bash: "lint.sh" },
          ],
          preToolUse: [{ type: "http", matcher: "bash", url: "https://hooks.example.com/pre" }],
        },
      };
      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify(original),
        validate: false,
      });

      const imported = copilotHooks.toRulesyncHooks().getJson();
      expect(imported.hooks.postToolUse?.[0]).toEqual({
        type: "http",
        url: "https://hooks.example.com/copilot",
        headers: { Authorization: "Bearer $HOOK_TOKEN" },
        allowedEnvVars: ["HOOK_TOKEN"],
        timeout: 10,
      });

      const first = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: copilotHooks.toRulesyncHooks(),
        validate: false,
      });
      expect(JSON.parse(first.getFileContent())).toEqual(original);

      const second = await CopilotHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: first.toRulesyncHooks(),
        validate: false,
      });
      expect(second.getFileContent()).toBe(first.getFileContent());
    });

    it("should round-trip cwd through import and re-export", async () => {
      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            sessionStart: [
              {
                type: "command",
                bash: "echo hi",
                cwd: "packages/api",
                timeoutSec: 30,
              },
            ],
          },
        }),
        validate: false,
      });

      const imported = copilotHooks.toRulesyncHooks().getJson();
      expect(imported.hooks.sessionStart?.[0]?.cwd).toBe("packages/api");
      expect(imported.hooks.sessionStart?.[0]?.timeout).toBe(30);

      // Generate re-emits non-canonical keys through `rest`, so `cwd` only
      // survives a round trip if import preserved it.
      const reExported = JSON.parse(
        (
          await CopilotHooks.fromRulesyncHooks({
            outputRoot: testDir,
            rulesyncHooks: copilotHooks.toRulesyncHooks(),
            validate: false,
          })
        ).getFileContent(),
      );
      expect(reExported.hooks.sessionStart[0].cwd).toBe("packages/api");
      expect(reExported.hooks.sessionStart[0].timeoutSec).toBe(30);
    });

    it("should round-trip the VS Code per-OS command overrides through import and re-export", async () => {
      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [
              {
                type: "command",
                command: "./scripts/format.sh",
                windows: "powershell -File scripts\\format.ps1",
                linux: "./scripts/format-linux.sh",
                osx: "./scripts/format-mac.sh",
              },
            ],
            // Authored with per-OS overrides only, which VS Code accepts ("at
            // least one command property"); before, this imported as a hook
            // with no command and was regenerated empty.
            sessionStart: [{ type: "command", windows: "echo win", osx: "echo mac" }],
            // A shell field plus an override: the shell selector is recorded
            // and the override rides along.
            agentStop: [
              {
                type: "command",
                bash: "echo bye",
                windows: "Write-Output bye",
              },
            ],
          },
        }),
        validate: false,
      });

      const logger = createMockLogger();
      const imported = copilotHooks.toRulesyncHooks({ logger }).getJson();
      expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.stringContaining("only VS Code per-OS overrides"),
      );
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.stringContaining("'sessionStart'"),
      );
      expect(imported.hooks.preToolUse?.[0]).toMatchObject({
        command: "./scripts/format.sh",
        windows: "powershell -File scripts\\format.ps1",
        linux: "./scripts/format-linux.sh",
        osx: "./scripts/format-mac.sh",
      });
      expect(imported.hooks.preToolUse?.[0]?.shell).toBeUndefined();
      expect(imported.hooks.sessionStart?.[0]).toEqual({
        type: "command",
        windows: "echo win",
        osx: "echo mac",
      });
      expect(imported.hooks.stop?.[0]).toEqual({
        type: "command",
        command: "echo bye",
        shell: "bash",
        windows: "Write-Output bye",
      });

      const reExported = JSON.parse(
        (
          await CopilotHooks.fromRulesyncHooks({
            outputRoot: testDir,
            rulesyncHooks: copilotHooks.toRulesyncHooks(),
            validate: false,
          })
        ).getFileContent(),
      );
      expect(reExported.hooks.preToolUse[0]).toEqual({
        type: "command",
        command: "./scripts/format.sh",
        windows: "powershell -File scripts\\format.ps1",
        linux: "./scripts/format-linux.sh",
        osx: "./scripts/format-mac.sh",
      });
      expect(reExported.hooks.sessionStart[0]).toEqual({
        type: "command",
        windows: "echo win",
        osx: "echo mac",
      });
      expect(reExported.hooks.agentStop[0]).toEqual({
        type: "command",
        bash: "echo bye",
        windows: "Write-Output bye",
      });
    });

    it("should pass canonical per-OS overrides through on generate", async () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [
              {
                type: "command",
                command: "./fmt.sh",
                linux: "./fmt-linux.sh",
                osx: "./fmt-mac.sh",
              },
            ],
          },
        }),
        validate: false,
      });

      const generated = JSON.parse(
        (
          await CopilotHooks.fromRulesyncHooks({
            outputRoot: testDir,
            rulesyncHooks,
          })
        ).getFileContent(),
      );
      expect(generated.hooks.preToolUse[0]).toEqual({
        type: "command",
        command: "./fmt.sh",
        linux: "./fmt-linux.sh",
        osx: "./fmt-mac.sh",
      });
    });

    it("should read the timeout alias when timeoutSec is absent", () => {
      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            sessionStart: [{ type: "command", bash: "echo hi", timeout: 45 }],
            sessionEnd: [
              {
                type: "command",
                bash: "echo bye",
                timeout: 45,
                timeoutSec: 10,
              },
            ],
          },
        }),
        validate: false,
      });

      const json = copilotHooks.toRulesyncHooks().getJson();
      expect(json.hooks.sessionStart?.[0]?.timeout).toBe(45);
      // `timeoutSec` is the documented spelling, so it wins over the alias.
      expect(json.hooks.sessionEnd?.[0]?.timeout).toBe(10);
    });

    it("should handle empty hooks", () => {
      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify({ version: 1, hooks: {} }),
        validate: false,
      });

      const rulesyncHooks = copilotHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks).toEqual({});
    });

    it("should skip invalid hook entries", () => {
      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            sessionStart: [
              { type: "command", bash: "valid.sh" },
              "not-an-object",
              { noTypeField: true },
              { type: 123 },
              { type: "command", powershell: 456 },
            ],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = copilotHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks.sessionStart).toHaveLength(1);
      expect(json.hooks.sessionStart?.[0]?.command).toBe("valid.sh");
    });

    it("should not import unknown keys when converting to canonical hooks", () => {
      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            sessionStart: [
              {
                type: "command",
                bash: "run.sh",
                powershell: "run.ps1",
                customKey: 123,
              },
            ],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = copilotHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      const entry = json.hooks.sessionStart?.[0] as Record<string, unknown>;
      expect(entry.command).toBe("run.sh");
      expect(entry.customKey).toBeUndefined();
    });

    it("should carry an event named toString through as a plain string key (#2757)", () => {
      const copilotHooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        // JSON.parse yields an own enumerable `toString` key, unlike an object
        // literal whose `toString` the lookup map would inherit from
        // Object.prototype.
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            sessionStart: [{ type: "command", bash: "echo start" }],
            toString: [{ type: "command", bash: "echo crafted" }],
          },
        }),
        validate: false,
      });

      const json = copilotHooks.toRulesyncHooks().getJson();
      expect(json.hooks.sessionStart?.[0]?.command).toBe("echo start");
      expect(Object.keys(json.hooks)).toEqual(["sessionStart"]);
      // The unmapped name must fall through verbatim rather than resolving to
      // Object.prototype.toString and landing under its stringified source.
      const overrideHooks = (json as { copilot?: { hooks?: Record<string, unknown[]> } }).copilot
        ?.hooks;
      expect(Object.keys(overrideHooks ?? {})).toEqual(["toString"]);
      expect(overrideHooks?.["toString"]?.[0]).toMatchObject({
        command: "echo crafted",
      });
    });
  });

  describe("fromFile", () => {
    it("should load from .github/hooks/copilot-hooks.json when it exists", async () => {
      await ensureDir(join(testDir, ".github", "hooks"));
      await writeFileContent(
        join(testDir, ".github", "hooks", "copilot-hooks.json"),
        JSON.stringify({
          version: 1,
          hooks: { sessionStart: [{ type: "command", bash: "echo start" }] },
        }),
      );

      const copilotHooks = await CopilotHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(copilotHooks).toBeInstanceOf(CopilotHooks);
      const content = copilotHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks.sessionStart).toHaveLength(1);
    });

    it("should initialize empty hooks when copilot-hooks.json does not exist", async () => {
      const copilotHooks = await CopilotHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(copilotHooks).toBeInstanceOf(CopilotHooks);
      const content = copilotHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks).toEqual({});
    });
  });

  describe("isDeletable", () => {
    it("should return true (default from ToolFile)", () => {
      const hooks = new CopilotHooks({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
        fileContent: '{"version":1,"hooks":{}}',
        validate: false,
      });
      // CopilotHooks does NOT override isDeletable, so it uses the default (true)
      expect(hooks.isDeletable()).toBe(true);
    });
  });

  describe("forDeletion", () => {
    it("should return CopilotHooks instance with empty hooks for deletion path", () => {
      const hooks = CopilotHooks.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".github", "hooks"),
        relativeFilePath: "copilot-hooks.json",
      });
      expect(hooks).toBeInstanceOf(CopilotHooks);
      const parsed = JSON.parse(hooks.getFileContent());
      expect(parsed.hooks).toEqual({});
    });
  });
});
