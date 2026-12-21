import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { JunieHooks } from "./junie-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

describe("JunieHooks", () => {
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
    it("should return .junie and config.json for project mode", () => {
      const paths = JunieHooks.getSettablePaths({ global: false });
      expect(paths).toEqual({ relativeDirPath: ".junie", relativeFilePath: "config.json" });
    });

    it("should return .junie and config.json for global mode", () => {
      const paths = JunieHooks.getSettablePaths({ global: true });
      expect(paths).toEqual({ relativeDirPath: ".junie", relativeFilePath: "config.json" });
    });
  });

  describe("fromRulesyncHooks", () => {
    it("should emit all supported Junie events from canonical inputs and drop unsupported events", async () => {
      await ensureDir(join(testDir, ".junie"));
      await writeFileContent(join(testDir, ".junie", "config.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
          beforeSubmitPrompt: [{ type: "command", command: ".rulesync/hooks/prompt.sh" }],
          preToolUse: [{ type: "command", command: ".rulesync/hooks/pre-tool.sh" }],
          stop: [{ type: "command", command: ".rulesync/hooks/audit.sh" }],
          stopFailure: [{ type: "command", command: ".rulesync/hooks/stop-failure.sh" }],
          permissionRequest: [{ type: "command", command: ".rulesync/hooks/permission.sh" }],
          sessionEnd: [{ type: "command", command: ".rulesync/hooks/session-end.sh" }],
          postToolUse: [{ type: "command", command: ".rulesync/hooks/post-tool.sh" }],
          // postToolUseFailure is not a Junie-supported event and must be dropped.
          postToolUseFailure: [{ type: "command", command: ".rulesync/hooks/post-failure.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const junieHooks = await JunieHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(junieHooks.getFileContent());
      expect(parsed.hooks.SessionStart).toBeDefined();
      expect(JSON.stringify(parsed.hooks.SessionStart)).toContain(
        ".rulesync/hooks/session-start.sh",
      );
      // UserPromptSubmit, PreToolUse, PostToolUse, Stop, StopFailure,
      // PermissionRequest, and SessionEnd are all supported.
      expect(parsed.hooks.UserPromptSubmit).toBeDefined();
      expect(JSON.stringify(parsed.hooks.UserPromptSubmit)).toContain(".rulesync/hooks/prompt.sh");
      expect(parsed.hooks.PreToolUse).toBeDefined();
      expect(JSON.stringify(parsed.hooks.PreToolUse)).toContain(".rulesync/hooks/pre-tool.sh");
      expect(parsed.hooks.PostToolUse).toBeDefined();
      expect(JSON.stringify(parsed.hooks.PostToolUse)).toContain(".rulesync/hooks/post-tool.sh");
      expect(parsed.hooks.Stop).toBeDefined();
      expect(JSON.stringify(parsed.hooks.Stop)).toContain(".rulesync/hooks/audit.sh");
      expect(parsed.hooks.StopFailure).toBeDefined();
      expect(JSON.stringify(parsed.hooks.StopFailure)).toContain(".rulesync/hooks/stop-failure.sh");
      expect(parsed.hooks.PermissionRequest).toBeDefined();
      expect(JSON.stringify(parsed.hooks.PermissionRequest)).toContain(
        ".rulesync/hooks/permission.sh",
      );
      expect(parsed.hooks.SessionEnd).toBeDefined();
      expect(JSON.stringify(parsed.hooks.SessionEnd)).toContain(".rulesync/hooks/session-end.sh");
      // postToolUseFailure is not supported by Junie, so it is dropped.
      expect(parsed.hooks.PostToolUseFailure).toBeUndefined();
    });

    it("should drop matchers on matcher-less events (UserPromptSubmit, Stop) but keep them on SessionStart and PostToolUse", async () => {
      await ensureDir(join(testDir, ".junie"));
      await writeFileContent(join(testDir, ".junie", "config.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [
            { type: "command", command: ".rulesync/hooks/session-start.sh", matcher: "startup" },
          ],
          beforeSubmitPrompt: [
            { type: "command", command: ".rulesync/hooks/prompt.sh", matcher: "ignored" },
          ],
          stop: [{ type: "command", command: ".rulesync/hooks/audit.sh", matcher: "ignored" }],
          postToolUse: [
            { type: "command", command: ".rulesync/hooks/format.sh", matcher: "Edit|Write" },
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

      const junieHooks = await JunieHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(junieHooks.getFileContent());
      // SessionStart supports matchers, so it is preserved.
      expect(parsed.hooks.SessionStart[0].matcher).toBe("startup");
      // PostToolUse matches on the tool name, so its matcher is preserved too.
      expect(parsed.hooks.PostToolUse[0].matcher).toBe("Edit|Write");
      // UserPromptSubmit and Stop are matcher-less; the matcher key is stripped.
      expect(parsed.hooks.UserPromptSubmit[0].matcher).toBeUndefined();
      expect(parsed.hooks.UserPromptSubmit[0].hooks).toBeDefined();
      expect(parsed.hooks.Stop[0].matcher).toBeUndefined();
      expect(parsed.hooks.Stop[0].hooks).toBeDefined();
    });

    it("should preserve a pre-existing unrelated key in config.json", async () => {
      await ensureDir(join(testDir, ".junie"));
      await writeFileContent(
        join(testDir, ".junie", "config.json"),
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

      const junieHooks = await JunieHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(junieHooks.getFileContent());
      expect(parsed.otherKey).toBe("preserved");
      expect(parsed.hooks.SessionStart).toBeDefined();
    });

    it("should emit blockOnError/async from canonical failClosed/async", async () => {
      await ensureDir(join(testDir, ".junie"));
      await writeFileContent(join(testDir, ".junie", "config.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [
            {
              type: "command",
              command: ".rulesync/hooks/session-start.sh",
              failClosed: true,
              async: false,
              strictJsonOutput: true,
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

      const junieHooks = await JunieHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(junieHooks.getFileContent());
      const hook = parsed.hooks.SessionStart[0].hooks[0];
      // Canonical failClosed → Junie blockOnError; async stays async.
      expect(hook.blockOnError).toBe(true);
      expect(hook.async).toBe(false);
      expect(hook.strictJsonOutput).toBe(true);
      // The canonical field name must not leak into the Junie output.
      expect(hook.failClosed).toBeUndefined();
    });

    it("should throw error with descriptive message when existing config.json contains invalid JSON", async () => {
      await ensureDir(join(testDir, ".junie"));
      await writeFileContent(join(testDir, ".junie", "config.json"), "invalid json {");

      const config = { version: 1, hooks: {} };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      await expect(
        JunieHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks,
          validate: false,
        }),
      ).rejects.toThrow(/Failed to parse existing Junie config/);
    });
  });

  describe("fromFile", () => {
    it("should load from .junie/config.json when it exists", async () => {
      await ensureDir(join(testDir, ".junie"));
      await writeFileContent(
        join(testDir, ".junie", "config.json"),
        JSON.stringify({ hooks: { SessionStart: [] } }),
      );

      const junieHooks = await JunieHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(junieHooks).toBeInstanceOf(JunieHooks);
      const parsed = JSON.parse(junieHooks.getFileContent());
      expect(parsed.hooks.SessionStart).toEqual([]);
    });

    it("should initialize empty hooks when .junie/config.json does not exist", async () => {
      const junieHooks = await JunieHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(junieHooks).toBeInstanceOf(JunieHooks);
      const parsed = JSON.parse(junieHooks.getFileContent());
      expect(parsed.hooks).toEqual({});
    });
  });

  describe("toRulesyncHooks", () => {
    it("should convert Junie PascalCase hooks to canonical camelCase (round-trip)", () => {
      const junieHooks = new JunieHooks({
        outputRoot: testDir,
        relativeDirPath: ".junie",
        relativeFilePath: "config.json",
        fileContent: JSON.stringify({
          hooks: {
            SessionStart: [{ hooks: [{ type: "command", command: "session-start.sh" }] }],
            PostToolUse: [
              { matcher: "Edit|Write", hooks: [{ type: "command", command: "format.sh" }] },
            ],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = junieHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks.sessionStart).toHaveLength(1);
      expect(json.hooks.sessionStart?.[0]?.command).toContain("session-start.sh");
      expect(json.hooks.postToolUse).toHaveLength(1);
      expect(json.hooks.postToolUse?.[0]?.command).toBe("format.sh");
      expect(json.hooks.postToolUse?.[0]?.matcher).toBe("Edit|Write");
    });

    it("should import blockOnError/async back into canonical failClosed/async", () => {
      const junieHooks = new JunieHooks({
        outputRoot: testDir,
        relativeDirPath: ".junie",
        relativeFilePath: "config.json",
        fileContent: JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: "command",
                    command: "session-start.sh",
                    blockOnError: true,
                    async: false,
                    strictJsonOutput: true,
                  },
                ],
              },
            ],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = junieHooks.toRulesyncHooks();
      const def = rulesyncHooks.getJson().hooks.sessionStart?.[0];
      // Junie blockOnError → canonical failClosed; async stays async.
      expect(def?.failClosed).toBe(true);
      expect(def?.async).toBe(false);
      expect(def?.strictJsonOutput).toBe(true);
      // The Junie field name must not survive into the canonical model.
      expect((def as Record<string, unknown>).blockOnError).toBeUndefined();
    });

    it("should keep a non-boolean blockOnError as failClosed, for the schema to reject", () => {
      const junieHooks = new JunieHooks({
        outputRoot: testDir,
        relativeDirPath: ".junie",
        relativeFilePath: "config.json",
        fileContent: JSON.stringify({
          hooks: {
            PreToolUse: [
              { hooks: [{ type: "command", command: "guard.sh", blockOnError: "true" }] },
            ],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = junieHooks.toRulesyncHooks();

      expect(rulesyncHooks.getJson().hooks.preToolUse?.[0]?.failClosed).toBe("true");
      expect(rulesyncHooks.validate().success).toBe(false);
    });

    it("should throw error with descriptive message when content contains invalid JSON", () => {
      const junieHooks = new JunieHooks({
        outputRoot: testDir,
        relativeDirPath: ".junie",
        relativeFilePath: "config.json",
        fileContent: "invalid json {",
        validate: false,
      });

      expect(() => junieHooks.toRulesyncHooks()).toThrow(/Failed to parse Junie hooks content/);
    });
  });

  describe("ModelResolve, model hooks and matcher-entry fields", () => {
    const createLogger = () => ({ warn: vi.fn() });

    const generate = async (config: Record<string, unknown>, logger = createLogger()) => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
      });
      const junieHooks = await JunieHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        logger: logger as never,
      });
      return junieHooks.getFileContent();
    };

    const importContent = (fileContent: string, logger = createLogger()) =>
      new JunieHooks({
        outputRoot: testDir,
        relativeDirPath: ".junie",
        relativeFilePath: "config.json",
        fileContent,
        validate: false,
      })
        .toRulesyncHooks({ logger: logger as never })
        .getJson();

    it("should emit modelResolve as ModelResolve with model hooks, keeping the phase matcher", async () => {
      const content = await generate({
        version: 1,
        hooks: {
          modelResolve: [
            {
              id: "my-plan-model",
              matcher: "plan",
              when: { provider: "jetbrains-ai", hasPlan: false },
              type: "model",
              model: "claude-opus-4-6",
              effort: "high",
            },
            { matcher: "review", type: "command", command: "./pick-model.sh" },
          ],
        },
      });

      expect(JSON.parse(content).hooks).toEqual({
        ModelResolve: [
          {
            id: "my-plan-model",
            when: { provider: "jetbrains-ai", hasPlan: false },
            matcher: "plan",
            hooks: [{ type: "model", model: "claude-opus-4-6", effort: "high" }],
          },
          { matcher: "review", hooks: [{ type: "command", command: "./pick-model.sh" }] },
        ],
      });
    });

    it("should accept a model hook in the junie.hooks override block", async () => {
      const content = await generate({
        version: 1,
        hooks: {},
        junie: {
          hooks: {
            ModelResolve: [{ matcher: "chat", type: "model", model: "gpt-5", effort: "low" }],
          },
        },
      });

      expect(JSON.parse(content).hooks.ModelResolve).toEqual([
        { matcher: "chat", hooks: [{ type: "model", model: "gpt-5", effort: "low" }] },
      ]);
    });

    it("should skip a model hook on an event other than modelResolve with a warning", async () => {
      const logger = createLogger();
      const content = await generate(
        {
          version: 1,
          hooks: {
            preToolUse: [
              { matcher: "Bash", type: "model", model: "gpt-5" },
              { matcher: "Bash", type: "command", command: "./guard.sh" },
            ],
          },
        },
        logger,
      );

      expect(JSON.parse(content).hooks.PreToolUse).toEqual([
        { matcher: "Bash", hooks: [{ type: "command", command: "./guard.sh" }] },
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("this tool does not run model hooks on this event"),
      );
    });

    it("should put hooks with different when conditions or ids into separate entries", async () => {
      const content = await generate({
        version: 1,
        hooks: {
          preToolUse: [
            { matcher: "Bash", when: { interactive: false }, command: "./batch-guard.sh" },
            { matcher: "Bash", command: "./guard.sh" },
            { matcher: "Bash", id: "audit", command: "./audit.sh" },
          ],
        },
      });

      expect(JSON.parse(content).hooks.PreToolUse).toEqual([
        {
          when: { interactive: false },
          matcher: "Bash",
          hooks: [{ type: "command", command: "./batch-guard.sh" }],
        },
        { matcher: "Bash", hooks: [{ type: "command", command: "./guard.sh" }] },
        { id: "audit", matcher: "Bash", hooks: [{ type: "command", command: "./audit.sh" }] },
      ]);
    });

    it("should import ModelResolve model hooks and matcher-entry id/when without loss", () => {
      const json = importContent(
        JSON.stringify({
          hooks: {
            ModelResolve: [
              {
                id: "my-plan-model",
                matcher: "plan",
                when: { provider: "jetbrains-ai" },
                hooks: [{ type: "model", model: "claude-opus-4-6", effort: "high" }],
              },
            ],
            PreToolUse: [
              {
                id: "guard",
                matcher: "Bash",
                when: { interactive: false },
                hooks: [{ type: "command", command: "guard.sh" }],
              },
            ],
          },
        }),
      );

      expect(json.hooks.modelResolve).toEqual([
        {
          type: "model",
          model: "claude-opus-4-6",
          effort: "high",
          id: "my-plan-model",
          when: { provider: "jetbrains-ai" },
          matcher: "plan",
        },
      ]);
      expect(json.hooks.preToolUse).toEqual([
        {
          type: "command",
          command: "guard.sh",
          id: "guard",
          when: { interactive: false },
          matcher: "Bash",
        },
      ]);
    });

    it("should skip an entry whose when is unusable on import instead of widening it", () => {
      const logger = createLogger();
      const json = importContent(
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                when: "interactive",
                hooks: [{ type: "command", command: "guard.sh" }],
              },
            ],
          },
        }),
        logger,
      );

      expect(json.hooks.preToolUse).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('its "when"'));
    });

    it("should drop a non-string id with a warning while still importing the hook", () => {
      const logger = createLogger();
      const json = importContent(
        JSON.stringify({
          hooks: {
            PreToolUse: [
              { id: 42, matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] },
            ],
          },
        }),
        logger,
      );

      expect(json.hooks.preToolUse).toEqual([
        { type: "command", command: "guard.sh", matcher: "Bash" },
      ]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unusable "id"'));
    });

    it("should keep the output stable across repeated generate and import runs", async () => {
      const config = {
        version: 1,
        hooks: {
          modelResolve: [
            {
              id: "plan-model",
              matcher: "plan",
              when: { provider: "jetbrains-ai" },
              type: "model",
              model: "claude-opus-4-6",
              effort: "high",
            },
          ],
          preToolUse: [
            { matcher: "Bash", when: { interactive: false }, command: "./guard.sh" },
            { matcher: "Bash", command: "./audit.sh" },
          ],
        },
      };

      const first = await generate(config);
      await ensureDir(join(testDir, ".junie"));
      await writeFileContent(join(testDir, ".junie", "config.json"), first);
      const reimported = importContent(first);
      const second = await generate(reimported);
      await writeFileContent(join(testDir, ".junie", "config.json"), second);
      const third = await generate(importContent(second));

      expect(second).toBe(first);
      expect(third).toBe(first);
    });
  });

  describe("isDeletable", () => {
    it("should return false", () => {
      const hooks = new JunieHooks({
        outputRoot: testDir,
        relativeDirPath: ".junie",
        relativeFilePath: "config.json",
        fileContent: "{}",
        validate: false,
      });
      expect(hooks.isDeletable()).toBe(false);
    });
  });

  describe("forDeletion", () => {
    it("should return JunieHooks instance with empty hooks for deletion path", () => {
      const hooks = JunieHooks.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".junie",
        relativeFilePath: "config.json",
      });
      expect(hooks).toBeInstanceOf(JunieHooks);
      const parsed = JSON.parse(hooks.getFileContent());
      expect(parsed.hooks).toEqual({});
    });
  });
});
