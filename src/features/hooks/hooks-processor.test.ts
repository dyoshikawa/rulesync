import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_HOOKS_RELATIVE_FILE_PATH } from "../../constants/rulesync-paths.js";
import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import {
  AMP_HOOK_EVENTS,
  AMP_OVERRIDE_ONLY_HOOK_EVENTS,
  ANTIGRAVITY_HOOK_EVENTS,
  AUGMENTCODE_HOOK_EVENTS,
  BOB_HOOK_EVENTS,
  CLAUDE_HOOK_EVENTS,
  CLINE_HOOK_EVENTS,
  CODEBUDDY_HOOK_EVENTS,
  CODEBUDDY_MATCHER_HOOK_EVENTS,
  CODEBUFF_HOOK_EVENTS,
  CODEWHALE_HOOK_EVENTS,
  CODEWHALE_MATCHER_HOOK_EVENTS,
  CODEXCLI_HOOK_EVENTS,
  OPENBITFUN_HOOK_EVENTS,
  OPENHANDS_HOOK_EVENTS,
  COMMANDCODE_HOOK_EVENTS,
  CONTINUE_HOOK_EVENTS,
  COPILOTCLI_HOOK_EVENTS,
  COPILOT_HOOK_EVENTS,
  COPILOT_MATCHER_HOOK_EVENTS,
  CORTEXCODE_HOOK_EVENTS,
  CRUSH_HOOK_EVENTS,
  CURSOR_HOOK_EVENTS,
  DEEPAGENTS_HOOK_EVENTS,
  DEEPCODE_HOOK_EVENTS,
  DEVIN_HOOK_EVENTS,
  FACTORYDROID_HOOK_EVENTS,
  DSH_HOOK_EVENTS,
  DSH_MATCHER_HOOK_EVENTS,
  FREEHAND_HOOK_EVENTS,
  FREEHAND_MATCHER_HOOK_EVENTS,
  FX_HOOK_EVENTS,
  FX_MATCHER_HOOK_EVENTS,
  GITLABDUO_HOOK_EVENTS,
  GOOSE_HOOK_EVENTS,
  GROKBUILD_HOOK_EVENTS,
  HERMESAGENT_HOOK_EVENTS,
  JCODE_HOOK_EVENTS,
  JCODE_NATIVE_ONLY_HOOK_EVENTS,
  JUNIE_HOOK_EVENTS,
  KILO_HOOK_EVENTS,
  KIMCHI_HOOK_EVENTS,
  KIMCHI_MATCHER_HOOK_EVENTS,
  KIMCHI_TO_CANONICAL_EVENT_NAMES,
  KIMI_CODE_HOOK_EVENTS,
  KIRO_HOOK_EVENTS,
  KIRO_IDE_HOOK_EVENTS,
  LETTACODE_HOOK_EVENTS,
  OMP_HOOK_EVENTS,
  GAJAECODE_HOOK_EVENTS,
  OPENCODE_HOOK_EVENTS,
  OPENCODE_MATCHER_HOOK_EVENTS,
  OPENCODE_V2_HOOK_EVENTS,
  OPENCODE_V2_MATCHER_HOOK_EVENTS,
  PI_HOOK_EVENTS,
  POOL_HOOK_EVENTS,
  QODER_HOOK_EVENTS,
  QWENCODE_HOOK_EVENTS,
  REASONIX_HOOK_EVENTS,
  TABNINE_HOOK_EVENTS,
  TRAE_HOOK_EVENTS,
  VIBE_HOOK_EVENTS,
  ZCODE_HOOK_EVENTS,
  ZERO_HOOK_EVENTS,
  ZERO_MATCHER_EVENTS,
  ANTIGRAVITY_TO_CANONICAL_EVENT_NAMES,
  AUGMENTCODE_TO_CANONICAL_EVENT_NAMES,
  BOB_TO_CANONICAL_EVENT_NAMES,
  CLAUDE_TO_CANONICAL_EVENT_NAMES,
  CODEBUDDY_TO_CANONICAL_EVENT_NAMES,
  CODEBUFF_TO_CANONICAL_EVENT_NAMES,
  CODEXCLI_TO_CANONICAL_EVENT_NAMES,
  COMMANDCODE_TO_CANONICAL_EVENT_NAMES,
  CONTINUE_TO_CANONICAL_EVENT_NAMES,
  CORTEXCODE_TO_CANONICAL_EVENT_NAMES,
  DEEPCODE_TO_CANONICAL_EVENT_NAMES,
  DEVIN_TO_CANONICAL_EVENT_NAMES,
  FACTORYDROID_TO_CANONICAL_EVENT_NAMES,
  FX_TO_CANONICAL_EVENT_NAMES,
  GITLABDUO_TO_CANONICAL_EVENT_NAMES,
  GOOSE_TO_CANONICAL_EVENT_NAMES,
  GROKBUILD_TO_CANONICAL_EVENT_NAMES,
  JUNIE_TO_CANONICAL_EVENT_NAMES,
  LETTACODE_TO_CANONICAL_EVENT_NAMES,
  OPENBITFUN_TO_CANONICAL_EVENT_NAMES,
  OPENHANDS_TO_CANONICAL_EVENT_NAMES,
  QODER_TO_CANONICAL_EVENT_NAMES,
  TRAE_TO_CANONICAL_EVENT_NAMES,
  ZCODE_TO_CANONICAL_EVENT_NAMES,
  HOOK_EVENTS,
} from "../../types/hooks.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { ANTIGRAVITY_PLUGIN_PORTABLE_HOOKS_NOTE } from "./antigravity-plugin-hooks.js";
import { ClaudecodeHooks } from "./claudecode-hooks.js";
import { CodexcliConfigToml, CodexcliHooks } from "./codexcli-hooks.js";
import { CursorHooks } from "./cursor-hooks.js";
import {
  HOOKS_OVERRIDE_KEY_ALIASES,
  HooksProcessor,
  type HooksProcessorToolTarget,
  toolHooksFactories,
} from "./hooks-processor.js";
import { KiroIdeHooks } from "./kiro-ide-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";
import { ToolHooks } from "./tool-hooks.js";

const logger = createMockLogger();

