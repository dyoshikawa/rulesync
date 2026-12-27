import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { RulesyncSourceNotFoundError } from "../../utils/rulesync-source-path.js";
import * as v from "../../utils/valibot.js";
import { AntigravityCliMcp } from "./antigravity-cli-mcp.js";
import { AntigravityIdeMcp } from "./antigravity-ide-mcp.js";
import { AntigravityPluginMcp } from "./antigravity-plugin-mcp.js";
import { ClaudecodeMcp } from "./claudecode-mcp.js";
import { ClineMcp } from "./cline-mcp.js";
import { CodexcliMcp } from "./codexcli-mcp.js";
import { CopilotMcp } from "./copilot-mcp.js";
import { CopilotcliMcp, warnCopilotcliOidcNotWritten } from "./copilotcli-mcp.js";
import { CursorMcp } from "./cursor-mcp.js";
import { FactorydroidMcp } from "./factorydroid-mcp.js";
import { HermesagentMcp } from "./hermesagent-mcp.js";
import { KiloMcp } from "./kilo-mcp.js";
import { KiroMcp } from "./kiro-mcp.js";
import {
  McpProcessor,
  type McpProcessorToolTarget,
  McpProcessorToolTargetSchema,
} from "./mcp-processor.js";
import { OpencodeMcp } from "./opencode-mcp.js";
import { RooMcp } from "./roo-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import { VibeMcp } from "./vibe-mcp.js";

// Mock all MCP classes with their static methods
vi.mock("./claudecode-mcp.js");
vi.mock("./cline-mcp.js");
vi.mock("./codexcli-mcp.js");
vi.mock("./copilot-mcp.js");
vi.mock("./copilotcli-mcp.js");
vi.mock("./cursor-mcp.js");
vi.mock("./opencode-mcp.js");
vi.mock("./roo-mcp.js");
vi.mock("./rulesync-mcp.js");
vi.mock("./tool-mcp.js");

