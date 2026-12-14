import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_COMMANDS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { CommandsProcessor } from "./commands-processor.js";
import { CrushCommand } from "./crush-command.js";
import { RulesyncCommand } from "./rulesync-command.js";

describe("CrushCommand", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  const body = "Review the diff of $ARGUMENTS and list the risky changes.";

  const createRulesyncCommand = ({
    relativeFilePath = "review.md",
    frontmatter = { targets: ["*"], description: "Review a change" },
  }: {
    relativeFilePath?: string;
    frontmatter?: Record<string, unknown>;
  } = {}) =>
    new RulesyncCommand({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
      relativeFilePath,
      frontmatter,
      body,
      validate: true,
    });

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  describe("getSettablePaths", () => {
    it("should return .crush/commands for project mode", () => {
      expect(CrushCommand.getSettablePaths()).toEqual({
        relativeDirPath: join(".crush", "commands"),
      });
    });

    it("should return .config/crush/commands for global mode", () => {
      expect(CrushCommand.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: join(".config", "crush", "commands"),
      });
    });
  });

  describe("fromRulesyncCommand", () => {
    it("should write the bare body without frontmatter", () => {
      const command = CrushCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand: createRulesyncCommand({
          frontmatter: {
            targets: ["*"],
            description: "Review a change",
            claudecode: { "argument-hint": "[pr]" },
          },
        }),
      });

      expect(command.getRelativeDirPath()).toBe(join(".crush", "commands"));
      expect(command.getRelativeFilePath()).toBe("review.md");
      // `$ARGUMENTS` already has Crush's `$UPPER_CASE` shape and is kept.
      expect(command.getFileContent()).toBe(body);
    });

    it("should write global commands under .config/crush/commands", () => {
      const command = CrushCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand: createRulesyncCommand(),
        global: true,
      });

      expect(command.getRelativeDirPath()).toBe(join(".config", "crush", "commands"));
    });

    it("should keep a nested path", () => {
      const command = CrushCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand: createRulesyncCommand({ relativeFilePath: join("git", "commit.md") }),
      });

      expect(command.getRelativeFilePath()).toBe(join("git", "commit.md"));
    });
  });

  describe("toRulesyncCommand", () => {
    it("should convert to a RulesyncCommand targeting every tool", () => {
      const command = new CrushCommand({
        outputRoot: testDir,
        relativeDirPath: join(".crush", "commands"),
        relativeFilePath: join("git", "commit.md"),
        fileContent: body,
      });

      const rulesyncCommand = command.toRulesyncCommand();

      expect(rulesyncCommand).toBeInstanceOf(RulesyncCommand);
      expect(rulesyncCommand.getFrontmatter()).toEqual({ targets: ["*"] });
      expect(rulesyncCommand.getBody()).toBe(body);
      expect(rulesyncCommand.getRelativeDirPath()).toBe(RULESYNC_COMMANDS_RELATIVE_DIR_PATH);
      expect(rulesyncCommand.getRelativeFilePath()).toBe(join("git", "commit.md"));
    });
  });

  describe("fromFile", () => {
    it("should read a plain Markdown command", async () => {
      await writeFileContent(join(testDir, ".crush", "commands", "review.md"), `${body}\n`);

      const command = await CrushCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "review.md",
      });

      expect(command).toBeInstanceOf(CrushCommand);
      expect(command.getFileContent()).toBe(body);
    });

    it("should drop a hand-written frontmatter block and keep the body", async () => {
      await writeFileContent(
        join(testDir, ".crush", "commands", "review.md"),
        `---\ndescription: Review a change\n---\n\n${body}\n`,
      );

      const command = await CrushCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "review.md",
      });

      expect(command.getFileContent()).toBe(body);
    });

    it("should read global commands from .config/crush/commands", async () => {
      await writeFileContent(
        join(testDir, ".config", "crush", "commands", "review.md"),
        `${body}\n`,
      );

      const command = await CrushCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "review.md",
        global: true,
      });

      expect(command.getRelativeDirPath()).toBe(join(".config", "crush", "commands"));
      expect(command.getFileContent()).toBe(body);
    });
  });

  describe("isTargetedByRulesyncCommand", () => {
    it("should be targeted by crush and the wildcard", () => {
      expect(
        CrushCommand.isTargetedByRulesyncCommand(
          createRulesyncCommand({ frontmatter: { targets: ["crush"] } }),
        ),
      ).toBe(true);
      expect(CrushCommand.isTargetedByRulesyncCommand(createRulesyncCommand())).toBe(true);
    });

    it("should not be targeted by other tools", () => {
      expect(
        CrushCommand.isTargetedByRulesyncCommand(
          createRulesyncCommand({ frontmatter: { targets: ["claudecode"] } }),
        ),
      ).toBe(false);
    });
  });

  describe("forDeletion", () => {
    it("should create a deletable placeholder", () => {
      const command = CrushCommand.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".crush", "commands"),
        relativeFilePath: "obsolete.md",
      });

      expect(command.isDeletable()).toBe(true);
      expect(command.getFileContent()).toBe("");
    });
  });

  describe("CommandsProcessor wiring", () => {
    it.each([
      { global: false, dir: join(".crush", "commands") },
      { global: true, dir: join(".config", "crush", "commands") },
    ])("should generate nested commands into $dir (global: $global)", async ({ global, dir }) => {
      const processor = new CommandsProcessor({
        outputRoot: testDir,
        toolTarget: "crush",
        global,
        logger: createMockLogger(),
      });

      const toolFiles = await processor.convertRulesyncFilesToToolFiles([
        createRulesyncCommand({ relativeFilePath: join("git", "commit.md") }),
      ]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBeInstanceOf(CrushCommand);
      expect(toolFiles[0]?.getRelativeDirPath()).toBe(dir);
      expect(toolFiles[0]?.getRelativeFilePath()).toBe(join("git", "commit.md"));
      expect(toolFiles[0]?.getFileContent()).toBe(body);
    });

    it("should import nested commands and keep their paths", async () => {
      await writeFileContent(join(testDir, ".crush", "commands", "review.md"), body);
      await writeFileContent(join(testDir, ".crush", "commands", "git", "commit.md"), body);

      const processor = new CommandsProcessor({
        outputRoot: testDir,
        toolTarget: "crush",
        logger: createMockLogger(),
      });
      const toolFiles = await processor.loadToolFiles();
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(toolFiles);

      expect(rulesyncFiles.map((file) => file.getRelativeFilePath()).toSorted()).toEqual(
        [join("git", "commit.md"), "review.md"].toSorted(),
      );
    });

    it("should only collect Markdown files under .crush/commands for deletion", async () => {
      await writeFileContent(join(testDir, ".crush", "commands", "orphan.md"), body);
      await writeFileContent(join(testDir, ".crush", "commands", "git", "stale.md"), body);
      // Crush's own data directory content outside commands/ is not rulesync's.
      await writeFileContent(join(testDir, ".crush", "commands", "notes.txt"), "keep");
      await writeFileContent(join(testDir, ".crush", "skills", "x", "SKILL.md"), "keep");
      await writeFileContent(join(testDir, ".crush", "plans", "plan.md"), "keep");

      const processor = new CommandsProcessor({
        outputRoot: testDir,
        toolTarget: "crush",
        logger: createMockLogger(),
      });
      const toolFiles = await processor.loadToolFiles({ forDeletion: true });

      expect(
        toolFiles.map((file) => join(file.getRelativeDirPath(), file.getRelativeFilePath())),
      ).toEqual(
        expect.arrayContaining([
          join(".crush", "commands", "orphan.md"),
          join(".crush", "commands", "git", "stale.md"),
        ]),
      );
      expect(toolFiles).toHaveLength(2);
    });
  });
});