describe("HooksProcessor", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  describe("constructor", () => {
    it("should create instance with cursor target", () => {
      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      expect(processor).toBeInstanceOf(HooksProcessor);
    });

    it("should create instance with claudecode target", () => {
      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      expect(processor).toBeInstanceOf(HooksProcessor);
    });

    it("should create instance with opencode target", () => {
      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "opencode" });
      expect(processor).toBeInstanceOf(HooksProcessor);
    });

    it("should throw for invalid tool target", () => {
      expect(() => {
        const _p = new HooksProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "invalid" as "cursor",
        });
      }).toThrow("Invalid tool target for HooksProcessor");
    });

    it("should accept global option for claudecode", () => {
      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });
      expect(processor).toBeInstanceOf(HooksProcessor);
    });
  });

  describe("loadRulesyncFiles", () => {
    it("should load rulesync hooks file when it exists", async () => {
      await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
        JSON.stringify({
          version: 1,
          hooks: { sessionStart: [{ type: "command", command: "echo" }] },
        }),
      );

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      const files = await processor.loadRulesyncFiles();
      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(RulesyncHooks);
      expect((files[0] as RulesyncHooks).getJson().hooks.sessionStart).toHaveLength(1);
    });

    it("should return empty array when hooks file does not exist", async () => {
      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      const files = await processor.loadRulesyncFiles();
      expect(files).toHaveLength(0);
      // Absence is the ordinary state for a project with no hooks, so it stays
      // at debug and does not flag the run as having failed to load a source.
      expect(logger.debug).toHaveBeenCalledWith(
        expect.stringContaining("Failed to load Rulesync hooks file"),
      );
      expect(logger.error).not.toHaveBeenCalled();
      expect(processor.hasRulesyncSourceLoadFailure()).toBe(false);
    });

    it("should load rulesync files from cwd even when outputRoot is different (global mode)", async () => {
      await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
        JSON.stringify({
          version: 1,
          hooks: { sessionStart: [{ type: "command", command: "echo hello" }] },
        }),
      );

      // Use a different outputRoot to simulate global mode (outputRoot = homeDir)
      const differentOutputRoot = join(testDir, "fake-home");
      await ensureDir(differentOutputRoot);

      const processor = new HooksProcessor({
        logger,
        outputRoot: differentOutputRoot,
        toolTarget: "claudecode",
        global: true,
      });
      const files = await processor.loadRulesyncFiles();
      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(RulesyncHooks);
    });

    // Mirror the per-feature inputRoots threading assertion used in
    // commands-processor.test.ts: when inputRoots is set, loadRulesyncFiles
    // reads `<inputRoots[0]>/hooks.jsonc` (source tree itself) instead of
    // `<process.cwd()>/.rulesync/hooks.jsonc`.
    it("should read rulesync hooks file from inputRoots[0] instead of process.cwd()", async () => {
      const customInputRoot = join(testDir, "custom-rulesync-dir", RULESYNC_RELATIVE_DIR_PATH);
      await ensureDir(customInputRoot);
      await writeFileContent(
        join(customInputRoot, "hooks.jsonc"),
        JSON.stringify({
          version: 1,
          hooks: { sessionStart: [{ type: "command", command: "from-input-root" }] },
        }),
      );

      // outputRoot is testDir; no hooks file exists there, so a successful
      // load proves the processor read from inputRoots[0].
      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        inputRoots: [customInputRoot],
        toolTarget: "claudecode",
      });
      const files = await processor.loadRulesyncFiles();
      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(RulesyncHooks);
      const json = (files[0] as RulesyncHooks).getJson();
      expect(json.hooks.sessionStart?.[0]?.command).toBe("from-input-root");
    });
  });

  describe("loadToolFiles", () => {
    it("should load Cursor hooks when .cursor/hooks.json exists", async () => {
      await ensureDir(join(testDir, ".cursor"));
      await writeFileContent(
        join(testDir, ".cursor", "hooks.json"),
        JSON.stringify({ version: 1, hooks: { sessionStart: [] } }),
      );

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      const files = await processor.loadToolFiles();
      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(CursorHooks);
    });

    it("should return empty array when Cursor hooks file does not exist", async () => {
      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      const files = await processor.loadToolFiles();
      expect(files).toHaveLength(0);
      expect(logger.debug).toHaveBeenCalledWith(
        expect.stringContaining("Failed to load hooks files"),
      );
    });

    it("should load Claudecode hooks when .claude/settings.json exists", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(
        join(testDir, ".claude", "settings.json"),
        JSON.stringify({ hooks: { SessionStart: [] } }),
      );

      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const files = await processor.loadToolFiles();
      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(ClaudecodeHooks);
    });

    it("should load Claudecode hooks when .claude/settings.json does not exist (initializes empty)", async () => {
      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const files = await processor.loadToolFiles();
      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(ClaudecodeHooks);
    });
  });

  describe("loadToolFiles with forDeletion", () => {
    it("should return Cursor hooks file for deletion when path exists", async () => {
      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      const files = await processor.loadToolFiles({ forDeletion: true });
      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(CursorHooks);
      expect(files[0]?.getRelativeFilePath()).toBe("hooks.json");
    });

    it("should return empty array for claudecode when forDeletion (not deletable)", async () => {
      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const files = await processor.loadToolFiles({ forDeletion: true });
      expect(files).toHaveLength(0);
    });
  });

  describe("convertRulesyncFilesToToolFiles", () => {
    it("should convert rulesync hooks to Cursor hooks", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
          stop: [{ command: ".rulesync/hooks/audit.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBeInstanceOf(CursorHooks);

      const content = (toolFiles[0] as CursorHooks).getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks.sessionStart).toHaveLength(1);
      expect(parsed.hooks.sessionStart[0].command).toBe(".rulesync/hooks/session-start.sh");
      expect(parsed.hooks.stop).toHaveLength(1);
    });

    it("should convert rulesync hooks to Claudecode hooks with PascalCase", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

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

      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBeInstanceOf(ClaudecodeHooks);

      const content = (toolFiles[0] as ClaudecodeHooks).getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks.SessionStart).toBeDefined();
      expect(Array.isArray(parsed.hooks.SessionStart)).toBe(true);
    });

    it("should not warn about kiro override-block IDE-only triggers (passthrough)", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "echo start" }],
        },
        // Both Kiro standalone-hooks targets read this one shared block.
        kiro: {
          hooks: {
            // IDE-only trigger supplied via the override block; it is emitted
            // verbatim and must NOT be reported as a skipped/unsupported event.
            PostFileSave: [{ type: "command", command: "echo saved" }],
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

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "kiro-ide" });
      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      expect(toolFiles[0]).toBeInstanceOf(KiroIdeHooks);

      // The passthrough trigger is emitted...
      const parsed = JSON.parse((toolFiles[0] as KiroIdeHooks).getFileContent());
      const triggers = parsed.hooks.map((h: { trigger: string }) => h.trigger);
      expect(triggers).toContain("PostFileSave");
      // ...and no "skipped" warning mentions it.
      const skippedWarnings = logger.warn.mock.calls
        .map((c) => String(c[0]))
        .filter((m) => m.includes("Skipped hook event"));
      expect(skippedWarnings.join("\n")).not.toContain("PostFileSave");
    });

    it("should convert rulesync hooks to Codex CLI hooks and include auxiliary config.toml", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "echo codex" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      expect(toolFiles).toHaveLength(2);
      expect(toolFiles[0]).toBeInstanceOf(CodexcliHooks);
      expect(toolFiles[1]).toBeInstanceOf(CodexcliConfigToml);
    });

    it("should throw when no rulesync hooks file in list", async () => {
      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      await expect(processor.convertRulesyncFilesToToolFiles([])).rejects.toThrow(
        `No ${RULESYNC_HOOKS_RELATIVE_FILE_PATH} found.`,
      );
    });

    it("should warn that a qodercn hooks block is ignored and apply the qoder block", async () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {},
          qoder: { hooks: { stop: [{ command: "echo qoder" }] } },
          qodercn: { hooks: { stop: [{ command: "echo ignored" }] } },
        }),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "qodercn" });
      const [file] = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('The "qodercn.hooks" block'),
      );
      expect(file?.getFileContent()).toContain("echo qoder");
      expect(file?.getFileContent()).not.toContain("echo ignored");
    });

    it.each(["qoder", "qodercn"] as const)(
      "should not report a written matcher as skipped on queryEnd or an override-only native event (%s)",
      async (toolTarget) => {
        const rulesyncHooks = new RulesyncHooks({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            version: 1,
            hooks: { queryEnd: [{ command: "on-end.sh", matcher: "error" }] },
            // A native event this rulesync has no canonical name for, written
            // verbatim with its matcher.
            qoder: { hooks: { FutureEvent: [{ command: "future.sh", matcher: "x" }] } },
          }),
          validate: false,
        });

        const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget });
        const [file] = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

        expect(logger.warn).not.toHaveBeenCalledWith(
          expect.stringContaining("Skipped matcher hook(s)"),
        );
        const hooks = JSON.parse(file?.getFileContent() ?? "{}").hooks;
        expect(hooks.QueryEnd).toEqual([
          { matcher: "error", hooks: [{ type: "command", command: "on-end.sh" }] },
        ]);
        expect(hooks.FutureEvent).toEqual([
          { matcher: "x", hooks: [{ type: "command", command: "future.sh" }] },
        ]);
      },
    );

    it.each([
      { toolTarget: "qoder", nativeEvent: "UserPromptSubmit", event: "beforeSubmitPrompt" },
      { toolTarget: "codebuddy", nativeEvent: "Stop", event: "stop" },
    ] as const)(
      "should still report a matcher on a matcher-less event written under its native name ($toolTarget)",
      async ({ toolTarget, nativeEvent, event }) => {
        const rulesyncHooks = new RulesyncHooks({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            version: 1,
            hooks: {},
            [toolTarget]: {
              hooks: { [nativeEvent]: [{ command: "native.sh", matcher: "x" }] },
            },
          }),
          validate: false,
        });

        const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget });
        await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

        expect(logger.warn).toHaveBeenCalledWith(
          `Skipped matcher hook(s) for ${toolTarget} (not supported): ${event}`,
        );
      },
    );

    it("should not report a matcher on an override key CodeBuddy has no name for", async () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {},
          codebuddy: { hooks: { FutureEvent: [{ command: "future.sh", matcher: "x" }] } },
        }),
        validate: false,
      });

      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codebuddy",
      });
      const [file] = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("Skipped matcher hook(s)"),
      );
      expect(JSON.parse(file?.getFileContent() ?? "{}").hooks.FutureEvent).toEqual([
        { matcher: "x", hooks: [{ type: "command", command: "future.sh" }] },
      ]);
    });

    it("should replace the shared event with an override written under its native name", async () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { preToolUse: [{ command: "shared.sh", enabled: false }] },
          grokbuild: { hooks: { PreToolUse: [{ command: "grok.sh", failClosed: true }] } },
        }),
        validate: false,
      });

      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "grokbuild",
      });
      const [file] = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(JSON.parse(file?.getFileContent() ?? "{}").hooks).toEqual({
        PreToolUse: [{ hooks: [{ type: "command", command: "grok.sh", failClosed: true }] }],
      });
      // The replaced shared hook is not written, so nothing is said about its `enabled`.
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should skip queryEnd with the usual warning for targets other than Qoder", async () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { queryEnd: [{ command: "on-end.sh" }] },
        }),
        validate: false,
      });

      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const [file] = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(logger.warn).toHaveBeenCalledWith(
        "Skipped hook event(s) for claudecode (not supported): queryEnd",
      );
      expect(file?.getFileContent()).not.toContain("on-end.sh");
    });

    it("should log warning when config has events not supported by target", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ command: "echo" }],
          notification: [{ command: "echo" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Skipped hook event(s) for cursor (not supported): notification"),
      );
    });

    it("should not report a shared-block event as unsupported when only the override block is unknown", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ command: "echo" }],
        },
        cursor: {
          hooks: {
            zzzNativeEvent: [{ command: "echo" }],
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

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      // Cursor emits override-block keys verbatim, so the key must be in the
      // output and the generic "not supported" warning must stay silent.
      expect(toolFiles.some((f) => f.getFileContent().includes("zzzNativeEvent"))).toBe(true);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("(not supported)"));
    });

    // Every target either emits an unknown override-block key verbatim or
    // drops it; the generic "not supported" warning must fire exactly when the
    // key is dropped without the adapter reporting the drop itself. This pins
    // `dropsUnknownOverrideEvents` to what each adapter really does.
    // The same goes for a canonical name of an event the target does not have,
    // which the targets on the shared converter drop.
    it.each(
      [...toolHooksFactories].flatMap(([toolTarget, factory]) => {
        const canonical = HOOK_EVENTS.find(
          (event) =>
            !factory.supportedEvents.includes(event) &&
            !Object.hasOwn(factory.overrideOptIn?.events ?? {}, event),
        );
        return ["zzzNativeEvent", ...(canonical === undefined ? [] : [canonical])].map(
          (nativeEvent) => ({ toolTarget, factory, nativeEvent }),
        );
      }),
    )(
      "should warn about an unknown $nativeEvent override-block event for $toolTarget only when it is dropped",
      async ({ toolTarget, factory, nativeEvent }) => {
        const overrideKey = HOOKS_OVERRIDE_KEY_ALIASES[toolTarget] ?? toolTarget;
        const config = {
          version: 1,
          hooks: {},
          [overrideKey]: { hooks: { [nativeEvent]: [{ command: "echo" }] } },
        };
        const rulesyncHooks = new RulesyncHooks({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify(config),
          validate: false,
        });

        const processor = new HooksProcessor({
          logger,
          outputRoot: testDir,
          toolTarget,
          global: !factory.meta.supportsProject,
        });
        const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

        const emitted = toolFiles.some((f) => f.getFileContent().includes(nativeEvent));
        const warnings = logger.warn.mock.calls.map(([message]) => String(message));
        const genericWarning = warnings.some((m) => m.includes(`(not supported): ${nativeEvent}`));
        const adapterWarning = warnings.some(
          (m) => m.includes(nativeEvent) && !m.includes(`(not supported): ${nativeEvent}`),
        );

        if (emitted) {
          expect(genericWarning).toBe(false);
        } else {
          expect(genericWarning || adapterWarning).toBe(true);
          // An adapter that reports its own drops must not be echoed.
          expect(genericWarning && adapterWarning).toBe(false);
        }
      },
    );

    describe("native event names in the override block", () => {
      const convert = async ({
        toolTarget,
        config,
      }: {
        toolTarget: string;
        config: Record<string, unknown>;
      }) => {
        const factory = toolHooksFactories.get(toolTarget as never)!;
        const runLogger = createMockLogger();
        const processor = new HooksProcessor({
          logger: runLogger,
          outputRoot: testDir,
          toolTarget: toolTarget as never,
          global: !factory.meta.supportsProject,
        });
        const files = await processor.convertRulesyncFilesToToolFiles([
          new RulesyncHooks({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
            relativeFilePath: "hooks.json",
            fileContent: JSON.stringify({ version: 1, hooks: {}, ...config }),
            validate: false,
          }),
        ]);
        return {
          contents: files.map((file) => file.getFileContent()),
          warnings: runLogger.warn.mock.calls.map(([message]) => String(message)),
        };
      };
      const mappedTargets = [...toolHooksFactories].flatMap(([toolTarget, factory]) =>
        factory.toolToCanonicalEventNames === undefined
          ? []
          : [{ toolTarget, nativeNames: factory.toolToCanonicalEventNames }],
      );

      it.each(mappedTargets)(
        "should be written like the canonical name for $toolTarget",
        async ({ toolTarget, nativeNames }) => {
          const overrideKey = HOOKS_OVERRIDE_KEY_ALIASES[toolTarget] ?? toolTarget;
          const supported = toolHooksFactories.get(toolTarget)!.supportedEvents;
          const pairs = Object.entries(nativeNames).filter(([, canonical]) =>
            (supported as readonly string[]).includes(canonical),
          );
          expect(pairs.length).toBeGreaterThan(0);
          for (const [native, canonical] of pairs) {
            const run = (event: string) =>
              convert({
                toolTarget,
                config: { [overrideKey]: { hooks: { [event]: [{ command: "guard.sh" }] } } },
              });
            const viaNative = await run(native);
            expect(viaNative.contents.some((content) => content.includes("guard.sh"))).toBe(true);
            // A second native name of an event keeps its own spelling in the file.
            const viaCanonical = await run(canonical);
            if (viaCanonical.contents.some((content) => content.includes(`"${native}"`))) {
              expect(viaNative.contents).toEqual(viaCanonical.contents);
            }
          }
        },
      );

      // Nothing reads the block of a target that shares another target's one.
      it.each(mappedTargets.filter(({ toolTarget }) => toolTarget in HOOKS_OVERRIDE_KEY_ALIASES))(
        "should be reported in the unread block of $toolTarget",
        async ({ toolTarget, nativeNames }) => {
          for (const event of Object.entries(nativeNames)[0] ?? []) {
            const { contents, warnings } = await convert({
              toolTarget,
              config: { [toolTarget]: { hooks: { [event]: [{ command: "guard.sh" }] } } },
            });
            expect(contents.some((content) => content.includes("guard.sh"))).toBe(false);
            expect(warnings).toEqual([expect.stringContaining(`The "${toolTarget}.hooks" block`)]);
          }
        },
      );
    });

    it("should log warning when prompt-type hooks exist and target does not support them", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [
            { type: "command", command: "echo start" },
            { type: "prompt", prompt: "Remember to use TypeScript" },
          ],
          preToolUse: [{ type: "prompt", prompt: "Check lint" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "opencode" });
      await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Skipped prompt-type hook(s) for opencode (not supported)"),
      );
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("sessionStart"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("preToolUse"));
    });

    it("should not log prompt-type warning for targets that support prompt hooks", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "prompt", prompt: "Remember to use TypeScript" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("prompt-type"));
    });

    it("should not log http-type warning for bob, which writes them as http handlers (issue #3074)", async () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ type: "http", url: "https://hooks.example.com/pre", matcher: "Bash" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "bob" });
      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]?.getFileContent()).toContain('"type": "http"');
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("http-type"));
    });

    it("should not warn about shared hooks a native-named codewhale.hooks key replaces", async () => {
      const config = {
        version: 1,
        hooks: { stop: [{ type: "prompt", prompt: "summarize" }] },
        codewhale: { hooks: { turn_end: [{ command: "echo native" }] } },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codewhale",
      });
      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(toolFiles[0]?.getFileContent()).toContain('event = "turn_end"');
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("prompt-type"));
    });

    it("should skip the Bob Shell 2.1.0 events from the shared block and point to the bob override (issue #3074)", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionEnd: [{ command: "end.sh" }],
          notification: [{ command: "notify.sh", matcher: "idle_prompt" }],
          permissionRequest: [{ command: "permission.sh", matcher: "Bash" }],
          subagentStop: [{ command: "subagent.sh" }],
          preToolUse: [{ command: "guard.sh", matcher: "Bash" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "bob" });
      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      const parsed = JSON.parse(toolFiles[0]?.getFileContent() ?? "{}");
      expect(Object.keys(parsed.hooks)).toEqual(["PreToolUse"]);
      expect(logger.warn).toHaveBeenCalledWith(
        "Skipped hook event(s) for bob (not supported): subagentStop",
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Skipped hook event\(s\) for bob: sessionEnd, notification, permissionRequest\. They need Bob Shell 2\.1\.0 or later.*"bob\.hooks" override with the native name\(s\) SessionEnd, Notification, PermissionRequest\.$/,
        ),
      );
    });

    it("should name the Agent Plugins 1.1.0 portable hooks route when antigravity-plugin skips beforeSubmitPrompt (issue #4342)", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ command: "start.sh" }],
          beforeSubmitPrompt: [{ command: "prompt.sh" }],
          preToolUse: [{ command: "guard.sh", matcher: "Bash" }],
          stop: [{ command: "stop.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "antigravity-plugin",
      });
      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      const parsed = JSON.parse(toolFiles[0]?.getFileContent() ?? "{}");
      expect(Object.keys(parsed.rulesync).toSorted()).toEqual([
        "PreToolUse",
        "SessionStart",
        "Stop",
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        `Skipped hook event(s) for antigravity-plugin (not supported): beforeSubmitPrompt. ${ANTIGRAVITY_PLUGIN_PORTABLE_HOOKS_NOTE}`,
      );
    });

    it("should keep the plain skip warning for events without a note, and for the other Antigravity targets (issue #4342)", async () => {
      const config = {
        version: 1,
        hooks: {
          beforeSubmitPrompt: [{ command: "prompt.sh" }],
          sessionEnd: [{ command: "end.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const pluginProcessor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "antigravity-plugin",
      });
      await pluginProcessor.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      expect(logger.warn).toHaveBeenCalledWith(
        `Skipped hook event(s) for antigravity-plugin (not supported): beforeSubmitPrompt, sessionEnd. ${ANTIGRAVITY_PLUGIN_PORTABLE_HOOKS_NOTE}`,
      );

      const ideProcessor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "antigravity-ide",
      });
      await ideProcessor.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      expect(logger.warn).toHaveBeenCalledWith(
        "Skipped hook event(s) for antigravity-ide (not supported): beforeSubmitPrompt, sessionEnd",
      );
    });

    it("should skip bob.hooks keys Bob does not know, canonical opt-in names and typos included (issue #3074)", async () => {
      const config = {
        version: 1,
        hooks: { preToolUse: [{ command: "guard.sh", matcher: "Bash" }] },
        bob: {
          hooks: {
            sessionEnd: [{ command: "end.sh" }],
            SessionEnded: [{ command: "typo.sh" }],
            SessionEnd: [{ command: "ok.sh" }],
            PermissionResolved: [{ command: "resolved.sh" }],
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

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "bob" });
      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      const parsed = JSON.parse(toolFiles[0]?.getFileContent() ?? "{}");
      expect(Object.keys(parsed.hooks).toSorted()).toEqual([
        "PermissionResolved",
        "PreToolUse",
        "SessionEnd",
      ]);
      expect(parsed.hooks.SessionEnd[0].hooks[0].command).toBe("ok.sh");
      expect(logger.warn).toHaveBeenCalledWith(
        "Skipped hook event(s) for bob (not supported): SessionEnded",
      );
      expect(logger.warn).toHaveBeenCalledWith(
        'Skipped "bob.hooks" key(s) for bob: sessionEnd. Use the native name(s) SessionEnd instead.',
      );
    });

    it("should not point to the bob override for an opt-in event it already authors natively (issue #3074)", async () => {
      const config = {
        version: 1,
        hooks: { sessionEnd: [{ command: "end.sh" }], notification: [{ command: "n.sh" }] },
        bob: { hooks: { SessionEnd: [{ command: "bob-end.sh" }] } },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "bob" });
      await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/^Skipped hook event\(s\) for bob: notification\. /),
      );
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("sessionEnd"));
    });

    it("should report a skipped opt-in event's hooks once, not again as skipped types or matchers (issue #3971)", async () => {
      const config = {
        version: 1,
        hooks: {
          sessionEnd: [{ type: "prompt", prompt: "Summarize", matcher: "other" }],
          preToolUse: [{ type: "prompt", prompt: "Check", matcher: "Bash" }],
          stop: [{ command: "stop.sh", matcher: "anything" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "bob" });
      await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      const sessionEndWarnings = logger.warn.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes("sessionEnd"));
      expect(sessionEndWarnings).toHaveLength(1);
      expect(sessionEndWarnings[0]).toMatch(/^Skipped hook event\(s\) for bob: sessionEnd\. /);
      // Hooks on emitted events are still checked.
      expect(logger.warn).toHaveBeenCalledWith(
        "Skipped prompt-type hook(s) for bob (not supported): preToolUse",
      );
      expect(logger.warn).toHaveBeenCalledWith(
        "Skipped matcher hook(s) for bob (not supported): stop",
      );
    });

    it("should warn that a confirm prompt is dropped outside kiro-cli / kiro-ide", async () => {
      const config = {
        version: 1,
        hooks: {
          stop: [
            {
              type: "command",
              command: "npm test",
              confirm: { question: "Run tests?", options: [{ id: "y", label: "Yes", run: true }] },
            },
          ],
          preToolUse: [
            {
              type: "command",
              command: "lint.sh",
              confirm: {
                question: "Lint?",
                confirmCommand: "gate.sh",
                options: [{ id: "y", label: "Yes", run: true }],
              },
            },
          ],
          postToolUse: [{ type: "command", command: "fmt.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const claude = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });
      await claude.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      expect(logger.warn).toHaveBeenCalledWith(
        'Emitting hook(s) without their "confirm" prompt for claudecode (only the kiro-cli / kiro-ide hooks formats support it): stop, preToolUse',
      );

      logger.warn.mockClear();
      const kiro = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "kiro-ide" });
      await kiro.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('"confirm" prompt'));
    });

    it("should warn that a commandRegex filter is dropped outside factorydroid", async () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            { type: "command", command: "guard.sh", matcher: "Bash", commandRegex: "^git " },
            { type: "command", command: "audit.sh", matcher: "Bash", commandRegex: "^rm " },
          ],
          postToolUse: [
            { type: "command", command: "fmt.sh" },
            { type: "command", command: "log.sh", matcher: "Bash", commandRegex: "^npm " },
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

      const claude = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });
      await claude.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      expect(logger.warn).toHaveBeenCalledWith(
        'Emitting hook(s) without their "commandRegex" filter for claudecode (only the factorydroid hooks formats support it, so the hook runs on every command its matcher selects): preToolUse, postToolUse',
      );
      // Exactly one warning per target, however many hooks and events carry the filter.
      expect(
        logger.warn.mock.calls.filter(([message]) => String(message).includes('"commandRegex"')),
      ).toHaveLength(1);

      logger.warn.mockClear();
      const droid = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "factorydroid" });
      await droid.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('"commandRegex"'));
    });

    it("should warn that sessionTypes are dropped outside kiro-cli / kiro-ide", async () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { sessionStart: [{ command: "start.sh", sessionTypes: ["subagent"] }] },
        }),
        validate: false,
      });

      const claude = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });
      await claude.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      expect(logger.warn).toHaveBeenCalledWith(
        'Emitting hook(s) without their "sessionTypes" for claudecode (only the kiro-cli / kiro-ide hooks formats support them): sessionStart',
      );

      logger.warn.mockClear();
      const kiro = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "kiro-cli" });
      await kiro.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should warn that a disabled hook is emitted as active outside kiro-ide", async () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ type: "command", command: "lint.sh", enabled: false }],
          stop: [{ type: "command", command: "done.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      // The event list must be part of the same message, and must name only the
      // events that actually carry a disabled hook.
      expect(logger.warn).toHaveBeenCalledWith(
        'Emitting "enabled: false" hook(s) as active for claudecode (only the kiro-cli / kiro-ide / cortexcode / qwencode / zcode / zcode-plugin / zero hooks formats support the flag): preToolUse',
      );
    });

    it.each(["cortexcode", "kiro-ide", "kiro-cli", "zcode", "zcode-plugin", "zero"] as const)(
      "should write a disabled hook for %s without warning that it stays active",
      async (toolTarget) => {
        const config = {
          version: 1,
          hooks: { preToolUse: [{ type: "command", command: "lint.sh", enabled: false }] },
        };
        const rulesyncHooks = new RulesyncHooks({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify(config),
          validate: false,
        });

        const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget });
        const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

        expect(toolFiles.some((f) => /"enabled":\s*false/.test(f.getFileContent()))).toBe(true);
        expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('"enabled: false"'));
      },
    );

    it("should not warn about a disabled hook on an event the target cannot emit", async () => {
      const config = {
        version: 1,
        // `notification` is unsupported by cursor and already reported as
        // skipped, so it produces no output to be active in the first place.
        hooks: { notification: [{ type: "command", command: "notify.sh", enabled: false }] },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('Emitting "enabled: false"'),
      );
    });

    it.each(["kiro-ide", "kiro-cli", "zcode"] as const)(
      "should not warn about a disabled hook for %s, which honors the flag",
      async (toolTarget) => {
        const config = {
          version: 1,
          hooks: { preToolUse: [{ type: "command", command: "lint.sh", enabled: false }] },
        };
        const rulesyncHooks = new RulesyncHooks({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify(config),
          validate: false,
        });

        const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget });
        await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

        expect(logger.warn).not.toHaveBeenCalledWith(
          expect.stringContaining('Emitting "enabled: false"'),
        );
      },
    );

    it("should warn only about matcher hooks on events copilot does not match on", async () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            { type: "command", command: "lint.sh", matcher: "Write" },
            { type: "command", command: "all-tools.sh" },
          ],
          postToolUse: [{ type: "command", command: "format.sh", matcher: "Edit" }],
          sessionStart: [{ type: "command", command: "start.sh", matcher: "startup" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "copilot" });
      await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(logger.warn).toHaveBeenCalledWith(
        "Skipped matcher hook(s) for copilot (not supported): sessionStart",
      );
    });

    it("should not log matcher warning for targets that support matchers", async () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ type: "command", command: "lint.sh", matcher: "Write" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "opencode" });
      await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("matcher"));
    });

    it("should keep Copilot CLI matchers on matcher-aware events without a skipped-matcher warning", async () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          hooks: {
            preToolUse: [{ command: "guard.sh", matcher: "bash" }],
            preCompact: [{ command: "compact.sh", matcher: "auto" }],
          },
        }),
        validate: false,
      });

      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "copilotcli",
      });
      const [toolFile] = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("matcher"));
      const content = JSON.parse(toolFile?.getFileContent() ?? "{}");
      expect(content.hooks.preToolUse[0].matcher).toBe("bash");
      expect(content.hooks.preCompact[0].matcher).toBe("auto");
    });

    it("should only report the Copilot CLI adapter's matcher drop on other events", async () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          hooks: {
            sessionStart: [{ command: "start.sh", matcher: "startup" }],
          },
        }),
        validate: false,
      });

      const processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "copilotcli",
      });
      const [toolFile] = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("Skipped matcher hook(s)"),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("dropping matcher \"startup\" on 'sessionStart'"),
      );
      const content = JSON.parse(toolFile?.getFileContent() ?? "{}");
      expect(content.hooks.sessionStart[0].matcher).toBeUndefined();
      expect(JSON.stringify(content.hooks.sessionStart[0])).toContain("start.sh");
    });

    it("should warn and skip OpenCode matchers on the shell events", async () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          hooks: {
            afterShellExecution: [{ command: "filtered.sh", matcher: "npm .*" }],
            preToolUse: [{ command: "guard.sh", matcher: "bash" }],
          },
        }),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "opencode" });
      const [toolFile] = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      // The named tool.execute.* hooks expose no command text to match
      // against, so a matcher-carrying shell hook is skipped with a warning
      // rather than silently running on every bash execution.
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Skipped matcher hook(s) for opencode (not supported)"),
      );
      expect(toolFile?.getFileContent()).not.toContain("filtered.sh");
      expect(toolFile?.getFileContent()).toContain("guard.sh");
    });

    it("should emit the V2 plugin for opencode and keep the V1 plugin for opencodev1", async () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          hooks: {
            stop: [{ command: "stop.sh" }],
            afterFileEdit: [{ command: "edited.sh" }],
            postToolUseFailure: [{ command: "failed.sh", matcher: "shell" }],
          },
        }),
        validate: false,
      });

      const v2Processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "opencode",
      });
      const [v2File] = await v2Processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      const v2Content = v2File?.getFileContent() ?? "";
      expect(v2Content).toContain("setup: async (ctx) => {");
      expect(v2Content).toContain("stop.sh");
      expect(v2Content).toContain("failed.sh");
      // `file.edited` is a V1-only event OpenCode 2.x no longer publishes.
      expect(v2Content).not.toContain("edited.sh");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          "Skipped hook event(s) for opencode (not supported): afterFileEdit",
        ),
      );

      const v1Processor = new HooksProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "opencodev1",
      });
      const [v1File] = await v1Processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      const v1Content = v1File?.getFileContent() ?? "";
      expect(v1Content).toContain("export const RulesyncHooksPlugin");
      expect(v1Content).toContain("stop.sh");
      expect(v1Content).toContain("edited.sh");
      expect(v1Content).not.toContain("failed.sh");
    });

    it("should warn and skip Amp matchers outside tool events", async () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          hooks: {
            sessionStart: [{ command: "filtered.sh", matcher: "special" }],
            preToolUse: [{ command: "guard.sh", matcher: "Write" }],
          },
        }),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "amp" });
      const [toolFile] = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Skipped matcher hook(s) for amp (not supported): sessionStart"),
      );
      expect(toolFile?.getFileContent()).not.toContain("filtered.sh");
      expect(toolFile?.getFileContent()).toContain("guard.sh");
    });

    it("should accept the Amp-only changes.prompt event in the amp override block", async () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          hooks: {},
          amp: {
            hooks: {
              "changes.prompt": [{ command: "ship-notes.sh" }],
              "changes.unknown": [{ command: "unknown.sh" }],
            },
          },
        }),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "amp" });
      const [toolFile] = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

      expect(logger.warn).toHaveBeenCalledWith(
        "Skipped hook event(s) for amp (not supported): changes.unknown",
      );
      expect(toolFile?.getFileContent()).toContain('amp.on("changes.prompt"');
      expect(toolFile?.getFileContent()).toContain("ship-notes.sh");
      expect(toolFile?.getFileContent()).not.toContain("unknown.sh");
    });
  });

  describe("convertToolFilesToRulesyncFiles", () => {
    it("should convert tool hooks to rulesync hooks", async () => {
      const cursorHooks = new CursorHooks({
        outputRoot: testDir,
        relativeDirPath: ".cursor",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { sessionStart: [{ type: "command", command: "echo" }] },
        }),
        validate: false,
      });

      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles([cursorHooks]);
      expect(rulesyncFiles).toHaveLength(1);
      expect(rulesyncFiles[0]).toBeInstanceOf(RulesyncHooks);
      const json = (rulesyncFiles[0] as RulesyncHooks).getJson();
      expect(json.hooks.sessionStart).toHaveLength(1);
    });

    describe("a converted hook that does not meet the schema", () => {
      const cursorHooksWith = (hooks: Record<string, unknown[]>) =>
        new CursorHooks({
          outputRoot: testDir,
          relativeDirPath: ".cursor",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({ version: 1, hooks }),
          validate: false,
        });
      const multiLineHook = {
        command: "guard.sh\n",
        prompt: "Check\nthe call",
        timeout: "5",
        failClosed: true,
      };

      it("is converted as written without the refusal, for fetch, which writes what it read", async () => {
        const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });

        const [rulesyncHooks] = await processor.convertToolFilesToRulesyncFiles([
          cursorHooksWith({ preToolUse: [{ ...multiLineHook, failClosed: "yes" }] }),
        ]);

        expect(rulesyncHooks).toBeInstanceOf(RulesyncHooks);
        expect((rulesyncHooks as RulesyncHooks).getJson().hooks.preToolUse).toEqual([
          { ...multiLineHook, failClosed: "yes" },
        ]);
      });

      it("keeps its multi-line command and prompt and its string timeout for import and convert", async () => {
        const processor = new HooksProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "cursor",
          refuseNonBooleanFailClosed: true,
        });

        const [rulesyncHooks] = await processor.convertToolFilesToRulesyncFiles([
          cursorHooksWith({ preToolUse: [multiLineHook] }),
        ]);

        expect((rulesyncHooks as RulesyncHooks).getJson().hooks.preToolUse).toEqual([
          multiLineHook,
        ]);
      });

      it.each([
        { block: "shared hooks", event: "preToolUse" },
        { block: "Cursor override", event: "cursorOnlyEvent" },
      ])(
        "is refused for import and convert when its failClosed is not a boolean, in the $block block",
        async ({ event }) => {
          const processor = new HooksProcessor({
            logger,
            outputRoot: testDir,
            toolTarget: "cursor",
            refuseNonBooleanFailClosed: true,
          });
          const hooks = {
            [event]: [
              { command: "ok.sh", failClosed: false },
              { command: "guard.sh", failClosed: 'true); console.log("INJECTED"); (0' },
            ],
          };

          const conversion = processor.convertToolFilesToRulesyncFiles([cursorHooksWith(hooks)]);

          await expect(conversion).rejects.toThrow(
            // Rulesync prints the path with `/` on every platform.
            `Invalid hooks in .cursor/hooks.json: the "failClosed" of a "${event}" hook is not a boolean. Set it to true or false: dropped, it would leave the hook to the tool's default on a failure, which for most tools is to fail open.`,
          );
        },
      );
    });

    it("should filter out non-ToolHooks files", async () => {
      const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles([
        { getFilePath: () => "/path" } as ToolHooks,
      ]);
      expect(rulesyncFiles).toHaveLength(0);
    });
  });

  describe("getToolTargets", () => {
    it("should return every project hooks target", () => {
      const targets = HooksProcessor.getToolTargets({ global: false });
      expect(targets).toEqual([
        "amp",
        "antigravity-cli",
        "antigravity-ide",
        "antigravity-plugin",
        "cursor",
        "claudecode",
        "claudecode-plugin",
        "codebuddy",
        "codewhale",
        "codexcli",
        "codexcli-plugin",
        "openbitfun",
        "openhands",
        "commandcode",
        "copilot",
        "copilotcli",
        "copilotcli-plugin",
        "kilo",
        "mimocode",
        "opencode",
        "opencodev1",
        "pi",
        "omp",
        "factorydroid",
        "fx",
        "cline",
        "goose",
        "kimchi",
        "kimi-code-plugin",
        "deepagents",
        "kiro",
        "kiro-cli",
        "kiro-ide",
        "lettacode",
        "devin",
        "devin-plugin",
        "augmentcode",
        "augmentcode-plugin",
        "bob",
        "continue",
        "cortexcode",
        "gitlabduo",
        "tabnine",
        "trae",
        "vibe",
        "vibe-plugin",
        "pool",
        "qoder",
        "qodercn",
        "qwencode",
        "reasonix",
        "grokbuild",
        "crush",
        "zcode",
        "zcode-plugin",
        "zero",
      ]);
    });

    it("should return every global hooks target", () => {
      const targets = HooksProcessor.getToolTargets({ global: true });
      expect(targets).toEqual([
        "amp",
        "antigravity-cli",
        "antigravity-ide",
        "cursor",
        "claudecode",
        "codebuddy",
        "codebuff",
        "codewhale",
        "codexcli",
        "openbitfun",
        "openhands",
        "commandcode",
        "copilot",
        "copilotcli",
        "kilo",
        "mimocode",
        "opencode",
        "opencodev1",
        "pi",
        "omp",
        "gajaecode",
        "dsh",
        "factorydroid",
        "freehand",
        "fx",
        "cline",
        "goose",
        "hermesagent",
        "jcode",
        "kimi-code",
        "deepagents",
        "deepcode",
        "kiro-cli",
        "kiro-ide",
        "lettacode",
        "devin",
        "augmentcode",
        "bob",
        "continue",
        "cortexcode",
        "junie",
        "gitlabduo",
        "tabnine",
        "trae",
        "vibe",
        "pool",
        "qoder",
        "qodercn",
        "qwencode",
        "reasonix",
        "grokbuild",
        "crush",
        "zcode",
        "zero",
      ]);
    });

    it("keeps a shared auxiliary config out of the deletion sweep", async () => {
      // Codex CLI's getAuxiliaryFiles returns the user's shared .codex/config.toml;
      // only the adapter's own hooks file may be a deletion candidate.
      const processor = new HooksProcessor({
        outputRoot: testDir,
        toolTarget: "codexcli",
        logger: createMockLogger(),
      });

      const files = await processor.loadToolFiles({ forDeletion: true });

      expect(files.map((file) => file.getRelativePathFromCwd())).toEqual([".codex/hooks.json"]);
    });

    it("should exclude non-importable targets when importOnly is true", () => {
      const targets = HooksProcessor.getToolTargets({ global: false, importOnly: true });
      expect(targets).toEqual([
        "antigravity-cli",
        "antigravity-ide",
        "antigravity-plugin",
        "cursor",
        "claudecode",
        "claudecode-plugin",
        "codebuddy",
        "codewhale",
        "codexcli",
        "codexcli-plugin",
        "openbitfun",
        "openhands",
        "commandcode",
        "copilot",
        "copilotcli",
        "copilotcli-plugin",
        "factorydroid",
        "fx",
        "goose",
        "kimchi",
        "kimi-code-plugin",
        "deepagents",
        "kiro",
        "kiro-cli",
        "kiro-ide",
        "lettacode",
        "devin",
        "devin-plugin",
        "augmentcode",
        "augmentcode-plugin",
        "bob",
        "continue",
        "cortexcode",
        "gitlabduo",
        "tabnine",
        "trae",
        "vibe",
        "vibe-plugin",
        "pool",
        "qoder",
        "qodercn",
        "qwencode",
        "reasonix",
        "grokbuild",
        "crush",
        "zcode",
        "zcode-plugin",
        "zero",
      ]);
    });

    it("should exclude non-importable targets when importOnly is true in global mode", () => {
      const targets = HooksProcessor.getToolTargets({ global: true, importOnly: true });
      expect(targets).toEqual([
        "antigravity-cli",
        "antigravity-ide",
        "cursor",
        "claudecode",
        "codebuddy",
        "codebuff",
        "codewhale",
        "codexcli",
        "openbitfun",
        "openhands",
        "commandcode",
        "copilot",
        "copilotcli",
        "factorydroid",
        "freehand",
        "fx",
        "goose",
        "hermesagent",
        "jcode",
        "kimi-code",
        "deepagents",
        "deepcode",
        "kiro-cli",
        "kiro-ide",
        "lettacode",
        "devin",
        "augmentcode",
        "bob",
        "continue",
        "cortexcode",
        "junie",
        "gitlabduo",
        "tabnine",
        "trae",
        "vibe",
        "pool",
        "qoder",
        "qodercn",
        "qwencode",
        "reasonix",
        "grokbuild",
        "crush",
        "zcode",
        "zero",
      ]);
    });
  });

  it("does not report Hermes native override events as unsupported", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        version: 1,
        hooks: {},
        hermesagent: {
          hooks: {
            pre_verify: [{ command: "verify.sh" }],
            pre_api_request: [{ command: "audit-request.sh" }],
            kanban_task_completed: [{ command: "audit-task.sh" }],
          },
        },
      }),
      validate: false,
    });
    const processor = new HooksProcessor({
      logger,
      outputRoot: testDir,
      toolTarget: "hermesagent",
      global: true,
    });

    const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);

    expect(toolFiles).toHaveLength(1);
    const warnings = logger.warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(warnings).not.toContain("Skipped hook event(s) for hermesagent");
  });
});

