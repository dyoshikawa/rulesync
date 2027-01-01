import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ConfigResolver } from "../config/config-resolver.js";
import {
  RULESYNC_HOOKS_LEGACY_RELATIVE_FILE_PATH,
  RULESYNC_MCP_LEGACY_RELATIVE_FILE_PATH,
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_PERMISSIONS_LEGACY_RELATIVE_FILE_PATH,
  RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { ChecksProcessor } from "../features/checks/checks-processor.js";
import { CommandsProcessor } from "../features/commands/commands-processor.js";
import { HermesagentHooks } from "../features/hooks/hermesagent-hooks.js";
import { HooksProcessor } from "../features/hooks/hooks-processor.js";
import { RulesyncHooks } from "../features/hooks/rulesync-hooks.js";
import { IgnoreProcessor } from "../features/ignore/ignore-processor.js";
import { RulesyncIgnore } from "../features/ignore/rulesync-ignore.js";
import { McpProcessor } from "../features/mcp/mcp-processor.js";
import { RulesyncMcp } from "../features/mcp/rulesync-mcp.js";
import { PermissionsProcessor } from "../features/permissions/permissions-processor.js";
import { RulesyncPermissions } from "../features/permissions/rulesync-permissions.js";
import { RulesProcessor } from "../features/rules/rules-processor.js";
import { SkillsProcessor } from "../features/skills/skills-processor.js";
import { SubagentsProcessor } from "../features/subagents/subagents-processor.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { PACKAGING_TOOL_TARGETS } from "../types/tool-targets.js";
import { ensureDir, readFileContent, toPosixPath, writeFileContent } from "../utils/file.js";
import { assertPluginRootSafe } from "../utils/plugin-root.js";
import { importFromTool } from "./import.js";

const logger = createMockLogger();

/** A converted rulesync file or directory whose writes are only counted. */
const createStubRulesyncItem = (label: string) => ({
  label,
  withOutputRoot() {
    return this;
  },
});

const createMockProcessor = ({
  convertedFiles = [createStubRulesyncItem("rulesync")],
}: { convertedFiles?: unknown[] } = {}) => ({
  loadToolFiles: vi.fn().mockResolvedValue([{ file: "tool" }]),
  convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue(convertedFiles),
  writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
  warnForFoldImportDuplicationRisk: vi.fn().mockResolvedValue(undefined),
  dropImportsDuplicatingSourceRules: vi.fn().mockImplementation(async (files: unknown[]) => files),
});

const createMockSkillsProcessor = () => ({
  loadToolDirs: vi.fn().mockResolvedValue([{ dir: "tool" }]),
  convertToolDirsToRulesyncDirs: vi.fn().mockResolvedValue([createStubRulesyncItem("rulesync")]),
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
vi.mock("../utils/plugin-root.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/plugin-root.js")>();
  return {
    ...actual,
    assertPluginRootSafe: vi.fn(),
  };
});

describe("importFromTool", () => {
  let mockConfig: {
    getVerbose: ReturnType<typeof vi.fn>;
    getSilent: ReturnType<typeof vi.fn>;
    getOutputRoots: ReturnType<typeof vi.fn>;
    getFeatures: ReturnType<typeof vi.fn>;
    getFeatureOptions: ReturnType<typeof vi.fn>;
    getConfigFileFeatureOptions: ReturnType<typeof vi.fn>;
    getGlobal: ReturnType<typeof vi.fn>;
    getInputRoots: ReturnType<typeof vi.fn>;
    getFlattenedCommandNaming: ReturnType<typeof vi.fn>;
    getDeriveSubprojectPathFromGlobs: ReturnType<typeof vi.fn>;
    getPreserveUnmanagedRuleContent: ReturnType<typeof vi.fn>;
    isConfigFileGlobal: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockConfig = {
      getVerbose: vi.fn().mockReturnValue(false),
      getSilent: vi.fn().mockReturnValue(false),
      getOutputRoots: vi.fn().mockReturnValue(["."]),
      getFeatures: vi.fn().mockReturnValue(["rules"]),
      getFeatureOptions: vi.fn().mockReturnValue(undefined),
      getConfigFileFeatureOptions: vi.fn().mockReturnValue(undefined),
      getGlobal: vi.fn().mockReturnValue(false),
      getInputRoots: vi.fn().mockReturnValue(["."]),
      getFlattenedCommandNaming: vi.fn().mockReturnValue("basename"),
      getDeriveSubprojectPathFromGlobs: vi.fn().mockReturnValue(false),
      getPreserveUnmanagedRuleContent: vi.fn().mockReturnValue(false),
      isConfigFileGlobal: vi.fn().mockReturnValue(false),
    };

    vi.mocked(RulesProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(IgnoreProcessor.getToolTargets).mockImplementation(({ global = false } = {}) =>
      global ? ["kiro-cli"] : ["claudecode"],
    );
    vi.mocked(McpProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(SubagentsProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(CommandsProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(SkillsProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(HooksProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(PermissionsProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(ChecksProcessor.getToolTargets).mockReturnValue(["claudecode"]);

    vi.mocked(RulesProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as RulesProcessor;
    });
    vi.mocked(IgnoreProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as IgnoreProcessor;
    });
    vi.mocked(McpProcessor).mockImplementation(function () {
      return createMockProcessor({
        convertedFiles: [
          new RulesyncMcp({
            relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
            relativeFilePath: "mcp.json",
            fileContent: '{ "mcpServers": {} }',
          }),
        ],
      }) as unknown as McpProcessor;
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
      return createMockProcessor({
        convertedFiles: [
          new RulesyncHooks({
            relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
            relativeFilePath: "hooks.json",
            fileContent: '{ "hooks": {} }',
          }),
        ],
      }) as unknown as HooksProcessor;
    });
    vi.mocked(PermissionsProcessor).mockImplementation(function () {
      return createMockProcessor({
        convertedFiles: [
          new RulesyncPermissions({
            relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
            relativeFilePath: "permissions.json",
            fileContent: '{ "permission": {} }',
          }),
        ],
      }) as unknown as PermissionsProcessor;
    });
    vi.mocked(ChecksProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as ChecksProcessor;
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("packaging targets", () => {
    it.each(PACKAGING_TOOL_TARGETS)(
      "should reject %s in global mode without checking the home directory for symlinks",
      async (tool) => {
        mockConfig.getGlobal.mockReturnValue(true);
        mockConfig.getOutputRoots.mockReturnValue(["/home/user"]);
        mockConfig.getFeatures.mockReturnValue(["rules", "skills"]);
        vi.mocked(RulesProcessor.getToolTargets).mockReturnValue([tool]);
        vi.mocked(SkillsProcessor.getToolTargets).mockReturnValue([tool]);

        await expect(importFromTool({ logger, config: mockConfig as never, tool })).rejects.toThrow(
          `Target '${tool}' is a plugin packaging target and supports only project scope. Re-run without '--global'.`,
        );

        expect(assertPluginRootSafe).not.toHaveBeenCalled();
        expect(RulesProcessor).not.toHaveBeenCalled();
        expect(SkillsProcessor).not.toHaveBeenCalled();
      },
    );

    it.each(PACKAGING_TOOL_TARGETS)(
      "should check the plugin root of %s in project mode",
      async (tool) => {
        mockConfig.getOutputRoots.mockReturnValue(["/plugins/a"]);
        mockConfig.getFeatures.mockReturnValue([]);

        await importFromTool({ logger, config: mockConfig as never, tool });

        expect(assertPluginRootSafe).toHaveBeenCalledWith({
          toolTarget: tool,
          outputRoot: "/plugins/a",
        });
      },
    );
  });

  describe("rules feature", () => {
    it("should import rules when feature is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.rulesCount).toBe(1);
      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
        }),
      );
    });

    it("should return 0 rules when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.rulesCount).toBe(0);
      expect(RulesProcessor).not.toHaveBeenCalled();
    });

    it("should return 0 rules when tool is not supported", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      vi.mocked(RulesProcessor.getToolTargets).mockReturnValue(["cursor"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.rulesCount).toBe(0);
      expect(RulesProcessor).not.toHaveBeenCalled();
    });

    it("should warn about fold-import duplication risk only once tool files were actually found", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.rulesCount).toBe(1);
      const processors = vi.mocked(RulesProcessor).mock.results.map((entry) => entry.value);
      expect(
        processors.some(
          (processor) => processor.warnForFoldImportDuplicationRisk.mock.calls.length > 0,
        ),
      ).toBe(true);
    });

    it("should check fold-import duplication with generate's rules configuration", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.getInputRoots.mockReturnValue([".", "shared"]);
      mockConfig.getDeriveSubprojectPathFromGlobs.mockReturnValue(true);
      mockConfig.getFeatureOptions.mockReturnValue({ includeLocalRoot: false });

      await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      const calls = vi.mocked(RulesProcessor).mock.calls;
      const results = vi.mocked(RulesProcessor).mock.results;
      const checkIndex = results.findIndex(
        (entry) => entry.value.warnForFoldImportDuplicationRisk.mock.calls.length > 0,
      );
      const importIndex = results.findIndex(
        (entry) => entry.value.convertToolFilesToRulesyncFiles.mock.calls.length > 0,
      );
      expect(checkIndex).toBeGreaterThanOrEqual(0);
      expect(importIndex).toBeGreaterThanOrEqual(0);
      expect(calls[checkIndex]?.[0]).toEqual(
        expect.objectContaining({
          inputRoots: [".", "shared"],
          deriveSubprojectPathFromGlobs: true,
          featureOptions: { includeLocalRoot: false },
        }),
      );
      // The processor that imports the files keeps its plain configuration.
      expect(calls[importIndex]?.[0]).not.toHaveProperty("featureOptions");
    });

    it("should keep importing when the duplication check throws", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      const importProcessor = createMockProcessor();
      const failingCheckProcessor = {
        ...createMockProcessor(),
        warnForFoldImportDuplicationRisk: vi.fn().mockRejectedValue(new Error("bad frontmatter")),
      };
      vi.mocked(RulesProcessor)
        .mockImplementationOnce(function () {
          return importProcessor as unknown as RulesProcessor;
        })
        .mockImplementationOnce(function () {
          return failingCheckProcessor as unknown as RulesProcessor;
        });

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.rulesCount).toBe(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("bad frontmatter"));
    });

    it("should import only the tool files the duplicate check keeps", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      const kept = { file: "kept" };
      const importProcessor = {
        ...createMockProcessor(),
        loadToolFiles: vi.fn().mockResolvedValue([kept, { file: "loop.md" }]),
      };
      const checkProcessor = {
        ...createMockProcessor(),
        dropImportsDuplicatingSourceRules: vi.fn().mockResolvedValue([kept]),
      };
      vi.mocked(RulesProcessor)
        .mockImplementationOnce(function () {
          return importProcessor as unknown as RulesProcessor;
        })
        .mockImplementationOnce(function () {
          return checkProcessor as unknown as RulesProcessor;
        });

      await importFromTool({ logger, config: mockConfig as never, tool: "claudecode" });

      expect(checkProcessor.dropImportsDuplicatingSourceRules).toHaveBeenCalledWith([
        kept,
        { file: "loop.md" },
      ]);
      expect(importProcessor.convertToolFilesToRulesyncFiles).toHaveBeenCalledWith([kept]);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("Skipped the"));
    });

    it("should import every file unchecked, with a warning, when the duplicate check throws", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      const loaded = [{ file: "loop.md" }];
      const importProcessor = {
        ...createMockProcessor(),
        loadToolFiles: vi.fn().mockResolvedValue(loaded),
      };
      const checkProcessor = {
        ...createMockProcessor(),
        dropImportsDuplicatingSourceRules: vi.fn().mockRejectedValue(new Error("bad rule")),
      };
      vi.mocked(RulesProcessor)
        .mockImplementationOnce(function () {
          return importProcessor as unknown as RulesProcessor;
        })
        .mockImplementationOnce(function () {
          return checkProcessor as unknown as RulesProcessor;
        });

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.rulesCount).toBe(1);
      expect(checkProcessor.warnForFoldImportDuplicationRisk).toHaveBeenCalled();
      expect(importProcessor.convertToolFilesToRulesyncFiles).toHaveBeenCalledWith(loaded);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("imported unchecked"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("bad rule"));
    });

    it("should return 0 when no tool files found", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);

      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        convertToolFilesToRulesyncFiles: vi.fn(),
        writeAiFiles: vi.fn(),
        warnForFoldImportDuplicationRisk: vi.fn().mockResolvedValue(undefined),
        dropImportsDuplicatingSourceRules: vi.fn(),
      };
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return mockProcessor as unknown as RulesProcessor;
      });

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.rulesCount).toBe(0);
      expect(mockProcessor.convertToolFilesToRulesyncFiles).not.toHaveBeenCalled();
      expect(mockProcessor.writeAiFiles).not.toHaveBeenCalled();
      // A no-op import (nothing found to import) must not warn about
      // fold-duplication risk — there is nothing being imported to duplicate.
      expect(mockProcessor.warnForFoldImportDuplicationRisk).not.toHaveBeenCalled();
      expect(mockProcessor.dropImportsDuplicatingSourceRules).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("No rule files found for claudecode"),
      );
    });
  });

  describe("ignore feature", () => {
    it("should import ignore files when feature is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["ignore"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.ignoreCount).toBe(1);
      expect(IgnoreProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
        }),
      );
    });

    it("should return 0 ignore files when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.ignoreCount).toBe(0);
      expect(IgnoreProcessor).not.toHaveBeenCalled();
    });

    it("should skip global ignore import for unsupported targets", async () => {
      mockConfig.getFeatures.mockReturnValue(["ignore"]);
      mockConfig.getGlobal.mockReturnValue(true);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.ignoreCount).toBe(0);
      expect(IgnoreProcessor).not.toHaveBeenCalled();
    });

    it("should import Kiro ignore files in global mode", async () => {
      mockConfig.getFeatures.mockReturnValue(["ignore"]);
      mockConfig.getGlobal.mockReturnValue(true);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "kiro-cli",
      });

      expect(result.ignoreCount).toBe(1);
      expect(IgnoreProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          toolTarget: "kiro-cli",
          global: true,
        }),
      );
    });

    it("should return 0 when tool is not supported", async () => {
      mockConfig.getFeatures.mockReturnValue(["ignore"]);
      vi.mocked(IgnoreProcessor.getToolTargets).mockReturnValue(["cursor"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.ignoreCount).toBe(0);
      expect(IgnoreProcessor).not.toHaveBeenCalled();
    });

    it("should return 0 when no tool files found", async () => {
      mockConfig.getFeatures.mockReturnValue(["ignore"]);

      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        convertToolFilesToRulesyncFiles: vi.fn(),
        writeAiFiles: vi.fn(),
      };
      vi.mocked(IgnoreProcessor).mockImplementation(function () {
        return mockProcessor as unknown as IgnoreProcessor;
      });

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.ignoreCount).toBe(0);
      expect(mockProcessor.convertToolFilesToRulesyncFiles).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("No ignore files found for claudecode"),
      );
    });
  });

  describe("mcp feature", () => {
    it("should import MCP files when feature is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["mcp"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.mcpCount).toBe(1);
      expect(McpProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
        }),
      );
    });

    it("should write to an existing MCP JSONC source", async () => {
      const { testDir, cleanup } = await setupTestDirectory();
      const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(testDir);
      try {
        await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
        await writeFileContent(
          join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
          '{ "mcpServers": {} }',
        );
        const mockProcessor = createMockProcessor({
          convertedFiles: [
            new RulesyncMcp({
              outputRoot: testDir,
              relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
              relativeFilePath: "mcp.json",
              fileContent: '{ "mcpServers": { "imported": { "command": "node" } } }',
            }),
          ],
        });
        vi.mocked(McpProcessor).mockImplementation(function () {
          return mockProcessor as unknown as McpProcessor;
        });
        mockConfig.getFeatures.mockReturnValue(["mcp"]);
        mockConfig.getOutputRoots.mockReturnValue([testDir]);

        await importFromTool({
          logger,
          config: mockConfig as never,
          tool: "claudecode",
        });

        const writtenFiles = mockProcessor.writeAiFiles.mock.calls[0]?.[0] as RulesyncMcp[];
        expect(writtenFiles[0]?.getRelativeFilePath()).toBe("mcp.jsonc");
      } finally {
        cwdSpy.mockRestore();
        await cleanup();
      }
    });

    it("should update an existing legacy MCP JSON source without creating JSONC", async () => {
      const { testDir, cleanup } = await setupTestDirectory();
      const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(testDir);
      try {
        await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
        await writeFileContent(
          join(testDir, RULESYNC_MCP_LEGACY_RELATIVE_FILE_PATH),
          '{ "mcpServers": {} }',
        );
        const mockProcessor = createMockProcessor({
          convertedFiles: [
            new RulesyncMcp({
              outputRoot: testDir,
              relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
              relativeFilePath: "mcp.json",
              fileContent: '{ "mcpServers": {} }',
            }),
          ],
        });
        vi.mocked(McpProcessor).mockImplementation(function () {
          return mockProcessor as unknown as McpProcessor;
        });
        mockConfig.getFeatures.mockReturnValue(["mcp"]);
        mockConfig.getOutputRoots.mockReturnValue([testDir]);

        await importFromTool({
          logger,
          config: mockConfig as never,
          tool: "claudecode",
        });

        const writtenFiles = mockProcessor.writeAiFiles.mock.calls[0]?.[0] as RulesyncMcp[];
        expect(writtenFiles[0]?.getRelativeFilePath()).toBe("mcp.json");
      } finally {
        cwdSpy.mockRestore();
        await cleanup();
      }
    });

    it("should return 0 MCP files when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.mcpCount).toBe(0);
      expect(McpProcessor).not.toHaveBeenCalled();
    });

    it("should return 0 when tool is not supported", async () => {
      mockConfig.getFeatures.mockReturnValue(["mcp"]);
      vi.mocked(McpProcessor.getToolTargets).mockReturnValue(["cursor"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.mcpCount).toBe(0);
      expect(McpProcessor).not.toHaveBeenCalled();
    });

    it("should return 0 when no tool files found", async () => {
      mockConfig.getFeatures.mockReturnValue(["mcp"]);

      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        convertToolFilesToRulesyncFiles: vi.fn(),
        writeAiFiles: vi.fn(),
      };
      vi.mocked(McpProcessor).mockImplementation(function () {
        return mockProcessor as unknown as McpProcessor;
      });

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.mcpCount).toBe(0);
      expect(mockProcessor.convertToolFilesToRulesyncFiles).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("No MCP files found for claudecode"),
      );
    });
  });

  it.each([
    ["cursor", "hooks", join(".cursor", "hooks.json"), '{"version":"zz","hooks":{}}', "version"],
    [
      "augmentcode",
      "permissions",
      join(".augment", "settings.json"),
      '{"toolPermissions":[{"toolName":"shell","permission":{"type":"zz"}}]}',
      "permission.type",
    ],
    [
      "factorydroid",
      "permissions",
      join(".factory", "settings.json"),
      "[1]",
      "Expected a JSON object",
    ],
    [
      "claudecode",
      "permissions",
      join(".claude", "settings.json"),
      "[1]",
      "Expected a JSON object",
    ],
    [
      "antigravity-cli",
      "permissions",
      join(".gemini", "antigravity-cli", "settings.json"),
      "[1]",
      "Expected a JSON object",
    ],
    [
      "antigravity-ide",
      "permissions",
      join(".antigravity", "settings.json"),
      "[1]",
      "Expected a JSON object",
    ],
    ["cursor", "hooks", join(".cursor", "hooks.json"), "[1]", "Expected a JSON object"],
    ["devin-plugin", "hooks", "hooks.json", "[1]", "Expected a JSON object"],
    ["devin-plugin", "hooks", "hooks.json", "null", "Expected a JSON object"],
    ["factorydroid", "hooks", join(".factory", "settings.json"), "[1]", "Expected a JSON object"],
    ["factorydroid", "hooks", join(".factory", "settings.json"), "null", "Expected a JSON object"],
    [
      "claudecode",
      "hooks",
      join(".claude", "settings.json"),
      "null",
      "expected a mapping at the root",
    ],
    ["qwencode", "hooks", join(".qwen", "settings.json"), "[1]", "Expected a JSON object"],
    ["reasonix", "hooks", join(".reasonix", "settings.json"), "[1]", "Expected a JSON object"],
    [
      "hermesagent",
      "hooks",
      join(
        HermesagentHooks.getSettablePaths({ global: true }).relativeDirPath,
        HermesagentHooks.getSettablePaths({ global: true }).relativeFilePath,
      ),
      "[1]",
      "expected a mapping at the root",
    ],
    ["claudecode", "ignore", join(".claude", "settings.json"), "[1]", "Expected a JSON object"],
    ["claudecode", "ignore", join(".claude", "settings.json"), "null", "Expected a JSON object"],
    ["reasonix", "ignore", "reasonix.toml", "bad =", "reasonix.toml"],
    ["zed", "ignore", join(".zed", "settings.json"), "null", "expected a mapping at the root"],
  ] as const)("reports %s %s load failures", async (tool, feature, path, content, reason) => {
    const { testDir, cleanup } = await setupTestDirectory();
    const global = tool === "antigravity-cli" || tool === "hermesagent";
    const homeDir = join(testDir, "home");
    if (global) vi.stubEnv("HOME_DIR", homeDir);
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(testDir);
    try {
      const root = global ? homeDir : testDir;
      const existingPath = join(
        root,
        feature === "hooks"
          ? RULESYNC_HOOKS_LEGACY_RELATIVE_FILE_PATH
          : feature === "ignore"
            ? join(".rulesync", ".aiignore")
            : RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
      );
      const existing =
        feature === "hooks"
          ? '{"hooks":{"sessionStart":[{"command":"echo keep"}]}}'
          : feature === "ignore"
            ? ".env\n"
            : '{"permission":{"bash":{"keep":"deny"}}}';
      await writeFileContent(existingPath, existing);
      await writeFileContent(join(root, path), content);
      if (feature === "hooks") {
        const actual = await vi.importActual<typeof import("../features/hooks/hooks-processor.js")>(
          "../features/hooks/hooks-processor.js",
        );
        vi.mocked(HooksProcessor).mockImplementationOnce(function (params) {
          return new actual.HooksProcessor(params);
        });
        vi.mocked(HooksProcessor.getToolTargets).mockReturnValue([tool]);
      } else if (feature === "ignore") {
        const actual = await vi.importActual<
          typeof import("../features/ignore/ignore-processor.js")
        >("../features/ignore/ignore-processor.js");
        vi.mocked(IgnoreProcessor).mockImplementationOnce(function (params) {
          return new actual.IgnoreProcessor(params);
        });
        vi.mocked(IgnoreProcessor.getToolTargets).mockReturnValue([tool]);
      } else {
        const actual = await vi.importActual<
          typeof import("../features/permissions/permissions-processor.js")
        >("../features/permissions/permissions-processor.js");
        vi.mocked(PermissionsProcessor).mockImplementationOnce(function (params) {
          return new actual.PermissionsProcessor(params);
        });
        vi.mocked(PermissionsProcessor.getToolTargets).mockReturnValue([tool]);
      }
      const config = await ConfigResolver.resolve({ targets: [tool], features: [feature], global });

      const result = await importFromTool({ config, tool, logger });

      expect(result).toMatchObject({ [`${feature}Count`]: 0 });
      expect(
        result.loadFailures?.map((failure) => ({
          ...failure,
          reason: toPosixPath(failure.reason),
        })),
      ).toEqual([{ reason: expect.stringContaining(toPosixPath(path)), features: [feature] }]);
      expect(result.loadFailures?.[0]?.reason).toContain(reason);
      expect(await readFileContent(existingPath)).toBe(existing);
    } finally {
      if (global) vi.unstubAllEnvs();
      cwdSpy.mockRestore();
      await cleanup();
    }
  });

  describe("commands feature", () => {
    it("should import commands when feature is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["commands"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.commandsCount).toBe(1);
      expect(CommandsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
        }),
      );
    });

    it("should return 0 commands when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.commandsCount).toBe(0);
      expect(CommandsProcessor).not.toHaveBeenCalled();
    });

    it("should call getToolTargets with includeSimulated: false", async () => {
      mockConfig.getFeatures.mockReturnValue(["commands"]);

      await importFromTool({ logger, config: mockConfig as never, tool: "claudecode" });

      expect(CommandsProcessor.getToolTargets).toHaveBeenCalledWith({
        global: false,
        includeSimulated: false,
      });
    });

    it("should return 0 when tool is not supported", async () => {
      mockConfig.getFeatures.mockReturnValue(["commands"]);
      vi.mocked(CommandsProcessor.getToolTargets).mockReturnValue(["cursor"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.commandsCount).toBe(0);
      expect(CommandsProcessor).not.toHaveBeenCalled();
    });

    it("should return 0 when no tool files found", async () => {
      mockConfig.getFeatures.mockReturnValue(["commands"]);

      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        convertToolFilesToRulesyncFiles: vi.fn(),
        writeAiFiles: vi.fn(),
      };
      vi.mocked(CommandsProcessor).mockImplementation(function () {
        return mockProcessor as unknown as CommandsProcessor;
      });

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.commandsCount).toBe(0);
      expect(mockProcessor.convertToolFilesToRulesyncFiles).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("No command files found for claudecode"),
      );
    });
  });

  describe("subagents feature", () => {
    it("should import subagents when feature is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["subagents"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.subagentsCount).toBe(1);
      expect(SubagentsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
        }),
      );
    });

    it("should return 0 subagents when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.subagentsCount).toBe(0);
      expect(SubagentsProcessor).not.toHaveBeenCalled();
    });

    it("should call getToolTargets with includeSimulated: false", async () => {
      mockConfig.getFeatures.mockReturnValue(["subagents"]);

      await importFromTool({ logger, config: mockConfig as never, tool: "claudecode" });

      expect(SubagentsProcessor.getToolTargets).toHaveBeenCalledWith({
        global: false,
        includeSimulated: false,
      });
    });

    it("should return 0 when tool is not supported", async () => {
      mockConfig.getFeatures.mockReturnValue(["subagents"]);
      vi.mocked(SubagentsProcessor.getToolTargets).mockReturnValue(["cursor"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.subagentsCount).toBe(0);
      expect(SubagentsProcessor).not.toHaveBeenCalled();
    });

    it("should return 0 when no tool files found", async () => {
      mockConfig.getFeatures.mockReturnValue(["subagents"]);

      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        convertToolFilesToRulesyncFiles: vi.fn(),
        writeAiFiles: vi.fn(),
      };
      vi.mocked(SubagentsProcessor).mockImplementation(function () {
        return mockProcessor as unknown as SubagentsProcessor;
      });

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.subagentsCount).toBe(0);
      expect(mockProcessor.convertToolFilesToRulesyncFiles).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("No subagent files found for claudecode"),
      );
    });
  });

  describe("skills feature", () => {
    it("should import skills when feature is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["skills"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.skillsCount).toBe(1);
      expect(SkillsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
        }),
      );
    });

    it("should return 0 skills when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.skillsCount).toBe(0);
      expect(SkillsProcessor).not.toHaveBeenCalled();
    });

    it("should return 0 when tool is not supported", async () => {
      mockConfig.getFeatures.mockReturnValue(["skills"]);
      vi.mocked(SkillsProcessor.getToolTargets).mockReturnValue(["cursor"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.skillsCount).toBe(0);
      expect(SkillsProcessor).not.toHaveBeenCalled();
    });

    it("should return 0 when no tool dirs found", async () => {
      mockConfig.getFeatures.mockReturnValue(["skills"]);

      const mockProcessor = {
        loadToolDirs: vi.fn().mockResolvedValue([]),
        getSkippedDirCount: () => 0,
        convertToolDirsToRulesyncDirs: vi.fn(),
        writeAiDirs: vi.fn(),
      };
      vi.mocked(SkillsProcessor).mockImplementation(function () {
        return mockProcessor as unknown as SkillsProcessor;
      });

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.skillsCount).toBe(0);
      expect(mockProcessor.convertToolDirsToRulesyncDirs).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("No skill directories found for claudecode"),
      );
    });
  });

  describe("unread opencode.json", () => {
    it.each([false, true])("warns once per import (global: %s)", async (global) => {
      const { testDir, cleanup } = await setupTestDirectory();
      try {
        const dir = global ? join(testDir, ".config", "opencode") : testDir;
        await writeFileContent(join(dir, "opencode.json"), '{ "permission": { "bash": "deny" } }');
        await writeFileContent(join(dir, "opencode.jsonc"), '{ "model": "a/b" }');
        vi.mocked(McpProcessor.getToolTargets).mockReturnValue(["opencode"]);
        vi.mocked(PermissionsProcessor.getToolTargets).mockReturnValue(["opencode"]);
        mockConfig.getFeatures.mockReturnValue(["mcp", "permissions"]);
        mockConfig.getOutputRoots.mockReturnValue([testDir]);
        mockConfig.getGlobal.mockReturnValue(global);

        await importFromTool({ logger, config: mockConfig as never, tool: "opencode" });

        const warnings = vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
        expect(warnings.filter((message) => message.includes("left out"))).toEqual([
          expect.stringContaining('These keys are left out: "permission".'),
        ]);
      } finally {
        await cleanup();
      }
    });
  });

  describe("hooks feature", () => {
    it("should warn and return 0 when tool is not importable (e.g. opencode)", async () => {
      mockConfig.getFeatures.mockReturnValue(["hooks"]);
      // opencode is in allTargets but not in importableTargets
      vi.mocked(HooksProcessor.getToolTargets).mockImplementation((opts) => {
        if (opts && "importOnly" in opts && opts.importOnly) {
          return ["cursor", "claudecode"];
        }
        return ["cursor", "claudecode", "opencode"];
      });

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "opencode",
      });

      expect(result.hooksCount).toBe(0);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Import is not supported for opencode hooks"),
      );
    });

    it("should have the hooks processor refuse a fail-closed flag that is not a boolean", async () => {
      mockConfig.getFeatures.mockReturnValue(["hooks"]);
      vi.mocked(HooksProcessor.getToolTargets).mockReturnValue(["cursor"]);

      await importFromTool({ logger, config: mockConfig as never, tool: "cursor" });

      expect(HooksProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ toolTarget: "cursor", refuseNonBooleanFailClosed: true }),
      );
    });

    it("should import hooks when feature is enabled and tool is importable", async () => {
      mockConfig.getFeatures.mockReturnValue(["hooks"]);
      vi.mocked(HooksProcessor.getToolTargets).mockReturnValue(["claudecode"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.hooksCount).toBe(1);
      expect(HooksProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
        }),
      );
    });

    it("should update an existing legacy hooks JSON source without creating JSONC", async () => {
      const { testDir, cleanup } = await setupTestDirectory();
      const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(testDir);
      try {
        await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
        await writeFileContent(
          join(testDir, RULESYNC_HOOKS_LEGACY_RELATIVE_FILE_PATH),
          '{ "hooks": {} }',
        );
        const mockProcessor = createMockProcessor({
          convertedFiles: [
            new RulesyncHooks({
              outputRoot: testDir,
              relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
              relativeFilePath: "hooks.json",
              fileContent: '{ "hooks": {} }',
            }),
          ],
        });
        vi.mocked(HooksProcessor).mockImplementation(function () {
          return mockProcessor as unknown as HooksProcessor;
        });
        mockConfig.getFeatures.mockReturnValue(["hooks"]);
        mockConfig.getOutputRoots.mockReturnValue([testDir]);
        vi.mocked(HooksProcessor.getToolTargets).mockReturnValue(["claudecode"]);

        await importFromTool({
          logger,
          config: mockConfig as never,
          tool: "claudecode",
        });

        const writtenFiles = mockProcessor.writeAiFiles.mock.calls[0]?.[0] as RulesyncHooks[];
        expect(writtenFiles[0]?.getRelativeFilePath()).toBe("hooks.json");
      } finally {
        cwdSpy.mockRestore();
        await cleanup();
      }
    });

    it("should return 0 when no tool files found", async () => {
      mockConfig.getFeatures.mockReturnValue(["hooks"]);
      vi.mocked(HooksProcessor.getToolTargets).mockReturnValue(["claudecode"]);

      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        convertToolFilesToRulesyncFiles: vi.fn(),
        writeAiFiles: vi.fn(),
      };
      vi.mocked(HooksProcessor).mockImplementation(function () {
        return mockProcessor as unknown as HooksProcessor;
      });

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.hooksCount).toBe(0);
      expect(mockProcessor.convertToolFilesToRulesyncFiles).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("No hooks files found for claudecode"),
      );
    });

    it("should return 0 hooks when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.hooksCount).toBe(0);
    });
  });

  describe("permissions feature", () => {
    it("should import permissions when feature is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["permissions"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.permissionsCount).toBe(1);
      expect(PermissionsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
        }),
      );
    });

    it("should update an existing legacy permissions JSON source without creating JSONC", async () => {
      const { testDir, cleanup } = await setupTestDirectory();
      const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(testDir);
      try {
        await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
        await writeFileContent(
          join(testDir, RULESYNC_PERMISSIONS_LEGACY_RELATIVE_FILE_PATH),
          '{ "permission": {} }',
        );
        const mockProcessor = createMockProcessor({
          convertedFiles: [
            new RulesyncPermissions({
              outputRoot: testDir,
              relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
              relativeFilePath: "permissions.json",
              fileContent: '{ "permission": {} }',
            }),
          ],
        });
        vi.mocked(PermissionsProcessor).mockImplementation(function () {
          return mockProcessor as unknown as PermissionsProcessor;
        });
        mockConfig.getFeatures.mockReturnValue(["permissions"]);
        mockConfig.getOutputRoots.mockReturnValue([testDir]);

        await importFromTool({
          logger,
          config: mockConfig as never,
          tool: "claudecode",
        });

        const writtenFiles = mockProcessor.writeAiFiles.mock.calls[0]?.[0] as RulesyncPermissions[];
        expect(writtenFiles[0]?.getRelativeFilePath()).toBe("permissions.json");
      } finally {
        cwdSpy.mockRestore();
        await cleanup();
      }
    });

    it("should merge imported permissions into the existing source per category", async () => {
      const { testDir, cleanup } = await setupTestDirectory();
      const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(testDir);
      try {
        await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
        await writeFileContent(
          join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
          [
            "{",
            '  "$schema": "https://example.com/permissions-schema.json",',
            '  "permission": {',
            "    // Imported from Claude Code earlier.",
            '    "bash": { "git *": "allow" },',
            '    "read": { ".env": "deny" },',
            '    "edit": { "src/**": "allow" },',
            "  },",
            '  "claudecode": { "permissions": { "additionalDirectories": ["../old"] } },',
            '  "opencode": { "permission": { "external_directory": "deny" } },',
            "}",
          ].join("\n"),
        );
        const mockProcessor = createMockProcessor({
          convertedFiles: [
            new RulesyncPermissions({
              outputRoot: testDir,
              relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
              relativeFilePath: "permissions.jsonc",
              fileContent: JSON.stringify({
                permission: { bash: { "npm *": "allow", "rm *": "deny" }, read: {} },
                claudecode: { permissions: { defaultMode: "plan" } },
              }),
            }),
          ],
        });
        vi.mocked(PermissionsProcessor).mockImplementation(function () {
          return mockProcessor as unknown as PermissionsProcessor;
        });
        mockConfig.getFeatures.mockReturnValue(["permissions"]);
        mockConfig.getOutputRoots.mockReturnValue([testDir]);

        await importFromTool({
          logger,
          config: mockConfig as never,
          tool: "claudecode",
        });

        const writtenFiles = mockProcessor.writeAiFiles.mock.calls[0]?.[0] as RulesyncPermissions[];
        expect(writtenFiles).toHaveLength(1);
        const written = writtenFiles[0];
        expect(written?.getRelativeFilePath()).toBe("permissions.jsonc");
        expect(written?.getJson()).toEqual({
          $schema: "https://example.com/permissions-schema.json",
          permission: {
            // The imported category replaces the existing one wholesale.
            bash: { "npm *": "allow", "rm *": "deny" },
            // An empty imported category does not wipe the existing one.
            read: { ".env": "deny" },
            // A category the import does not carry is kept.
            edit: { "src/**": "allow" },
          },
          // The importing tool's own block is replaced wholesale ...
          claudecode: { permissions: { defaultMode: "plan" } },
          // ... while another tool's block is kept.
          opencode: { permission: { external_directory: "deny" } },
        });
        expect(written?.getFileContent()).toContain("// Imported from Claude Code earlier.");
      } finally {
        cwdSpy.mockRestore();
        await cleanup();
      }
    });

    it("should keep the comments and byte order mark of an existing source that starts with one", async () => {
      const { testDir, cleanup } = await setupTestDirectory();
      const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(testDir);
      try {
        await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
        const existing = [
          "\uFEFF{",
          "  // Reviewed by the team.",
          '  "permission": {',
          '    "read": { ".env": "deny" },',
          "",
          '    "bash": {',
          '      "git *": "allow"',
          "    }",
          "  }",
          "}",
        ].join("\n");
        await writeFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH), existing);
        const mockProcessor = createMockProcessor({
          convertedFiles: [
            new RulesyncPermissions({
              outputRoot: testDir,
              relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
              relativeFilePath: "permissions.jsonc",
              fileContent: JSON.stringify({ permission: { bash: { "npm *": "allow" } } }),
            }),
          ],
        });
        vi.mocked(PermissionsProcessor).mockImplementation(function () {
          return mockProcessor as unknown as PermissionsProcessor;
        });
        mockConfig.getFeatures.mockReturnValue(["permissions"]);
        mockConfig.getOutputRoots.mockReturnValue([testDir]);

        await importFromTool({
          logger,
          config: mockConfig as never,
          tool: "claudecode",
        });

        const writtenFiles = mockProcessor.writeAiFiles.mock.calls[0]?.[0] as RulesyncPermissions[];
        expect(writtenFiles[0]?.getFileContent().trimEnd()).toBe(
          existing.replace('"git *"', '"npm *"'),
        );
      } finally {
        cwdSpy.mockRestore();
        await cleanup();
      }
    });

    it("should refuse to overwrite an existing permissions source that fails validation", async () => {
      const { testDir, cleanup } = await setupTestDirectory();
      const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(testDir);
      try {
        await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
        const path = join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
        const existing = '{ "permission": { "bash": { "git *": "sometimes" } } }';
        await writeFileContent(path, existing);
        const mockProcessor = createMockProcessor({
          convertedFiles: [
            new RulesyncPermissions({
              outputRoot: testDir,
              relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
              relativeFilePath: "permissions.jsonc",
              fileContent: '{ "permission": { "bash": { "npm *": "allow" } } }',
            }),
          ],
        });
        vi.mocked(PermissionsProcessor).mockImplementation(function () {
          return mockProcessor as unknown as PermissionsProcessor;
        });
        mockConfig.getFeatures.mockReturnValue(["permissions"]);
        mockConfig.getOutputRoots.mockReturnValue([testDir]);

        await expect(
          importFromTool({
            logger,
            config: mockConfig as never,
            tool: "claudecode",
          }),
        ).rejects.toThrow(
          /Cannot merge imported permissions into .*permissions\.jsonc: the existing file is invalid/,
        );
        expect(mockProcessor.writeAiFiles).not.toHaveBeenCalled();
        expect(logger.error).not.toHaveBeenCalled();
        expect(await readFileContent(path)).toBe(existing);
      } finally {
        cwdSpy.mockRestore();
        await cleanup();
      }
    });

    it("should return 0 permissions when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.permissionsCount).toBe(0);
      expect(PermissionsProcessor).not.toHaveBeenCalled();
    });

    it("should import permissions in global mode when target supports it", async () => {
      mockConfig.getFeatures.mockReturnValue(["permissions"]);
      mockConfig.getGlobal.mockReturnValue(true);
      vi.mocked(PermissionsProcessor.getToolTargets).mockImplementation((params) =>
        params?.global ? ["claudecode"] : ["claudecode"],
      );

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.permissionsCount).toBe(1);
      expect(PermissionsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: true,
        }),
      );
    });

    it("should return 0 when no tool files found", async () => {
      mockConfig.getFeatures.mockReturnValue(["permissions"]);

      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        convertToolFilesToRulesyncFiles: vi.fn(),
        writeAiFiles: vi.fn(),
      };
      vi.mocked(PermissionsProcessor).mockImplementation(function () {
        return mockProcessor as unknown as PermissionsProcessor;
      });

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.permissionsCount).toBe(0);
      expect(mockProcessor.convertToolFilesToRulesyncFiles).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("No permissions files found for claudecode"),
      );
    });
  });

  describe("checks feature", () => {
    it("should import checks when feature is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["checks"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.checksCount).toBe(1);
      expect(ChecksProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
        }),
      );
    });

    it("should return 0 checks when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.checksCount).toBe(0);
      expect(ChecksProcessor).not.toHaveBeenCalled();
    });

    it("should return 0 when tool is not supported", async () => {
      mockConfig.getFeatures.mockReturnValue(["checks"]);
      vi.mocked(ChecksProcessor.getToolTargets).mockReturnValue(["amp"]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.checksCount).toBe(0);
      expect(ChecksProcessor).not.toHaveBeenCalled();
    });

    it("should return 0 when no tool files found", async () => {
      mockConfig.getFeatures.mockReturnValue(["checks"]);

      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        convertToolFilesToRulesyncFiles: vi.fn(),
        writeAiFiles: vi.fn(),
      };
      vi.mocked(ChecksProcessor).mockImplementation(function () {
        return mockProcessor as unknown as ChecksProcessor;
      });

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.checksCount).toBe(0);
      expect(mockProcessor.convertToolFilesToRulesyncFiles).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("No check files found for claudecode"),
      );
    });
  });

  describe("all features combined", () => {
    it("should import all features when all are enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([
        "rules",
        "ignore",
        "mcp",
        "commands",
        "subagents",
        "skills",
        "permissions",
        "checks",
      ]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
      });

      expect(result.rulesCount).toBe(1);
      expect(result.ignoreCount).toBe(1);
      expect(result.mcpCount).toBe(1);
      expect(result.commandsCount).toBe(1);
      expect(result.subagentsCount).toBe(1);
      expect(result.skillsCount).toBe(1);
      expect(result.hooksCount).toBe(0);
      expect(result.permissionsCount).toBe(1);
      expect(result.checksCount).toBe(1);
    });

    it("should return empty result when no features are enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await importFromTool({
        logger,
        config: mockConfig as never,
        tool: "claudecode",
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

  describe("global mode", () => {
    beforeEach(() => {
      mockConfig.getGlobal.mockReturnValue(true);
    });

    it("should pass global flag to processors", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);

      await importFromTool({ logger, config: mockConfig as never, tool: "claudecode" });

      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          global: true,
        }),
      );
    });

    it("should use getToolTargets with global: true", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);

      await importFromTool({ logger, config: mockConfig as never, tool: "claudecode" });

      expect(RulesProcessor.getToolTargets).toHaveBeenCalledWith({ global: true });
    });
  });

  describe("outputRoot handling", () => {
    it("should use first outputRoot from config", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.getOutputRoots.mockReturnValue(["/custom/path", "/other/path"]);

      await importFromTool({ logger, config: mockConfig as never, tool: "claudecode" });

      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: "/custom/path",
        }),
      );
    });

    it("should write the converted sources under the current working directory, not the output root", async () => {
      const { testDir, cleanup } = await setupTestDirectory();
      const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(testDir);
      try {
        const mockProcessor = createMockProcessor({
          convertedFiles: [
            new RulesyncIgnore({
              outputRoot: join(testDir, "sub"),
              relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
              relativeFilePath: ".aiignore",
              fileContent: "secret/",
            }),
          ],
        });
        vi.mocked(IgnoreProcessor).mockImplementation(function () {
          return mockProcessor as unknown as IgnoreProcessor;
        });
        mockConfig.getFeatures.mockReturnValue(["ignore"]);
        mockConfig.getOutputRoots.mockReturnValue(["sub"]);

        await importFromTool({ logger, config: mockConfig as never, tool: "claudecode" });

        const writtenFiles = mockProcessor.writeAiFiles.mock.calls[0]?.[0] as RulesyncIgnore[];
        expect(writtenFiles[0]).toBeInstanceOf(RulesyncIgnore);
        expect(writtenFiles[0]?.getFilePath()).toBe(
          join(testDir, RULESYNC_RELATIVE_DIR_PATH, ".aiignore"),
        );
        expect(writtenFiles[0]?.getFileContent()).toBe("secret/");
      } finally {
        cwdSpy.mockRestore();
        await cleanup();
      }
    });

    it("should write the converted sources under the configured output root in global mode", async () => {
      const mockProcessor = createMockProcessor({
        convertedFiles: [
          new RulesyncIgnore({
            outputRoot: ".",
            relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
            relativeFilePath: ".aiignore",
            fileContent: "secret/",
          }),
        ],
      });
      vi.mocked(IgnoreProcessor).mockImplementation(function () {
        return mockProcessor as unknown as IgnoreProcessor;
      });
      mockConfig.getGlobal.mockReturnValue(true);
      mockConfig.getFeatures.mockReturnValue(["ignore"]);
      mockConfig.getOutputRoots.mockReturnValue(["/home/user"]);

      await importFromTool({ logger, config: mockConfig as never, tool: "kiro-cli" });

      const writtenFiles = mockProcessor.writeAiFiles.mock.calls[0]?.[0] as RulesyncIgnore[];
      expect(writtenFiles[0]?.getOutputRoot()).toBe("/home/user");
    });

    it("should fall back to '.' when outputRoots is empty", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.getOutputRoots.mockReturnValue([]);

      await importFromTool({ logger, config: mockConfig as never, tool: "claudecode" });

      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
        }),
      );
    });
  });
});
