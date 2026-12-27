import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ConfigResolver } from "../../config/config-resolver.js";
import { CommandsProcessor } from "../../features/commands/commands-processor.js";
import { IgnoreProcessor } from "../../features/ignore/ignore-processor.js";
import { McpProcessor } from "../../features/mcp/mcp-processor.js";
import { RulesyncMcp } from "../../features/mcp/rulesync-mcp.js";
import { RulesProcessor } from "../../features/rules/rules-processor.js";
import { SubagentsProcessor } from "../../features/subagents/subagents-processor.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import type { ImportOptions } from "./import.js";
import { importCommand } from "./import.js";

const createConvertedMcp = () =>
  new RulesyncMcp({
    relativeDirPath: ".rulesync",
    relativeFilePath: "mcp.json",
    fileContent: '{ "mcpServers": {} }',
  });

// Mock all dependencies
vi.mock("../../config/config-resolver.js");
vi.mock("../../features/rules/rules-processor.js");
vi.mock("../../features/ignore/ignore-processor.js");
vi.mock("../../features/mcp/mcp-processor.js");
vi.mock("../../features/subagents/subagents-processor.js");
vi.mock("../../features/commands/commands-processor.js");

describe("importCommand", () => {
  let mockConfig: any;
  let mockLogger: ReturnType<typeof createMockLogger>;

  beforeEach(() => {
    // Setup default mock config
    mockConfig = {
      getVerbose: vi.fn().mockReturnValue(false),
      getSilent: vi.fn().mockReturnValue(false),
      getTargets: vi.fn().mockReturnValue(["claudecode"]),
      getFeatures: vi.fn().mockReturnValue(["rules", "ignore", "mcp", "subagents", "commands"]),
      getFeatureOptions: vi.fn().mockReturnValue(undefined),
      getGlobal: vi.fn().mockReturnValue(false),
      getOutputRoots: vi.fn().mockReturnValue(["."]),
      getInputRoots: vi.fn().mockReturnValue(["."]),
      getDeriveSubprojectPathFromGlobs: vi.fn().mockReturnValue(false),
      getPreserveUnmanagedRuleContent: vi.fn().mockReturnValue(false),
      isConfigFileGlobal: vi.fn().mockReturnValue(false),
    };

    vi.mocked(ConfigResolver.resolve).mockResolvedValue(mockConfig);

    mockLogger = createMockLogger();

    // Setup processor mocks with default return values
    vi.mocked(RulesProcessor.getToolTargets).mockReturnValue(["claudecode", "roo"]);
    vi.mocked(IgnoreProcessor.getToolTargets).mockReturnValue(["claudecode", "roo"]);
    vi.mocked(McpProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(SubagentsProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(CommandsProcessor.getToolTargets).mockReturnValue(["claudecode", "roo"]);

    // Mock processor instances - create separate objects for each processor
    vi.mocked(RulesProcessor).mockImplementation(function () {
      return {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
      } as any;
    });
    vi.mocked(IgnoreProcessor).mockImplementation(function () {
      return {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
      } as any;
    });
    vi.mocked(McpProcessor).mockImplementation(function () {
      return {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
      } as any;
    });
    vi.mocked(SubagentsProcessor).mockImplementation(function () {
      return {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
      } as any;
    });
    vi.mocked(CommandsProcessor).mockImplementation(function () {
      return {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
      } as any;
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("validation", () => {
    it("should throw error when no targets provided", async () => {
      const options: ImportOptions = {};

      await expect(importCommand(mockLogger, options)).rejects.toThrow(
        "No tools found in --targets",
      );
    });

    it("should throw error when multiple targets provided", async () => {
      const options: ImportOptions = {
        targets: ["claudecode", "roo"],
      };

      await expect(importCommand(mockLogger, options)).rejects.toThrow(
        "Only one tool can be imported at a time",
      );
    });

    it("should throw error when targets is given in object form", async () => {
      const options: ImportOptions = {
        targets: { claudecode: ["rules"] } as unknown as ImportOptions["targets"],
      };

      await expect(importCommand(mockLogger, options)).rejects.toThrow(
        "--targets object form is not supported on the command line",
      );
    });
  });

  describe("successful import", () => {
    it("should import rules when feature is enabled and tool is supported", async () => {
      const mockRulesProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([{ file: "rule1" }]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([
          {
            rule: "converted",
            withOutputRoot() {
              return this;
            },
          },
        ]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
        warnForFoldImportDuplicationRisk: vi.fn().mockResolvedValue(undefined),
      };
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return mockRulesProcessor as any;
      });

      const options: ImportOptions = {
        targets: ["claudecode"],
      };

      await importCommand(mockLogger, options);

      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
        }),
      );
      expect(mockRulesProcessor.loadToolFiles).toHaveBeenCalled();
      expect(mockRulesProcessor.convertToolFilesToRulesyncFiles).toHaveBeenCalled();
      expect(mockRulesProcessor.writeAiFiles).toHaveBeenCalled();
    });

    it("should import ignore files when feature is enabled and tool is supported", async () => {
      const mockIgnoreProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([{ file: "ignore1" }]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([
          {
            ignore: "converted",
            withOutputRoot() {
              return this;
            },
          },
        ]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
      };
      vi.mocked(IgnoreProcessor).mockImplementation(function () {
        return mockIgnoreProcessor as any;
      });

      const options: ImportOptions = {
        targets: ["claudecode"],
      };

      await importCommand(mockLogger, options);

      expect(IgnoreProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
        }),
      );
      expect(mockIgnoreProcessor.loadToolFiles).toHaveBeenCalled();
      expect(mockIgnoreProcessor.convertToolFilesToRulesyncFiles).toHaveBeenCalled();
      expect(mockIgnoreProcessor.writeAiFiles).toHaveBeenCalled();
    });

    it("should import MCP files when feature is enabled and tool is supported", async () => {
      const mockMcpProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([{ file: "mcp1" }]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([createConvertedMcp()]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
      };
      vi.mocked(McpProcessor).mockImplementation(function () {
        return mockMcpProcessor as any;
      });

      const options: ImportOptions = {
        targets: ["claudecode"],
      };

      await importCommand(mockLogger, options);

      expect(McpProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
        }),
      );
      expect(mockMcpProcessor.loadToolFiles).toHaveBeenCalled();
      expect(mockMcpProcessor.convertToolFilesToRulesyncFiles).toHaveBeenCalled();
      expect(mockMcpProcessor.writeAiFiles).toHaveBeenCalled();
    });

    it("should import subagents with includeSimulated flag", async () => {
      const mockSubagentsProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([{ file: "subagent1" }]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([
          {
            subagent: "converted",
            withOutputRoot() {
              return this;
            },
          },
        ]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
      };
      vi.mocked(SubagentsProcessor).mockImplementation(function () {
        return mockSubagentsProcessor as any;
      });
      vi.mocked(SubagentsProcessor.getToolTargets).mockReturnValue(["claudecode"]);

      const options: ImportOptions = {
        targets: ["claudecode"],
      };

      await importCommand(mockLogger, options);

      // Verify that getToolTargets was called with includeSimulated: false
      expect(SubagentsProcessor.getToolTargets).toHaveBeenCalledWith({
        global: false,
        includeSimulated: false,
      });
      expect(SubagentsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
        }),
      );
      expect(mockSubagentsProcessor.loadToolFiles).toHaveBeenCalled();
      expect(mockSubagentsProcessor.convertToolFilesToRulesyncFiles).toHaveBeenCalled();
      expect(mockSubagentsProcessor.writeAiFiles).toHaveBeenCalled();
    });

    it("should import commands with includeSimulated flag", async () => {
      const mockCommandsProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([{ file: "command1" }]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([
          {
            command: "converted",
            withOutputRoot() {
              return this;
            },
          },
        ]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
      };
      vi.mocked(CommandsProcessor).mockImplementation(function () {
        return mockCommandsProcessor as any;
      });
      vi.mocked(CommandsProcessor.getToolTargets).mockReturnValue(["claudecode"]);

      const options: ImportOptions = {
        targets: ["claudecode"],
      };

      await importCommand(mockLogger, options);

      // Verify that getToolTargets was called with includeSimulated: false
      expect(CommandsProcessor.getToolTargets).toHaveBeenCalledWith({
        global: false,
        includeSimulated: false,
      });
      expect(CommandsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
        }),
      );
      expect(mockCommandsProcessor.loadToolFiles).toHaveBeenCalled();
      expect(mockCommandsProcessor.convertToolFilesToRulesyncFiles).toHaveBeenCalled();
      expect(mockCommandsProcessor.writeAiFiles).toHaveBeenCalled();
    });

    it("should not create processors for unsupported tools", async () => {
      vi.mocked(RulesProcessor.getToolTargets).mockReturnValue([]);
      vi.mocked(IgnoreProcessor.getToolTargets).mockReturnValue([]);
      vi.mocked(McpProcessor.getToolTargets).mockReturnValue([]);
      vi.mocked(SubagentsProcessor.getToolTargets).mockReturnValue([]);
      vi.mocked(CommandsProcessor.getToolTargets).mockReturnValue([]);

      const options: ImportOptions = {
        targets: ["roo" as any],
      };

      mockConfig.getTargets.mockReturnValue(["roo"]);

      await importCommand(mockLogger, options);

      expect(RulesProcessor).not.toHaveBeenCalled();
      expect(IgnoreProcessor).not.toHaveBeenCalled();
      expect(McpProcessor).not.toHaveBeenCalled();
      expect(SubagentsProcessor).not.toHaveBeenCalled();
      expect(CommandsProcessor).not.toHaveBeenCalled();
    });

    it("should skip processors when feature is disabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const options: ImportOptions = {
        targets: ["claudecode"],
      };

      await importCommand(mockLogger, options);

      expect(RulesProcessor).not.toHaveBeenCalled();
      expect(IgnoreProcessor).not.toHaveBeenCalled();
      expect(McpProcessor).not.toHaveBeenCalled();
      expect(SubagentsProcessor).not.toHaveBeenCalled();
      expect(CommandsProcessor).not.toHaveBeenCalled();
    });
  });

  describe("verbose logging", () => {
    beforeEach(() => {
      mockConfig.getVerbose.mockReturnValue(true);
    });

    it("should log success messages in verbose mode", async () => {
      const mockRulesProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([{ file: "rule1" }]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([
          {
            rule: "converted",
            withOutputRoot() {
              return this;
            },
          },
        ]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 2, paths: [] }),
        warnForFoldImportDuplicationRisk: vi.fn().mockResolvedValue(undefined),
      };
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return mockRulesProcessor as any;
      });

      const mockIgnoreProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([{ file: "ignore1" }]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([
          {
            ignore: "converted",
            withOutputRoot() {
              return this;
            },
          },
        ]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
      };
      vi.mocked(IgnoreProcessor).mockImplementation(function () {
        return mockIgnoreProcessor as any;
      });

      const mockMcpProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([{ file: "mcp1" }]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([createConvertedMcp()]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 3, paths: [] }),
      };
      vi.mocked(McpProcessor).mockImplementation(function () {
        return mockMcpProcessor as any;
      });

      const mockSubagentsProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([{ file: "subagent1" }]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([
          {
            subagent: "converted",
            withOutputRoot() {
              return this;
            },
          },
        ]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 4, paths: [] }),
      };
      vi.mocked(SubagentsProcessor).mockImplementation(function () {
        return mockSubagentsProcessor as any;
      });

      const mockCommandsProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([{ file: "command1" }]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([
          {
            command: "converted",
            withOutputRoot() {
              return this;
            },
          },
        ]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 5, paths: [] }),
      };
      vi.mocked(CommandsProcessor).mockImplementation(function () {
        return mockCommandsProcessor as any;
      });

      vi.mocked(SubagentsProcessor.getToolTargets).mockReturnValue(["claudecode"]);
      vi.mocked(CommandsProcessor.getToolTargets).mockReturnValue(["claudecode"]);

      const options: ImportOptions = {
        targets: ["claudecode"],
      };

      await importCommand(mockLogger, options);

      expect(mockLogger.success).toHaveBeenCalledWith(expect.stringContaining("Imported"));
    });

    it("should not log success messages when no files are created", async () => {
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
        } as any;
      });
      vi.mocked(IgnoreProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
        } as any;
      });
      vi.mocked(McpProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
        } as any;
      });
      vi.mocked(SubagentsProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
        } as any;
      });
      vi.mocked(CommandsProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
        } as any;
      });

      vi.mocked(SubagentsProcessor.getToolTargets).mockReturnValue(["claudecode"]);
      vi.mocked(CommandsProcessor.getToolTargets).mockReturnValue(["claudecode"]);

      const options: ImportOptions = {
        targets: ["claudecode"],
      };

      await importCommand(mockLogger, options);

      expect(mockLogger.success).not.toHaveBeenCalled();
    });
  });

  describe("global mode", () => {
    beforeEach(() => {
      mockConfig.getGlobal.mockReturnValue(true);
    });

    it.each([{ global: true }, { global: false }])(
      "names the destination when global is $global",
      async ({ global }) => {
        const { testDir, cleanup } = await setupTestDirectory({ home: true });
        const destination = join(global ? testDir : process.cwd(), ".rulesync");
        mockConfig.getGlobal.mockReturnValue(global);
        mockConfig.getOutputRoots.mockReturnValue([testDir]);
        mockConfig.getFeatures.mockReturnValue(["mcp"]);
        vi.mocked(McpProcessor).mockImplementation(function () {
          return {
            loadToolFiles: vi.fn().mockResolvedValue([{ file: "mcp1" }]),
            convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([createConvertedMcp()]),
            writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
          } as any;
        });

        await importCommand(mockLogger, { targets: ["claudecode"] });
        const jsonLogger = createMockLogger();
        Object.assign(jsonLogger, { jsonMode: true });
        await importCommand(jsonLogger, { targets: ["claudecode"] });

        expect(mockLogger.success).toHaveBeenCalledWith(
          `Imported 1 file(s) total (1 MCP files)${global ? ` to ${destination}` : ""}`,
        );
        expect(jsonLogger.captureData).toHaveBeenCalledWith("destination", destination);
        await cleanup();
      },
    );

    it("should pass global flag to SubagentsProcessor when importing in global mode", async () => {
      const mockSubagentsProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([{ file: "subagent1" }]),
        convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([
          {
            subagent: "converted",
            withOutputRoot() {
              return this;
            },
          },
        ]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
      };
      vi.mocked(SubagentsProcessor).mockImplementation(function () {
        return mockSubagentsProcessor as any;
      });
      vi.mocked(SubagentsProcessor.getToolTargets).mockReturnValue(["claudecode"]);

      const options: ImportOptions = {
        targets: ["claudecode"],
      };

      await importCommand(mockLogger, options);

      expect(SubagentsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: true,
        }),
      );
    });

    it("should pass global flag to other processors when importing in global mode", async () => {
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([{ file: "test1" }]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([
            {
              test: "converted",
              withOutputRoot() {
                return this;
              },
            },
          ]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
          warnForFoldImportDuplicationRisk: vi.fn().mockResolvedValue(undefined),
        } as any;
      });
      vi.mocked(IgnoreProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
        } as any;
      });
      vi.mocked(McpProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([{ file: "test1" }]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([createConvertedMcp()]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
        } as any;
      });
      vi.mocked(CommandsProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([{ file: "test1" }]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([
            {
              test: "converted",
              withOutputRoot() {
                return this;
              },
            },
          ]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
        } as any;
      });
      vi.mocked(SubagentsProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([{ file: "test1" }]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([
            {
              test: "converted",
              withOutputRoot() {
                return this;
              },
            },
          ]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
        } as any;
      });

      vi.mocked(RulesProcessor.getToolTargets).mockReturnValue(["claudecode"]);
      vi.mocked(McpProcessor.getToolTargets).mockReturnValue(["claudecode"]);
      vi.mocked(SubagentsProcessor.getToolTargets).mockReturnValue(["claudecode"]);
      vi.mocked(CommandsProcessor.getToolTargets).mockReturnValue(["claudecode"]);

      const options: ImportOptions = {
        targets: ["claudecode"],
      };

      await importCommand(mockLogger, options);

      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: true,
        }),
      );
      expect(McpProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: true,
        }),
      );
      expect(CommandsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: true,
        }),
      );
      expect(SubagentsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: true,
        }),
      );
    });

    it("should use getToolTargets with global: true for supported processors in global mode", async () => {
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
        } as any;
      });
      vi.mocked(IgnoreProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
        } as any;
      });
      vi.mocked(McpProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
        } as any;
      });
      vi.mocked(CommandsProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
        } as any;
      });
      vi.mocked(SubagentsProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([]),
          convertToolFilesToRulesyncFiles: vi.fn().mockResolvedValue([]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
        } as any;
      });

      vi.mocked(RulesProcessor.getToolTargets).mockReturnValue(["claudecode"]);
      vi.mocked(McpProcessor.getToolTargets).mockReturnValue(["claudecode"]);
      vi.mocked(SubagentsProcessor.getToolTargets).mockReturnValue(["claudecode"]);
      vi.mocked(CommandsProcessor.getToolTargets).mockReturnValue(["claudecode"]);

      const options: ImportOptions = {
        targets: ["claudecode"],
      };

      await importCommand(mockLogger, options);

      // Verify getToolTargets is called with global: true for processors that support it
      expect(RulesProcessor.getToolTargets).toHaveBeenCalledWith({ global: true });
      expect(CommandsProcessor.getToolTargets).toHaveBeenCalledWith({
        global: true,
        includeSimulated: false,
      });
    });
  });
});
