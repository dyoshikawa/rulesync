import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { stringifyFrontmatter } from "../../utils/frontmatter.js";
import { JunieCommand } from "./junie-command.js";
import { RulesyncCommand } from "./rulesync-command.js";

describe("JunieCommand", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const result = await setupTestDirectory();
    testDir = result.testDir;
    cleanup = result.cleanup;
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  describe("constructor", () => {
    it("should create a valid JunieCommand instance", () => {
      const command = new JunieCommand({
        outputRoot: testDir,
        relativeDirPath: ".junie/commands",
        relativeFilePath: "test.md",
        frontmatter: { description: "Test command" },
        body: "This is a test command body",
      });

      expect(command).toBeInstanceOf(JunieCommand);
      expect(command.getBody()).toBe("This is a test command body");
      expect(command.getFrontmatter()).toEqual({ description: "Test command" });
    });

    it("should validate frontmatter during construction by default", () => {
      expect(() => {
        new JunieCommand({
          outputRoot: testDir,
          relativeDirPath: ".junie/commands",
          relativeFilePath: "test.md",
          frontmatter: { description: 123 as any },
          body: "This is a test command body",
          validate: true,
        });
      }).toThrow(/Invalid frontmatter/);
    });

    it("should skip validation when validate is false", () => {
      const command = new JunieCommand({
        outputRoot: testDir,
        relativeDirPath: ".junie/commands",
        relativeFilePath: "test.md",
        frontmatter: { description: 123 as any },
        body: "This is a test command body",
        validate: false,
      });

      expect(command).toBeInstanceOf(JunieCommand);
      expect(command.getBody()).toBe("This is a test command body");
    });

    it("should generate correct file content with frontmatter", () => {
      const command = new JunieCommand({
        outputRoot: testDir,
        relativeDirPath: ".junie/commands",
        relativeFilePath: "test.md",
        frontmatter: { description: "Test command" },
        body: "This is a test command body",
      });

      const fileContent = command.getFileContent();
      expect(fileContent).toContain("---");
      expect(fileContent).toContain("description: Test command");
      expect(fileContent).toContain("This is a test command body");
    });
  });

  describe("getBody", () => {
    it("should return the command body", () => {
      const command = new JunieCommand({
        outputRoot: testDir,
        relativeDirPath: ".junie/commands",
        relativeFilePath: "test.md",
        frontmatter: { description: "Test command" },
        body: "Command body content",
      });

      expect(command.getBody()).toBe("Command body content");
    });
  });

  describe("getFrontmatter", () => {
    it("should return the frontmatter", () => {
      const frontmatter = { description: "Test command description" };
      const command = new JunieCommand({
        outputRoot: testDir,
        relativeDirPath: ".junie/commands",
        relativeFilePath: "test.md",
        frontmatter,
        body: "Command body",
      });

      expect(command.getFrontmatter()).toEqual(frontmatter);
    });
  });

  describe("validate", () => {
    it("should return success for valid frontmatter", () => {
      const command = new JunieCommand({
        outputRoot: testDir,
        relativeDirPath: ".junie/commands",
        relativeFilePath: "test.md",
        frontmatter: { description: "Valid description" },
        body: "Body",
        validate: false,
      });

      const result = command.validate();
      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should return error for invalid frontmatter", () => {
      const command = new JunieCommand({
        outputRoot: testDir,
        relativeDirPath: ".junie/commands",
        relativeFilePath: "test.md",
        frontmatter: { description: 123 as any },
        body: "Body",
        validate: false,
      });

      const result = command.validate();
      expect(result.success).toBe(false);
      expect(result.error?.message).toMatch(/Invalid frontmatter/);
    });

    it("should return success for frontmatter with extra fields", () => {
      const command = new JunieCommand({
        outputRoot: testDir,
        relativeDirPath: ".junie/commands",
        relativeFilePath: "test.md",
        frontmatter: { description: "Test", extra: "field" } as any,
        body: "Body",
        validate: false,
      });

      const result = command.validate();
      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });
  });

  describe("getSettablePaths", () => {
    it("should return correct paths", () => {
      const paths = JunieCommand.getSettablePaths();
      expect(paths.relativeDirPath).toBe(join(".junie", "commands"));
    });

    it("should return the same paths even if global is true", () => {
      const paths = JunieCommand.getSettablePaths({ global: true });
      expect(paths.relativeDirPath).toBe(join(".junie", "commands"));
    });
  });

  describe("toRulesyncCommand", () => {
    it("should convert to RulesyncCommand correctly", () => {
      const command = new JunieCommand({
        outputRoot: testDir,
        relativeDirPath: ".junie/commands",
        relativeFilePath: "test.md",
        frontmatter: { description: "Test description" },
        body: "Test body",
      });

      const rulesyncCommand = command.toRulesyncCommand();

      expect(rulesyncCommand).toBeInstanceOf(RulesyncCommand);
      expect(rulesyncCommand.getRelativeFilePath()).toBe("test.md");
      expect(rulesyncCommand.getFrontmatter()).toEqual({
        targets: ["*"],
        description: "Test description",
      });
      expect(rulesyncCommand.getBody()).toBe("Test body");
    });

    it("should preserve extra fields in junie section", () => {
      const command = new JunieCommand({
        outputRoot: testDir,
        relativeDirPath: ".junie/commands",
        relativeFilePath: "test.md",
        frontmatter: {
          description: "Test description",
          extra: "field",
        } as any,
        body: "Test body",
      });

      const rulesyncCommand = command.toRulesyncCommand();

      expect(rulesyncCommand.getFrontmatter()).toEqual({
        targets: ["*"],
        description: "Test description",
        junie: { extra: "field" },
      });
    });

    describe("description fallback", () => {
      const importCommand = (frontmatter: Record<string, unknown>, body: string) =>
        new JunieCommand({
          outputRoot: testDir,
          relativeDirPath: ".junie/commands",
          relativeFilePath: "deploy.md",
          frontmatter: frontmatter as any,
          body,
        }).toRulesyncCommand();

      it("derives a missing description from the first non-heading paragraph", () => {
        const rulesyncCommand = importCommand(
          {},
          "# Deploy\n\nDeploy the app to staging\nand report the URL.\n\nMore details.",
        );

        expect(rulesyncCommand.getFrontmatter()).toEqual({
          targets: ["*"],
          description: "Deploy the app to staging and report the URL.",
        });
        expect(rulesyncCommand.getBody()).toBe(
          "# Deploy\n\nDeploy the app to staging\nand report the URL.\n\nMore details.",
        );
      });

      it("derives a blank description from the body", () => {
        const rulesyncCommand = importCommand({ description: "   " }, "Run the tests.");

        expect(rulesyncCommand.getFrontmatter().description).toBe("Run the tests.");
      });

      it("keeps an explicit description", () => {
        const rulesyncCommand = importCommand({ description: "Deploy" }, "Run the deploy.");

        expect(rulesyncCommand.getFrontmatter().description).toBe("Deploy");
      });

      it("truncates the derived description to 1,024 characters", () => {
        const rulesyncCommand = importCommand({}, "a".repeat(1100));

        expect(rulesyncCommand.getFrontmatter().description).toBe("a".repeat(1024));
      });

      it("derives the description from the body before the $prompt rewrite", () => {
        const rulesyncCommand = importCommand(
          { allowPromptArgument: true },
          "Fix the issue in $prompt.",
        );

        expect(rulesyncCommand.getBody()).toBe("Fix the issue in $ARGUMENTS.");
        expect(rulesyncCommand.getFrontmatter()).toEqual({
          targets: ["*"],
          description: "Fix the issue in $prompt.",
        });
      });

      it("leaves the description unset when the body has only headings", () => {
        const rulesyncCommand = importCommand({}, "# Deploy\n\n## Steps");

        expect(rulesyncCommand.getFrontmatter()).toEqual({ targets: ["*"] });
      });

      it("leaves the description unset when the body is empty", () => {
        const rulesyncCommand = importCommand({}, "");

        expect(rulesyncCommand.getFrontmatter().description).toBeUndefined();
      });
    });

    const importCommand = (frontmatter: Record<string, unknown>, body: string) =>
      new JunieCommand({
        outputRoot: testDir,
        relativeDirPath: ".junie/commands",
        relativeFilePath: "test.md",
        frontmatter,
        body,
      }).toRulesyncCommand();

    it("should rewrite $prompt to $ARGUMENTS and drop the flag when allowPromptArgument is true", () => {
      const rulesyncCommand = importCommand(
        { description: "Fix", allowPromptArgument: true, extra: "field" },
        "Fix $prompt, then $prompt again.",
      );

      expect(rulesyncCommand.getBody()).toBe("Fix $ARGUMENTS, then $ARGUMENTS again.");
      expect(rulesyncCommand.getFrontmatter()).toEqual({
        targets: ["*"],
        description: "Fix",
        junie: { extra: "field" },
      });
      expect(rulesyncCommand.getFileContent()).toContain("Fix $ARGUMENTS, then $ARGUMENTS again.");
    });

    it("should leave $prompt untouched when allowPromptArgument is not set", () => {
      const rulesyncCommand = importCommand({ description: "Fix" }, "Fix $prompt.");

      expect(rulesyncCommand.getBody()).toBe("Fix $prompt.");
      expect(rulesyncCommand.getFrontmatter()).toEqual({
        targets: ["*"],
        description: "Fix",
      });
    });

    it("should keep allowPromptArgument when the body does not reference $prompt", () => {
      const rulesyncCommand = importCommand(
        { description: "Fix", allowPromptArgument: true },
        "Fix the bug in $file.",
      );

      expect(rulesyncCommand.getBody()).toBe("Fix the bug in $file.");
      expect(rulesyncCommand.getFrontmatter()).toEqual({
        targets: ["*"],
        description: "Fix",
        junie: { allowPromptArgument: true },
      });
    });

    it("should leave $prompt untouched when the body also holds a literal $ARGUMENTS", () => {
      const rulesyncCommand = importCommand(
        { description: "Fix", allowPromptArgument: true },
        "Use $prompt and $ARGUMENTS.",
      );

      expect(rulesyncCommand.getBody()).toBe("Use $prompt and $ARGUMENTS.");
      expect(rulesyncCommand.getFrontmatter()).toEqual({
        targets: ["*"],
        description: "Fix",
        junie: { allowPromptArgument: true },
      });
    });

    it("should not rewrite longer argument names starting with $prompt", () => {
      const rulesyncCommand = importCommand(
        { description: "Fix", allowPromptArgument: true },
        "Use $promptStyle and $prompt_text.",
      );

      expect(rulesyncCommand.getBody()).toBe("Use $promptStyle and $prompt_text.");
      expect(rulesyncCommand.getFrontmatter()).toEqual({
        targets: ["*"],
        description: "Fix",
        junie: { allowPromptArgument: true },
      });
    });
  });

  describe("fromRulesyncCommand", () => {
    it("should create JunieCommand from RulesyncCommand", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/command",
        relativeFilePath: "test-command.md",
        frontmatter: {
          targets: ["junie"],
          description: "Test description",
        },
        body: "Test body",
      });

      const command = JunieCommand.fromRulesyncCommand({
        rulesyncCommand,
      });

      expect(command).toBeInstanceOf(JunieCommand);
      expect(command.getRelativeDirPath()).toBe(join(".junie", "commands"));
      expect(command.getRelativeFilePath()).toBe("test-command.md");
      expect(command.getFrontmatter()).toEqual({
        description: "Test description",
      });
      expect(command.getBody()).toBe("Test body");
    });

    it("should merge junie-specific fields from rulesync frontmatter", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/command",
        relativeFilePath: "test-command.md",
        frontmatter: {
          targets: ["junie"],
          description: "Test description",
          junie: { extra: "field" },
        },
        body: "Test body",
      });

      const command = JunieCommand.fromRulesyncCommand({
        rulesyncCommand,
      });

      expect(command.getFrontmatter()).toEqual({
        description: "Test description",
        extra: "field",
      });
    });

    const generateCommand = (frontmatter: Record<string, unknown>, body: string) =>
      JunieCommand.fromRulesyncCommand({
        rulesyncCommand: new RulesyncCommand({
          outputRoot: testDir,
          relativeDirPath: ".rulesync/commands",
          relativeFilePath: "fix.md",
          frontmatter: {
            targets: ["junie"],
            description: "Fix",
            ...frontmatter,
          },
          body,
        }),
      });

    it("should rewrite $ARGUMENTS to $prompt and set allowPromptArgument", () => {
      const command = generateCommand({}, "Fix $ARGUMENTS.\n!`git diff`");

      expect(command.getBody()).toBe("Fix $prompt.\n!`git diff`");
      expect(command.getFrontmatter()).toEqual({
        description: "Fix",
        allowPromptArgument: true,
      });
      expect(command.getFileContent()).toContain("allowPromptArgument: true");
      expect(command.getFileContent()).toContain("Fix $prompt.");
    });

    it("should not set allowPromptArgument when the body has no $ARGUMENTS", () => {
      const command = generateCommand({}, "Fix $ARGUMENTS_FOO and $ARGUMENTSx.");

      expect(command.getBody()).toBe("Fix $ARGUMENTS_FOO and $ARGUMENTSx.");
      expect(command.getFrontmatter()).toEqual({ description: "Fix" });
    });

    it("should keep $ARGUMENTS when junie.allowPromptArgument is explicitly false", () => {
      const command = generateCommand({ junie: { allowPromptArgument: false } }, "Fix $ARGUMENTS.");

      expect(command.getBody()).toBe("Fix $ARGUMENTS.");
      expect(command.getFrontmatter()).toEqual({
        description: "Fix",
        allowPromptArgument: false,
      });
    });

    it("should keep $ARGUMENTS when the body already references $prompt", () => {
      const command = generateCommand({}, "Use $prompt and $ARGUMENTS.");

      expect(command.getBody()).toBe("Use $prompt and $ARGUMENTS.");
      expect(command.getFrontmatter()).toEqual({ description: "Fix" });

      const rulesyncCommand = command.toRulesyncCommand();
      expect(rulesyncCommand.getBody()).toBe("Use $prompt and $ARGUMENTS.");
    });

    it("should round-trip a body with both placeholders and an explicit flag", () => {
      const command = generateCommand(
        { junie: { allowPromptArgument: true } },
        "Use $prompt and $ARGUMENTS.",
      );

      expect(command.getBody()).toBe("Use $prompt and $ARGUMENTS.");
      expect(command.getFrontmatter()).toEqual({
        description: "Fix",
        allowPromptArgument: true,
      });

      const rulesyncCommand = command.toRulesyncCommand();
      expect(rulesyncCommand.getBody()).toBe("Use $prompt and $ARGUMENTS.");
      expect(rulesyncCommand.getFrontmatter()).toEqual({
        targets: ["*"],
        description: "Fix",
        junie: { allowPromptArgument: true },
      });
    });

    it("should round-trip $ARGUMENTS through generate and import", () => {
      const rulesyncCommand = generateCommand({}, "Fix $ARGUMENTS.").toRulesyncCommand();

      expect(rulesyncCommand.getBody()).toBe("Fix $ARGUMENTS.");
      expect(rulesyncCommand.getFrontmatter()).toEqual({
        targets: ["*"],
        description: "Fix",
      });
    });
  });

  describe("fromFile", () => {
    it("should load JunieCommand from file", async () => {
      const relativeDirPath = join(".junie", "commands");
      const relativeFilePath = "test-command.md";
      const body = "Test body";
      const frontmatter = { description: "Test description" };
      const fileContent = stringifyFrontmatter(body, frontmatter);

      await ensureDir(join(testDir, relativeDirPath));
      await writeFileContent(join(testDir, relativeDirPath, relativeFilePath), fileContent);

      const command = await JunieCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath,
      });

      expect(command).toBeInstanceOf(JunieCommand);
      expect(command.getBody()).toBe(body);
      expect(command.getFrontmatter()).toEqual(frontmatter);
    });

    it("imports a frontmatter-less command with a description derived from its body", async () => {
      const relativeDirPath = join(".junie", "commands");
      await ensureDir(join(testDir, relativeDirPath));
      await writeFileContent(
        join(testDir, relativeDirPath, "deploy.md"),
        "# Deploy\n\nDeploy the app to staging and report the URL.\n",
      );

      const command = await JunieCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "deploy.md",
      });

      expect(command.getFrontmatter()).toEqual({});
      expect(command.toRulesyncCommand().getFrontmatter()).toEqual({
        targets: ["*"],
        description: "Deploy the app to staging and report the URL.",
      });
    });

    it("derives the description when the frontmatter leaves it empty", async () => {
      const relativeDirPath = join(".junie", "commands");
      await ensureDir(join(testDir, relativeDirPath));
      await writeFileContent(
        join(testDir, relativeDirPath, "deploy.md"),
        "---\ndescription:\n---\nDeploy the app to staging.\n",
      );

      const command = await JunieCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "deploy.md",
      });

      expect(command.toRulesyncCommand().getFrontmatter().description).toBe(
        "Deploy the app to staging.",
      );
    });

    it("should throw error if frontmatter in file is invalid", async () => {
      const relativeDirPath = join(".junie", "commands");
      const relativeFilePath = "invalid-command.md";
      const fileContent = stringifyFrontmatter("Body", {
        description: 123 as any,
      });

      await ensureDir(join(testDir, relativeDirPath));
      await writeFileContent(join(testDir, relativeDirPath, relativeFilePath), fileContent);

      await expect(
        JunieCommand.fromFile({
          outputRoot: testDir,
          relativeFilePath,
        }),
      ).rejects.toThrow(/Invalid frontmatter/);
    });
  });

  describe("validateRulesyncCommands", () => {
    const command = (relativeFilePath: string, targets: string[] = ["*"]) =>
      new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: join(".rulesync", "commands"),
        relativeFilePath,
        frontmatter: { targets: targets as never, description: relativeFilePath },
        body: "content",
      });

    it("warns when a nested and a top-level command share a file name", () => {
      const logger = createMockLogger();

      JunieCommand.validateRulesyncCommands({
        rulesyncCommands: [
          command("commit.md"),
          command(join("git", "commit.md")),
          command("push.md"),
        ],
        logger,
      });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("are all /commit"));
    });

    it("ignores commands that are not targeted or nested deeper than Junie reads", () => {
      const logger = createMockLogger();

      JunieCommand.validateRulesyncCommands({
        rulesyncCommands: [
          command("commit.md"),
          command(join("git", "commit.md"), ["claudecode"]),
          command(join("git", "deep", "commit.md")),
        ],
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe("fromFile (nested)", () => {
    it("imports a command from an immediate subdirectory under its relative path", async () => {
      const commandsDir = join(testDir, ".junie", "commands", "git");
      await ensureDir(commandsDir);
      await writeFileContent(
        join(commandsDir, "commit.md"),
        "---\ndescription: Commit\n---\nCommit changes",
      );

      const junieCommand = await JunieCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: join("git", "commit.md"),
      });

      expect(junieCommand.toRulesyncCommand().getRelativeFilePath()).toBe(join("git", "commit.md"));
    });
  });

  describe("isTargetedByRulesyncCommand", () => {
    it("should return true if targets includes *", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/command",
        relativeFilePath: "test.md",
        frontmatter: { targets: ["*"], description: "Test" },
        body: "Body",
      });

      expect(JunieCommand.isTargetedByRulesyncCommand(rulesyncCommand)).toBe(true);
    });

    it("should return true if targets includes junie", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/command",
        relativeFilePath: "test.md",
        frontmatter: { targets: ["junie"], description: "Test" },
        body: "Body",
      });

      expect(JunieCommand.isTargetedByRulesyncCommand(rulesyncCommand)).toBe(true);
    });

    it("should return false if targets does not include junie or *", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/command",
        relativeFilePath: "test.md",
        frontmatter: { targets: ["other-tool"] as any, description: "Test" },
        body: "Body",
      });

      expect(JunieCommand.isTargetedByRulesyncCommand(rulesyncCommand)).toBe(false);
    });

    it("should return true if targets is undefined", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/command",
        relativeFilePath: "test.md",
        frontmatter: { targets: undefined, description: "Test" } as any,
        body: "Body",
      });

      expect(JunieCommand.isTargetedByRulesyncCommand(rulesyncCommand)).toBe(true);
    });
  });

  describe("forDeletion", () => {
    it("should create a minimal JunieCommand for deletion", () => {
      const command = JunieCommand.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".junie/commands",
        relativeFilePath: "test.md",
      });

      expect(command).toBeInstanceOf(JunieCommand);
      expect(command.getRelativeDirPath()).toBe(".junie/commands");
      expect(command.getRelativeFilePath()).toBe("test.md");
      expect(command.getBody()).toBe("");
      expect(command.getFrontmatter()).toEqual({ description: "" });
    });
  });
});
