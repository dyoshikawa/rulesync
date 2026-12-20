import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_COMMANDS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { fallbackLogger } from "../../utils/logger.js";
import { resetRunWarningState } from "../../utils/warned-once.js";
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
    resetRunWarningState();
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
    it("should read a plain Markdown command without warning", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      await writeFileContent(join(testDir, ".crush", "commands", "review.md"), `${body}\n`);

      const command = await CrushCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "review.md",
      });

      expect(command).toBeInstanceOf(CrushCommand);
      expect(command.getFileContent()).toBe(body);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("should drop a hand-written frontmatter block with a warning and keep the body", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      await writeFileContent(
        join(testDir, ".crush", "commands", "review.md"),
        `---\ndescription: Review a change\n---\n\n${body}\n`,
      );

      const command = await CrushCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "review.md",
      });

      expect(command.getFileContent()).toBe(body);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        'Crush commands: dropping the frontmatter block of ".crush/commands/review.md" on import. Crush reads no frontmatter and sends it as part of the prompt, so only the body is kept.',
      );
    });

    it("should keep a frontmatter block that is not valid YAML as part of the body", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      // Crush reads the file fine; rulesync's YAML parser rejects `Fix: the bug`.
      const fileContent = `---\ndescription: Fix: the bug\n---\n\n${body}`;
      await writeFileContent(join(testDir, ".crush", "commands", "fix.md"), `${fileContent}\n`);

      const command = await CrushCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "fix.md",
      });

      expect(command.getFileContent()).toBe(fileContent);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        'Crush commands: the frontmatter block of ".crush/commands/fix.md" is not valid YAML, so it is imported as part of the command body. Crush reads no frontmatter and sends the whole file as the prompt.',
      );
    });

    it("should name a non-YAML fence instead of calling the block invalid YAML", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const fileContent = `---json\n{ "description": "Fix" }\n---\n\n${body}`;
      await writeFileContent(join(testDir, ".crush", "commands", "fix.md"), `${fileContent}\n`);

      const command = await CrushCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "fix.md",
      });

      expect(command.getFileContent()).toBe(fileContent);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        'Crush commands: the frontmatter block of ".crush/commands/fix.md" is fenced as "---json", not as YAML, so it is imported as part of the command body. Crush reads no frontmatter and sends the whole file as the prompt.',
      );
    });

    it("should say a block over the parser's limits is too large, not invalid YAML", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const fileContent = `---\n${"key: value\n".repeat(7000)}---\n\n${body}`;
      await writeFileContent(join(testDir, ".crush", "commands", "big.md"), `${fileContent}\n`);

      const command = await CrushCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "big.md",
      });

      expect(command.getFileContent()).toBe(fileContent);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        'Crush commands: the frontmatter block of ".crush/commands/big.md" is too large or too deeply nested to read, so it is imported as part of the command body. Crush reads no frontmatter and sends the whole file as the prompt.',
      );
    });

    it.each([
      ["a closing line that never comes", `---\ndescription: Fix\n\n${body}`],
      ["a horizontal rule at the top", `---\n# Review\n\n${body}`],
      ["an unclosed block that is not valid YAML", `---\ndescription: Fix: the bug\n\n${body}`],
    ])("should keep the whole file when a leading --- is never closed (%s)", async (_, content) => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      await writeFileContent(join(testDir, ".crush", "commands", "open.md"), `${content}\n`);

      const command = await CrushCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "open.md",
      });

      // The parser would take the whole file for the block and leave the body empty.
      expect(command.getFileContent()).toBe(content);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        'Crush commands: ".crush/commands/open.md" opens with a `---` line that no `---` line closes, so it is imported whole as the command body. Crush reads no frontmatter and sends the whole file as the prompt.',
      );
    });

    it.each([
      ["a heading between two horizontal rules", `---\n# Review\n...\n---\n\nMore body`],
      ["a commented-out key", `---\n# description: Fix\n---\n\n${body}`],
      ["a line of prose", `---\nRead the diff first.\n---\n\n${body}`],
    ])(
      "should keep the whole file when a closed leading block holds no keys (%s)",
      async (_, content) => {
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        await writeFileContent(join(testDir, ".crush", "commands", "rule.md"), `${content}\n`);

        const command = await CrushCommand.fromFile({
          outputRoot: testDir,
          relativeFilePath: "rule.md",
        });

        expect(command.getFileContent()).toBe(content);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
          'Crush commands: the leading `---` block of ".crush/commands/rule.md" holds no frontmatter mapping, so it is read as Markdown (such as a horizontal rule) and imported as part of the command body. Crush reads no frontmatter and sends the whole file as the prompt.',
        );
      },
    );

    it.each([
      ["a key without a value", "---\ndescription:\n---\n"],
      ["a null value", "---\ndescription: ~\n---\n"],
      ["an empty mapping", "---\n{}\n---\n"],
      ["an explicit null", "---\nnull\n---\n"],
      ["a prototype key", "---\n__proto__: x\n---\n"],
    ])("should drop a frontmatter block that yields no keys (%s)", async (_, block) => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      await writeFileContent(
        join(testDir, ".crush", "commands", "keyless.md"),
        `${block}\n${body}\n`,
      );

      const command = await CrushCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "keyless.md",
      });

      expect(command.getFileContent()).toBe(body);
      expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('dropping the frontmatter block of ".crush/commands/keyless.md"'),
      );
    });

    it("should still drop an empty leading block", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      await writeFileContent(
        join(testDir, ".crush", "commands", "empty.md"),
        `---\n\n---\n\n${body}\n`,
      );

      const command = await CrushCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "empty.md",
      });

      expect(command.getFileContent()).toBe(body);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('dropping the frontmatter block of ".crush/commands/empty.md"'),
      );
    });

    // Windows does not allow control characters in file names.
    it.skipIf(process.platform === "win32")(
      "should strip control characters from the path in the warning",
      async () => {
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        const relativeFilePath = "bad\u001b[31mname.md";
        await writeFileContent(
          join(testDir, ".crush", "commands", relativeFilePath),
          `---\ndescription: Fix: the bug\n---\n${body}\n`,
        );

        await CrushCommand.fromFile({ outputRoot: testDir, relativeFilePath });

        expect(warnSpy).toHaveBeenCalledTimes(1);
        const message = String(warnSpy.mock.calls[0]?.[0]);
        expect(message).toContain('".crush/commands/bad[31mname.md"');
        expect(message).not.toContain("\u001b");
      },
    );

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

    it("should not fail the import over a frontmatter block that is not valid YAML", async () => {
      vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      await writeFileContent(join(testDir, ".crush", "commands", "review.md"), body);
      await writeFileContent(
        join(testDir, ".crush", "commands", "fix.md"),
        `---\ndescription: Fix: the bug\n---\n${body}`,
      );

      const processor = new CommandsProcessor({
        outputRoot: testDir,
        toolTarget: "crush",
        logger: createMockLogger(),
      });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      expect(rulesyncFiles.map((file) => file.getRelativeFilePath()).toSorted()).toEqual(
        ["fix.md", "review.md"].toSorted(),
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
        toolFiles
          .map((file) => join(file.getRelativeDirPath(), file.getRelativeFilePath()))
          .toSorted(),
      ).toEqual(
        [
          join(".crush", "commands", "git", "stale.md"),
          join(".crush", "commands", "orphan.md"),
        ].toSorted(),
      );
    });
  });
});
