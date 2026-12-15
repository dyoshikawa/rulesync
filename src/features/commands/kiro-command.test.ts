import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_COMMANDS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { fallbackLogger } from "../../utils/logger.js";
import { resetRunWarningState } from "../../utils/warned-once.js";
import { KiroCliCommand } from "./kiro-cli-command.js";
import { KiroCommand } from "./kiro-command.js";
import { KiroIdeCommand } from "./kiro-ide-command.js";
import { RulesyncCommand } from "./rulesync-command.js";

describe("KiroCommand", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  const validContent = "# Sample prompt\n\nFollow these steps.";

  const markdownWithFrontmatter = `---
title: Example
---

# Prompt
Step 1`;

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
    it("should return prompts path for project mode", () => {
      const paths = KiroCommand.getSettablePaths();

      expect(paths).toEqual({ relativeDirPath: join(".kiro", "prompts") });
    });

    it("should use the same path in global mode", () => {
      const paths = KiroCommand.getSettablePaths({ global: true });

      expect(paths).toEqual({ relativeDirPath: join(".kiro", "prompts") });
    });
  });

  describe("toRulesyncCommand", () => {
    it("should convert to RulesyncCommand with default frontmatter", () => {
      const kiroCommand = new KiroCommand({
        outputRoot: testDir,
        relativeDirPath: ".kiro/prompts",
        relativeFilePath: "test.md",
        fileContent: validContent,
        validate: true,
      });

      const rulesyncCommand = kiroCommand.toRulesyncCommand();

      expect(rulesyncCommand).toBeInstanceOf(RulesyncCommand);
      expect(rulesyncCommand.getFrontmatter()).toEqual({ targets: ["*"] });
      expect(rulesyncCommand.getBody()).toBe(validContent);
      expect(rulesyncCommand.getRelativeDirPath()).toBe(RULESYNC_COMMANDS_RELATIVE_DIR_PATH);
    });
  });

  describe("fromRulesyncCommand", () => {
    it("should create KiroCommand from RulesyncCommand", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "prompt.md",
        frontmatter: { targets: ["kiro"], description: "" },
        body: validContent,
        validate: true,
      });

      const kiroCommand = KiroCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand,
      });

      expect(kiroCommand).toBeInstanceOf(KiroCommand);
      expect(kiroCommand.getRelativeDirPath()).toBe(join(".kiro", "prompts"));
      expect(kiroCommand.getFileContent()).toBe(validContent);
    });
  });

  describe("validate", () => {
    it("should always succeed", () => {
      const command = new KiroCommand({
        outputRoot: testDir,
        relativeDirPath: ".kiro/prompts",
        relativeFilePath: "test.md",
        fileContent: validContent,
        validate: true,
      });

      expect(command.validate()).toEqual({ success: true, error: null });
    });
  });

  describe("fromFile", () => {
    it("should read a plain Markdown file without warning", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      await writeFileContent(join(testDir, ".kiro", "prompts", "plain.md"), `${validContent}\n`);

      const command = await KiroCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "plain.md",
      });

      expect(command.getFileContent()).toBe(validContent);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("should drop a hand-written frontmatter block with a warning and keep the body", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      await writeFileContent(
        join(testDir, ".kiro", "prompts", "prompt.md"),
        markdownWithFrontmatter,
      );

      const command = await KiroCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "prompt.md",
      });

      expect(command).toBeInstanceOf(KiroCommand);
      expect(command.getRelativeDirPath()).toBe(join(".kiro", "prompts"));
      expect(command.getFileContent()).toBe("# Prompt\nStep 1");
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        'Kiro prompts: dropping the frontmatter block of ".kiro/prompts/prompt.md" on import. Kiro documents no frontmatter for prompt files and would send it as part of the prompt, so only the body is kept.',
      );
    });

    it("should keep a frontmatter block that is not valid YAML as part of the body instead of failing", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      // The tool reads the file fine; rulesync's YAML parser rejects `Fix: the bug`.
      const fileContent = `---\ndescription: Fix: the bug\n---\n\n${validContent}`;
      await writeFileContent(join(testDir, ".kiro", "prompts", "fix.md"), `${fileContent}\n`);

      const command = await KiroCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "fix.md",
      });

      expect(command.getFileContent()).toBe(fileContent);
      expect(command.toRulesyncCommand().getBody()).toBe(fileContent);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        'Kiro prompts: the frontmatter block of ".kiro/prompts/fix.md" is not valid YAML, so it is imported as part of the command body. Kiro documents no frontmatter for prompt files: the file content is the prompt.',
      );
    });

    it.each([
      ["kiro-cli", KiroCliCommand],
      ["kiro-ide", KiroIdeCommand],
    ] as const)("should give the %s target the same import behavior", async (_target, Command) => {
      vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const fileContent = `---\ndescription: Fix: the bug\n---\n\n${validContent}`;
      await writeFileContent(join(testDir, ".kiro", "prompts", "fix.md"), fileContent);

      const command = await Command.fromFile({ outputRoot: testDir, relativeFilePath: "fix.md" });

      expect(command).toBeInstanceOf(Command);
      expect(command.getFileContent()).toBe(fileContent);
      expect(
        Command.forDeletion({ relativeDirPath: ".kiro/prompts", relativeFilePath: "fix.md" }),
      ).toBeInstanceOf(Command);
    });

    it("should support global prompts", async () => {
      const promptsDir = join(testDir, ".kiro", "prompts");
      const filePath = join(promptsDir, "global.md");
      await writeFileContent(filePath, validContent);

      const command = await KiroCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "global.md",
        global: true,
      });

      expect(command.getRelativeDirPath()).toBe(join(".kiro", "prompts"));
      expect(command.getFileContent()).toBe(validContent);
    });
  });

  describe("isTargetedByRulesyncCommand", () => {
    it("should return true when rulesync targets include kiro", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "prompt.md",
        frontmatter: { targets: ["kiro"], description: "" },
        body: validContent,
        validate: true,
      });

      expect(KiroCommand.isTargetedByRulesyncCommand(rulesyncCommand)).toBe(true);
    });

    it("should return false when kiro is not targeted", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "prompt.md",
        frontmatter: { targets: ["cursor"], description: "" },
        body: validContent,
        validate: true,
      });

      expect(KiroCommand.isTargetedByRulesyncCommand(rulesyncCommand)).toBe(false);
    });
  });

  describe("forDeletion", () => {
    it("should create deletable command placeholder", () => {
      const command = KiroCommand.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".kiro/prompts",
        relativeFilePath: "obsolete.md",
      });

      expect(command.isDeletable()).toBe(true);
      expect(command.getFileContent()).toBe("");
    });
  });
});