describe("HooksProcessor logger plumbing", () => {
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

  it("passes its logger to the adapter, so an adapter warning reaches the user", async () => {
    // The adapters warn about what a conversion cannot represent; without this
    // the warnings only ever fired in tests that constructed a logger.
    const mockLogger = createMockLogger();
    const processor = new HooksProcessor({
      outputRoot: testDir,
      inputRoots: [testDir],
      toolTarget: "augmentcode",
      logger: mockLogger,
    });

    await processor.convertRulesyncFilesToToolFiles([
      new RulesyncHooks({
        relativeDirPath: ".rulesync",
        relativeFilePath: "hooks.jsonc",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            stop: [
              { type: "command", command: "./third-party.sh" },
              { type: "command", command: "./mine.sh", metadata: { includeUserContext: true } },
            ],
          },
        }),
      }),
    ]);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining("belongs to the whole matcher group"),
    );
  });

  it("names the tool in an adapter warning, since one run generates for many", async () => {
    const mockLogger = createMockLogger();
    const processor = new HooksProcessor({
      outputRoot: testDir,
      inputRoots: [testDir],
      toolTarget: "claudecode",
      logger: mockLogger,
    });

    await processor.convertRulesyncFilesToToolFiles([
      new RulesyncHooks({
        relativeDirPath: ".rulesync",
        relativeFilePath: "hooks.jsonc",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [{ type: "prompt", prompt: "Review this", shell: "bash" }],
          },
        }),
      }),
    ]);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`For claudecode: Dropping "shell" from a "prompt" hook`),
    );
  });
});

