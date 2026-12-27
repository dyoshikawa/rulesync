import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, MockedFunction, vi } from "vite-plus/test";

import {
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { expectMarkdownLinesWithin } from "../../test-utils/markdown-lines.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import {
  ensureDir,
  findFilesByGlobs,
  readFileContent,
  writeFileContent,
} from "../../utils/file.js";
import { ClaudecodeCommand } from "./claudecode-command.js";
import { ClineCommand } from "./cline-command.js";
import { CommandsProcessor, CommandsProcessorToolTarget } from "./commands-processor.js";
import { CursorCommand } from "./cursor-command.js";
import { JunieCommand } from "./junie-command.js";
import { KiloCommand } from "./kilo-command.js";
import { OpenCodeCommand } from "./opencode-command.js";
import { RooCommand } from "./roo-command.js";
import { RulesyncCommand } from "./rulesync-command.js";
import { ToolCommand } from "./tool-command.js";

const logger = createMockLogger();

/**
 * Creates a mock getFactory that throws an error for unsupported tool targets.
 * Used to test error handling when an invalid tool target is provided.
 */
const createMockGetFactoryThatThrowsUnsupported = () => {
  throw new Error("Unsupported tool target: unsupported");
};

// Mock the dependencies
vi.mock("../../utils/file.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/file.js")>();
  return {
    ...actual,
    findFilesByGlobs: vi.fn(),
    // The loader only globs once the source directory is known to be readable,
    // and these tests drive the glob result directly.
    directoryExistsStrict: vi.fn().mockResolvedValue(true),
  };
});
// Mock RulesyncCommand after importing it
vi.mock("./rulesync-command.js");
vi.mock("./claudecode-command.js", () => ({
  ClaudecodeCommand: vi.fn().mockImplementation(function (config) {
    return { ...config, isDeletable: () => true };
  }),
}));
vi.mock("./junie-command.js", () => ({
  JunieCommand: vi.fn().mockImplementation(function (config) {
    return { ...config, isDeletable: () => true };
  }),
}));
vi.mock("./kilo-command.js", () => ({
  KiloCommand: vi.fn().mockImplementation(function (config) {
    return { ...config, isDeletable: () => true };
  }),
}));
vi.mock("./opencode-command.js", () => ({
  OpenCodeCommand: vi.fn().mockImplementation(function (config) {
    return { ...config, isDeletable: () => true };
  }),
}));
vi.mock("./roo-command.js", () => ({
  RooCommand: vi.fn().mockImplementation(function (config) {
    return { ...config, isDeletable: () => true };
  }),
}));
vi.mock("./cline-command.js", () => ({
  ClineCommand: vi.fn().mockImplementation(function (config) {
    return { ...config, isDeletable: () => true };
  }),
}));
vi.mock("./cursor-command.js", () => ({
  CursorCommand: vi.fn().mockImplementation(function (config) {
    return { ...config, isDeletable: () => true };
  }),
}));

const mockFindFilesByGlobs = findFilesByGlobs as MockedFunction<typeof findFilesByGlobs>;

// Set up RulesyncCommand mock
vi.mocked(RulesyncCommand).mockImplementation(function (config: any) {
  const instance = Object.create(RulesyncCommand.prototype);
  Object.assign(instance, config);
  instance.getRelativeFilePath = () => config.relativeFilePath;
  instance.getRelativeDirPath = () => config.relativeDirPath;
  instance.getOutputRoot = () => config.outputRoot;
  instance.getFrontmatter = () => config.frontmatter;
  instance.getBody = () => config.body;
  instance.getFileContent = () => config.fileContent;
  instance.withRelativeFilePath = (newPath: string) =>
    new RulesyncCommand({ ...config, relativeFilePath: newPath });
  return instance;
});

// Set up static methods after mocking
vi.mocked(RulesyncCommand).fromFile = vi.fn();
vi.mocked(RulesyncCommand).getSettablePaths = vi
  .fn()
  .mockReturnValue({ relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH });

// Set up static methods after mocking
vi.mocked(ClaudecodeCommand).fromFile = vi.fn();
vi.mocked(ClaudecodeCommand).fromRulesyncCommand = vi.fn();
vi.mocked(ClaudecodeCommand).isTargetedByRulesyncCommand = vi.fn().mockReturnValue(true);
vi.mocked(ClaudecodeCommand).getSettablePaths = vi.fn().mockImplementation((_options = {}) => ({
  relativeDirPath: join(".claude", "commands"),
}));
vi.mocked(ClaudecodeCommand).forDeletion = vi.fn().mockImplementation((params) => ({
  ...params,
  isDeletable: () => true,
  getRelativeFilePath: () => params.relativeFilePath,
}));

// Set up static methods after mocking
vi.mocked(JunieCommand).fromFile = vi.fn();
vi.mocked(JunieCommand).fromRulesyncCommand = vi.fn();
vi.mocked(JunieCommand).isTargetedByRulesyncCommand = vi.fn().mockReturnValue(true);
vi.mocked(JunieCommand).getSettablePaths = vi.fn().mockImplementation((_options = {}) => ({
  relativeDirPath: join(".junie", "commands"),
}));
vi.mocked(JunieCommand).forDeletion = vi.fn().mockImplementation((params) => ({
  ...params,
  isDeletable: () => true,
  getRelativeFilePath: () => params.relativeFilePath,
}));

// Set up static methods after mocking
vi.mocked(KiloCommand).fromFile = vi.fn();
vi.mocked(KiloCommand).fromRulesyncCommand = vi.fn();
vi.mocked(KiloCommand).isTargetedByRulesyncCommand = vi.fn().mockReturnValue(true);
vi.mocked(KiloCommand).getSettablePaths = vi
  .fn()
  .mockReturnValue({ relativeDirPath: join(".kilo", "workflows") });
vi.mocked(KiloCommand).forDeletion = vi.fn().mockImplementation((params) => ({
  ...params,
  isDeletable: () => true,
  getRelativeFilePath: () => params.relativeFilePath,
}));

// Set up static methods after mocking
vi.mocked(OpenCodeCommand).fromFile = vi.fn();
vi.mocked(OpenCodeCommand).fromRulesyncCommand = vi.fn();
vi.mocked(OpenCodeCommand).isTargetedByRulesyncCommand = vi.fn().mockReturnValue(true);
vi.mocked(OpenCodeCommand).getSettablePaths = vi.fn().mockImplementation((options = {}) => ({
  relativeDirPath: options.global
    ? join(".config", "opencode", "commands")
    : join(".opencode", "commands"),
}));
vi.mocked(OpenCodeCommand).forDeletion = vi.fn().mockImplementation((params) => ({
  ...params,
  isDeletable: () => true,
  getRelativeFilePath: () => params.relativeFilePath,
}));
vi.mocked(OpenCodeCommand).loadAdditionalImportFiles = vi.fn().mockResolvedValue([]);

// Set up static methods after mocking
vi.mocked(RooCommand).fromFile = vi.fn();
vi.mocked(RooCommand).fromRulesyncCommand = vi.fn();
vi.mocked(RooCommand).isTargetedByRulesyncCommand = vi.fn().mockReturnValue(true);
vi.mocked(RooCommand).getSettablePaths = vi
  .fn()
  .mockReturnValue({ relativeDirPath: join(".roo", "commands") });
vi.mocked(RooCommand).forDeletion = vi.fn().mockImplementation((params) => ({
  ...params,
  isDeletable: () => true,
  getRelativeFilePath: () => params.relativeFilePath,
}));

// Set up static methods after mocking
vi.mocked(ClineCommand).fromFile = vi.fn();
vi.mocked(ClineCommand).fromRulesyncCommand = vi.fn();
vi.mocked(ClineCommand).isTargetedByRulesyncCommand = vi.fn().mockReturnValue(true);
vi.mocked(ClineCommand).getSettablePaths = vi.fn().mockImplementation((options = {}) => ({
  relativeDirPath: options.global
    ? join("Documents", "Cline", "Workflows")
    : join(".clinerules", "workflows"),
}));
vi.mocked(ClineCommand).forDeletion = vi.fn().mockImplementation((params) => ({
  ...params,
  isDeletable: () => true,
  getRelativeFilePath: () => params.relativeFilePath,
}));

// Set up static methods after mocking
vi.mocked(CursorCommand).fromFile = vi.fn();
vi.mocked(CursorCommand).fromRulesyncCommand = vi.fn();
vi.mocked(CursorCommand).isTargetedByRulesyncCommand = vi.fn().mockReturnValue(true);
vi.mocked(CursorCommand).getSettablePaths = vi.fn().mockImplementation((_options = {}) => ({
  relativeDirPath: join(".cursor", "commands"),
}));
vi.mocked(CursorCommand).forDeletion = vi.fn().mockImplementation((params) => ({
  ...params,
  isDeletable: () => true,
  getRelativeFilePath: () => params.relativeFilePath,
}));