// Mock logger
vi.mock("../utils/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

describe("McpProcessor", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    vi.clearAllMocks();

    // Setup static method mocks
    (ClaudecodeMcp as any).fromFile = vi.fn();
    (ClaudecodeMcp as any).fromRulesyncMcp = vi.fn();
    (ClaudecodeMcp as any).forDeletion = vi.fn().mockImplementation((params) => ({
      ...params,
      isDeletable: () => true,
      getRelativeFilePath: () => params.relativeFilePath,
    }));
    (ClineMcp as any).fromFile = vi.fn();
    (ClineMcp as any).fromRulesyncMcp = vi.fn();
    (ClineMcp as any).forDeletion = vi.fn().mockImplementation((params) => ({
      ...params,
      isDeletable: () => true,
      getRelativeFilePath: () => params.relativeFilePath,
    }));
    (CodexcliMcp as any).fromFile = vi.fn();
    (CodexcliMcp as any).fromRulesyncMcp = vi.fn();
    (CodexcliMcp as any).forDeletion = vi.fn().mockImplementation((params) => ({
      ...params,
      isDeletable: () => true,
      getRelativeFilePath: () => params.relativeFilePath,
    }));
    (CopilotMcp as any).fromFile = vi.fn();
    (CopilotMcp as any).fromRulesyncMcp = vi.fn();
    (CopilotMcp as any).forDeletion = vi.fn().mockImplementation((params) => ({
      ...params,
      isDeletable: () => true,
      getRelativeFilePath: () => params.relativeFilePath,
    }));
    (CopilotcliMcp as any).fromFile = vi.fn();
    (CopilotcliMcp as any).fromRulesyncMcp = vi.fn();
    (CopilotcliMcp as any).forDeletion = vi.fn().mockImplementation((params) => ({
      ...params,
      isDeletable: () => true,
      getRelativeFilePath: () => params.relativeFilePath,
    }));
    (CursorMcp as any).fromFile = vi.fn();
    (CursorMcp as any).fromRulesyncMcp = vi.fn();
    (CursorMcp as any).forDeletion = vi.fn().mockImplementation((params) => ({
      ...params,
      isDeletable: () => true,
      getRelativeFilePath: () => params.relativeFilePath,
    }));
    (OpencodeMcp as any).fromFile = vi.fn();
    (OpencodeMcp as any).fromRulesyncMcp = vi.fn();
    (OpencodeMcp as any).forDeletion = vi.fn().mockImplementation((params) => ({
      ...params,
      isDeletable: () => true,
      getRelativeFilePath: () => params.relativeFilePath,
    }));
    (RooMcp as any).fromFile = vi.fn();
    (RooMcp as any).fromRulesyncMcp = vi.fn();
    (RooMcp as any).forDeletion = vi.fn().mockImplementation((params) => ({
      ...params,
      isDeletable: () => true,
      getRelativeFilePath: () => params.relativeFilePath,
    }));
    (RulesyncMcp as any).fromFile = vi.fn();
    // stripMcpServerFields/forTarget return the same instance by default
    // (no-op for mocked tests)
    (RulesyncMcp.prototype as any).stripMcpServerFields = vi.fn().mockReturnThis();
    (RulesyncMcp.prototype as any).forTarget = vi.fn().mockReturnThis();
    // The class is auto-mocked, so `fileContent` is never parsed here: tests
    // that care about the server map override this per case.
    (RulesyncMcp.prototype as any).getJson = vi.fn().mockReturnValue({ mcpServers: {} });
  });

  afterEach(async () => {
    await cleanup();
  });

  describe("constructor", () => {
    it("should create instance with valid tool target", () => {
      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      expect(processor).toBeInstanceOf(McpProcessor);
    });

    it("should create instance with default outputRoot", () => {
      const processor = new McpProcessor({ logger: createMockLogger(), toolTarget: "cursor" });

      expect(processor).toBeInstanceOf(McpProcessor);
    });

    it("should throw error with invalid tool target", () => {
      expect(() => {
        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "invalid" as McpProcessorToolTarget,
        });
        return processor;
      }).toThrow();
    });
  });

  describe("loadRulesyncFiles", () => {
    it("should load rulesync MCP files successfully", async () => {
      const mockRulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ servers: {} }),
      });

      vi.mocked(RulesyncMcp.fromRoots).mockResolvedValue(mockRulesyncMcp);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
        inputRoots: [testDir],
      });

      const files = await processor.loadRulesyncFiles();

      expect(files).toHaveLength(1);
      expect(files[0]).toBe(mockRulesyncMcp);
      expect(RulesyncMcp.fromRoots).toHaveBeenCalledWith(
        expect.objectContaining({ inputRoots: [testDir] }),
      );
    });

    it("should return empty array when no MCP files found", async () => {
      vi.mocked(RulesyncMcp.fromRoots).mockRejectedValue(new Error("File not found"));

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      const files = await processor.loadRulesyncFiles();

      expect(files).toHaveLength(0);
    });

    it("should not flag a source load failure when the file is simply absent", async () => {
      vi.mocked(RulesyncMcp.fromRoots).mockRejectedValue(
        new RulesyncSourceNotFoundError("No .rulesync/mcp.jsonc found."),
      );

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      await processor.loadRulesyncFiles();

      expect(processor.hasRulesyncSourceLoadFailure()).toBe(false);
    });

    it("should flag a source load failure on a bare ENOENT from the read itself", async () => {
      // The loader reports genuine absence with `RulesyncSourceNotFoundError`,
      // so an `ENOENT` that escapes it comes from a read that had already
      // established the file was there — the source went away mid-run, or the
      // read path is broken. Either way it is not "this feature has no source".
      vi.mocked(RulesyncMcp.fromRoots).mockRejectedValue(
        Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
      );

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      await processor.loadRulesyncFiles();

      expect(processor.hasRulesyncSourceLoadFailure()).toBe(true);
    });

    it("should flag a source load failure when the file exists but cannot be parsed", async () => {
      vi.mocked(RulesyncMcp.fromRoots).mockRejectedValue(new Error("Invalid transport type"));

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      await processor.loadRulesyncFiles();

      expect(processor.hasRulesyncSourceLoadFailure()).toBe(true);
    });
  });

  describe("loadToolFiles", () => {
    describe("claudecode", () => {
      it("should load ClaudecodeMcp files", async () => {
        const mockMcp = new ClaudecodeMcp({
          outputRoot: testDir,
          relativeDirPath: ".claudecode",
          relativeFilePath: "mcp.json",
          fileContent: JSON.stringify({ servers: {} }),
        });

        vi.mocked(ClaudecodeMcp.fromFile).mockResolvedValue(mockMcp);

        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "claudecode",
        });

        const files = await processor.loadToolFiles();

        expect(files).toHaveLength(1);
        expect(files[0]).toBe(mockMcp);
        expect(ClaudecodeMcp.fromFile).toHaveBeenCalledWith({
          outputRoot: testDir,
          validate: true,
          global: false,
          logger: expect.any(Object),
        });
      });

      it("should load ClaudecodeMcp files for claudecode-legacy target", async () => {
        const mockMcp = new ClaudecodeMcp({
          outputRoot: testDir,
          relativeDirPath: ".claudecode",
          relativeFilePath: "mcp.json",
          fileContent: JSON.stringify({ servers: {} }),
        });

        vi.mocked(ClaudecodeMcp.fromFile).mockResolvedValue(mockMcp);

        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "claudecode-legacy",
        });

        const files = await processor.loadToolFiles();

        expect(files).toHaveLength(1);
        expect(files[0]).toBe(mockMcp);
        expect(ClaudecodeMcp.fromFile).toHaveBeenCalledWith({
          outputRoot: testDir,
          validate: true,
          global: false,
          logger: expect.any(Object),
        });
      });

      it("should load ClaudecodeMcp files in global mode", async () => {
        const mockMcp = new ClaudecodeMcp({
          outputRoot: testDir,
          relativeDirPath: ".claude",
          relativeFilePath: ".claude.json",
          fileContent: JSON.stringify({ mcpServers: {} }),
        });

        vi.mocked(ClaudecodeMcp.fromFile).mockResolvedValue(mockMcp);

        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "claudecode",
          global: true,
        });

        const files = await processor.loadToolFiles();

        expect(files).toHaveLength(1);
        expect(files[0]).toBe(mockMcp);
        expect(ClaudecodeMcp.fromFile).toHaveBeenCalledWith({
          outputRoot: testDir,
          validate: true,
          global: true,
          logger: expect.any(Object),
        });
      });
    });

    describe("cline", () => {
      it("should load ClineMcp files", async () => {
        const mockMcp = new ClineMcp({
          outputRoot: testDir,
          relativeDirPath: ".cline",
          relativeFilePath: "mcp.json",
          fileContent: JSON.stringify({ servers: {} }),
        });

        vi.mocked(ClineMcp.fromFile).mockResolvedValue(mockMcp);

        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "cline",
        });

        const files = await processor.loadToolFiles();

        expect(files).toHaveLength(1);
        expect(files[0]).toBe(mockMcp);
        expect(ClineMcp.fromFile).toHaveBeenCalledWith({
          outputRoot: testDir,
          validate: true,
          global: false,
          logger: expect.any(Object),
        });
      });
    });

    describe("copilot", () => {
      it("should load CopilotMcp files", async () => {
        const mockMcp = new CopilotMcp({
          outputRoot: testDir,
          relativeDirPath: ".github",
          relativeFilePath: "copilot-mcp.yml",
          fileContent: JSON.stringify({ servers: {} }),
        });

        vi.mocked(CopilotMcp.fromFile).mockResolvedValue(mockMcp);

        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "copilot",
        });

        const files = await processor.loadToolFiles();

        expect(files).toHaveLength(1);
        expect(files[0]).toBe(mockMcp);
        expect(CopilotMcp.fromFile).toHaveBeenCalledWith({
          outputRoot: testDir,
          validate: true,
          global: false,
          logger: expect.any(Object),
        });
      });
    });

    describe("copilotcli", () => {
      it("should load CopilotcliMcp files", async () => {
        const mockMcp = new CopilotcliMcp({
          outputRoot: testDir,
          relativeDirPath: ".copilot",
          relativeFilePath: "mcp-config.json",
          fileContent: JSON.stringify({ mcpServers: {} }),
        });

        vi.mocked(CopilotcliMcp.fromFile).mockResolvedValue(mockMcp);

        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "copilotcli",
        });

        const files = await processor.loadToolFiles();

        expect(files).toHaveLength(1);
        expect(files[0]).toBe(mockMcp);
        expect(CopilotcliMcp.fromFile).toHaveBeenCalledWith({
          outputRoot: testDir,
          validate: true,
          global: false,
          logger: expect.any(Object),
        });
      });

      it("should load CopilotcliMcp files in global mode", async () => {
        const mockMcp = new CopilotcliMcp({
          outputRoot: testDir,
          relativeDirPath: ".copilot",
          relativeFilePath: "mcp-config.json",
          fileContent: JSON.stringify({ mcpServers: {} }),
        });

        vi.mocked(CopilotcliMcp.fromFile).mockResolvedValue(mockMcp);

        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "copilotcli",
          global: true,
        });

        const files = await processor.loadToolFiles();

        expect(files).toHaveLength(1);
        expect(files[0]).toBe(mockMcp);
        expect(CopilotcliMcp.fromFile).toHaveBeenCalledWith({
          outputRoot: testDir,
          validate: true,
          global: true,
          logger: expect.any(Object),
        });
      });
    });

    describe("cursor", () => {
      it("should load CursorMcp files", async () => {
        const mockMcp = new CursorMcp({
          outputRoot: testDir,
          relativeDirPath: ".cursor",
          relativeFilePath: "mcp.json",
          fileContent: JSON.stringify({ servers: {} }),
        });

        vi.mocked(CursorMcp.fromFile).mockResolvedValue(mockMcp);

        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "cursor",
        });

        const files = await processor.loadToolFiles();

        expect(files).toHaveLength(1);
        expect(files[0]).toBe(mockMcp);
        expect(CursorMcp.fromFile).toHaveBeenCalledWith({
          outputRoot: testDir,
          validate: true,
          global: false,
          logger: expect.any(Object),
        });
      });
    });

    describe("codexcli", () => {
      it("should load CodexcliMcp files in global mode", async () => {
        const mockMcp = {
          getRelativeDirPath: () => ".codex",
          getRelativeFilePath: () => "config.toml",
        } as any;

        vi.mocked(CodexcliMcp.fromFile).mockResolvedValue(mockMcp);

        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "codexcli",
          global: true,
        });

        const files = await processor.loadToolFiles();

        expect(files).toHaveLength(1);
        expect(files[0]).toBe(mockMcp);
        expect(CodexcliMcp.fromFile).toHaveBeenCalledWith({
          outputRoot: testDir,
          validate: true,
          global: true,
          logger: expect.any(Object),
        });
      });

      it("should throw error when used in local mode", async () => {
        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "codexcli",
          global: false,
        });

        vi.mocked(CodexcliMcp.fromFile).mockRejectedValue(
          new Error("getSettablePaths is not supported for CodexcliMcp"),
        );

        const files = await processor.loadToolFiles();

        expect(files).toHaveLength(0);
      });
    });

    describe("roo", () => {
      it("should load RooMcp files", async () => {
        const mockMcp = new RooMcp({
          outputRoot: testDir,
          relativeDirPath: ".roo",
          relativeFilePath: "mcp.json",
          fileContent: JSON.stringify({ servers: {} }),
        });

        vi.mocked(RooMcp.fromFile).mockResolvedValue(mockMcp);

        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "roo",
        });

        const files = await processor.loadToolFiles();

        expect(files).toHaveLength(1);
        expect(files[0]).toBe(mockMcp);
        expect(RooMcp.fromFile).toHaveBeenCalledWith({
          outputRoot: testDir,
          validate: true,
          global: false,
          logger: expect.any(Object),
        });
      });
    });

    it("should return empty array when no tool files found", async () => {
      vi.mocked(CopilotMcp.fromFile).mockRejectedValue(new Error("File not found"));

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      const files = await processor.loadToolFiles();

      expect(files).toHaveLength(0);
    });

    it("should return empty array when unsupported tool target in catch block", async () => {
      // Create a processor with a valid toolTarget
      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      // Override the toolTarget property to simulate an unsupported target
      // This will trigger the default case and throw an error that's caught
      (processor as any).toolTarget = "unsupported";

      // The method should not reject, but should return empty array as it catches errors
      const files = await processor.loadToolFiles();
      expect(files).toEqual([]);
    });
  });

  describe("convertRulesyncFilesToToolFiles", () => {
    it("should convert rulesync files to claudecode tool files", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ servers: {} }),
      });

      const mockToolMcp = new ClaudecodeMcp({
        outputRoot: testDir,
        relativeDirPath: ".claudecode",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ servers: {} }),
      });

      vi.mocked(ClaudecodeMcp.fromRulesyncMcp).mockResolvedValue(mockToolMcp);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBe(mockToolMcp);
      expect(ClaudecodeMcp.fromRulesyncMcp).toHaveBeenCalledWith({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
        logger: expect.any(Object),
        preserveUnowned: false,
      });
    });

    it("should convert rulesync files to claudecode tool files in global mode", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      const mockToolMcp = new ClaudecodeMcp({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: ".claude.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      vi.mocked(ClaudecodeMcp.fromRulesyncMcp).mockResolvedValue(mockToolMcp);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });

      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBe(mockToolMcp);
      expect(ClaudecodeMcp.fromRulesyncMcp).toHaveBeenCalledWith({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
        logger: expect.any(Object),
        preserveUnowned: false,
      });
    });

    it("should convert rulesync files to cline tool files", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ servers: {} }),
      });

      const mockToolMcp = new ClineMcp({
        outputRoot: testDir,
        relativeDirPath: ".cline",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ servers: {} }),
      });

      vi.mocked(ClineMcp.fromRulesyncMcp).mockResolvedValue(mockToolMcp);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "cline",
      });

      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBe(mockToolMcp);
      expect(ClineMcp.fromRulesyncMcp).toHaveBeenCalledWith({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
        logger: expect.any(Object),
        preserveUnowned: false,
      });
    });

    it("should convert rulesync files to copilot tool files", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ servers: {} }),
      });

      const mockToolMcp = new CopilotMcp({
        outputRoot: testDir,
        relativeDirPath: ".github",
        relativeFilePath: "copilot-mcp.yml",
        fileContent: JSON.stringify({ servers: {} }),
      });

      vi.mocked(CopilotMcp.fromRulesyncMcp).mockResolvedValue(mockToolMcp);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBe(mockToolMcp);
      expect(CopilotMcp.fromRulesyncMcp).toHaveBeenCalledWith({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
        logger: expect.any(Object),
        preserveUnowned: false,
      });
    });

    it("should convert rulesync files to copilotcli tool files", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      const mockToolMcp = new CopilotcliMcp({
        outputRoot: testDir,
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      vi.mocked(CopilotcliMcp.fromRulesyncMcp).mockResolvedValue(mockToolMcp);
      // The `disabledMcpServers` settings writer reads the real servers, which
      // the mocked RulesyncMcp does not carry; nothing is disabled here anyway.
      vi.spyOn(CopilotcliMcp, "getAuxiliaryFiles").mockResolvedValue([]);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilotcli",
      });

      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBe(mockToolMcp);
      expect(CopilotcliMcp.fromRulesyncMcp).toHaveBeenCalledWith({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
        logger: expect.any(Object),
        preserveUnowned: false,
      });
    });

    it("should convert rulesync files to copilotcli tool files in global mode", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      const mockToolMcp = new CopilotcliMcp({
        outputRoot: testDir,
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      vi.mocked(CopilotcliMcp.fromRulesyncMcp).mockResolvedValue(mockToolMcp);
      // The `disabledMcpServers` settings writer reads the real servers, which
      // the mocked RulesyncMcp does not carry; nothing is disabled here anyway.
      vi.spyOn(CopilotcliMcp, "getAuxiliaryFiles").mockResolvedValue([]);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilotcli",
        global: true,
      });

      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBe(mockToolMcp);
      expect(CopilotcliMcp.fromRulesyncMcp).toHaveBeenCalledWith({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
        logger: expect.any(Object),
        preserveUnowned: false,
      });
    });

    it("should convert rulesync files to cursor tool files", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ servers: {} }),
      });

      const mockToolMcp = new CursorMcp({
        outputRoot: testDir,
        relativeDirPath: ".cursor",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ servers: {} }),
      });

      vi.mocked(CursorMcp.fromRulesyncMcp).mockResolvedValue(mockToolMcp);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "cursor",
      });

      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBe(mockToolMcp);
      expect(CursorMcp.fromRulesyncMcp).toHaveBeenCalledWith({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
        logger: expect.any(Object),
        preserveUnowned: false,
      });
    });

    it("should convert rulesync files to codexcli tool files in global mode", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      const mockToolMcp = {
        getRelativeDirPath: () => ".codex",
        getRelativeFilePath: () => "config.toml",
      } as any;

      vi.mocked(CodexcliMcp.fromRulesyncMcp).mockResolvedValue(mockToolMcp);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "codexcli",
        global: true,
      });

      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBe(mockToolMcp);
      expect(CodexcliMcp.fromRulesyncMcp).toHaveBeenCalledWith({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
        logger: expect.any(Object),
        preserveUnowned: false,
      });
    });

    it("should convert rulesync files to roo tool files", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ servers: {} }),
      });

      const mockToolMcp = new RooMcp({
        outputRoot: testDir,
        relativeDirPath: ".roo",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ servers: {} }),
      });

      vi.mocked(RooMcp.fromRulesyncMcp).mockReturnValue(mockToolMcp);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "roo",
      });

      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBe(mockToolMcp);
      expect(RooMcp.fromRulesyncMcp).toHaveBeenCalledWith({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
        logger: expect.any(Object),
        preserveUnowned: false,
      });
    });

    it("should throw error when no RulesyncMcp found", async () => {
      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      await expect(processor.convertRulesyncFilesToToolFiles([])).rejects.toThrow(
        `No ${RULESYNC_MCP_RELATIVE_FILE_PATH} found.`,
      );
    });

    it("should throw error for unsupported tool target", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ servers: {} }),
      });

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      // Override the toolTarget property to simulate an unsupported target
      (processor as any).toolTarget = "unsupported";

      await expect(processor.convertRulesyncFilesToToolFiles([rulesyncMcp])).rejects.toThrow(
        "Unsupported tool target: unsupported",
      );
    });

    it("should strip enabledTools and disabledTools for tools that do not support them", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      vi.mocked(ClaudecodeMcp.fromRulesyncMcp).mockResolvedValue({} as any);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(rulesyncMcp.stripMcpServerFields).toHaveBeenCalledWith([
        "enabledTools",
        "disabledTools",
      ]);
    });

    it("should check the target for a dropped Copilot CLI oidc field", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });
      vi.mocked(ClaudecodeMcp.fromRulesyncMcp).mockResolvedValue({} as any);
      const logger = createMockLogger();

      const processor = new McpProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });
      await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(warnCopilotcliOidcNotWritten).toHaveBeenCalledWith({
        rulesyncMcp,
        toolTarget: "claudecode",
        global: false,
        logger,
      });
    });

    it.each([
      ["antigravity-cli", AntigravityCliMcp],
      ["antigravity-ide", AntigravityIdeMcp],
      ["antigravity-plugin", AntigravityPluginMcp],
    ] as const)(
      "should not strip enabledTools and disabledTools for %s",
      async (toolTarget, mcpClass) => {
        // Antigravity documents both a per-server `enabledTools` allowlist and a
        // `disabledTools` denylist under the canonical names.
        const rulesyncMcp = new RulesyncMcp({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify({ mcpServers: {} }),
        });

        vi.spyOn(mcpClass, "fromRulesyncMcp").mockResolvedValue({
          getFilePath: () => "mcp.json",
          getFileContent: () => "{}",
        } as any);

        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget,
        });

        await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

        expect(rulesyncMcp.stripMcpServerFields).toHaveBeenCalledWith([]);
      },
    );

    it("should not strip enabledTools and disabledTools for codexcli", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      vi.mocked(CodexcliMcp.fromRulesyncMcp).mockResolvedValue({} as any);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "codexcli",
        global: true,
      });

      await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(rulesyncMcp.stripMcpServerFields).toHaveBeenCalledWith([]);
    });

    it("should not strip enabledTools and disabledTools for opencode", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      const mockToolMcp = {} as any;
      vi.mocked(OpencodeMcp.fromRulesyncMcp).mockResolvedValue(mockToolMcp);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "opencode",
      });

      await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(rulesyncMcp.stripMcpServerFields).toHaveBeenCalledWith([]);
    });

    it("should pass the feature options to the tool class", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });
      vi.mocked(OpencodeMcp.fromRulesyncMcp).mockResolvedValue({} as any);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "opencode",
        featureOptions: { configShape: "v2" },
      });

      await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(OpencodeMcp.fromRulesyncMcp).toHaveBeenCalledWith(
        expect.objectContaining({ featureOptions: { configShape: "v2" } }),
      );
    });

    it.each([
      { preserveUnownedMcpServers: undefined, expected: false },
      { preserveUnownedMcpServers: true, expected: true },
    ])(
      "should pass preserveUnownedMcpServers=$preserveUnownedMcpServers to the tool class as preserveUnowned=$expected",
      async ({ preserveUnownedMcpServers, expected }) => {
        const rulesyncMcp = new RulesyncMcp({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify({ mcpServers: {} }),
        });
        vi.mocked(CodexcliMcp.fromRulesyncMcp).mockResolvedValue({} as any);

        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "codexcli",
          ...(preserveUnownedMcpServers === undefined ? {} : { preserveUnownedMcpServers }),
        });

        await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

        expect(CodexcliMcp.fromRulesyncMcp).toHaveBeenCalledWith(
          expect.objectContaining({ preserveUnowned: expected }),
        );
      },
    );

    it("should not strip enabledTools and disabledTools for kilo", async () => {
      // Kilo's `tools` map is the same surface OpenCode's is, and the Kilo
      // adapter has always imported it; stripping the fields left it unable to
      // write back a filter it had just read.
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      vi.spyOn(KiloMcp, "fromRulesyncMcp").mockResolvedValue({} as KiloMcp);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "kilo",
      });

      await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(rulesyncMcp.stripMcpServerFields).toHaveBeenCalledWith([]);
    });

    it("should not strip enabledTools and disabledTools for Hermes Agent", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      vi.spyOn(HermesagentMcp, "fromRulesyncMcp").mockResolvedValue({} as HermesagentMcp);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "hermesagent",
        global: true,
      });

      await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(rulesyncMcp.stripMcpServerFields).toHaveBeenCalledWith([]);
    });

    it.each([
      [false, ["enabledTools", "disabledTools"]],
      [true, ["disabledTools"]],
    ] as const)(
      "should resolve copilot's per-scope enabledTools support (global: %s)",
      async (global, expectedStripped) => {
        // The shared project `.mcp.json` carries no tool filter, while the global
        // `~/.copilot/mcp-config.json` reads it as the `tools` allowlist.
        const rulesyncMcp = new RulesyncMcp({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify({ mcpServers: {} }),
        });

        vi.spyOn(CopilotMcp, "fromRulesyncMcp").mockResolvedValue({} as CopilotMcp);
        vi.spyOn(CopilotMcp, "getAuxiliaryFiles").mockResolvedValue([]);

        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "copilot",
          global,
        });

        await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

        expect(rulesyncMcp.stripMcpServerFields).toHaveBeenCalledWith(expectedStripped);
      },
    );

    it("should preserve disabledTools but strip enabledTools for Kiro targets", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      vi.spyOn(KiroMcp, "fromRulesyncMcp").mockResolvedValue({} as KiroMcp);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "kiro-cli",
      });

      await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(rulesyncMcp.stripMcpServerFields).toHaveBeenCalledWith(["enabledTools"]);
    });

    it("should preserve disabledTools but strip enabledTools for Vibe", async () => {
      // Vibe's `_MCPBase.disabled_tools` is the canonical field; it has no
      // per-server `enabled_tools`. Stripping the wrong one here made the
      // adapter's mapping unreachable, which only an e2e run could catch.
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      vi.spyOn(VibeMcp, "fromRulesyncMcp").mockResolvedValue({} as VibeMcp);

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "vibe",
      });

      await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(rulesyncMcp.stripMcpServerFields).toHaveBeenCalledWith(["enabledTools"]);
    });

    it.each(["roo", "zoocode"] as const)(
      "should preserve disabledTools but strip enabledTools for %s",
      async (toolTarget) => {
        // Zoo Code's per-server MCP schema carries `disabledTools` and no
        // `enabledTools`, so the filter is denylist-only. Stripping it deleted a
        // filter already written in `.roo/mcp.json` on the next generate.
        const rulesyncMcp = new RulesyncMcp({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify({ mcpServers: {} }),
        });

        vi.spyOn(RooMcp, "fromRulesyncMcp").mockReturnValue({} as RooMcp);

        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget,
        });

        await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

        expect(rulesyncMcp.stripMcpServerFields).toHaveBeenCalledWith(["enabledTools"]);
      },
    );

    it("should warn which servers lose a tool filter the target does not read", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });
      vi.mocked(rulesyncMcp.getJson).mockReturnValue({
        mcpServers: {
          filtered: { command: "server", enabledTools: ["read"] },
          denied: { command: "server", disabledTools: ["write"] },
          plain: { command: "server" },
        },
      } as any);

      vi.spyOn(RooMcp, "fromRulesyncMcp").mockReturnValue({} as RooMcp);

      const logger = createMockLogger();
      const processor = new McpProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "zoocode",
      });

      await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      // Zoo Code reads `disabledTools` but has no allowlist key, so only the
      // `enabledTools` server is reported and the untouched ones stay quiet.
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        "zoocode does not read the per-server `enabledTools` MCP tool filter; dropping it from filtered.",
      );
    });

    it("should not warn when no server authored a dropped tool filter", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });
      vi.mocked(rulesyncMcp.getJson).mockReturnValue({
        mcpServers: { plain: { command: "server" } },
      } as any);

      vi.spyOn(RooMcp, "fromRulesyncMcp").mockReturnValue({} as RooMcp);

      const logger = createMockLogger();
      const processor = new McpProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "zoocode",
      });

      await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should not strip enabledTools and disabledTools for Factory Droid", async () => {
      // Droid documents both a per-server `enabledTools` allowlist and a
      // `disabledTools` exclusion list (https://docs.factory.com/harness/mcp).
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });
      vi.mocked(rulesyncMcp.getJson).mockReturnValue({
        mcpServers: {
          filtered: { command: "server", enabledTools: ["read"], disabledTools: ["write"] },
        },
      } as any);

      vi.spyOn(FactorydroidMcp, "fromRulesyncMcp").mockResolvedValue({} as FactorydroidMcp);

      const logger = createMockLogger();
      const processor = new McpProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "factorydroid",
      });

      await processor.convertRulesyncFilesToToolFiles([rulesyncMcp]);

      expect(rulesyncMcp.stripMcpServerFields).toHaveBeenCalledWith([]);
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe("convertToolFilesToRulesyncFiles", () => {
    it("should return empty array when no tool files provided", async () => {
      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles([]);

      expect(rulesyncFiles).toHaveLength(0);
    });

    // Note: Tests for filtering ToolMcp instances are complex due to instanceof mocking
    // across different vi.mock modules. The core functionality is tested through integration tests.
  });

  describe("getToolTargets", () => {
    it("should return supported tool targets", () => {
      const targets = McpProcessor.getToolTargets();
      expect(targets).toContain("claudecode");
      expect(targets).toContain("claudecode-legacy");
      // cline MCP is global-only (no project-scoped MCP), so it is NOT a
      // project-mode target.
      expect(targets).not.toContain("cline");
      expect(targets).not.toContain("cortexcode"); // cortexcode MCP is global-only too
      expect(targets).toContain("codewhale"); // .codewhale/mcp.json
      expect(targets).toContain("copilot");
      expect(targets).toContain("copilotcli");
      expect(targets).toContain("cursor");
      expect(targets).toContain("roo");
      expect(targets).toContain("codexcli"); // codexcli supports both project and global
      expect(targets).toContain("kilo"); // kilo supports both project and global
      expect(targets).toContain("vibe");
      expect(targets).toContain("bob");
      expect(targets).toContain("tabnine");
      expect(targets).toContain("codebuff"); // .agents/mcp.json
    });

    it("should include kilo in global tool targets", () => {
      // Kilo CLI is an OpenCode fork and reads global MCP from
      // ~/.config/kilo/kilo.json(c), so it must be present in the
      // global-mode supported targets list.
      const globalTargets = McpProcessor.getToolTargets({ global: true });
      expect(globalTargets).toContain("kilo");
      expect(globalTargets).toContain("opencode"); // sanity: parity with opencode
      expect(globalTargets).toContain("cline"); // cline MCP is global-only
      expect(globalTargets).toContain("cortexcode"); // ~/.snowflake/cortex/mcp.json
      expect(globalTargets).toContain("codewhale"); // ~/.codewhale/mcp.json
      expect(globalTargets).toContain("vibe");
      expect(globalTargets).toContain("bob"); // ~/.bob/settings/mcp.json
      expect(globalTargets).toContain("tabnine"); // ~/.tabnine/agent/settings.json
      expect(globalTargets).toContain("codebuff"); // ~/.agents/mcp.json
    });
  });

  describe("McpProcessorToolTargetSchema", () => {
    it("should validate valid tool targets", () => {
      expect(() => v.parse(McpProcessorToolTargetSchema, "copilot")).not.toThrow();
      expect(() => v.parse(McpProcessorToolTargetSchema, "copilotcli")).not.toThrow();
      expect(() => v.parse(McpProcessorToolTargetSchema, "cursor")).not.toThrow();
      expect(() => v.parse(McpProcessorToolTargetSchema, "claudecode")).not.toThrow();
      expect(() => v.parse(McpProcessorToolTargetSchema, "claudecode-legacy")).not.toThrow();
      expect(() => v.parse(McpProcessorToolTargetSchema, "cline")).not.toThrow();
      expect(() => v.parse(McpProcessorToolTargetSchema, "codexcli")).not.toThrow();
      expect(() => v.parse(McpProcessorToolTargetSchema, "roo")).not.toThrow();
      expect(() => v.parse(McpProcessorToolTargetSchema, "vibe")).not.toThrow();
    });

    it("should reject invalid tool targets", () => {
      expect(() => v.parse(McpProcessorToolTargetSchema, "invalid")).toThrow();
      expect(() => v.parse(McpProcessorToolTargetSchema, "")).toThrow();
      expect(() => v.parse(McpProcessorToolTargetSchema, 123)).toThrow();
      expect(() => v.parse(McpProcessorToolTargetSchema, null)).toThrow();
      expect(() => v.parse(McpProcessorToolTargetSchema, undefined)).toThrow();
    });
  });

  describe("loadToolFiles with forDeletion: true", () => {
    it("should return deletable files only", async () => {
      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

      expect(filesToDelete).toHaveLength(1);
      expect(filesToDelete[0]?.getRelativeFilePath()).toBe(".mcp.json");
      expect(vi.mocked(CopilotMcp).forDeletion).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: testDir,
        }),
      );
    });

    it("should work for all supported tool targets", async () => {
      const targets: McpProcessorToolTarget[] = [
        "claudecode",
        "claudecode-legacy",
        "cline",
        "copilot",
        "cursor",
        "roo",
      ];
      for (const target of targets) {
        const processor = new McpProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: target,
        });

        const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

        // Should return files since forDeletion creates instances for deletion
        expect(filesToDelete).toHaveLength(1);
      }
    });

    it("should handle errors gracefully", async () => {
      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      // Override the toolTarget property to simulate an unsupported target
      (processor as any).toolTarget = "unsupported";

      const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

      // Should return empty array when error occurs
      expect(filesToDelete).toEqual([]);
    });

    it("should filter out non-deletable files in global mode", async () => {
      // Mock forDeletion to return non-deletable instance
      (vi.mocked(ClaudecodeMcp).forDeletion as ReturnType<typeof vi.fn>).mockImplementation(
        (params: { relativeFilePath: string }) => ({
          ...params,
          isDeletable: () => false,
          getRelativeFilePath: () => params.relativeFilePath,
        }),
      );

      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });

      const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

      // loadToolFiles with forDeletion: true should filter out non-deletable files
      expect(filesToDelete).toHaveLength(0);
    });

    it("should not filter out deletable files in local mode", async () => {
      const processor = new McpProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: false,
      });

      const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

      // Should return files in local mode
      expect(filesToDelete).toHaveLength(1);
      expect(filesToDelete[0]?.getRelativeFilePath()).toBe(".mcp.json");
    });
  });
});