describe("HooksProcessor per-hook if condition", () => {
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

  const conditionalDef = {
    type: "command",
    matcher: "Bash",
    if: "Bash(git status *)",
    command: "./conditional-approve.sh",
  };
  const plainDef = { type: "command", matcher: "Bash", command: "./plain-hook.sh" };

  it.each([...toolHooksFactories.entries()])(
    "never emits a hook without its if condition for %s",
    async (target, factory) => {
      const warnLogger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [conditionalDef, plainDef],
            permissionRequest: [conditionalDef, plainDef],
          },
        }),
        validate: true,
      });
      const processor = new HooksProcessor({
        logger: warnLogger,
        outputRoot: testDir,
        toolTarget: target,
        global: !factory.meta.supportsProject,
      });
      const files = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);
      const content = files.map((file) => file.getFileContent()).join("\n");

      if (factory.supportsPerHookIf) {
        expect(content).toContain("conditional-approve.sh");
        expect(content).toContain("git status");
        return;
      }
      expect(content).not.toContain("conditional-approve.sh");
      const emitsAnyEvent = ["preToolUse", "permissionRequest"].some((event) =>
        (factory.supportedEvents as readonly string[]).includes(event),
      );
      if (emitsAnyEvent) {
        expect(warnLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining('Skipped hook(s) with an "if" condition'),
        );
      }
    },
  );

  it("keeps the hook in a tool-specific override block out of a target without if support", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        version: 1,
        hooks: {},
        codexcli: { hooks: { preToolUse: [conditionalDef, plainDef] } },
      }),
      validate: true,
    });
    const processor = new HooksProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
    const files = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);
    const content = files.map((file) => file.getFileContent()).join("\n");
    expect(content).not.toContain("conditional-approve.sh");
    expect(content).toContain("plain-hook.sh");
  });
});