describe("CommandsProcessor", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  let processor: CommandsProcessor;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await cleanup();
  });

  describe("constructor", () => {
    it("should create instance with valid tool target", () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });
      expect(processor).toBeInstanceOf(CommandsProcessor);
    });

    it("should create instance with claudecode-legacy tool target", () => {
      processor = new CommandsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode-legacy",
      });

      expect(processor).toBeInstanceOf(CommandsProcessor);
    });

    it("should throw error for invalid tool target", () => {
      expect(() => {
        processor = new CommandsProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "invalid" as CommandsProcessorToolTarget,
        });
      }).toThrow();
    });

    it("should use process.cwd() as default outputRoot", () => {
      processor = new CommandsProcessor({ logger, toolTarget: "claudecode" });
      expect(processor).toBeInstanceOf(CommandsProcessor);
    });

    it("should accept global parameter", () => {
      processor = new CommandsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });
      expect(processor).toBeInstanceOf(CommandsProcessor);
    });

    it("should default global to false", () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });
      expect((processor as any).global).toBe(false);
    });
  });

  describe("convertRulesyncFilesToToolFiles", () => {
    beforeEach(() => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });
    });

    it("should convert rulesync commands to claudecode commands", async () => {
      const mockRulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["claudecode"],
          description: "test description",
        },
        body: "test content",
      });

      const mockClaudecodeCommand = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: join(".claude", "commands"),
        relativeFilePath: "test.md",
        frontmatter: {
          description: "test description",
        },
        body: "converted content",
      });

      vi.mocked(ClaudecodeCommand.fromRulesyncCommand).mockReturnValue(mockClaudecodeCommand);

      const result = await processor.convertRulesyncFilesToToolFiles([mockRulesyncCommand]);

      expect(ClaudecodeCommand.fromRulesyncCommand).toHaveBeenCalledWith({
        outputRoot: expect.any(String),
        rulesyncCommand: mockRulesyncCommand,
        global: false,
        logger: expect.anything(),
        runToolTargets: [],
      });
      expect(result).toEqual([mockClaudecodeCommand]);
    });

    it("should pass global parameter to ClaudecodeCommand.fromRulesyncCommand", async () => {
      processor = new CommandsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });

      const mockRulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["claudecode"],
          description: "test description",
        },
        body: "test content",
      });

      const mockClaudecodeCommand = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: join(".claude", "commands"),
        relativeFilePath: "test.md",
        frontmatter: {
          description: "test description",
        },
        body: "converted content",
      });

      vi.mocked(ClaudecodeCommand.fromRulesyncCommand).mockReturnValue(mockClaudecodeCommand);

      await processor.convertRulesyncFilesToToolFiles([mockRulesyncCommand]);

      expect(ClaudecodeCommand.fromRulesyncCommand).toHaveBeenCalledWith({
        outputRoot: expect.any(String),
        rulesyncCommand: mockRulesyncCommand,
        global: true,
        logger: expect.anything(),
        runToolTargets: [],
      });
    });

    it("should convert rulesync commands to roo commands", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "roo" });

      const mockRulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["roo"],
          description: "test description",
        },
        body: "test content",
      });

      const mockRooCommand = new RooCommand({
        outputRoot: testDir,
        relativeDirPath: join(".roo", "commands"),
        relativeFilePath: "test.md",
        frontmatter: {
          description: "test description",
        },
        body: "converted content",
      });

      vi.mocked(RooCommand.fromRulesyncCommand).mockReturnValue(mockRooCommand);

      const result = await processor.convertRulesyncFilesToToolFiles([mockRulesyncCommand]);

      expect(RooCommand.fromRulesyncCommand).toHaveBeenCalledWith({
        outputRoot: expect.any(String),
        rulesyncCommand: mockRulesyncCommand,
        global: false,
        logger: expect.anything(),
        runToolTargets: [],
      });
      expect(result).toEqual([mockRooCommand]);
    });

    it("should pass global parameter to CursorCommand.fromRulesyncCommand", async () => {
      processor = new CommandsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "cursor",
        global: true,
      });

      const mockRulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["cursor"],
          description: "test description",
        },
        body: "test content",
      });

      const mockCursorCommand = new CursorCommand({
        outputRoot: testDir,
        relativeDirPath: join(".cursor", "commands"),
        relativeFilePath: "test.md",
        frontmatter: {},
        body: "converted content",
      });

      vi.mocked(CursorCommand.fromRulesyncCommand).mockReturnValue(mockCursorCommand);

      await processor.convertRulesyncFilesToToolFiles([mockRulesyncCommand]);

      expect(CursorCommand.fromRulesyncCommand).toHaveBeenCalledWith({
        outputRoot: expect.any(String),
        rulesyncCommand: mockRulesyncCommand,
        global: true,
        logger: expect.anything(),
        runToolTargets: [],
      });
    });

    it("should flatten subdirectory path for supportsSubdirectory=false tools (generate)", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });

      const mockRulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: join("pj", "test.md"),
        frontmatter: {
          targets: ["cursor"],
          description: "test description",
        },
        body: "test content",
      });

      const mockCursorCommand = new CursorCommand({
        outputRoot: testDir,
        relativeDirPath: join(".cursor", "commands"),
        relativeFilePath: "test.md",
        frontmatter: {},
        body: "converted content",
      });

      vi.mocked(CursorCommand.fromRulesyncCommand).mockReturnValue(mockCursorCommand);

      await processor.convertRulesyncFilesToToolFiles([mockRulesyncCommand]);

      const calledArgs = vi.mocked(CursorCommand.fromRulesyncCommand).mock.calls[0]![0]!;
      expect(calledArgs.rulesyncCommand.getRelativeFilePath()).toBe("test.md");
    });

    it("should preserve subdirectory path for supportsSubdirectory=true tools (generate)", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

      const mockRulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: join("pj", "test.md"),
        frontmatter: {
          targets: ["claudecode"],
          description: "test description",
        },
        body: "test content",
      });

      const mockClaudecodeCommand = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: join(".claude", "commands"),
        relativeFilePath: join("pj", "test.md"),
        frontmatter: {
          description: "test description",
        },
        body: "converted content",
      });

      vi.mocked(ClaudecodeCommand.fromRulesyncCommand).mockReturnValue(mockClaudecodeCommand);

      await processor.convertRulesyncFilesToToolFiles([mockRulesyncCommand]);

      const calledArgs = vi.mocked(ClaudecodeCommand.fromRulesyncCommand).mock.calls[0]![0]!;
      expect(calledArgs.rulesyncCommand.getRelativeFilePath()).toBe(join("pj", "test.md"));
    });

    it("keeps one subdirectory level for junie and skips deeper commands with a warning", async () => {
      const warnLogger = createMockLogger();
      processor = new CommandsProcessor({
        logger: warnLogger,
        outputRoot: testDir,
        toolTarget: "junie",
      });
      const command = (relativeFilePath: string) =>
        new RulesyncCommand({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
          relativeFilePath,
          frontmatter: { targets: ["junie"], description: relativeFilePath },
          body: "content",
        });
      vi.mocked(JunieCommand.fromRulesyncCommand).mockImplementation(
        ({ rulesyncCommand }) =>
          ({ relativeFilePath: rulesyncCommand.getRelativeFilePath() }) as never,
      );

      await processor.convertRulesyncFilesToToolFiles([
        command(join("git", "commit.md")),
        command(join("git", "deep", "push.md")),
      ]);

      const writtenPaths = vi
        .mocked(JunieCommand.fromRulesyncCommand)
        .mock.calls.map(([params]) => params.rulesyncCommand.getRelativeFilePath());
      expect(writtenPaths).toEqual([join("git", "commit.md")]);
      expect(warnLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("only reads commands up to 1 subdirectory level(s) deep"),
      );
    });

    it("should warn when flattened command paths collide for supportsSubdirectory=false tools", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });

      const commandInPj = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: join("pj", "test.md"),
        frontmatter: {
          targets: ["cursor"],
          description: "pj command",
        },
        body: "content from pj",
      });
      const commandInOps = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: join("ops", "test.md"),
        frontmatter: {
          targets: ["cursor"],
          description: "ops command",
        },
        body: "content from ops",
      });

      vi.mocked(CursorCommand.fromRulesyncCommand)
        .mockReturnValueOnce(
          new CursorCommand({
            outputRoot: testDir,
            relativeDirPath: join(".cursor", "commands"),
            relativeFilePath: "test.md",
            frontmatter: {},
            body: "converted from pj",
          }),
        )
        .mockReturnValueOnce(
          new CursorCommand({
            outputRoot: testDir,
            relativeDirPath: join(".cursor", "commands"),
            relativeFilePath: "test.md",
            frontmatter: {},
            body: "converted from ops",
          }),
        );

      const result = await processor.convertRulesyncFilesToToolFiles([commandInPj, commandInOps]);

      expect(result).toHaveLength(2);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'both map to "test.md". Only the last processed command will be used',
        ),
      );
    });

    it('should join path segments when flattenedCommandNaming is "path" (generate)', async () => {
      processor = new CommandsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "cursor",
        flattenedCommandNaming: "path",
      });

      const nestedCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: join("update", "confluence", "docs.md"),
        frontmatter: {
          targets: ["cursor"],
          description: "test description",
        },
        body: "test content",
      });

      vi.mocked(CursorCommand.fromRulesyncCommand).mockReturnValue(
        new CursorCommand({
          outputRoot: testDir,
          relativeDirPath: join(".cursor", "commands"),
          relativeFilePath: "update-confluence-docs.md",
          frontmatter: {},
          body: "converted content",
        }),
      );

      await processor.convertRulesyncFilesToToolFiles([nestedCommand]);

      const calledArgs = vi.mocked(CursorCommand.fromRulesyncCommand).mock.calls[0]![0]!;
      expect(calledArgs.rulesyncCommand.getRelativeFilePath()).toBe("update-confluence-docs.md");
    });

    it('should not warn about collisions when flattenedCommandNaming is "path" keeps names unique', async () => {
      processor = new CommandsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "cursor",
        flattenedCommandNaming: "path",
      });

      const commandInPj = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: join("pj", "test.md"),
        frontmatter: {
          targets: ["cursor"],
          description: "pj command",
        },
        body: "content from pj",
      });
      const commandInOps = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: join("ops", "test.md"),
        frontmatter: {
          targets: ["cursor"],
          description: "ops command",
        },
        body: "content from ops",
      });

      vi.mocked(CursorCommand.fromRulesyncCommand)
        .mockReturnValueOnce(
          new CursorCommand({
            outputRoot: testDir,
            relativeDirPath: join(".cursor", "commands"),
            relativeFilePath: "pj-test.md",
            frontmatter: {},
            body: "converted from pj",
          }),
        )
        .mockReturnValueOnce(
          new CursorCommand({
            outputRoot: testDir,
            relativeDirPath: join(".cursor", "commands"),
            relativeFilePath: "ops-test.md",
            frontmatter: {},
            body: "converted from ops",
          }),
        );

      const result = await processor.convertRulesyncFilesToToolFiles([commandInPj, commandInOps]);

      expect(result).toHaveLength(2);
      expect(logger.warn).not.toHaveBeenCalled();
      const calls = vi.mocked(CursorCommand.fromRulesyncCommand).mock.calls;
      expect(calls[0]![0]!.rulesyncCommand.getRelativeFilePath()).toBe("pj-test.md");
      expect(calls[1]![0]!.rulesyncCommand.getRelativeFilePath()).toBe("ops-test.md");
    });

    it('should preserve subdirectory path for supportsSubdirectory=true tools when flattenedCommandNaming is "path"', async () => {
      processor = new CommandsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        flattenedCommandNaming: "path",
      });

      const nestedCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: join("pj", "test.md"),
        frontmatter: {
          targets: ["claudecode"],
          description: "test description",
        },
        body: "test content",
      });

      vi.mocked(ClaudecodeCommand.fromRulesyncCommand).mockReturnValue(
        new ClaudecodeCommand({
          outputRoot: testDir,
          relativeDirPath: join(".claude", "commands"),
          relativeFilePath: join("pj", "test.md"),
          frontmatter: {
            description: "test description",
          },
          body: "converted content",
        }),
      );

      await processor.convertRulesyncFilesToToolFiles([nestedCommand]);

      const calledArgs = vi.mocked(ClaudecodeCommand.fromRulesyncCommand).mock.calls[0]![0]!;
      expect(calledArgs.rulesyncCommand.getRelativeFilePath()).toBe(join("pj", "test.md"));
    });

    it("should filter out non-rulesync command files", async () => {
      const mockRulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["claudecode"],
          description: "test description",
        },
        body: "test content",
      });

      const mockClaudecodeCommand = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: join(".claude", "commands"),
        relativeFilePath: "test.md",
        frontmatter: {
          description: "test description",
        },
        body: "converted content",
      });

      vi.mocked(ClaudecodeCommand.fromRulesyncCommand).mockReturnValue(mockClaudecodeCommand);

      const mockOtherFile = { type: "other" };

      const result = await processor.convertRulesyncFilesToToolFiles([
        mockRulesyncCommand,
        mockOtherFile as any,
      ]);

      expect(result).toHaveLength(1);
    });

    it("should skip a command the tool refuses to write, checked on the flattened path", async () => {
      // `getWriteBlockReason` is the per-command write gate; it runs after
      // flattening so the tool sees the name it would load, and a refused
      // command is dropped with a warning instead of reaching
      // `fromRulesyncCommand` or the collision bookkeeping.
      const getWriteBlockReason = vi
        .fn()
        .mockImplementation(({ rulesyncCommand }: { rulesyncCommand: RulesyncCommand }) =>
          rulesyncCommand.getRelativeFilePath() === "goal.md" ? "the name is reserved" : null,
        );
      vi.mocked(KiloCommand).getWriteBlockReason = getWriteBlockReason;
      try {
        processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "kilo" });

        const reserved = new RulesyncCommand({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
          relativeFilePath: join("nested", "goal.md"),
          frontmatter: { targets: ["kilo"], description: "reserved" },
          body: "reserved",
        });
        const allowed = new RulesyncCommand({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
          relativeFilePath: "review.md",
          frontmatter: { targets: ["kilo"], description: "allowed" },
          body: "allowed",
        });
        const converted = new KiloCommand({
          outputRoot: testDir,
          relativeDirPath: join(".kilo", "commands"),
          relativeFilePath: "review.md",
          frontmatter: {},
          body: "converted",
        });
        vi.mocked(KiloCommand.fromRulesyncCommand).mockReturnValue(converted);

        const result = await processor.convertRulesyncFilesToToolFiles([reserved, allowed]);

        expect(result).toEqual([converted]);
        expect(getWriteBlockReason).toHaveBeenCalledTimes(2);
        expect(getWriteBlockReason.mock.calls[0]![0]!.rulesyncCommand.getRelativeFilePath()).toBe(
          "goal.md",
        );
        expect(getWriteBlockReason.mock.calls[0]![0]!.global).toBe(false);
        expect(vi.mocked(KiloCommand.fromRulesyncCommand)).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringMatching(
            /^Skipping command "nested[/\\]+goal\.md" for 'kilo': the name is reserved$/,
          ),
        );
      } finally {
        delete (KiloCommand as { getWriteBlockReason?: unknown }).getWriteBlockReason;
      }
    });
  });

  describe("convertToolFilesToRulesyncFiles", () => {
    beforeEach(() => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });
    });

    it("should convert tool commands to rulesync commands", async () => {
      // Since the mocking is interfering with instanceof checks, let's test the behavior more directly
      // We'll create a minimal mock that the method can actually work with
      const mockRulesyncCommand = {
        getBody: () => "converted content",
        getFrontmatter: () => ({
          targets: ["claudecode"],
          description: "test description",
        }),
      };

      const mockToolCommand = {
        toRulesyncCommand: vi.fn().mockReturnValue(mockRulesyncCommand),
        // Add the ToolCommand constructor properties to make instanceof work
        constructor: { name: "ToolCommand" },
      };

      // Manually set the prototype to make instanceof ToolCommand return true
      Object.setPrototypeOf(mockToolCommand, ToolCommand.prototype);

      const result = await processor.convertToolFilesToRulesyncFiles([mockToolCommand as any]);

      expect(result).toHaveLength(1);
      expect(mockToolCommand.toRulesyncCommand).toHaveBeenCalled();
      expect(result[0]).toBe(mockRulesyncCommand);
    });

    it("should preserve subdirectory path through toRulesyncCommand in import flow", async () => {
      const mockRulesyncCommand = {
        getBody: () => "subdirectory content",
        getRelativeFilePath: () => join("pj", "test.md"),
        getFrontmatter: () => ({
          targets: ["claudecode"],
          description: "subdirectory command",
        }),
      };

      const mockToolCommand = {
        toRulesyncCommand: vi.fn().mockReturnValue(mockRulesyncCommand),
      };

      Object.setPrototypeOf(mockToolCommand, ToolCommand.prototype);

      const result = await processor.convertToolFilesToRulesyncFiles([mockToolCommand as any]);

      expect(result).toHaveLength(1);
      expect(result[0]!.getRelativeFilePath()).toBe(join("pj", "test.md"));
    });

    it("should filter out non-tool command files", async () => {
      const mockRulesyncCommand = {
        getBody: () => "converted content",
        getFrontmatter: () => ({
          targets: ["claudecode"],
          description: "test description",
        }),
      };

      const mockToolCommand = {
        toRulesyncCommand: vi.fn().mockReturnValue(mockRulesyncCommand),
      };

      // Set prototype to make instanceof ToolCommand return true
      Object.setPrototypeOf(mockToolCommand, ToolCommand.prototype);

      const mockOtherFile = { type: "other" };

      const result = await processor.convertToolFilesToRulesyncFiles([
        mockToolCommand as any,
        mockOtherFile as any,
      ]);

      // Only the ToolCommand should be processed, the other file should be filtered out
      expect(result).toHaveLength(1);
      expect(mockToolCommand.toRulesyncCommand).toHaveBeenCalled();
    });
  });

  describe("loadRulesyncFiles", () => {
    beforeEach(() => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });
    });

    it("should load rulesync command files successfully", async () => {
      const mockPaths = [
        join(RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "test1.md"),
        join(RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "test2.md"),
      ];
      const mockRulesyncCommands = [
        new RulesyncCommand({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
          relativeFilePath: "test1.md",
          frontmatter: {
            targets: ["claudecode"],
            description: "test description 1",
          },
          body: "content1",
        }),
        new RulesyncCommand({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
          relativeFilePath: "test2.md",
          frontmatter: {
            targets: ["claudecode"],
            description: "test description 2",
          },
          body: "content2",
        }),
      ];

      mockFindFilesByGlobs.mockResolvedValueOnce(mockPaths).mockResolvedValueOnce([]);
      vi.mocked(RulesyncCommand.fromFile)
        .mockResolvedValueOnce(mockRulesyncCommands[0]!)
        .mockResolvedValueOnce(mockRulesyncCommands[1]!);

      const result = await processor.loadRulesyncFiles();

      expect(mockFindFilesByGlobs).toHaveBeenCalledWith("**/*.md", {
        cwd: join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH),
      });
      expect(RulesyncCommand.fromFile).toHaveBeenCalledTimes(2);
      expect(RulesyncCommand.fromFile).toHaveBeenCalledWith({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test1.md",
      });
      expect(RulesyncCommand.fromFile).toHaveBeenCalledWith({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test2.md",
      });
      expect(logger.debug).toHaveBeenCalledWith("Successfully loaded 2 rulesync commands");
      expect(result).toEqual(mockRulesyncCommands);
    });

    it("should never scan for copilot in global mode (no legacy global prompt tree)", async () => {
      processor = new CommandsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "copilot",
        global: true,
      });

      // A stray file in ~/.copilot/skills/ is left to the skills feature.
      mockFindFilesByGlobs.mockResolvedValue([
        join(testDir, ".copilot", "skills", "stray.prompt.md"),
      ]);

      expect(await processor.loadToolFiles()).toEqual([]);
      expect(await processor.loadToolFiles({ forDeletion: true })).toEqual([]);
      expect(mockFindFilesByGlobs).not.toHaveBeenCalled();
    });

    it("should still scan the legacy .github/prompts tree for copilot in project mode", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "copilot" });
      mockFindFilesByGlobs.mockResolvedValue([]);

      await processor.loadToolFiles({ forDeletion: true });

      expect(mockFindFilesByGlobs).toHaveBeenCalledWith(
        "*.prompt.md",
        expect.objectContaining({ cwd: join(testDir, ".github", "prompts") }),
      );
    });

    it("should throw error when file loading fails", async () => {
      const mockPaths = [
        join(RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "test1.md"),
        join(RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "test2.md"),
      ];
      const mockRulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test1.md",
        frontmatter: {
          targets: ["claudecode"],
          description: "test description",
        },
        body: "content1",
      });

      mockFindFilesByGlobs.mockResolvedValueOnce(mockPaths).mockResolvedValueOnce([]);
      vi.mocked(RulesyncCommand.fromFile)
        .mockResolvedValueOnce(mockRulesyncCommand)
        .mockRejectedValueOnce(new Error("Failed to load"));

      await expect(processor.loadRulesyncFiles()).rejects.toThrow("Failed to load");
    });

    it("should return empty array when no files found", async () => {
      mockFindFilesByGlobs.mockResolvedValue([]);

      const result = await processor.loadRulesyncFiles();

      expect(result).toEqual([]);
      expect(logger.debug).toHaveBeenCalledWith("Successfully loaded 0 rulesync commands");
    });

    it("should load curated commands fetched from sources, with local commands taking precedence", async () => {
      const commandsDir = join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH);
      const curatedDir = join(testDir, RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH);
      mockFindFilesByGlobs.mockImplementation(async (_globs, options) =>
        options?.cwd === curatedDir
          ? [join(curatedDir, "review.md"), join(curatedDir, "shared.md")]
          : [join(commandsDir, "shared.md")],
      );
      vi.mocked(RulesyncCommand.fromFile).mockImplementation(
        async ({ relativeDirPath, relativeFilePath }) =>
          new RulesyncCommand({
            outputRoot: testDir,
            relativeDirPath: relativeDirPath ?? RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
            relativeFilePath,
            frontmatter: { targets: ["*"], description: relativeFilePath },
            body: "body",
          }),
      );

      const result = await processor.loadRulesyncFiles();

      expect(RulesyncCommand.fromFile).toHaveBeenCalledTimes(2);
      expect(RulesyncCommand.fromFile).toHaveBeenCalledWith({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "shared.md",
      });
      expect(RulesyncCommand.fromFile).toHaveBeenCalledWith({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "review.md",
      });
      expect(result.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
        "review.md",
        "shared.md",
      ]);
    });

    it("should keep only canonical frontmatter in curated commands", async () => {
      const curatedDir = join(testDir, RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH);
      mockFindFilesByGlobs.mockImplementation(async (_globs, options) =>
        options?.cwd === curatedDir ? [join(curatedDir, "deploy.md")] : [],
      );
      vi.mocked(RulesyncCommand.fromFile).mockImplementation(
        async ({ relativeDirPath, relativeFilePath }) =>
          new RulesyncCommand({
            outputRoot: testDir,
            relativeDirPath: relativeDirPath ?? RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
            relativeFilePath,
            frontmatter: {
              targets: ["*"],
              description: "Deploy",
              claudecode: { "allowed-tools": "Bash(*)", hooks: {}, model: "haiku" },
            },
            body: "body",
          }),
      );

      const [command] = (await processor.loadRulesyncFiles()) as RulesyncCommand[];

      expect(command?.getFrontmatter()).toEqual({ targets: ["*"], description: "Deploy" });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`deploy.md": claudecode. A command installed from a source`),
      );
    });

    it("should load rulesync command files from subdirectories", async () => {
      const mockPaths = [
        join(RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "pj", "foo.md"),
        join(RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "bar.md"),
      ];
      const mockRulesyncCommands = [
        new RulesyncCommand({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
          relativeFilePath: join("pj", "foo.md"),
          frontmatter: {
            targets: ["claudecode"],
            description: "subdirectory command",
          },
          body: "content1",
        }),
        new RulesyncCommand({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
          relativeFilePath: "bar.md",
          frontmatter: {
            targets: ["claudecode"],
            description: "flat command",
          },
          body: "content2",
        }),
      ];

      mockFindFilesByGlobs.mockResolvedValueOnce(mockPaths).mockResolvedValueOnce([]);
      vi.mocked(RulesyncCommand.fromFile)
        .mockResolvedValueOnce(mockRulesyncCommands[0]!)
        .mockResolvedValueOnce(mockRulesyncCommands[1]!);

      const result = await processor.loadRulesyncFiles();

      expect(RulesyncCommand.fromFile).toHaveBeenNthCalledWith(1, {
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: join("pj", "foo.md"),
      });
      expect(RulesyncCommand.fromFile).toHaveBeenNthCalledWith(2, {
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "bar.md",
      });
      expect(result).toEqual(mockRulesyncCommands);
    });

    it("should reject path traversal in loadRulesyncFiles", async () => {
      mockFindFilesByGlobs.mockResolvedValue([
        join(RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "..", "..", "etc", "passwd"),
      ]);

      await expect(processor.loadRulesyncFiles()).rejects.toThrow("Path traversal detected");
    });
  });

  describe("loadToolFiles", () => {
    it("should load claudecode commands with correct parameters", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

      const mockPaths = [join(testDir, ".claude", "commands", "test.md")];
      const mockCommand = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: join(".claude", "commands"),
        relativeFilePath: "test.md",
        frontmatter: {
          description: "test description",
        },
        body: "content",
      });

      mockFindFilesByGlobs.mockResolvedValue(mockPaths);
      vi.mocked(ClaudecodeCommand.fromFile).mockResolvedValue(mockCommand);

      const result = await processor.loadToolFiles();

      expect(mockFindFilesByGlobs).toHaveBeenCalledWith(
        "**/*.md",
        // Loading follows symlinks; collecting deletion candidates does not.
        { cwd: join(testDir, ".claude", "commands"), followSymbolicLinks: true },
      );
      expect(ClaudecodeCommand.fromFile).toHaveBeenCalledWith({
        outputRoot: testDir,
        relativeFilePath: "test.md",
        global: false,
      });
      expect(logger.debug).toHaveBeenCalledWith("Successfully loaded 1 .claude/commands commands");
      expect(result).toEqual([mockCommand]);
    });

    it("should load roo commands with correct parameters", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "roo" });

      const mockPaths = [join(testDir, ".roo", "commands", "test.md")];
      const mockCommand = new RooCommand({
        outputRoot: testDir,
        relativeDirPath: join(".roo", "commands"),
        relativeFilePath: "test.md",
        frontmatter: {
          description: "test description",
        },
        body: "content",
      });

      mockFindFilesByGlobs.mockResolvedValue(mockPaths);
      vi.mocked(RooCommand.fromFile).mockResolvedValue(mockCommand);

      const result = await processor.loadToolFiles();

      expect(result).toEqual([mockCommand]);
    });

    it.each([{ toolTarget: "devin" as const }])(
      "should never scan the skills tree for $toolTarget (import and deletion are no-ops)",
      async ({ toolTarget }) => {
        processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget });

        // Even with stray flat .md files in the scanned directory, neither
        // import nor deletion touches them (skipToolFileScan).
        mockFindFilesByGlobs.mockResolvedValue([join(testDir, ".devin", "skills", "stray.md")]);

        expect(await processor.loadToolFiles()).toEqual([]);
        expect(await processor.loadToolFiles({ forDeletion: true })).toEqual([]);
        expect(mockFindFilesByGlobs).not.toHaveBeenCalled();
      },
    );

    it("should throw error when file loading fails", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

      const mockPaths = [
        join(testDir, ".claude", "commands", "test1.md"),
        join(testDir, ".claude", "commands", "test2.md"),
      ];
      const mockCommand = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: join(".claude", "commands"),
        relativeFilePath: "test1.md",
        frontmatter: {
          description: "test description",
        },
        body: "content",
      });

      mockFindFilesByGlobs.mockResolvedValue(mockPaths);
      vi.mocked(ClaudecodeCommand.fromFile)
        .mockResolvedValueOnce(mockCommand)
        .mockRejectedValueOnce(new Error("Failed to load"));

      await expect(processor.loadToolFiles()).rejects.toThrow("Failed to load");
    });

    it("should pass global parameter when loading claudecode commands", async () => {
      processor = new CommandsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });

      const mockPaths = [join(testDir, ".claude", "commands", "test.md")];
      const mockCommand = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: join(".claude", "commands"),
        relativeFilePath: "test.md",
        frontmatter: {
          description: "test description",
        },
        body: "content",
      });

      mockFindFilesByGlobs.mockResolvedValue(mockPaths);
      vi.mocked(ClaudecodeCommand.fromFile).mockResolvedValue(mockCommand);

      await processor.loadToolFiles();

      expect(ClaudecodeCommand.fromFile).toHaveBeenCalledWith({
        outputRoot: testDir,
        relativeFilePath: "test.md",
        global: true,
      });
    });

    it("should pass global parameter when loading cursor commands", async () => {
      processor = new CommandsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "cursor",
        global: true,
      });

      const mockPaths = [join(testDir, ".cursor", "commands", "test.md")];
      const mockCommand = new CursorCommand({
        outputRoot: testDir,
        relativeDirPath: join(".cursor", "commands"),
        relativeFilePath: "test.md",
        frontmatter: {},
        body: "content",
      });

      mockFindFilesByGlobs.mockResolvedValue(mockPaths);
      vi.mocked(CursorCommand.fromFile).mockResolvedValue(mockCommand);

      await processor.loadToolFiles();

      expect(CursorCommand.fromFile).toHaveBeenCalledWith({
        outputRoot: testDir,
        relativeFilePath: "test.md",
        global: true,
      });
    });

    it("should load tool commands from subdirectories", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

      const mockPaths = [
        join(testDir, ".claude", "commands", "pj", "foo.md"),
        join(testDir, ".claude", "commands", "bar.md"),
      ];
      const mockCommand1 = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: join(".claude", "commands"),
        relativeFilePath: join("pj", "foo.md"),
        frontmatter: { description: "subdirectory command" },
        body: "content1",
      });
      const mockCommand2 = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: join(".claude", "commands"),
        relativeFilePath: "bar.md",
        frontmatter: { description: "flat command" },
        body: "content2",
      });

      mockFindFilesByGlobs.mockResolvedValue(mockPaths);
      vi.mocked(ClaudecodeCommand.fromFile)
        .mockResolvedValueOnce(mockCommand1)
        .mockResolvedValueOnce(mockCommand2);

      const result = await processor.loadToolFiles();

      expect(ClaudecodeCommand.fromFile).toHaveBeenCalledWith({
        outputRoot: testDir,
        relativeFilePath: join("pj", "foo.md"),
        global: false,
      });
      expect(ClaudecodeCommand.fromFile).toHaveBeenCalledWith({
        outputRoot: testDir,
        relativeFilePath: "bar.md",
        global: false,
      });
      expect(result).toEqual([mockCommand1, mockCommand2]);
    });

    it("should load tool commands from subdirectories for deletion", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

      mockFindFilesByGlobs.mockResolvedValue([
        join(testDir, ".claude", "commands", "pj", "foo.md"),
      ]);

      const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

      expect(filesToDelete).toHaveLength(1);
      expect(vi.mocked(ClaudecodeCommand).forDeletion).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: testDir,
          relativeFilePath: join("pj", "foo.md"),
        }),
      );
    });

    it("should produce correct relative paths for deeply nested files in forDeletion mode", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

      mockFindFilesByGlobs.mockResolvedValue([
        join(testDir, ".claude", "commands", "pj", "sub", "deep.md"),
      ]);

      await processor.loadToolFiles({ forDeletion: true });

      expect(vi.mocked(ClaudecodeCommand).forDeletion).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: testDir,
          relativeFilePath: join("pj", "sub", "deep.md"),
        }),
      );
    });

    it("should throw error for unsupported tool target", async () => {
      processor = new CommandsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        getFactory: createMockGetFactoryThatThrowsUnsupported,
      });

      await expect(processor.loadToolFiles()).rejects.toThrow(
        "Unsupported tool target: unsupported",
      );
    });

    it("should use top-level only glob for supportsSubdirectory=false tools (import)", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });

      mockFindFilesByGlobs.mockResolvedValue([]);

      await processor.loadToolFiles();

      expect(mockFindFilesByGlobs).toHaveBeenCalledWith(
        "*.md",
        // Loading follows symlinks; collecting deletion candidates does not.
        { cwd: join(testDir, ".cursor", "commands"), followSymbolicLinks: true },
      );
      // Should NOT contain "**" in the glob pattern
      const calledGlob = mockFindFilesByGlobs.mock.calls[0]![0] as string;
      expect(calledGlob).not.toContain(join("**", "*.md"));
    });

    it("should scan one subdirectory level for junie (import)", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "junie" });

      mockFindFilesByGlobs.mockResolvedValue([]);

      await processor.loadToolFiles();

      expect(mockFindFilesByGlobs).toHaveBeenCalledWith(["*.md", "*/*.md"], {
        cwd: join(testDir, ".junie", "commands"),
        followSymbolicLinks: true,
      });
    });

    it("should use recursive glob for supportsSubdirectory=true tools (import)", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

      mockFindFilesByGlobs.mockResolvedValue([]);

      await processor.loadToolFiles();

      expect(mockFindFilesByGlobs).toHaveBeenCalledWith(
        "**/*.md",
        // Loading follows symlinks; collecting deletion candidates does not.
        { cwd: join(testDir, ".claude", "commands"), followSymbolicLinks: true },
      );
    });
  });

  describe("getSimulatedConventionSection", () => {
    it("wraps every line at 80 columns without splitting inline code or changing the wording", () => {
      const section = CommandsProcessor.getSimulatedConventionSection();

      expectMarkdownLinesWithin({ text: section, width: 80 });
      expect(section.split("\n")[0]).toBe("## Simulated Custom Slash Commands");
      expect(section).toContain(
        "\nUsers can use the following syntax to invoke a custom command.\n",
      );
      expect(section).toContain("\n```txt\ns/<command> [arguments]\n```\n");
      // The paths are written with forward slashes on every platform.
      expect(section.split("\n\n").map((paragraph) => paragraph.replaceAll("\n", " "))).toContain(
        "When users call a custom slash command, you have to look for the markdown file, `.rulesync/commands/{command}.md` (or, for a command installed from a declared source, `.rulesync/commands/.curated/{command}.md`), then execute the contents of that file as the block of operations.",
      );
    });
  });

  describe("getToolTargets", () => {
    it("should exclude simulated targets by default", () => {
      const targets = CommandsProcessor.getToolTargets();
      expect(new Set(targets)).toEqual(
        new Set([
          "aiderdesk",
          "freehand",
          "antigravity-cli",
          "antigravity-ide",
          "augmentcode",
          "augmentcode-plugin",
          "bob",
          "claudecode",
          "claudecode-plugin",
          "claudecode-legacy",
          "cline",
          "codebuddy",
          "codewhale",
          "codexcli",
          "commandcode",
          "continue",
          "copilot",
          "copilotcli-plugin",
          "crush",
          "cursor",
          "factorydroid",
          "gajaecode",
          "goose",
          "gitlabduo",
          "gitlabduo-plugin",
          "grokbuild",
          "hermesagent",
          "junie",
          "kilo",
          "kimi-code-plugin",
          "kiro",
          "kiro-cli",
          "kiro-ide",
          "lettacode",
          "maki",
          "mimocode",
          "omp",
          "opencode",
          "opencodev1",
          "pi",
          "qoder",
          "qodercn",
          "qwencode",
          "reasonix",
          "roo",
          "zoocode",
          "rovodev",
          "tabnine",
          "takt",
          "theia",
          "trae",
          "devin",
          "warp",
          "kimi-code",
          "zcode",
          "zcode-plugin",
          "zed",
        ]),
      );
    });

    it("should include simulated targets when includeSimulated is true", () => {
      const targets = CommandsProcessor.getToolTargets({ includeSimulated: true });
      expect(new Set(targets)).toEqual(
        new Set([
          "agentsmd",
          "aiderdesk",
          "freehand",
          "antigravity-cli",
          "antigravity-ide",
          "augmentcode",
          "augmentcode-plugin",
          "bob",
          "claudecode",
          "claudecode-plugin",
          "claudecode-legacy",
          "cline",
          "codebuddy",
          "codewhale",
          "codexcli",
          "commandcode",
          "continue",
          "copilot",
          "copilotcli-plugin",
          "crush",
          "cursor",
          "factorydroid",
          "gajaecode",
          "goose",
          "gitlabduo",
          "gitlabduo-plugin",
          "grokbuild",
          "hermesagent",
          "junie",
          "kilo",
          "kimi-code-plugin",
          "kiro",
          "kiro-cli",
          "kiro-ide",
          "lettacode",
          "maki",
          "mimocode",
          "omp",
          "opencode",
          "opencodev1",
          "pi",
          "qoder",
          "qodercn",
          "qwencode",
          "reasonix",
          "roo",
          "zoocode",
          "rovodev",
          "tabnine",
          "takt",
          "theia",
          "trae",
          "devin",
          "warp",
          "kimi-code",
          "zcode",
          "zcode-plugin",
          "zed",
        ]),
      );
    });
  });

  describe("getToolTargets with global: true", () => {
    it("should return claudecode and cursor for global mode", () => {
      const targets = CommandsProcessor.getToolTargets({ global: true });
      expect(new Set(targets)).toEqual(
        new Set([
          "aiderdesk",
          "freehand",
          "antigravity-cli",
          "antigravity-ide",
          "augmentcode",
          "bob",
          "claudecode",
          "claudecode-legacy",
          "cline",
          "codebuddy",
          "codewhale",
          "codexcli",
          "codexcli",
          "commandcode",
          "continue",
          "copilot",
          "crush",
          "cursor",
          "factorydroid",
          "gajaecode",
          "goose",
          "gitlabduo",
          "grokbuild",
          "hermesagent",
          "junie",
          "kilo",
          "kiro-cli",
          "lettacode",
          "maki",
          "mimocode",
          "omp",
          "opencode",
          "opencodev1",
          "pi",
          "qoder",
          "qodercn",
          "qwencode",
          "reasonix",
          "roo",
          "zoocode",
          "rovo",
          "rovodev",
          "tabnine",
          "takt",
          "trae",
          "devin",
          "warp",
          "kimi-code",
          "zcode",
          "zed",
        ]),
      );
    });
  });

  describe("loadToolFiles with forDeletion: true", () => {
    it("never sweeps a committedOutput project root (Letta Code's .commands/)", async () => {
      await writeFileContent(join(testDir, ".commands", "hand-written.md"), "Hand-written prompt");

      const actualFile =
        await vi.importActual<typeof import("../../utils/file.js")>("../../utils/file.js");
      mockFindFilesByGlobs.mockImplementation(actualFile.findFilesByGlobs);

      try {
        const projectProcessor = new CommandsProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "lettacode",
        });
        expect(await projectProcessor.loadToolFiles({ forDeletion: true })).toEqual([]);
        expect(mockFindFilesByGlobs).not.toHaveBeenCalled();
      } finally {
        mockFindFilesByGlobs.mockReset();
      }
    });

    it("still sweeps a committedOutput target at global scope", async () => {
      await writeFileContent(join(testDir, ".letta", "commands", "stale.md"), "Stale prompt");

      const actualFile =
        await vi.importActual<typeof import("../../utils/file.js")>("../../utils/file.js");
      mockFindFilesByGlobs.mockImplementation(actualFile.findFilesByGlobs);

      try {
        const globalProcessor = new CommandsProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "lettacode",
          global: true,
        });
        const toolFiles = await globalProcessor.loadToolFiles({ forDeletion: true });
        expect(toolFiles.map((file) => file.getRelativeFilePath())).toEqual(["stale.md"]);
      } finally {
        mockFindFilesByGlobs.mockReset();
      }
    });

    it("should load files when the output root contains glob metacharacters", async () => {
      const literalRoot = join(testDir, "project(glob)");
      await writeFileContent(
        join(literalRoot, ".claude", "commands", "literal.md"),
        "---\ndescription: Literal path\n---\n\nContent",
      );

      const literalProcessor = new CommandsProcessor({
        logger,
        outputRoot: literalRoot,
        toolTarget: "claudecode",
      });

      const actualFile =
        await vi.importActual<typeof import("../../utils/file.js")>("../../utils/file.js");
      mockFindFilesByGlobs.mockImplementation(actualFile.findFilesByGlobs);

      try {
        const toolFiles = await literalProcessor.loadToolFiles({ forDeletion: true });

        expect(toolFiles).toHaveLength(1);
        expect(toolFiles[0]?.getRelativeFilePath()).toBe("literal.md");
      } finally {
        mockFindFilesByGlobs.mockReset();
      }
    });

    // `*` is not a legal filename character on Windows.
    it.skipIf(process.platform === "win32")(
      "should not reach a sibling project when the output root ends in a wildcard",
      async () => {
        // Matching too much is the dangerous direction here: every path this
        // returns goes on the `--delete` orphan list, so a root read as a
        // pattern would put another project's files there.
        const literalRoot = join(testDir, "project*x");
        await writeFileContent(
          join(literalRoot, ".claude", "commands", "mine.md"),
          "---\ndescription: Mine\n---\n\nContent",
        );
        await writeFileContent(
          join(testDir, "projectOTHERx", ".claude", "commands", "theirs.md"),
          "---\ndescription: Theirs\n---\n\nContent",
        );

        const literalProcessor = new CommandsProcessor({
          logger,
          outputRoot: literalRoot,
          toolTarget: "claudecode",
        });

        const actualFile =
          await vi.importActual<typeof import("../../utils/file.js")>("../../utils/file.js");
        mockFindFilesByGlobs.mockImplementation(actualFile.findFilesByGlobs);

        try {
          const toolFiles = await literalProcessor.loadToolFiles({ forDeletion: true });

          expect(toolFiles.map((file) => file.getRelativeFilePath())).toEqual(["mine.md"]);
        } finally {
          mockFindFilesByGlobs.mockReset();
        }
      },
    );

    it("should return files with correct paths for deletion", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

      mockFindFilesByGlobs.mockResolvedValue([join(testDir, ".claude", "commands", "test.md")]);

      const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

      expect(filesToDelete).toHaveLength(1);
      expect(filesToDelete[0]?.getRelativeFilePath()).toBe("test.md");
      expect(vi.mocked(ClaudecodeCommand).forDeletion).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: testDir,
          relativeFilePath: "test.md",
        }),
      );
    });

    it("should work for all supported tool targets", async () => {
      const targets: CommandsProcessorToolTarget[] = [
        "claudecode",
        "claudecode-legacy",
        "cline",
        "codebuddy",
        "codewhale",
        "junie",
        "kilo",
        "roo",
        "zoocode",
      ];

      for (const target of targets) {
        processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: target });

        mockFindFilesByGlobs.mockResolvedValue([]);

        const filesToDelete = await processor.loadToolFiles({ forDeletion: true });
        expect(filesToDelete).toEqual([]);
      }
    });

    it("should filter out non-deletable files when forDeletion is true", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

      mockFindFilesByGlobs.mockResolvedValue([
        join(testDir, ".claude", "commands", "deletable.md"),
        join(testDir, ".claude", "commands", "non-deletable.md"),
      ]);

      // Mock forDeletion to return instances with different isDeletable results
      (vi.mocked(ClaudecodeCommand).forDeletion as ReturnType<typeof vi.fn>).mockImplementation(
        (params: { relativeFilePath: string }) => ({
          ...params,
          isDeletable: () => params.relativeFilePath !== "non-deletable.md",
          getRelativeFilePath: () => params.relativeFilePath,
        }),
      );

      const filesToDelete = await processor.loadToolFiles({ forDeletion: true });
      expect(filesToDelete).toHaveLength(1);
      expect(filesToDelete[0]?.getRelativeFilePath()).toBe("deletable.md");
    });

    it("should reject path traversal in loadToolFiles", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

      mockFindFilesByGlobs.mockResolvedValue([
        join(testDir, ".claude", "commands", "..", "..", "etc", "passwd"),
      ]);

      await expect(processor.loadToolFiles()).rejects.toThrow("Path traversal detected");
    });

    it("should reject path traversal in loadToolFiles with forDeletion", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

      mockFindFilesByGlobs.mockResolvedValue([
        join(testDir, ".claude", "commands", "..", "..", "etc", "passwd"),
      ]);

      await expect(processor.loadToolFiles({ forDeletion: true })).rejects.toThrow(
        "Path traversal detected",
      );
    });

    it("should return all files when forDeletion is false regardless of isDeletable", async () => {
      processor = new CommandsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

      const deletableCommand = {
        outputRoot: testDir,
        relativeDirPath: join(".claude", "commands"),
        relativeFilePath: "deletable.md",
        isDeletable: () => true,
      };
      const nonDeletableCommand = {
        outputRoot: testDir,
        relativeDirPath: join(".claude", "commands"),
        relativeFilePath: "non-deletable.md",
        isDeletable: () => false,
      };

      mockFindFilesByGlobs.mockResolvedValue([
        join(testDir, ".claude", "commands", "deletable.md"),
        join(testDir, ".claude", "commands", "non-deletable.md"),
      ]);
      vi.mocked(ClaudecodeCommand.fromFile)
        .mockResolvedValueOnce(deletableCommand as unknown as ClaudecodeCommand)
        .mockResolvedValueOnce(nonDeletableCommand as unknown as ClaudecodeCommand);

      const toolFiles = await processor.loadToolFiles({ forDeletion: false });
      expect(toolFiles).toHaveLength(2);
    });
  });
});

