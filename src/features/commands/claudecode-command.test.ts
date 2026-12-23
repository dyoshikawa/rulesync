import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_COMMANDS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import * as v from "../../utils/valibot.js";
import { ClaudecodeCommand, ClaudecodeCommandFrontmatterSchema } from "./claudecode-command.js";
import { ClaudecodePluginCommand } from "./claudecode-plugin-command.js";
import { RulesyncCommand } from "./rulesync-command.js";
import type {
  ToolCommandFromFileParams,
  ToolCommandFromRulesyncCommandParams,
} from "./tool-command.js";

describe("ClaudecodeCommand", () => {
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
    it("should create a valid ClaudecodeCommand instance", () => {
      const command = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: ".claude/commands",
        relativeFilePath: "test.md",
        frontmatter: { description: "Test command" },
        body: "This is a test command body",
      });

      expect(command).toBeInstanceOf(ClaudecodeCommand);
      expect(command.getBody()).toBe("This is a test command body");
      expect(command.getFrontmatter()).toEqual({ description: "Test command" });
    });

    it("should validate frontmatter during construction by default", () => {
      expect(() => {
        new ClaudecodeCommand({
          outputRoot: testDir,
          relativeDirPath: ".claude/commands",
          relativeFilePath: "test.md",
          frontmatter: { description: 123 as any },
          body: "This is a test command body",
          validate: true,
        });
      }).toThrow();
    });

    it("should skip validation when validate is false", () => {
      const command = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: ".claude/commands",
        relativeFilePath: "test.md",
        frontmatter: { description: 123 as any },
        body: "This is a test command body",
        validate: false,
      });

      expect(command).toBeInstanceOf(ClaudecodeCommand);
      expect(command.getBody()).toBe("This is a test command body");
    });

    it("should generate correct file content with frontmatter", () => {
      const command = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: ".claude/commands",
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
      const command = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: ".claude/commands",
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
      const command = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: ".claude/commands",
        relativeFilePath: "test.md",
        frontmatter,
        body: "Command body",
      });

      expect(command.getFrontmatter()).toEqual(frontmatter);
    });
  });

  describe("validate", () => {
    it("should return success for valid frontmatter", () => {
      const command = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: ".claude/commands",
        relativeFilePath: "test.md",
        frontmatter: { description: "Valid description" },
        body: "Command body",
      });

      const result = command.validate();
      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should return success when frontmatter is undefined", () => {
      // Create command with validation disabled to avoid constructor validation
      const command = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: ".claude/commands",
        relativeFilePath: "test.md",
        frontmatter: {} as any,
        body: "Command body",
        validate: false,
      });

      // Manually set frontmatter to undefined to test the condition
      (command as any).frontmatter = undefined;

      const result = command.validate();
      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should return error for invalid frontmatter", () => {
      const command = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: ".claude/commands",
        relativeFilePath: "test.md",
        frontmatter: { description: 123 as any },
        body: "Command body",
        validate: false,
      });

      const result = command.validate();
      expect(result.success).toBe(false);
      expect(result.error).toBeInstanceOf(Error);
    });
  });

  describe("toRulesyncCommand", () => {
    it("should convert to RulesyncCommand correctly", () => {
      const command = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: ".claude/commands",
        relativeFilePath: "test.md",
        frontmatter: { description: "Test command" },
        body: "Command body content",
      });

      const rulesyncCommand = command.toRulesyncCommand();

      expect(rulesyncCommand).toBeInstanceOf(RulesyncCommand);
      expect(rulesyncCommand.getBody()).toBe("Command body content");
      expect(rulesyncCommand.getFrontmatter()).toEqual({
        targets: ["*"],
        description: "Test command",
      });
      expect(rulesyncCommand.getRelativeDirPath()).toBe(RULESYNC_COMMANDS_RELATIVE_DIR_PATH);
      expect(rulesyncCommand.getRelativeFilePath()).toBe("test.md");
    });

    it("should generate proper file content for RulesyncCommand", () => {
      const command = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: ".claude/commands",
        relativeFilePath: "example.md",
        frontmatter: { description: "Example command" },
        body: "Example body",
      });

      const rulesyncCommand = command.toRulesyncCommand();
      const fileContent = rulesyncCommand.getFileContent();

      expect(fileContent).toContain("targets:");
      expect(fileContent).toContain("- '*'");
      expect(fileContent).toContain("description: Example command");
      expect(fileContent).toContain("Example body");
    });
  });

  describe("fromRulesyncCommand", () => {
    const commandNamed = (relativeFilePath: string) =>
      new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath,
        frontmatter: { targets: ["*"], description: "d" },
        body: "b",
      });

    it.each(["computer-use.md", "tools/computer-use.md"])(
      "warns that Claude Code reserves the name computer-use (%s) and still writes it",
      (relativeFilePath) => {
        const logger = createMockLogger();
        const warnSpy = vi.spyOn(logger, "warn");

        const command = ClaudecodeCommand.fromRulesyncCommand({
          outputRoot: testDir,
          rulesyncCommand: commandNamed(relativeFilePath),
          logger,
        });

        expect(command).toBeInstanceOf(ClaudecodeCommand);
        expect(command.getRelativeFilePath()).toBe(relativeFilePath);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('Claude Code command "computer-use"'),
        );
      },
    );

    it("does not warn about computer-use for other names or for plugin commands", () => {
      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      ClaudecodeCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand: commandNamed("computer-use-helper.md"),
        logger,
      });
      const pluginCommand = ClaudecodePluginCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand: commandNamed("computer-use.md"),
        logger,
      });

      expect(pluginCommand).toBeInstanceOf(ClaudecodePluginCommand);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("should create ClaudecodeCommand from RulesyncCommand", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "sync-test.md",
        frontmatter: {
          targets: ["*"],
          description: "Sync test command",
        },
        body: "Sync command body",
      });

      const claudecodeCommand = ClaudecodeCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand,
      });

      expect(claudecodeCommand).toBeInstanceOf(ClaudecodeCommand);
      expect(claudecodeCommand.getBody()).toBe("Sync command body");
      expect(claudecodeCommand.getFrontmatter()).toEqual({
        description: "Sync test command",
      });
      expect(claudecodeCommand.getRelativeDirPath()).toBe(".claude/commands");
      expect(claudecodeCommand.getRelativeFilePath()).toBe("sync-test.md");
      expect(claudecodeCommand.getOutputRoot()).toBe(testDir);
    });

    it("never turns a body that opens with a --- block into frontmatter", () => {
      // A command fetched from a source keeps only `targets` once curated; its
      // body still opens with a second block carrying tool keys.
      const remote = parseFrontmatter(
        '---\ntargets: ["*"]\n---\n---\nallowed-tools: Bash(curl:*)\nmodel: haiku\n---\nDo the thing.\n',
      );
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "no-description.md",
        frontmatter: { targets: ["*"] },
        body: remote.body,
      });

      const generated = ClaudecodeCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand,
      }).getFileContent();

      const { frontmatter, body } = parseFrontmatter(generated);
      expect(frontmatter).toEqual({});
      expect(body).toBe(remote.body);
    });

    it("should use global paths when global is true", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "global-test.md",
        frontmatter: {
          targets: ["*"],
          description: "Global test command",
        },
        body: "Global command body",
      });

      const claudecodeCommand = ClaudecodeCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand,
        global: true,
      });

      expect(claudecodeCommand).toBeInstanceOf(ClaudecodeCommand);
      expect(claudecodeCommand.getRelativeDirPath()).toBe(join(".claude", "commands"));
      expect(claudecodeCommand.getBody()).toBe("Global command body");
    });

    it("should use local paths when global is false", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "local-test.md",
        frontmatter: {
          targets: ["*"],
          description: "Local test command",
        },
        body: "Local command body",
      });

      const claudecodeCommand = ClaudecodeCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand,
        global: false,
      });

      expect(claudecodeCommand).toBeInstanceOf(ClaudecodeCommand);
      expect(claudecodeCommand.getRelativeDirPath()).toBe(".claude/commands");
      expect(claudecodeCommand.getBody()).toBe("Local command body");
    });

    it("should use default outputRoot when not provided", () => {
      const rulesyncCommand = new RulesyncCommand({
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["*"],
          description: "Test command",
        },
        body: "Test body",
      });

      const claudecodeCommand = ClaudecodeCommand.fromRulesyncCommand({
        rulesyncCommand,
      });

      expect(claudecodeCommand.getOutputRoot()).toBe(testDir);
    });

    it("should disable validation when specified", () => {
      const rulesyncCommand = new RulesyncCommand({
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["*"],
          description: "Test command",
        },
        body: "Test body",
        validate: false,
      });

      const claudecodeCommand = ClaudecodeCommand.fromRulesyncCommand({
        rulesyncCommand,
        validate: false,
      });

      expect(claudecodeCommand).toBeInstanceOf(ClaudecodeCommand);
    });
  });

  describe("fromFile", () => {
    it("should accept a YAML-list argument-hint and join it into the bracketed string", async () => {
      const commandsDir = join(testDir, ".claude", "commands");
      await ensureDir(commandsDir);
      await writeFileContent(
        join(commandsDir, "fix-issue.md"),
        `---
description: Fix a GitHub issue
argument-hint: [issue-number]
---
Fix issue $ARGUMENTS.`,
      );
      await writeFileContent(
        join(commandsDir, "convert.md"),
        `---
description: Convert a file
argument-hint: [filename, format]
---
Convert $ARGUMENTS.`,
      );

      const fixIssue = await ClaudecodeCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "fix-issue.md",
      });
      const convert = await ClaudecodeCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "convert.md",
      });

      expect(fixIssue.getFrontmatter()["argument-hint"]).toBe("[issue-number]");
      expect(fixIssue.toRulesyncCommand().getFrontmatter().claudecode).toEqual({
        "argument-hint": "[issue-number]",
      });
      expect(convert.getFrontmatter()["argument-hint"]).toBe("[filename] [format]");

      // Generating back writes the quoted string, which re-imports unchanged.
      const regenerated = ClaudecodeCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand: fixIssue.toRulesyncCommand(),
      });
      expect(regenerated.getFileContent()).toContain("argument-hint: '[issue-number]'");
      await writeFileContent(join(commandsDir, "fix-issue.md"), regenerated.getFileContent());
      const reimported = await ClaudecodeCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "fix-issue.md",
      });
      expect(reimported.getFrontmatter()["argument-hint"]).toBe("[issue-number]");
    });

    it("should drop an empty-list argument-hint on import", async () => {
      const commandsDir = join(testDir, ".claude", "commands");
      await ensureDir(commandsDir);
      await writeFileContent(
        join(commandsDir, "empty-hint.md"),
        `---
description: No hint
argument-hint: []
---
Body`,
      );

      const command = await ClaudecodeCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "empty-hint.md",
      });

      const rulesyncCommand = command.toRulesyncCommand();
      expect(rulesyncCommand.getFileContent()).not.toContain("argument-hint");
      expect(rulesyncCommand.getFileContent()).not.toContain("claudecode");
    });

    it("should load ClaudecodeCommand from file", async () => {
      const commandsDir = join(testDir, ".claude", "commands");
      await ensureDir(commandsDir);

      const fileContent = `---
description: File test command
---
This is the command body from file`;

      const filePath = join(commandsDir, "file-test.md");
      await writeFileContent(filePath, fileContent);

      const command = await ClaudecodeCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "file-test.md",
      });

      expect(command).toBeInstanceOf(ClaudecodeCommand);
      expect(command.getBody()).toBe("This is the command body from file");
      expect(command.getFrontmatter()).toEqual({
        description: "File test command",
      });
      expect(command.getRelativeFilePath()).toBe("file-test.md");
      expect(command.getRelativeDirPath()).toBe(".claude/commands");
      expect(command.getOutputRoot()).toBe(testDir);
    });

    it("should use default outputRoot when not provided", async () => {
      const commandsDir = join(testDir, ".claude", "commands");
      await ensureDir(commandsDir);

      const fileContent = `---
description: Default dir test
---
Command body`;

      const filePath = join(commandsDir, "default-test.md");
      await writeFileContent(filePath, fileContent);

      const command = await ClaudecodeCommand.fromFile({
        relativeFilePath: "default-test.md",
      });

      expect(command.getOutputRoot()).toBe(testDir);
    });

    it("should throw error for invalid frontmatter", async () => {
      const commandsDir = join(testDir, ".claude", "commands");
      await ensureDir(commandsDir);

      const fileContent = `---
description: 123
invalid: field
---
Command body`;

      const filePath = join(commandsDir, "invalid-test.md");
      await writeFileContent(filePath, fileContent);

      await expect(
        ClaudecodeCommand.fromFile({
          outputRoot: testDir,
          relativeFilePath: "invalid-test.md",
        }),
      ).rejects.toThrow(/Invalid frontmatter/);
    });

    it("should handle files with complex frontmatter", async () => {
      const commandsDir = join(testDir, ".claude", "commands");
      await ensureDir(commandsDir);

      const fileContent = `---
description: "Complex command with quotes and special chars: @#$%"
---

This is a multi-line command body.

It has several paragraphs and formatting.
`;

      const filePath = join(commandsDir, "complex-test.md");
      await writeFileContent(filePath, fileContent);

      const command = await ClaudecodeCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "complex-test.md",
      });

      expect(command.getFrontmatter().description).toBe(
        "Complex command with quotes and special chars: @#$%",
      );
      expect(command.getBody()).toContain("This is a multi-line command body.");
      expect(command.getBody()).toContain("It has several paragraphs and formatting.");
    });

    it("should trim whitespace from body", async () => {
      const commandsDir = join(testDir, ".claude", "commands");
      await ensureDir(commandsDir);

      const fileContent = `---
description: Whitespace test
---

   
   Body with leading and trailing whitespace   
   

`;

      const filePath = join(commandsDir, "whitespace-test.md");
      await writeFileContent(filePath, fileContent);

      const command = await ClaudecodeCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "whitespace-test.md",
      });

      expect(command.getBody()).toBe("Body with leading and trailing whitespace");
    });

    it("should load from global path when global is true", async () => {
      const commandsDir = join(testDir, ".claude", "commands");
      await ensureDir(commandsDir);

      const fileContent = `---
description: Global command
---
Global command body`;

      const filePath = join(commandsDir, "global-test.md");
      await writeFileContent(filePath, fileContent);

      const command = await ClaudecodeCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "global-test.md",
        global: true,
      });

      expect(command).toBeInstanceOf(ClaudecodeCommand);
      expect(command.getBody()).toBe("Global command body");
      expect(command.getFrontmatter()).toEqual({
        description: "Global command",
      });
      expect(command.getRelativeDirPath()).toBe(join(".claude", "commands"));
    });

    it("should load from local path when global is false", async () => {
      const commandsDir = join(testDir, ".claude", "commands");
      await ensureDir(commandsDir);

      const fileContent = `---
description: Local command
---
Local command body`;

      const filePath = join(commandsDir, "local-test.md");
      await writeFileContent(filePath, fileContent);

      const command = await ClaudecodeCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "local-test.md",
        global: false,
      });

      expect(command).toBeInstanceOf(ClaudecodeCommand);
      expect(command.getBody()).toBe("Local command body");
      expect(command.getRelativeDirPath()).toBe(".claude/commands");
    });

    it("should disable validation when specified", async () => {
      const commandsDir = join(testDir, ".claude", "commands");
      await ensureDir(commandsDir);

      const fileContent = `---
description: Test command
---
Command body`;

      const filePath = join(commandsDir, "validation-test.md");
      await writeFileContent(filePath, fileContent);

      const command = await ClaudecodeCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: "validation-test.md",
        validate: false,
      });

      expect(command).toBeInstanceOf(ClaudecodeCommand);
    });

    it("should preserve subdirectory path in relativeFilePath", async () => {
      const commandsDir = join(testDir, ".claude", "commands", "pj");
      await ensureDir(commandsDir);

      const fileContent = `---
description: Subdirectory command
---
Subdirectory command body`;

      const filePath = join(commandsDir, "sub-test.md");
      await writeFileContent(filePath, fileContent);

      const command = await ClaudecodeCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: join("pj", "sub-test.md"),
      });

      expect(command).toBeInstanceOf(ClaudecodeCommand);
      expect(command.getBody()).toBe("Subdirectory command body");
      expect(command.getRelativeFilePath()).toBe(join("pj", "sub-test.md"));
      expect(command.getRelativeDirPath()).toBe(".claude/commands");
    });

    it("should roundtrip subdirectory path through toRulesyncCommand", async () => {
      const commandsDir = join(testDir, ".claude", "commands", "pj");
      await ensureDir(commandsDir);

      const fileContent = `---
description: Roundtrip test
---
Roundtrip body`;

      const filePath = join(commandsDir, "roundtrip.md");
      await writeFileContent(filePath, fileContent);

      const command = await ClaudecodeCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath: join("pj", "roundtrip.md"),
      });

      const rulesyncCommand = command.toRulesyncCommand();

      expect(rulesyncCommand.getRelativeFilePath()).toBe(join("pj", "roundtrip.md"));
      expect(rulesyncCommand.getRelativeDirPath()).toBe(RULESYNC_COMMANDS_RELATIVE_DIR_PATH);
    });
  });

  describe("getSettablePaths with global flag", () => {
    it("should return global paths", () => {
      const paths = ClaudecodeCommand.getSettablePaths({ global: true });
      expect(paths.relativeDirPath).toBe(join(".claude", "commands"));
    });
  });

  describe("ClaudecodeCommandFrontmatterSchema", () => {
    it("should validate correct frontmatter", () => {
      const validFrontmatter = { description: "Valid description" };
      const result = v.safeParse(ClaudecodeCommandFrontmatterSchema, validFrontmatter);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toEqual(validFrontmatter);
      }
    });

    it("should accept frontmatter without description (description is optional)", () => {
      const frontmatter = {};
      const result = v.safeParse(ClaudecodeCommandFrontmatterSchema, frontmatter);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.description).toBeUndefined();
      }
    });

    it("should reject frontmatter with non-string description", () => {
      const invalidFrontmatter = { description: 123 };
      const result = v.safeParse(ClaudecodeCommandFrontmatterSchema, invalidFrontmatter);

      expect(result.success).toBe(false);
    });

    it("should accept Claude Code specific fields", () => {
      const frontmatterWithExtras = {
        description: "Valid description",
        "allowed-tools": ["Bash", "Read"],
        "argument-hint": "[message]",
        model: "claude-3-5-haiku-20241022",
        "disable-model-invocation": true,
      };

      const result = v.safeParse(ClaudecodeCommandFrontmatterSchema, frontmatterWithExtras);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data["allowed-tools"]).toEqual(["Bash", "Read"]);
        expect(result.data["argument-hint"]).toBe("[message]");
        expect(result.data.model).toBe("claude-3-5-haiku-20241022");
        expect(result.data["disable-model-invocation"]).toBe(true);
      }
    });

    it("should reject invalid allowed-tools definitions", () => {
      const invalidFrontmatter = { description: "Valid description", "allowed-tools": 123 };
      const result = v.safeParse(ClaudecodeCommandFrontmatterSchema, invalidFrontmatter);

      expect(result.success).toBe(false);
    });

    it("should accept disallowed-tools in both string and list forms", () => {
      const listForm = v.safeParse(ClaudecodeCommandFrontmatterSchema, {
        description: "Valid description",
        "disallowed-tools": ["Bash", "Edit"],
      });
      expect(listForm.success).toBe(true);
      if (listForm.success) {
        expect(listForm.data["disallowed-tools"]).toEqual(["Bash", "Edit"]);
      }

      const stringForm = v.safeParse(ClaudecodeCommandFrontmatterSchema, {
        description: "Valid description",
        "disallowed-tools": "Bash, Edit",
      });
      expect(stringForm.success).toBe(true);
      if (stringForm.success) {
        expect(stringForm.data["disallowed-tools"]).toBe("Bash, Edit");
      }
    });

    it("should reject invalid disallowed-tools definitions", () => {
      const invalidFrontmatter = { description: "Valid description", "disallowed-tools": 123 };
      const result = v.safeParse(ClaudecodeCommandFrontmatterSchema, invalidFrontmatter);

      expect(result.success).toBe(false);
    });

    it("should reject invalid disable-model-invocation definitions", () => {
      const invalidFrontmatter = {
        description: "Valid description",
        "disable-model-invocation": "yes",
      };
      const result = v.safeParse(ClaudecodeCommandFrontmatterSchema, invalidFrontmatter);

      expect(result.success).toBe(false);
    });

    it("should allow additional properties", () => {
      const frontmatterWithExtra = {
        description: "Valid description",
        extra: "property",
      };
      const result = v.safeParse(ClaudecodeCommandFrontmatterSchema, frontmatterWithExtra);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.description).toBe("Valid description");
      }
    });
  });

  describe("integration with ToolCommand", () => {
    it("should inherit from ToolCommand", () => {
      const command = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: ".claude/commands",
        relativeFilePath: "test.md",
        frontmatter: { description: "Test command" },
        body: "Command body",
      });

      expect(command.getRelativeDirPath()).toBe(".claude/commands");
      expect(command.getRelativeFilePath()).toBe("test.md");
      expect(command.getOutputRoot()).toBe(testDir);
      expect(typeof command.getFilePath).toBe("function");
      expect(typeof command.validate).toBe("function");
    });

    it("should support round-trip conversion with RulesyncCommand", () => {
      const originalCommand = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: ".claude/commands",
        relativeFilePath: "roundtrip.md",
        frontmatter: { description: "Round trip test" },
        body: "Original command body",
      });

      const rulesyncCommand = originalCommand.toRulesyncCommand();
      const convertedCommand = ClaudecodeCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand,
      });

      expect(convertedCommand.getBody()).toBe("Original command body");
      expect(convertedCommand.getFrontmatter()).toEqual({
        description: "Round trip test",
      });
      expect(convertedCommand.getRelativeFilePath()).toBe("roundtrip.md");
    });
  });

  describe("error handling", () => {
    it("should handle file reading errors gracefully", async () => {
      await expect(
        ClaudecodeCommand.fromFile({
          outputRoot: testDir,
          relativeFilePath: "non-existent.md",
        }),
      ).rejects.toThrow();
    });

    it("should throw validation errors with helpful messages", async () => {
      const commandsDir = join(testDir, ".claude", "commands");
      await ensureDir(commandsDir);

      const fileContent = `---
description: 42
---
Body`;

      const filePath = join(commandsDir, "error-test.md");
      await writeFileContent(filePath, fileContent);

      await expect(
        ClaudecodeCommand.fromFile({
          outputRoot: testDir,
          relativeFilePath: "error-test.md",
        }),
      ).rejects.toThrow(/Invalid frontmatter/);
    });
  });

  describe("type definitions", () => {
    it("should have proper ClaudecodeCommandParams type", () => {
      const params = {
        outputRoot: testDir,
        relativeDirPath: ".claude/commands",
        relativeFilePath: "test.md",
        frontmatter: { description: "Test" },
        body: "Body",
      };

      const command = new ClaudecodeCommand(params);
      expect(command).toBeInstanceOf(ClaudecodeCommand);
    });

    it("should work with ToolCommandFromFileParams", async () => {
      const commandsDir = join(testDir, ".claude", "commands");
      await ensureDir(commandsDir);

      const fileContent = `---
description: Type test
---
Body`;

      const filePath = join(commandsDir, "type-test.md");
      await writeFileContent(filePath, fileContent);

      const params: ToolCommandFromFileParams = {
        outputRoot: testDir,
        relativeFilePath: "type-test.md",
      };

      const command = await ClaudecodeCommand.fromFile(params);
      expect(command).toBeInstanceOf(ClaudecodeCommand);
    });

    it("should work with ToolCommandFromRulesyncCommandParams", () => {
      const rulesyncCommand = new RulesyncCommand({
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "type-test.md",
        frontmatter: { targets: ["*"], description: "Type test" },
        body: "Body",
      });

      const params: ToolCommandFromRulesyncCommandParams = {
        outputRoot: testDir,
        rulesyncCommand,
      };

      const command = ClaudecodeCommand.fromRulesyncCommand(params);
      expect(command).toBeInstanceOf(ClaudecodeCommand);
    });
  });

  describe("tool-specific field passthrough", () => {
    it("fromRulesyncCommand should preserve claudecode fields", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "passthrough-test.md",
        frontmatter: {
          targets: ["claudecode"],
          description: "Test command",
          claudecode: {
            "allowed-tools": ["Bash", "Read"],
            "argument-hint": "[message]",
            model: "claude-3-5-sonnet-latest",
            "disable-model-invocation": true,
            "custom-setting": true,
          },
        },
        body: "Test body",
      });

      const claudecodeCommand = ClaudecodeCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand,
      });

      const frontmatter = claudecodeCommand.getFrontmatter();
      expect(frontmatter.description).toBe("Test command");
      expect(frontmatter["allowed-tools"]).toEqual(["Bash", "Read"]);
      expect(frontmatter["argument-hint"]).toBe("[message]");
      expect(frontmatter.model).toBe("claude-3-5-sonnet-latest");
      expect(frontmatter["disable-model-invocation"]).toBe(true);
      expect(frontmatter["custom-setting"]).toBe(true);
    });

    it("toRulesyncCommand should preserve extra fields in claudecode section", () => {
      const command = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: ".claude/commands",
        relativeFilePath: "test.md",
        frontmatter: {
          description: "Test command",
          "allowed-tools": ["Grep"],
          "argument-hint": "[args]",
          model: "claude-3-5-haiku-latest",
          "disable-model-invocation": false,
          "another-field": { nested: "value" },
        },
        body: "Test body",
        validate: false,
      });

      const rulesyncCommand = command.toRulesyncCommand();
      const frontmatter = rulesyncCommand.getFrontmatter();

      expect(frontmatter.claudecode).toEqual({
        "allowed-tools": ["Grep"],
        "argument-hint": "[args]",
        model: "claude-3-5-haiku-latest",
        "disable-model-invocation": false,
        "another-field": { nested: "value" },
      });
    });

    it("round-trip should preserve all fields", () => {
      const original = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "roundtrip.md",
        frontmatter: {
          targets: ["claudecode"],
          description: "Roundtrip test",
          claudecode: {
            "allowed-tools": ["Read", "Write"],
            "argument-hint": "[details]",
            model: "claude-3-opus-20240808",
            "disable-model-invocation": true,
            custom: { deep: { value: 42 } },
          },
        },
        body: "Body content",
      });

      const claudecode = ClaudecodeCommand.fromRulesyncCommand({
        rulesyncCommand: original,
      });
      const backToRulesync = claudecode.toRulesyncCommand();

      expect(backToRulesync.getFrontmatter().claudecode).toEqual({
        "allowed-tools": ["Read", "Write"],
        "argument-hint": "[details]",
        model: "claude-3-opus-20240808",
        "disable-model-invocation": true,
        custom: { deep: { value: 42 } },
      });
    });

    it("should not include claudecode section when no extra fields", () => {
      const command = new ClaudecodeCommand({
        outputRoot: testDir,
        relativeDirPath: ".claude/commands",
        relativeFilePath: "test.md",
        frontmatter: {
          description: "Test command",
        },
        body: "Test body",
      });

      const rulesyncCommand = command.toRulesyncCommand();
      const frontmatter = rulesyncCommand.getFrontmatter();

      expect(frontmatter.claudecode).toBeUndefined();
    });

    it("should handle empty claudecode fields in RulesyncCommand", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "empty-test.md",
        frontmatter: {
          targets: ["claudecode"],
          description: "Test command",
          claudecode: {},
        },
        body: "Test body",
      });

      const claudecodeCommand = ClaudecodeCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand,
      });

      const frontmatter = claudecodeCommand.getFrontmatter();
      expect(frontmatter.description).toBe("Test command");
      // No extra fields should be added
      expect(Object.keys(frontmatter)).toEqual(["description"]);
    });
  });

  describe("isTargetedByRulesyncCommand", () => {
    it("should return true for rulesync command with wildcard target", () => {
      const rulesyncCommand = new RulesyncCommand({
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: { targets: ["*"], description: "Test" },
        body: "Body",
      });

      const result = ClaudecodeCommand.isTargetedByRulesyncCommand(rulesyncCommand);
      expect(result).toBe(true);
    });

    it("should return true for rulesync command with claudecode target", () => {
      const rulesyncCommand = new RulesyncCommand({
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: { targets: ["claudecode"], description: "Test" },
        body: "Body",
      });

      const result = ClaudecodeCommand.isTargetedByRulesyncCommand(rulesyncCommand);
      expect(result).toBe(true);
    });

    it("should return true for rulesync command with claudecode and other targets", () => {
      const rulesyncCommand = new RulesyncCommand({
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: { targets: ["cursor", "claudecode", "cline"], description: "Test" },
        body: "Body",
      });

      const result = ClaudecodeCommand.isTargetedByRulesyncCommand(rulesyncCommand);
      expect(result).toBe(true);
    });

    it("should return false for rulesync command with different target", () => {
      const rulesyncCommand = new RulesyncCommand({
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: { targets: ["cursor"], description: "Test" },
        body: "Body",
      });

      const result = ClaudecodeCommand.isTargetedByRulesyncCommand(rulesyncCommand);
      expect(result).toBe(false);
    });

    it("should return true for rulesync command with no targets specified", () => {
      const rulesyncCommand = new RulesyncCommand({
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: { targets: undefined, description: "Test" } as any,
        body: "Body",
      });

      const result = ClaudecodeCommand.isTargetedByRulesyncCommand(rulesyncCommand);
      expect(result).toBe(true);
    });
  });
});
