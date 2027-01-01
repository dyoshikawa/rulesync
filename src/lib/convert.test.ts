import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ChecksProcessor } from "../features/checks/checks-processor.js";
import { CommandsProcessor } from "../features/commands/commands-processor.js";
import { HooksProcessor } from "../features/hooks/hooks-processor.js";
import { IgnoreProcessor } from "../features/ignore/ignore-processor.js";
import { McpProcessor } from "../features/mcp/mcp-processor.js";
import { PermissionsProcessor } from "../features/permissions/permissions-processor.js";
import { RulesProcessor } from "../features/rules/rules-processor.js";
import { SkillsProcessor } from "../features/skills/skills-processor.js";
import { SubagentsProcessor } from "../features/subagents/subagents-processor.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { writeFileContent } from "../utils/file.js";
import { convertFromTool } from "./convert.js";

const logger = createMockLogger();

const createMockProcessor = () => ({
  loadToolFiles: vi.fn().mockResolvedValue([{ file: "tool" }]),
  convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([{ file: "rulesync" }]),
  convertRulesyncFilesToToolFiles: vi
    .fn()
    .mockResolvedValue([{ file: "dest-tool", getClaimedDirPaths: () => [] }]),
  writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
});

const createMockSkillsProcessor = () => ({
  loadToolDirs: vi.fn().mockResolvedValue([{ dir: "tool" }]),
  convertToolDirsToRulesyncDirs: vi.fn().mockResolvedValue([{ dir: "rulesync" }]),
  convertRulesyncDirsToToolDirs: vi
    .fn()
    .mockResolvedValue([{ dir: "dest-tool", getDirPath: () => "dest-tool" }]),
  writeAiDirs: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
});

vi.mock("../features/rules/rules-processor.js");
vi.mock("../features/ignore/ignore-processor.js");
vi.mock("../features/mcp/mcp-processor.js");
vi.mock("../features/subagents/subagents-processor.js");
vi.mock("../features/commands/commands-processor.js");
vi.mock("../features/skills/skills-processor.js");
vi.mock("../features/hooks/hooks-processor.js");
vi.mock("../features/permissions/permissions-processor.js");
vi.mock("../features/checks/checks-processor.js");