describe("CommandsProcessor secondary import roots", () => {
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

  it("does not import a command twice when the shared root holds a flattened copy", async () => {
    // `.agents/commands/` is where rulesync writes the `agentsmd` target, which
    // flattens a namespace. Keyed only by path, `git/commit.md` and
    // `commit.md` look like two commands and the user's set silently doubles.
    const mockLogger = createMockLogger();
    await ensureDir(join(testDir, ".augment", "commands", "git"));
    await ensureDir(join(testDir, ".agents", "commands"));
    const body = ["---", "description: Commit", "---", "", "Commit it.", ""].join("\n");
    await writeFileContent(join(testDir, ".augment", "commands", "git", "commit.md"), body);
    await writeFileContent(join(testDir, ".agents", "commands", "commit.md"), body);

    // This suite mocks the glob helper, so drive it with the real listing.
    const actualFile =
      await vi.importActual<typeof import("../../utils/file.js")>("../../utils/file.js");
    vi.mocked(findFilesByGlobs).mockImplementation(actualFile.findFilesByGlobs);

    const processor = new CommandsProcessor({
      outputRoot: testDir,
      toolTarget: "augmentcode",
      logger: mockLogger,
    });
    const loaded = await processor.loadToolFiles();

    expect(loaded.map((file) => file.getRelativeFilePath())).toEqual([join("git", "commit.md")]);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining("Duplicate augmentcode"));
  });

  it("drops a shared-root copy that differs only in case and says which spelling won", async () => {
    // Written back into one `.rulesync/commands/` tree, `commit.md` and
    // `Commit.md` are a single file on macOS and Windows, so an exact-match
    // check would let the shared-root copy overwrite the tool's own one.
    const mockLogger = createMockLogger();
    const actualFile =
      await vi.importActual<typeof import("../../utils/file.js")>("../../utils/file.js");
    vi.mocked(findFilesByGlobs).mockImplementation(actualFile.findFilesByGlobs);
    await ensureDir(join(testDir, ".augment", "commands"));
    await ensureDir(join(testDir, ".agents", "commands"));
    const body = ["---", "description: Commit", "---", "", "Commit it.", ""].join("\n");
    await writeFileContent(join(testDir, ".augment", "commands", "commit.md"), body);
    await writeFileContent(join(testDir, ".agents", "commands", "Commit.md"), body);

    const processor = new CommandsProcessor({
      outputRoot: testDir,
      toolTarget: "augmentcode",
      logger: mockLogger,
    });
    const loaded = await processor.loadToolFiles();

    expect(loaded.map((file) => file.getRelativeFilePath())).toEqual(["commit.md"]);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /Case-insensitive augmentcode command collision: "commit\.md" and "Commit\.md" .* Keeping "commit\.md" from the higher-precedence .*\.augment.*commands .* ignoring "Commit\.md"/,
      ),
    );
  });

  it("drops a shared-root copy whose basename differs only in case from a nested command", async () => {
    // The flattened twin of `git/commit.md` is matched by basename; the match
    // must fold case the same way the exact path match does.
    const mockLogger = createMockLogger();
    const actualFile =
      await vi.importActual<typeof import("../../utils/file.js")>("../../utils/file.js");
    vi.mocked(findFilesByGlobs).mockImplementation(actualFile.findFilesByGlobs);
    await ensureDir(join(testDir, ".augment", "commands", "git"));
    await ensureDir(join(testDir, ".agents", "commands"));
    const body = ["---", "description: Commit", "---", "", "Commit it.", ""].join("\n");
    await writeFileContent(join(testDir, ".augment", "commands", "git", "commit.md"), body);
    await writeFileContent(join(testDir, ".agents", "commands", "COMMIT.md"), body);

    const processor = new CommandsProcessor({
      outputRoot: testDir,
      toolTarget: "augmentcode",
      logger: mockLogger,
    });
    const loaded = await processor.loadToolFiles();

    expect(loaded.map((file) => file.getRelativeFilePath())).toEqual([join("git", "commit.md")]);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Case-insensitive augmentcode command collision"),
    );
  });

  it("reports a case-only collision inside the secondary source as same-source", async () => {
    // OpenCode's inline `command` block can hold `Commit` and `commit` as two
    // JSON keys; only the first can survive the write-back. JSON parsing
    // itself is covered by opencode-command.test.ts, so this test mocks
    // `loadAdditionalImportFiles` directly to isolate the dedupe logic below.
    const mockLogger = createMockLogger();
    vi.mocked(OpenCodeCommand.loadAdditionalImportFiles).mockResolvedValueOnce([
      { getRelativeFilePath: () => "Commit.md" } as unknown as OpenCodeCommand,
      { getRelativeFilePath: () => "commit.md" } as unknown as OpenCodeCommand,
    ]);

    const processor = new CommandsProcessor({
      outputRoot: testDir,
      toolTarget: "opencode",
      logger: mockLogger,
    });
    const loaded = await processor.loadToolFiles();

    expect(loaded.map((file) => file.getRelativeFilePath())).toEqual(["Commit.md"]);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /Case-insensitive opencode command collision: "Commit\.md" and "commit\.md" .* Keeping "Commit\.md" from earlier in the same source/,
      ),
    );
  });

  it("keeps a flat shared-root command that does not collide with anything", async () => {
    // A flat command's own relative path already equals its basename, so
    // checking a basename-matching tool's secondary candidates against both
    // must not treat that command as colliding with itself.
    const mockLogger = createMockLogger();
    const actualFile =
      await vi.importActual<typeof import("../../utils/file.js")>("../../utils/file.js");
    vi.mocked(findFilesByGlobs).mockImplementation(actualFile.findFilesByGlobs);
    await writeFileContent(
      join(testDir, ".augment", "commands", "other.md"),
      ["---", "description: Other", "---", "", "Other command.", ""].join("\n"),
    );
    await writeFileContent(
      join(testDir, ".agents", "commands", "unique.md"),
      ["---", "description: Unique", "---", "", "Unique command.", ""].join("\n"),
    );

    const processor = new CommandsProcessor({
      outputRoot: testDir,
      toolTarget: "augmentcode",
      logger: mockLogger,
    });
    const loaded = await processor.loadToolFiles();

    expect(loaded.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
      "other.md",
      "unique.md",
    ]);
    expect(mockLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("augmentcode command"),
    );
  });

  it("keeps a nested command from the shared root that only shares a basename", async () => {
    // `.agents/commands/docs/commit.md` is `/docs:commit` — a different command
    // from `/git:commit`, not the flattened twin the basename match is for.
    const actualFile =
      await vi.importActual<typeof import("../../utils/file.js")>("../../utils/file.js");
    vi.mocked(findFilesByGlobs).mockImplementation(actualFile.findFilesByGlobs);
    await ensureDir(join(testDir, ".augment", "commands", "git"));
    await ensureDir(join(testDir, ".agents", "commands", "docs"));
    const body = ["---", "description: Commit", "---", "", "Commit it.", ""].join("\n");
    await writeFileContent(join(testDir, ".augment", "commands", "git", "commit.md"), body);
    await writeFileContent(join(testDir, ".agents", "commands", "docs", "commit.md"), body);

    const processor = new CommandsProcessor({
      outputRoot: testDir,
      toolTarget: "augmentcode",
      logger: createMockLogger(),
    });
    const loaded = await processor.loadToolFiles();

    expect(loaded.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
      join("docs", "commit.md"),
      join("git", "commit.md"),
    ]);
  });

  it("imports a .txt command but never offers it for deletion", async () => {
    // Auggie 1.x also loads `.augment/commands/*.txt`. Import reads them, but
    // rulesync never writes `.txt`, so the orphan sweep must leave them alone.
    const actualFile =
      await vi.importActual<typeof import("../../utils/file.js")>("../../utils/file.js");
    vi.mocked(findFilesByGlobs).mockImplementation(actualFile.findFilesByGlobs);
    await ensureDir(join(testDir, ".augment", "commands"));
    await writeFileContent(
      join(testDir, ".augment", "commands", "notes.txt"),
      "Summarize the notes.\n",
    );
    await writeFileContent(
      join(testDir, ".augment", "commands", "review.md"),
      ["---", "description: Review", "---", "", "Review it.", ""].join("\n"),
    );

    const processor = new CommandsProcessor({
      outputRoot: testDir,
      toolTarget: "augmentcode",
      logger: createMockLogger(),
    });

    const loaded = await processor.loadToolFiles();
    expect(loaded.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
      "notes.md",
      "review.md",
    ]);
    const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(loaded);
    expect(rulesyncFiles.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
      "notes.md",
      "review.md",
    ]);

    const forDeletion = await processor.loadToolFiles({ forDeletion: true });
    expect(forDeletion.map((file) => file.getRelativeFilePath())).toEqual(["review.md"]);
  });
});