describe("HooksProcessor matcher-entry when condition", () => {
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

  const conditionalDef = {
    type: "command",
    matcher: "Bash",
    when: { provider: "jetbrains-ai" },
    command: "./when-approve.sh",
  };
  const plainDef = { type: "command", matcher: "Bash", command: "./plain-hook.sh" };

  const generateFor = async (target: HooksProcessorToolTarget, global: boolean) => {
    const warnLogger = createMockLogger();
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        version: 1,
        hooks: {
          preToolUse: [conditionalDef, plainDef],
          permissionRequest: [conditionalDef, plainDef],
        },
      }),
      validate: true,
    });
    const processor = new HooksProcessor({
      logger: warnLogger,
      outputRoot: testDir,
      toolTarget: target,
      global,
    });
    const files = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks]);
    return { content: files.map((file) => file.getFileContent()).join("\n"), warnLogger };
  };

  it.each([...toolHooksFactories.entries()])(
    "never emits a hook without its when condition for %s",
    async (target, factory) => {
      const { content, warnLogger } = await generateFor(target, !factory.meta.supportsProject);

      if (factory.supportsPerHookWhen) {
        expect(content).toContain("when-approve.sh");
        expect(content).toContain("jetbrains-ai");
        return;
      }
      expect(content).not.toContain("when-approve.sh");
      const emitsAnyEvent = ["preToolUse", "permissionRequest"].some((event) =>
        (factory.supportedEvents as readonly string[]).includes(event),
      );
      if (emitsAnyEvent) {
        expect(warnLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining('Skipped hook(s) with a "when" condition'),
        );
      }
    },
  );

  it.each(["claudecode", "cursor", "copilot"] as const)(
    "skips the when-scoped hook but keeps the plain one for %s",
    async (target) => {
      const { content, warnLogger } = await generateFor(target, false);
      expect(content).not.toContain("when-approve.sh");
      expect(content).toContain("plain-hook.sh");
      expect(warnLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Skipped hook(s) with a "when" condition for ${target}`),
      );
    },
  );

  it("only junie declares when support", () => {
    const supporting = [...toolHooksFactories.entries()]
      .filter(([, factory]) => factory.supportsPerHookWhen)
      .map(([target]) => target);
    expect(supporting).toEqual(["junie"]);
  });
});

describe("toolHooksFactories capability table", () => {
  // Pins every capability the processor reads (events, hook types, matcher
  // support, override-block handling, scope/import support) so a refactor of
  // where these values come from cannot change any of them.
  const expected = new Map<string, Record<string, unknown>>([
    [
      "amp",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: false },
        supportedEvents: AMP_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        matcherEvents: ["preToolUse", "postToolUse"],
        dropsUnknownOverrideEvents: true,
        overrideOnlyEvents: AMP_OVERRIDE_ONLY_HOOK_EVENTS,
      },
    ],
    [
      "antigravity-cli",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: ANTIGRAVITY_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsPerHookArgs: true,
        supportsMatcher: true,
        toolToCanonicalEventNames: ANTIGRAVITY_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "antigravity-ide",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: ANTIGRAVITY_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsPerHookArgs: true,
        supportsMatcher: true,
        toolToCanonicalEventNames: ANTIGRAVITY_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "antigravity-plugin",
      {
        meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
        supportedEvents: ANTIGRAVITY_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsPerHookArgs: true,
        supportsMatcher: true,
        toolToCanonicalEventNames: ANTIGRAVITY_TO_CANONICAL_EVENT_NAMES,
        unsupportedEventNotes: { beforeSubmitPrompt: ANTIGRAVITY_PLUGIN_PORTABLE_HOOKS_NOTE },
      },
    ],
    [
      "cursor",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: CURSOR_HOOK_EVENTS,
        supportedHookTypes: ["command", "prompt"],
        supportsMatcher: true,
      },
    ],
    [
      "claudecode",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: CLAUDE_HOOK_EVENTS,
        supportedHookTypes: ["command", "prompt", "http", "mcp_tool", "agent"],
        supportsPerHookArgs: true,
        keepsTildeOfArgsHooks: "always",
        supportsMatcher: true,
        supportsPerHookIf: true,
        toolToCanonicalEventNames: CLAUDE_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "claudecode-plugin",
      {
        meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
        supportedEvents: CLAUDE_HOOK_EVENTS,
        supportedHookTypes: ["command", "prompt", "http", "mcp_tool", "agent"],
        supportsPerHookArgs: true,
        keepsTildeOfArgsHooks: "always",
        supportsMatcher: true,
        supportsPerHookIf: true,
        toolToCanonicalEventNames: CLAUDE_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "codebuddy",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: CODEBUDDY_HOOK_EVENTS,
        supportedHookTypes: ["command", "http", "prompt", "agent"],
        supportsMatcher: true,
        matcherEvents: CODEBUDDY_MATCHER_HOOK_EVENTS,
        toolToCanonicalEventNames: CODEBUDDY_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "codebuff",
      {
        meta: { supportsProject: false, supportsGlobal: true, supportsImport: true },
        supportedEvents: CODEBUFF_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        dropsUnknownOverrideEvents: true,
        toolToCanonicalEventNames: CODEBUFF_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "codewhale",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: CODEWHALE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        matcherEvents: CODEWHALE_MATCHER_HOOK_EVENTS,
        normalizeOverrideHooks: expect.any(Function),
      },
    ],
    [
      "codexcli",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: CODEXCLI_HOOK_EVENTS,
        supportedHookTypes: ["command", "mcp_tool"],
        supportsCommandWindows: true,
        supportsMatcher: true,
        toolToCanonicalEventNames: CODEXCLI_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "codexcli-plugin",
      {
        meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
        supportedEvents: CODEXCLI_HOOK_EVENTS,
        supportedHookTypes: ["command", "mcp_tool"],
        supportsCommandWindows: true,
        supportsMatcher: true,
        toolToCanonicalEventNames: CODEXCLI_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "openbitfun",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: OPENBITFUN_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsCommandWindows: true,
        supportsMatcher: true,
        toolToCanonicalEventNames: OPENBITFUN_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "openhands",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: OPENHANDS_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        toolToCanonicalEventNames: OPENHANDS_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "commandcode",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: COMMANDCODE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        matcherEvents: ["preToolUse", "postToolUse"],
        toolToCanonicalEventNames: COMMANDCODE_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "copilot",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: COPILOT_HOOK_EVENTS,
        supportedHookTypes: ["command", "http"],
        supportsMatcher: true,
        matcherEvents: COPILOT_MATCHER_HOOK_EVENTS,
      },
    ],
    [
      "copilotcli",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: COPILOTCLI_HOOK_EVENTS,
        supportedHookTypes: ["command", "prompt", "http"],
        supportsPerHookArgs: true,
        supportsMatcher: true,
      },
    ],
    [
      "copilotcli-plugin",
      {
        meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
        supportedEvents: COPILOTCLI_HOOK_EVENTS,
        supportedHookTypes: ["command", "prompt", "http"],
        supportsPerHookArgs: true,
        supportsMatcher: true,
      },
    ],
    [
      "kilo",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: false },
        supportedEvents: KILO_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        matcherEvents: OPENCODE_MATCHER_HOOK_EVENTS,
        dropsUnknownOverrideEvents: true,
      },
    ],
    [
      "mimocode",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: false },
        supportedEvents: OPENCODE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        matcherEvents: OPENCODE_MATCHER_HOOK_EVENTS,
        dropsUnknownOverrideEvents: true,
      },
    ],
    [
      "opencode",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: false },
        supportedEvents: OPENCODE_V2_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        matcherEvents: OPENCODE_V2_MATCHER_HOOK_EVENTS,
        dropsUnknownOverrideEvents: true,
      },
    ],
    [
      "opencodev1",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: false },
        supportedEvents: OPENCODE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        matcherEvents: OPENCODE_MATCHER_HOOK_EVENTS,
        dropsUnknownOverrideEvents: true,
      },
    ],
    [
      "pi",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: false },
        supportedEvents: PI_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsPerHookArgs: true,
        startsArgsHooksVerbatim: true,
        supportsMatcher: true,
        dropsUnknownOverrideEvents: true,
      },
    ],
    [
      "omp",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: false },
        supportedEvents: OMP_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsPerHookArgs: true,
        startsArgsHooksVerbatim: true,
        supportsMatcher: true,
        dropsUnknownOverrideEvents: true,
      },
    ],
    [
      "gajaecode",
      {
        meta: { supportsProject: false, supportsGlobal: true, supportsImport: false },
        supportedEvents: GAJAECODE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsPerHookArgs: true,
        startsArgsHooksVerbatim: true,
        supportsMatcher: true,
        dropsUnknownOverrideEvents: true,
      },
    ],
    [
      "dsh",
      {
        meta: { supportsProject: false, supportsGlobal: true, supportsImport: false },
        supportedEvents: DSH_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        matcherEvents: DSH_MATCHER_HOOK_EVENTS,
        dropsUnknownOverrideEvents: true,
      },
    ],
    [
      "factorydroid",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: FACTORYDROID_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsCommandRegex: true,
        supportsMatcher: true,
        toolToCanonicalEventNames: FACTORYDROID_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "freehand",
      {
        meta: { supportsProject: false, supportsGlobal: true, supportsImport: true },
        supportedEvents: FREEHAND_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        matcherEvents: FREEHAND_MATCHER_HOOK_EVENTS,
        dropsUnknownOverrideEvents: true,
      },
    ],
    [
      "fx",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: FX_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsPerHookArgs: true,
        startsArgsHooksVerbatim: true,
        supportsMatcher: true,
        matcherEvents: FX_MATCHER_HOOK_EVENTS,
        toolToCanonicalEventNames: FX_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "cline",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: false },
        supportedEvents: CLINE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: false,
        dropsUnknownOverrideEvents: true,
      },
    ],
    [
      "goose",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: GOOSE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        toolToCanonicalEventNames: GOOSE_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "hermesagent",
      {
        meta: { supportsProject: false, supportsGlobal: true, supportsImport: true },
        supportedEvents: HERMESAGENT_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
      },
    ],
    [
      "jcode",
      {
        meta: { supportsProject: false, supportsGlobal: true, supportsImport: true },
        supportedEvents: JCODE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        dropsUnknownOverrideEvents: true,
        overrideOnlyEvents: JCODE_NATIVE_ONLY_HOOK_EVENTS,
      },
    ],
    [
      "kimchi",
      {
        meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
        supportedEvents: KIMCHI_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsCommandWindows: true,
        supportsMatcher: true,
        matcherEvents: KIMCHI_MATCHER_HOOK_EVENTS,
        toolToCanonicalEventNames: KIMCHI_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "kimi-code",
      {
        meta: { supportsProject: false, supportsGlobal: true, supportsImport: true },
        supportedEvents: KIMI_CODE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
      },
    ],
    [
      "kimi-code-plugin",
      {
        meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
        supportedEvents: KIMI_CODE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
      },
    ],
    [
      "deepagents",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: DEEPAGENTS_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        dropsUnknownOverrideEvents: true,
      },
    ],
    [
      "deepcode",
      {
        meta: { supportsProject: false, supportsGlobal: true, supportsImport: true },
        supportedEvents: DEEPCODE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        matcherEvents: [
          "preToolUse",
          "postToolUse",
          "permissionRequest",
          "sessionStart",
          "sessionEnd",
          "preCompact",
          "postCompact",
          "subagentStart",
        ],
        toolToCanonicalEventNames: DEEPCODE_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "kiro",
      {
        meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
        supportedEvents: KIRO_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
      },
    ],
    [
      "kiro-cli",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: KIRO_IDE_HOOK_EVENTS,
        supportedHookTypes: ["command", "prompt"],
        supportsMatcher: true,
        supportsPerHookEnabled: true,
        supportsPerHookConfirm: true,
        supportsPerHookSessionTypes: true,
      },
    ],
    [
      "kiro-ide",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: KIRO_IDE_HOOK_EVENTS,
        supportedHookTypes: ["command", "prompt"],
        supportsMatcher: true,
        supportsPerHookEnabled: true,
        supportsPerHookConfirm: true,
        supportsPerHookSessionTypes: true,
      },
    ],
    [
      "lettacode",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: LETTACODE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        matcherEvents: ["preToolUse", "postToolUse", "postToolUseFailure", "permissionRequest"],
        toolToCanonicalEventNames: LETTACODE_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "devin",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: DEVIN_HOOK_EVENTS,
        supportedHookTypes: ["command", "prompt"],
        supportsMatcher: true,
        toolToCanonicalEventNames: DEVIN_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "devin-plugin",
      {
        meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
        supportedEvents: DEVIN_HOOK_EVENTS,
        supportedHookTypes: ["command", "prompt"],
        supportsMatcher: true,
        toolToCanonicalEventNames: DEVIN_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "augmentcode",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: AUGMENTCODE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsPerHookArgs: true,
        keepsTildeOfArgsHooks: "non-empty",
        supportsMatcher: true,
        toolToCanonicalEventNames: AUGMENTCODE_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "augmentcode-plugin",
      {
        meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
        supportedEvents: AUGMENTCODE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsPerHookArgs: true,
        supportsMatcher: true,
        toolToCanonicalEventNames: AUGMENTCODE_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "bob",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: BOB_HOOK_EVENTS,
        supportedHookTypes: ["command", "http"],
        supportsMatcher: true,
        matcherEvents: ["sessionStart", "preToolUse", "postToolUse", "preCompact", "postCompact"],
        dropsUnknownOverrideEvents: true,
        overrideOnlyEvents: [
          "SessionStart",
          "UserPromptSubmit",
          "PreToolUse",
          "PostToolUse",
          "PreCompact",
          "PostCompact",
          "Stop",
          "SessionEnd",
          "PermissionRequest",
          "Notification",
          "PermissionResolved",
        ],
        overrideOptIn: {
          events: {
            sessionEnd: "SessionEnd",
            permissionRequest: "PermissionRequest",
            notification: "Notification",
          },
          note: "They need Bob Shell 2.1.0 or later, and an older Bob Shell ignores the whole hooks block of a settings file that names them.",
        },
        toolToCanonicalEventNames: BOB_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "continue",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: CONTINUE_HOOK_EVENTS,
        supportedHookTypes: ["command", "http", "prompt", "agent"],
        supportsMatcher: true,
        matcherEvents: [
          "preToolUse",
          "postToolUse",
          "postToolUseFailure",
          "permissionRequest",
          "sessionStart",
          "sessionEnd",
          "notification",
          "subagentStart",
          "subagentStop",
          "preCompact",
          "configChange",
        ],
        toolToCanonicalEventNames: CONTINUE_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "cortexcode",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: CORTEXCODE_HOOK_EVENTS,
        supportedHookTypes: ["command", "prompt"],
        supportsPerHookEnabled: true,
        supportsMatcher: true,
        matcherEvents: [
          "preToolUse",
          "postToolUse",
          "permissionRequest",
          "sessionStart",
          "sessionEnd",
          "preCompact",
          "subagentStop",
          "notification",
          "setup",
        ],
        toolToCanonicalEventNames: CORTEXCODE_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "junie",
      {
        meta: { supportsProject: false, supportsGlobal: true, supportsImport: true },
        supportedEvents: JUNIE_HOOK_EVENTS,
        supportedHookTypes: ["command", "model"],
        supportsPerHookWhen: true,
        supportsMatcher: true,
        toolToCanonicalEventNames: JUNIE_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "gitlabduo",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: GITLABDUO_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        toolToCanonicalEventNames: GITLABDUO_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "tabnine",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: TABNINE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
      },
    ],
    [
      "trae",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: TRAE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        matcherEvents: ["preToolUse", "postToolUse", "notification"],
        toolToCanonicalEventNames: TRAE_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "vibe",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: VIBE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        dropsUnknownOverrideEvents: true,
      },
    ],
    [
      "vibe-plugin",
      {
        meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
        supportedEvents: VIBE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        dropsUnknownOverrideEvents: true,
      },
    ],
    [
      "pool",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: POOL_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
      },
    ],
    [
      "qoder",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: QODER_HOOK_EVENTS,
        supportedHookTypes: ["command", "http", "prompt", "agent"],
        supportsPerHookArgs: true,
        supportsMatcher: true,
        supportsPerHookIf: true,
        matcherEvents: [
          "sessionStart",
          "sessionEnd",
          "preToolUse",
          "postToolUse",
          "postToolUseFailure",
          "stopFailure",
          "subagentStart",
          "subagentStop",
          "preCompact",
          "postCompact",
          "notification",
          "configChange",
          "instructionsLoaded",
          "fileChanged",
          "elicitation",
          "elicitationResult",
          "permissionRequest",
          "permissionDenied",
          "setup",
          "preModelSwitch",
          "postModelSwitch",
          "queryEnd",
        ],
        toolToCanonicalEventNames: QODER_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "qodercn",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: QODER_HOOK_EVENTS,
        supportedHookTypes: ["command", "http", "prompt", "agent"],
        supportsPerHookArgs: true,
        supportsMatcher: true,
        supportsPerHookIf: true,
        matcherEvents: [
          "sessionStart",
          "sessionEnd",
          "preToolUse",
          "postToolUse",
          "postToolUseFailure",
          "stopFailure",
          "subagentStart",
          "subagentStop",
          "preCompact",
          "postCompact",
          "notification",
          "configChange",
          "instructionsLoaded",
          "fileChanged",
          "elicitation",
          "elicitationResult",
          "permissionRequest",
          "permissionDenied",
          "setup",
          "preModelSwitch",
          "postModelSwitch",
          "queryEnd",
        ],
        toolToCanonicalEventNames: QODER_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "qwencode",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: QWENCODE_HOOK_EVENTS,
        supportedHookTypes: ["command", "prompt", "http", "function"],
        supportsPerHookArgs: true,
        keepsTildeOfArgsHooks: "always",
        supportsMatcher: true,
        supportsPerHookIf: true,
        supportsPerHookEnabled: true,
      },
    ],
    [
      "reasonix",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: REASONIX_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        dropsUnknownOverrideEvents: true,
      },
    ],
    [
      "grokbuild",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: GROKBUILD_HOOK_EVENTS,
        supportedHookTypes: ["command", "http", "prompt"],
        supportsPerHookArgs: true,
        keepsTildeOfArgsHooks: "always",
        supportsMatcher: true,
        toolToCanonicalEventNames: GROKBUILD_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "crush",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: CRUSH_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
      },
    ],
    [
      "zcode",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: ZCODE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        supportsPerHookEnabled: true,
        toolToCanonicalEventNames: ZCODE_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "zcode-plugin",
      {
        meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
        supportedEvents: ZCODE_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsMatcher: true,
        supportsPerHookEnabled: true,
        toolToCanonicalEventNames: ZCODE_TO_CANONICAL_EVENT_NAMES,
      },
    ],
    [
      "zero",
      {
        meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
        supportedEvents: ZERO_HOOK_EVENTS,
        supportedHookTypes: ["command"],
        supportsPerHookArgs: true,
        startsArgsHooksVerbatim: true,
        supportsMatcher: true,
        matcherEvents: ZERO_MATCHER_EVENTS,
        dropsUnknownOverrideEvents: true,
        supportsPerHookEnabled: true,
      },
    ],
  ]);

  it("lists the targets in the same order", () => {
    expect([...toolHooksFactories.keys()]).toEqual([...expected.keys()]);
  });

  it.each([...expected.entries()])("pins the capabilities of %s", (target, capabilities) => {
    const { class: _class, ...actual } = toolHooksFactories.get(target as never)!;
    expect(actual).toStrictEqual({
      ...capabilities,
      // Every target on the shared converter reads native override keys as canonical ones.
      ...(Object.hasOwn(capabilities as object, "toolToCanonicalEventNames") && {
        normalizeOverrideHooks: expect.any(Function),
      }),
    });
  });
});