describe("convertFromTool", () => {
  let mockConfig: {
    getVerbose: ReturnType<typeof vi.fn>;
    getSilent: ReturnType<typeof vi.fn>;
    getOutputRoots: ReturnType<typeof vi.fn>;
    getFeatures: ReturnType<typeof vi.fn>;
    getFeatureOptions: ReturnType<typeof vi.fn>;
    getGlobal: ReturnType<typeof vi.fn>;
    getInputRoots: ReturnType<typeof vi.fn>;
    getDryRun: ReturnType<typeof vi.fn>;
    isPreviewMode: ReturnType<typeof vi.fn>;
    getFlattenedCommandNaming: ReturnType<typeof vi.fn>;
    getLanguage: ReturnType<typeof vi.fn>;
    getPreserveUnmanagedRuleContent: ReturnType<typeof vi.fn>;
    getPreserveUnownedMcpServers: ReturnType<typeof vi.fn>;
    getPreserveUnownedHooks: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockConfig = {
      getVerbose: vi.fn().mockReturnValue(false),
      getSilent: vi.fn().mockReturnValue(false),
      getOutputRoots: vi.fn().mockReturnValue(["."]),
      getFeatures: vi.fn().mockReturnValue(["rules"]),
      getFeatureOptions: vi.fn().mockReturnValue(undefined),
      getGlobal: vi.fn().mockReturnValue(false),
      getInputRoots: vi.fn().mockReturnValue(["/project/.rulesync"]),
      getDryRun: vi.fn().mockReturnValue(false),
      isPreviewMode: vi.fn().mockReturnValue(false),
      getFlattenedCommandNaming: vi.fn().mockReturnValue("basename"),
      getLanguage: vi.fn().mockReturnValue(undefined),
      getPreserveUnmanagedRuleContent: vi.fn().mockReturnValue(false),
      getPreserveUnownedMcpServers: vi.fn().mockReturnValue(false),
      getPreserveUnownedHooks: vi.fn().mockReturnValue(false),
    };

    vi.mocked(RulesProcessor.getToolTargets).mockReturnValue(["cursor", "claudecode", "copilot"]);
    vi.mocked(IgnoreProcessor.getToolTargets).mockImplementation(({ global = false } = {}) =>
      global ? ["kiro-cli", "kiro-ide"] : ["cursor", "claudecode"],
    );
    vi.mocked(McpProcessor.getToolTargets).mockReturnValue(["cursor", "claudecode", "copilot"]);
    vi.mocked(SubagentsProcessor.getToolTargets).mockReturnValue(["claudecode", "copilot"]);
    vi.mocked(CommandsProcessor.getToolTargets).mockReturnValue(["cursor", "claudecode"]);
    vi.mocked(SkillsProcessor.getToolTargets).mockReturnValue(["claudecode", "cursor"]);
    vi.mocked(HooksProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(PermissionsProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(ChecksProcessor.getToolTargets).mockReturnValue(["cursor", "claudecode"]);

    vi.mocked(RulesProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as RulesProcessor;
    });
    vi.mocked(IgnoreProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as IgnoreProcessor;
    });
    vi.mocked(McpProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as McpProcessor;
    });
    vi.mocked(SubagentsProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as SubagentsProcessor;
    });
    vi.mocked(CommandsProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as CommandsProcessor;
    });
    vi.mocked(SkillsProcessor).mockImplementation(function () {
      return createMockSkillsProcessor() as unknown as SkillsProcessor;
    });
    vi.mocked(HooksProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as HooksProcessor;
    });
    vi.mocked(PermissionsProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as PermissionsProcessor;
    });
    vi.mocked(ChecksProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as ChecksProcessor;
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("validation", () => {
    it.each([
      { env: "KIRO_HOME", fromTool: "cursor" as const, toTools: ["kiro-cli" as const] },
      { env: "CODEX_HOME", fromTool: "cursor" as const, toTools: ["codexcli" as const] },
      { env: "CLAUDE_CONFIG_DIR", fromTool: "cursor" as const, toTools: ["claudecode" as const] },
      {
        env: "CLAUDE_CONFIG_DIR",
        fromTool: "cursor" as const,
        toTools: ["claudecode-legacy" as const],
      },
    ])(
      "should refuse a destination whose $env is inside an input root ($toTools)",
      async ({ env, fromTool, toTools }) => {
        vi.stubEnv("HOME_DIR", "/home/user");
        vi.stubEnv(env, "/project/.rulesync/sub");
        // As the JS API does, the configuration is resolved for the source only.
        mockConfig.getGlobal.mockReturnValue(true);
        try {
          await expect(
            convertFromTool({ logger, config: mockConfig as never, fromTool, toTools }),
          ).rejects.toThrow(new RegExp(`${env} .* overlaps the rulesync input root`));
          expect(RulesProcessor).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllEnvs();
        }
      },
    );

    it.each([
      { fromTool: "claudecode-plugin" as const, toTools: ["cursor" as const] },
      { fromTool: "cursor" as const, toTools: ["antigravity-plugin" as const] },
    ])("should reject plugin packaging targets", async ({ fromTool, toTools }) => {
      await expect(
        convertFromTool({
          logger,
          config: mockConfig as never,
          fromTool,
          toTools,
        }),
      ).rejects.toThrow(/Plugin packaging target .* is not supported by convert/);
      expect(RulesProcessor).not.toHaveBeenCalled();
    });
  });

  describe("rules feature", () => {
    it("should convert rules from source to destinations", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode", "copilot"],
      });

      // One write per destination
      expect(result.rulesCount).toBe(2);
      // Instantiated once for source + once per destination
      expect(RulesProcessor).toHaveBeenCalledTimes(3);
      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ toolTarget: "cursor" }),
      );
      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ toolTarget: "claudecode" }),
      );
      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ toolTarget: "copilot" }),
      );
    });

    it("should pass the configured language to every RulesProcessor so the destination root file carries the block", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.getLanguage.mockReturnValue("ja");

      await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["copilot"],
      });

      // The source processor strips the block on import; the destination
      // processor re-adds it only when it is handed the key.
      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ toolTarget: "cursor", language: "ja" }),
      );
      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ toolTarget: "copilot", language: "ja" }),
      );
    });

    it("should tell the processors that amp shares the output root when it is the source or a destination", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      vi.mocked(RulesProcessor.getToolTargets).mockReturnValue(["cursor", "agentsmd", "amp"]);

      for (const [fromTool, toTools, expected] of [
        ["amp", ["agentsmd"], true],
        ["cursor", ["agentsmd", "amp"], true],
        ["cursor", ["agentsmd"], false],
      ] as const) {
        vi.mocked(RulesProcessor).mockClear();
        await convertFromTool({
          logger,
          config: mockConfig as never,
          fromTool,
          toTools: [...toTools],
        });
        expect(RulesProcessor).toHaveBeenCalledWith(
          expect.objectContaining({ toolTarget: "agentsmd", sharesOutputRootWithAmp: expected }),
        );
      }
    });

    it("should tell the processors claudecode writes .claude/rules/ when it is the source or a destination", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      vi.mocked(RulesProcessor.getToolTargets).mockReturnValue(["cursor", "claudecode", "amp"]);

      await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode", "amp"],
      });
      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ toolTarget: "amp", claudecodeRulesCoTarget: {} }),
      );

      vi.mocked(RulesProcessor).mockClear();
      await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "claudecode",
        toTools: ["amp"],
      });
      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ toolTarget: "amp", claudecodeRulesCoTarget: {} }),
      );

      vi.mocked(RulesProcessor).mockClear();
      await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["amp"],
      });
      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ toolTarget: "amp", claudecodeRulesCoTarget: undefined }),
      );
    });

    it("should keep amp's copies when another tool shares its rule paths or the root is not the project root", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      vi.mocked(RulesProcessor.getToolTargets).mockReturnValue(["agentsmd", "claudecode", "amp"]);
      vi.mocked(RulesProcessor.sharesProjectRulePaths).mockImplementation(
        ({ toolTarget, otherTarget }) => toolTarget === "amp" && otherTarget === "agentsmd",
      );

      await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "claudecode",
        toTools: ["agentsmd", "amp"],
      });
      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ toolTarget: "amp", claudecodeRulesCoTarget: undefined }),
      );
      vi.mocked(RulesProcessor.sharesProjectRulePaths).mockReset();

      vi.mocked(RulesProcessor).mockClear();
      mockConfig.getOutputRoots.mockReturnValue(["packages/app"]);
      await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "claudecode",
        toTools: ["amp"],
      });
      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ toolTarget: "amp", claudecodeRulesCoTarget: undefined }),
      );
    });

    it("should return 0 when feature not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(result.rulesCount).toBe(0);
      expect(RulesProcessor).not.toHaveBeenCalled();
    });

    it("should skip when source tool is unsupported", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      vi.mocked(RulesProcessor.getToolTargets).mockReturnValue(["claudecode"]);

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(result.rulesCount).toBe(0);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Source tool 'cursor' does not support feature 'rules'"),
      );
    });

    it("should skip unsupported destinations with a warning", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      vi.mocked(RulesProcessor.getToolTargets).mockReturnValue(["cursor", "claudecode"]);

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode", "copilot"],
      });

      expect(result.rulesCount).toBe(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Destination tool 'copilot' does not support feature 'rules'"),
      );
    });

    it("should return 0 when source has no tool files", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);

      const mockProc = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        convertToolFilesToRulesyncFiles: vi.fn(),
        convertRulesyncFilesToToolFiles: vi.fn(),
        writeAiFiles: vi.fn(),
      };
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return mockProc as unknown as RulesProcessor;
      });

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(result.rulesCount).toBe(0);
      expect(mockProc.convertToolFilesToRulesyncFiles).not.toHaveBeenCalled();
    });
  });

  describe("ignore feature", () => {
    it("should skip global ignore conversion for unsupported targets", async () => {
      mockConfig.getFeatures.mockReturnValue(["ignore"]);
      mockConfig.getGlobal.mockReturnValue(true);

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(result.ignoreCount).toBe(0);
      expect(IgnoreProcessor).not.toHaveBeenCalled();
    });

    it("should convert Kiro ignore files in global mode", async () => {
      mockConfig.getFeatures.mockReturnValue(["ignore"]);
      mockConfig.getGlobal.mockReturnValue(true);

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "kiro-cli",
        toTools: ["kiro-ide"],
      });

      expect(result.ignoreCount).toBe(1);
      expect(IgnoreProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          global: true,
        }),
      );
    });

    it("should convert ignore files from source to destination", async () => {
      mockConfig.getFeatures.mockReturnValue(["ignore"]);

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(result.ignoreCount).toBe(1);
    });
  });

  describe("mcp feature", () => {
    it("should convert mcp from source to multiple destinations", async () => {
      mockConfig.getFeatures.mockReturnValue(["mcp"]);

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode", "copilot"],
      });

      expect(result.mcpCount).toBe(2);
    });

    it("should pass the configured preserveUnownedMcpServers to McpProcessor", async () => {
      mockConfig.getFeatures.mockReturnValue(["mcp"]);
      mockConfig.getPreserveUnownedMcpServers.mockReturnValue(true);

      await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      const calls = vi.mocked(McpProcessor).mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      for (const [options] of calls) {
        expect(options).toEqual(expect.objectContaining({ preserveUnownedMcpServers: true }));
      }
    });
  });

  describe("commands feature", () => {
    it("should convert commands excluding simulated targets", async () => {
      mockConfig.getFeatures.mockReturnValue(["commands"]);

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(result.commandsCount).toBe(1);
      expect(CommandsProcessor.getToolTargets).toHaveBeenCalledWith({
        global: false,
        includeSimulated: false,
      });
    });

    it("should pass the configured flattenedCommandNaming to CommandsProcessor", async () => {
      mockConfig.getFeatures.mockReturnValue(["commands"]);
      mockConfig.getFlattenedCommandNaming.mockReturnValue("path");

      await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(CommandsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ flattenedCommandNaming: "path" }),
      );
    });

    it("should pass the destination targets that generate commands as runToolTargets", async () => {
      // Zed defers to an Antigravity target writing the same `.agents/skills/`
      // file, so each destination processor must know the others.
      mockConfig.getFeatures.mockReturnValue(["commands"]);
      vi.mocked(CommandsProcessor.getToolTargets).mockReturnValue([
        "cursor",
        "zed",
        "antigravity-ide",
      ]);

      await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        // `codexcli` is not a commands target in this mock, so it is left out.
        toTools: ["zed", "antigravity-ide", "codexcli"],
      });

      expect(CommandsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ toolTarget: "zed", runToolTargets: ["zed", "antigravity-ide"] }),
      );
      expect(CommandsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          toolTarget: "antigravity-ide",
          runToolTargets: ["zed", "antigravity-ide"],
        }),
      );
    });
  });

  describe("skills feature", () => {
    it("should warn once about a skill written to the directory of a converted command", async () => {
      mockConfig.getFeatures.mockReturnValue(["commands", "skills"]);
      const skillDir = join("root", ".agents", "skills", "deploy");
      vi.mocked(CommandsProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([{}]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([{}]),
          convertRulesyncFilesToToolFiles: vi
            .fn()
            .mockResolvedValue([{ getClaimedDirPaths: () => [skillDir] }]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
        } as unknown as CommandsProcessor;
      });
      vi.mocked(SkillsProcessor).mockImplementation(function () {
        return {
          loadToolDirs: vi.fn().mockResolvedValue([{}]),
          convertToolDirsToRulesyncDirs: vi.fn().mockResolvedValue([{}]),
          convertRulesyncDirsToToolDirs: vi
            .fn()
            .mockResolvedValue([{ getDirPath: () => skillDir }]),
          writeAiDirs: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
        } as unknown as SkillsProcessor;
      });
      const warn = vi.spyOn(logger, "warn");

      await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(
        warn.mock.calls
          .flat()
          .filter((message) => String(message).startsWith("A command and a skill")),
      ).toHaveLength(1);
    });

    it("should convert skill directories", async () => {
      mockConfig.getFeatures.mockReturnValue(["skills"]);

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(result.skillsCount).toBe(1);
    });

    it("should return 0 when source has no skill dirs", async () => {
      mockConfig.getFeatures.mockReturnValue(["skills"]);

      const mockProc = {
        loadToolDirs: vi.fn().mockResolvedValue([]),
        convertToolDirsToRulesyncDirs: vi.fn(),
        convertRulesyncDirsToToolDirs: vi.fn(),
        writeAiDirs: vi.fn(),
      };
      vi.mocked(SkillsProcessor).mockImplementation(function () {
        return mockProc as unknown as SkillsProcessor;
      });

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(result.skillsCount).toBe(0);
      expect(mockProc.convertToolDirsToRulesyncDirs).not.toHaveBeenCalled();
    });
  });

  describe("hooks feature", () => {
    it("should warn and skip when source tool is not importable", async () => {
      mockConfig.getFeatures.mockReturnValue(["hooks"]);
      vi.mocked(HooksProcessor.getToolTargets).mockImplementation((opts) => {
        if (opts && "importOnly" in opts && opts.importOnly) {
          return ["claudecode"];
        }
        return ["claudecode", "opencode"];
      });

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "opencode",
        toTools: ["claudecode"],
      });

      expect(result.hooksCount).toBe(0);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Conversion from opencode hooks is not supported"),
      );
    });

    it("should pass the configured preserveUnownedHooks to HooksProcessor", async () => {
      mockConfig.getFeatures.mockReturnValue(["hooks"]);
      mockConfig.getPreserveUnownedHooks.mockReturnValue(true);
      vi.mocked(HooksProcessor.getToolTargets).mockReturnValue(["claudecode", "codexcli"]);

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "claudecode",
        toTools: ["codexcli"],
      });

      expect(result.hooksCount).toBe(1);
      const calls = vi.mocked(HooksProcessor).mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      for (const [options] of calls) {
        expect(options).toEqual(expect.objectContaining({ preserveUnownedHooks: true }));
      }
    });
  });

  describe("permissions feature", () => {
    it("should convert permissions when source is importable", async () => {
      mockConfig.getFeatures.mockReturnValue(["permissions"]);
      vi.mocked(PermissionsProcessor.getToolTargets).mockReturnValue(["claudecode"]);

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "claudecode",
        toTools: ["claudecode"],
      });

      expect(result.permissionsCount).toBe(1);
    });
  });

  describe("unread opencode.json", () => {
    it.each([false, true])("warns once per convert (global: %s)", async (global) => {
      const { testDir, cleanup } = await setupTestDirectory();
      try {
        const dir = global ? join(testDir, ".config", "opencode") : testDir;
        await writeFileContent(join(dir, "opencode.json"), '{ "permission": { "bash": "deny" } }');
        await writeFileContent(join(dir, "opencode.jsonc"), '{ "model": "a/b" }');
        vi.mocked(McpProcessor.getToolTargets).mockReturnValue(["opencode", "claudecode"]);
        vi.mocked(PermissionsProcessor.getToolTargets).mockReturnValue(["opencode", "claudecode"]);
        mockConfig.getFeatures.mockReturnValue(["mcp", "permissions"]);
        mockConfig.getOutputRoots.mockReturnValue([testDir]);
        mockConfig.getGlobal.mockReturnValue(global);

        await convertFromTool({
          logger,
          config: mockConfig as never,
          fromTool: "opencode",
          toTools: ["claudecode"],
        });

        const warnings = vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
        expect(warnings.filter((message) => message.includes("left out"))).toEqual([
          expect.stringContaining('These keys are left out: "permission".'),
        ]);
        expect(warnings.find((message) => message.includes("left out"))).toContain(
          "is not converted",
        );
      } finally {
        await cleanup();
      }
    });
  });

  describe("dryRun propagation", () => {
    it("should forward preview mode from config to destination processors", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.isPreviewMode.mockReturnValue(true);

      await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ toolTarget: "claudecode", dryRun: true }),
      );
      // Source processor must never run in dry-run mode — it only reads
      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ toolTarget: "cursor", dryRun: false }),
      );
    });
  });

  describe("global mode", () => {
    it("should pass global flag to processors", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.getGlobal.mockReturnValue(true);

      await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(RulesProcessor).toHaveBeenCalledWith(expect.objectContaining({ global: true }));
      expect(RulesProcessor.getToolTargets).toHaveBeenCalledWith({ global: true });
    });
  });

  describe("outputRoot handling", () => {
    it("should fall back to '.' when outputRoots is empty", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.getOutputRoots.mockReturnValue([]);

      await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(RulesProcessor).toHaveBeenCalledWith(expect.objectContaining({ outputRoot: "." }));
    });
  });

  describe("checks feature", () => {
    it("should convert check files", async () => {
      mockConfig.getFeatures.mockReturnValue(["checks"]);

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(result.checksCount).toBe(1);
    });

    it("should return 0 when source has no check files", async () => {
      mockConfig.getFeatures.mockReturnValue(["checks"]);

      const mockProc = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        convertToolFilesToRulesyncFiles: vi.fn(),
        convertRulesyncFilesToToolFiles: vi.fn(),
        writeAiFiles: vi.fn(),
      };
      vi.mocked(ChecksProcessor).mockImplementation(function () {
        return mockProc as unknown as ChecksProcessor;
      });

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(result.checksCount).toBe(0);
      expect(mockProc.convertToolFilesToRulesyncFiles).not.toHaveBeenCalled();
    });
  });

  describe("all features combined", () => {
    it("should return empty result when no features are enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await convertFromTool({
        logger,
        config: mockConfig as never,
        fromTool: "cursor",
        toTools: ["claudecode"],
      });

      expect(result.rulesCount).toBe(0);
      expect(result.ignoreCount).toBe(0);
      expect(result.mcpCount).toBe(0);
      expect(result.commandsCount).toBe(0);
      expect(result.subagentsCount).toBe(0);
      expect(result.skillsCount).toBe(0);
      expect(result.hooksCount).toBe(0);
      expect(result.permissionsCount).toBe(0);
      expect(result.checksCount).toBe(0);
    });
  });
});