describe("CommandsProcessor Goose slash-command retraction", () => {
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

  const writeConfig = async (): Promise<string> => {
    const configPath = join(testDir, ".config", "goose", "config.yaml");
    await writeFileContent(
      configPath,
      [
        "GOOSE_PROVIDER: openai",
        "slash_commands:",
        "  - command: removed",
        `    recipe_path: ${join(testDir, ".config", "goose", "recipes", "removed.yaml")}`,
        "  - command: mine",
        "    recipe_path: ~/my-recipes/mine.yaml",
        "",
      ].join("\n"),
    );
    return configPath;
  };

  it("drops the managed registrations when no recipe is generated any more", async () => {
    const configPath = await writeConfig();
    const processor = new CommandsProcessor({
      outputRoot: testDir,
      toolTarget: "goose",
      global: true,
      logger: createMockLogger(),
    });

    expect(await processor.removeOrphanAiFiles([], [])).toBe(1);

    expect(await readFileContent(configPath)).toContain("my-recipes/mine.yaml");
    expect(await readFileContent(configPath)).not.toContain("removed.yaml");
    // Reported so the mutation plan lists the rewrite like any other write.
    expect(processor.getSweepWrites()).toEqual({
      paths: [".config/goose/config.yaml"],
      keyOperations: [
        {
          action: "write",
          path: ".config/goose/config.yaml",
          key: "slash_commands",
          keyPath: ["slash_commands"],
        },
      ],
    });
  });

  it("reports the same rewrite under --dry-run without writing it", async () => {
    const configPath = await writeConfig();
    const before = await readFileContent(configPath);
    const processor = new CommandsProcessor({
      outputRoot: testDir,
      toolTarget: "goose",
      global: true,
      dryRun: true,
      logger: createMockLogger(),
    });

    expect(await processor.removeOrphanAiFiles([], [])).toBe(1);

    expect(await readFileContent(configPath)).toBe(before);
    expect(processor.getSweepWrites()).toEqual({
      paths: [".config/goose/config.yaml"],
      keyOperations: [
        {
          action: "write",
          path: ".config/goose/config.yaml",
          key: "slash_commands",
          keyPath: ["slash_commands"],
        },
      ],
    });
  });

  it("does not rewrite a config that carries no managed registration", async () => {
    const configPath = join(testDir, ".config", "goose", "config.yaml");
    const before = [
      "# my provider",
      "GOOSE_PROVIDER: openai # inline",
      "slash_commands:",
      "  - command: mine",
      "    recipe_path: ~/my-recipes/mine.yaml",
      "",
    ].join("\n");
    await writeFileContent(configPath, before);
    const processor = new CommandsProcessor({
      outputRoot: testDir,
      toolTarget: "goose",
      global: true,
      logger: createMockLogger(),
    });

    expect(await processor.removeOrphanAiFiles([], [])).toBe(0);

    expect(await readFileContent(configPath)).toBe(before);
    expect(processor.getSweepWrites()).toEqual({ paths: [], keyOperations: [] });
  });

  it("leaves the config untouched in project scope", async () => {
    const configPath = await writeConfig();
    const before = await readFileContent(configPath);
    const processor = new CommandsProcessor({
      outputRoot: testDir,
      toolTarget: "goose",
      logger: createMockLogger(),
    });

    await processor.removeOrphanAiFiles([], []);

    expect(await readFileContent(configPath)).toBe(before);
  });

  it.skipIf(process.platform === "win32")(
    "refuses to rewrite a config reached through a link out of the output root",
    async () => {
      const outsideConfigPath = join(testDir, "outside", "config.yaml");
      await writeFileContent(
        outsideConfigPath,
        [
          "slash_commands:",
          "  - command: removed",
          `    recipe_path: ${join(testDir, ".config", "goose", "recipes", "removed.yaml")}`,
          "",
        ].join("\n"),
      );
      const before = await readFileContent(outsideConfigPath);
      const root = join(testDir, "root");
      await ensureDir(join(root, ".config", "goose"));
      await symlink(outsideConfigPath, join(root, ".config", "goose", "config.yaml"));
      const gooseLogger = createMockLogger();
      const processor = new CommandsProcessor({
        outputRoot: root,
        toolTarget: "goose",
        global: true,
        logger: gooseLogger,
      });

      await processor.removeOrphanAiFiles([], []);

      expect(await readFileContent(outsideConfigPath)).toBe(before);
      expect(gooseLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("through a symbolic link"),
      );
    },
  );
});
