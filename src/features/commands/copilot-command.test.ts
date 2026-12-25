import { chmod, symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_COMMANDS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import * as v from "../../utils/valibot.js";
import { CommandsProcessor, toolCommandFactories } from "./commands-processor.js";
import { copilotCommandSkillName } from "./copilot-command-skill-ownership.js";
import {
  CopilotCommand,
  CopilotCommandFrontmatter,
  CopilotCommandFrontmatterSchema,
} from "./copilot-command.js";
import { RulesyncCommand } from "./rulesync-command.js";

describe("CopilotCommand", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  const validMarkdownContent = `---
mode: agent
description: Test copilot command description
---

This is the body of the copilot command.
It can be multiline.`;

  const invalidMarkdownContent = `---
mode: 123
description: 456
---

Body content`;

  const markdownWithoutFrontmatter = `This is just plain content without frontmatter.`;

  beforeEach(async () => {
    const testSetup = await setupTestDirectory();
    testDir = testSetup.testDir;
    cleanup = testSetup.cleanup;
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  describe("getSettablePaths", () => {
    it("should return correct paths for copilot commands", () => {
      const paths = CopilotCommand.getSettablePaths();
      expect(paths).toEqual({
        relativeDirPath: join(".github", "prompts"),
      });
    });

    it("should return the personal skills tree in global mode, which the processor never scans", () => {
      expect(CopilotCommand.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: join(".copilot", "skills"),
      });
      // The two go together: scanning `*.prompt.md` in the personal skills
      // tree could put a user's stray file on the `--delete` list.
      expect(toolCommandFactories.get("copilot")?.meta.skipGlobalToolFileScan).toBe(true);
    });
  });

  describe("constructor", () => {
    it("should create instance with valid markdown content", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "test-command.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "Test copilot command description",
        },
        body: "This is the body of the copilot command.\nIt can be multiline.",
        validate: true,
      });

      expect(command).toBeInstanceOf(CopilotCommand);
      expect(command.getBody()).toBe(
        "This is the body of the copilot command.\nIt can be multiline.",
      );
      expect(command.getFrontmatter()).toEqual({
        mode: "agent",
        description: "Test copilot command description",
      });
    });

    it("should create instance with empty description", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "test-command.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "",
        },
        body: "This is a copilot command without description.",
        validate: true,
      });

      expect(command.getBody()).toBe("This is a copilot command without description.");
      expect(command.getFrontmatter()).toEqual({
        mode: "agent",
        description: "",
      });
    });

    it("should create instance without validation when validate is false", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "test-command.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "Test description",
        },
        body: "Test body",
        validate: false,
      });

      expect(command).toBeInstanceOf(CopilotCommand);
    });

    it("should accept frontmatter without description (description is optional)", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "no-desc-command.prompt.md",
        frontmatter: {} as CopilotCommandFrontmatter,
        body: "Body content",
        validate: true,
      });

      expect(command).toBeInstanceOf(CopilotCommand);
      expect(command.getFrontmatter().description).toBeUndefined();
    });
  });

  describe("getBody", () => {
    it("should return the body content", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "test-command.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "Test description",
        },
        body: "This is the body content.\nWith multiple lines.",
        validate: true,
      });

      expect(command.getBody()).toBe("This is the body content.\nWith multiple lines.");
    });
  });

  describe("getFrontmatter", () => {
    it("should return frontmatter with mode and description", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "test-command.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "Test copilot command",
        },
        body: "Test body",
        validate: true,
      });

      const frontmatter = command.getFrontmatter();
      expect(frontmatter).toEqual({
        mode: "agent",
        description: "Test copilot command",
      });
    });
  });

  describe("toRulesyncCommand", () => {
    it("should convert CopilotCommand to RulesyncCommand", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "test-command.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "Test description",
        },
        body: "Test body",
        validate: true,
      });

      const rulesyncCommand = command.toRulesyncCommand();

      expect(rulesyncCommand).toBeInstanceOf(RulesyncCommand);
      expect(rulesyncCommand.getBody()).toBe("Test body");
      expect(rulesyncCommand.getFrontmatter()).toEqual({
        targets: ["*"],
        description: "Test description",
        // The deprecated `mode` is migrated to `agent` in the copilot section.
        copilot: { agent: "agent" },
      });
      expect(rulesyncCommand.getRelativeFilePath()).toBe("test-command.md");
    });

    it("should strip .prompt.md extension when converting to RulesyncCommand", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "example.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "Example description",
        },
        body: "Example body",
        validate: true,
      });

      const rulesyncCommand = command.toRulesyncCommand();

      expect(rulesyncCommand.getRelativeFilePath()).toBe("example.md");
    });
  });

  describe("fromRulesyncCommand", () => {
    it("should emit the command as a skill under .github/skills/<name>/SKILL.md", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-command.md",
        frontmatter: {
          targets: ["copilot"],
          description: "Test description from rulesync",
        },
        body: "Test command content",
        validate: true,
      });

      const copilotCommand = CopilotCommand.fromRulesyncCommand({
        rulesyncCommand,
        validate: true,
      });

      expect(copilotCommand).toBeInstanceOf(CopilotCommand);
      expect(copilotCommand.getBody()).toBe("Test command content");
      expect(copilotCommand.getFrontmatter()).toEqual({
        name: "test-command",
        description: "Test description from rulesync",
        "disable-model-invocation": true,
      });
      expect(copilotCommand.getRelativeFilePath()).toBe("SKILL.md");
      expect(copilotCommand.getRelativeDirPath()).toBe(join(".github", "skills", "test-command"));
      expect(copilotCommand.getClaimedDirPaths()).toEqual([
        join(testDir, ".github", "skills", "test-command"),
      ]);
    });

    it("should emit the command under ~/.copilot/skills/<name>/SKILL.md in global mode", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-command.md",
        frontmatter: {
          targets: ["copilot"],
          description: "Test description from rulesync",
        },
        body: "Test command content",
        validate: true,
      });

      const copilotCommand = CopilotCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand,
        validate: true,
        global: true,
      });

      expect(copilotCommand.getFrontmatter()).toEqual({
        name: "test-command",
        description: "Test description from rulesync",
        "disable-model-invocation": true,
      });
      expect(copilotCommand.getRelativeFilePath()).toBe("SKILL.md");
      expect(copilotCommand.getRelativeDirPath()).toBe(join(".copilot", "skills", "test-command"));
      expect(copilotCommand.getClaimedDirPaths()).toEqual([
        join(testDir, ".copilot", "skills", "test-command"),
      ]);
    });

    it("should drop a non-boolean invocation gate so the next global run still recognizes its output", async () => {
      const logger = createMockLogger();
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "review.md",
        frontmatter: {
          targets: ["copilot"],
          description: "Review",
          copilot: { "disable-model-invocation": "yes", "user-invocable": "no" },
        },
        body: "Review",
      });

      const copilotCommand = CopilotCommand.fromRulesyncCommand({
        outputRoot: testDir,
        rulesyncCommand,
        global: true,
        logger,
      });

      expect(copilotCommand.getFrontmatter()).toEqual({
        name: "review",
        description: "Review",
        "disable-model-invocation": true,
      });
      expect(logger.warn).toHaveBeenCalledTimes(2);

      await writeFileContent(
        join(testDir, copilotCommand.getRelativeDirPath(), "SKILL.md"),
        copilotCommand.getFileContent(),
      );
      await expect(
        CopilotCommand.getWriteBlockReason({
          rulesyncCommand,
          global: true,
          inputRoots: [join(testDir, ".rulesync")],
          outputRoot: testDir,
        }),
      ).resolves.toBeNull();
    });

    it("should lowercase the skill name and replace characters VS Code rejects", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "Review_PR.md",
        frontmatter: { targets: ["copilot"], description: "Review" },
        body: "Review",
        validate: true,
      });

      const copilotCommand = CopilotCommand.fromRulesyncCommand({ rulesyncCommand });

      expect(copilotCommand.getRelativeDirPath()).toBe(join(".github", "skills", "review-pr"));
      expect(copilotCommand.getFrontmatter().name).toBe("review-pr");
      expect(copilotCommandSkillName("Review_PR.md")).toBe("review-pr");
    });

    it("should fall back to a generated description when it is empty", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-command.md",
        frontmatter: {
          targets: ["copilot"],
          description: "",
        },
        body: "Test content",
        validate: true,
      });

      const copilotCommand = CopilotCommand.fromRulesyncCommand({
        rulesyncCommand,
        validate: true,
      });

      expect(copilotCommand.getFrontmatter().description).toBe("test-command command");
    });

    it("should carry skill fields from the copilot section and drop prompt-only fields with a warning", () => {
      const logger = { warn: vi.fn() };
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "review.md",
        frontmatter: {
          targets: ["copilot"],
          description: "Review",
          copilot: {
            "argument-hint": "[pr number]",
            "disable-model-invocation": false,
            context: "fork",
            agent: "plan",
            model: "gpt-5",
            tools: ["search"],
            "custom-setting": true,
          },
        },
        body: "Review $ARGUMENTS",
      });

      const copilotCommand = CopilotCommand.fromRulesyncCommand({
        rulesyncCommand,
        logger: logger as never,
      });

      expect(copilotCommand.getFrontmatter()).toEqual({
        name: "review",
        description: "Review",
        "disable-model-invocation": false,
        "argument-hint": "[pr number]",
        context: "fork",
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0]?.[0]).toContain("'agent', 'model', 'tools'");
      expect(copilotCommand.getFileContent()).toContain("disable-model-invocation: false");
    });
  });

  describe("output path collisions", () => {
    const makeCommand = (relativeFilePath: string, body: string, relativeDirPath: string) =>
      new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath,
        relativeFilePath,
        frontmatter: { targets: ["copilot"], description: body },
        body,
      });
    const local = RULESYNC_COMMANDS_RELATIVE_DIR_PATH;
    const curated = join(RULESYNC_COMMANDS_RELATIVE_DIR_PATH, ".curated");

    it.each([
      [
        "a local command over an earlier curated one",
        ["Deploy.md", "fetched", curated],
        ["deploy.md", "local", local],
        "local",
      ],
      [
        "a local command over a later curated one",
        ["deploy.md", "local", local],
        ["Deploy.md", "fetched", curated],
        "local",
      ],
      [
        "the later of two local commands",
        ["Deploy.md", "base", local],
        ["deploy.md", "overlay", local],
        "overlay",
      ],
    ] as const)(
      "keeps %s when two names normalize to the same skill",
      async (_label, first, second, kept) => {
        const logger = createMockLogger();
        const processor = new CommandsProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "copilot",
        });

        const toolFiles = await processor.convertRulesyncFilesToToolFiles([
          makeCommand(first[0], first[1], first[2]),
          makeCommand(second[0], second[1], second[2]),
        ]);

        expect(toolFiles).toHaveLength(1);
        expect(toolFiles[0]?.getFileContent()).toContain(`description: ${kept}`);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("takes precedence"));
      },
    );
  });

  describe("getWriteBlockReason", () => {
    it("should block a command when a rulesync skill of the same name targets copilot", async () => {
      const inputRoot = join(testDir, ".rulesync");
      await writeFileContent(
        join(inputRoot, "skills", "review", "SKILL.md"),
        "---\nname: review\ndescription: Review skill\ntargets: ['*']\n---\nBody",
      );
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "review.md",
        frontmatter: { targets: ["copilot"], description: "Review" },
        body: "Review",
      });

      await expect(
        CopilotCommand.getWriteBlockReason({ rulesyncCommand, inputRoots: [inputRoot] }),
      ).resolves.toContain("takes precedence");
    });

    it("should block a global command when a same-named skill targets copilotcli (shared ~/.copilot/skills)", async () => {
      const inputRoot = join(testDir, ".rulesync");
      await writeFileContent(
        join(inputRoot, "skills", "review", "SKILL.md"),
        "---\nname: review\ndescription: Review skill\ntargets: ['copilotcli']\n---\nBody",
      );
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "review.md",
        frontmatter: { targets: ["copilot"], description: "Review" },
        body: "Review",
      });

      await expect(
        CopilotCommand.getWriteBlockReason({
          rulesyncCommand,
          global: true,
          inputRoots: [inputRoot],
        }),
      ).resolves.toContain("takes precedence");
    });

    it("should not block a global command when the same-named skill writes elsewhere", async () => {
      const inputRoot = join(testDir, ".rulesync");
      await writeFileContent(
        join(inputRoot, "skills", "review", "SKILL.md"),
        "---\nname: review\ndescription: Review skill\ntargets: ['claudecode']\n---\nBody",
      );
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "review.md",
        frontmatter: { targets: ["copilot"], description: "Review" },
        body: "Review",
      });

      await expect(
        CopilotCommand.getWriteBlockReason({
          rulesyncCommand,
          global: true,
          inputRoots: [inputRoot],
        }),
      ).resolves.toBeNull();
    });

    describe("global personal skill protection", () => {
      const makeCommand = () =>
        new RulesyncCommand({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
          relativeFilePath: "review.md",
          frontmatter: { targets: ["copilot"], description: "Review" },
          body: "Review",
        });
      const skillDir = () => join(testDir, ".copilot", "skills", "review");
      const blockReason = () =>
        CopilotCommand.getWriteBlockReason({
          rulesyncCommand: makeCommand(),
          global: true,
          inputRoots: [join(testDir, ".rulesync")],
          outputRoot: testDir,
        });

      it("should allow writing when no personal skill exists", async () => {
        await expect(blockReason()).resolves.toBeNull();
      });

      it("should block a hand-written personal skill of the same name", async () => {
        await writeFileContent(
          join(skillDir(), "SKILL.md"),
          "---\nname: review\ndescription: My own review skill\n---\nHand-written.\n",
        );
        const reason = await blockReason();
        expect(reason).toContain(join(".copilot", "skills", "review"));
        expect(reason).toContain("did not generate from a command");
      });

      it("should explain how to unblock a regular file without suggesting skill operations", async () => {
        await writeFileContent(skillDir(), "Personal content\n");
        const reason = await blockReason();
        expect(reason).toContain(join(".copilot", "skills", "review"));
        expect(reason).toContain("is not a skill directory");
        expect(reason).toContain("rename the command or move the file");
        expect(reason).not.toContain("import");
        expect(reason).not.toContain("--delete");
        expect(reason).not.toContain("fix its permissions");
      });

      it("should explain that command protection does not prevent a skills orphan sweep", async () => {
        await writeFileContent(
          join(skillDir(), "SKILL.md"),
          "---\nname: review\ndescription: Personal review\n---\nPersonal content\n",
        );
        const reason = await blockReason();
        expect(reason).toContain(
          "This blocks only command generation: a skills --delete run can still remove this " +
            "directory as an orphan.",
        );
        expect(reason).toContain(
          'To keep it, import the skill before running --delete, or set "preserveUnownedSkills": ' +
            "true (or list the skill's name in it) in rulesync.jsonc",
        );
      });

      it("should block a personal skill with extra keys or supporting files", async () => {
        await writeFileContent(
          join(skillDir(), "SKILL.md"),
          "---\nname: review\ndescription: d\ndisable-model-invocation: true\nlicense: MIT\n---\nBody\n",
        );
        await expect(blockReason()).resolves.toContain("did not generate from a command");

        await writeFileContent(
          join(skillDir(), "SKILL.md"),
          "---\nname: review\ndescription: d\ndisable-model-invocation: true\n---\nBody\n",
        );
        await writeFileContent(join(skillDir(), "script.sh"), "echo hi\n");
        await expect(blockReason()).resolves.toContain("did not generate from a command");
      });

      it("should allow updating a skill rulesync generated from a command earlier", async () => {
        const previous = CopilotCommand.fromRulesyncCommand({
          outputRoot: testDir,
          rulesyncCommand: makeCommand(),
          global: true,
        });
        await writeFileContent(
          join(testDir, previous.getRelativeDirPath(), "SKILL.md"),
          previous.getFileContent().replace("Review", "Older body"),
        );
        await expect(blockReason()).resolves.toBeNull();
      });

      it("should ignore dot entries such as .DS_Store next to a prior rulesync output", async () => {
        const previous = CopilotCommand.fromRulesyncCommand({
          outputRoot: testDir,
          rulesyncCommand: makeCommand(),
          global: true,
        });
        await writeFileContent(join(skillDir(), "SKILL.md"), previous.getFileContent());
        await writeFileContent(join(skillDir(), ".DS_Store"), "");
        await writeFileContent(join(skillDir(), ".SKILL.md.swp"), "");
        await expect(blockReason()).resolves.toBeNull();
      });

      it("should block when SKILL.md is a directory", async () => {
        await ensureDir(join(skillDir(), "SKILL.md"));
        await expect(blockReason()).resolves.toContain("did not generate from a command");
      });

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "should block an unreadable personal skill directory instead of throwing",
        async () => {
          await writeFileContent(
            join(skillDir(), "SKILL.md"),
            "---\nname: review\ndescription: d\ndisable-model-invocation: true\n---\nBody\n",
          );
          await chmod(skillDir(), 0o000);
          try {
            await expect(blockReason()).resolves.toContain("could not be read");
          } finally {
            await chmod(skillDir(), 0o755);
          }
        },
      );

      it("should block a symlinked personal skill directory", async () => {
        const target = join(testDir, "dotfiles", "review");
        await writeFileContent(
          join(target, "SKILL.md"),
          "---\nname: review\ndescription: d\ndisable-model-invocation: true\n---\nBody\n",
        );
        await ensureDir(join(testDir, ".copilot", "skills"));
        await symlink(target, skillDir(), "dir");
        await expect(blockReason()).resolves.toContain("symbolic link");
      });

      it("should not inspect the personal tree in project mode", async () => {
        await writeFileContent(
          join(skillDir(), "SKILL.md"),
          "---\nname: review\ndescription: My own review skill\n---\nHand-written.\n",
        );
        await expect(
          CopilotCommand.getWriteBlockReason({
            rulesyncCommand: makeCommand(),
            inputRoots: [join(testDir, ".rulesync")],
            outputRoot: testDir,
          }),
        ).resolves.toBeNull();
      });
    });

    it("should not block a command without a same-named skill", async () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "review.md",
        frontmatter: { targets: ["copilot"], description: "Review" },
        body: "Review",
      });

      await expect(
        CopilotCommand.getWriteBlockReason({
          rulesyncCommand,
          inputRoots: [join(testDir, ".rulesync")],
        }),
      ).resolves.toBeNull();
    });
  });

  describe("fromFile", () => {
    it("should load CopilotCommand from file", async () => {
      const commandsDir = join(testDir, ".github", "prompts");
      const filePath = join(commandsDir, "test-file-command.prompt.md");

      await writeFileContent(filePath, validMarkdownContent);

      const command = await CopilotCommand.fromFile({
        relativeFilePath: "test-file-command.prompt.md",
        validate: true,
      });

      expect(command).toBeInstanceOf(CopilotCommand);
      expect(command.getBody()).toBe(
        "This is the body of the copilot command.\nIt can be multiline.",
      );
      expect(command.getFrontmatter()).toEqual({
        mode: "agent",
        description: "Test copilot command description",
      });
      expect(command.getRelativeFilePath()).toBe("test-file-command.prompt.md");
    });

    it("should handle file path with subdirectories", async () => {
      const commandsDir = join(testDir, ".github", "prompts", "subdir");
      const filePath = join(commandsDir, "nested-command.prompt.md");

      await writeFileContent(filePath, validMarkdownContent);

      const command = await CopilotCommand.fromFile({
        relativeFilePath: "subdir/nested-command.prompt.md",
        validate: true,
      });

      expect(command.getRelativeFilePath()).toBe("subdir/nested-command.prompt.md");
    });

    it("should throw error when file does not exist", async () => {
      await expect(
        CopilotCommand.fromFile({
          relativeFilePath: "non-existent-command.prompt.md",
          validate: true,
        }),
      ).rejects.toThrow();
    });

    it("should throw error when file contains invalid frontmatter", async () => {
      const commandsDir = join(testDir, ".github", "prompts");
      const filePath = join(commandsDir, "invalid-command.prompt.md");

      await writeFileContent(filePath, invalidMarkdownContent);

      await expect(
        CopilotCommand.fromFile({
          relativeFilePath: "invalid-command.prompt.md",
          validate: true,
        }),
      ).rejects.toThrow();
    });

    it("should handle file without frontmatter (description is optional)", async () => {
      const commandsDir = join(testDir, ".github", "prompts");
      const filePath = join(commandsDir, "no-frontmatter.prompt.md");

      await writeFileContent(filePath, markdownWithoutFrontmatter);

      const command = await CopilotCommand.fromFile({
        relativeFilePath: "no-frontmatter.prompt.md",
        validate: true,
      });

      expect(command).toBeInstanceOf(CopilotCommand);
      expect(command.getFrontmatter().description).toBeUndefined();
    });
  });

  describe("validate", () => {
    it("should return success for valid frontmatter", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "valid-command.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "Valid description",
        },
        body: "Valid body",
        validate: false, // Skip validation in constructor to test validate method
      });

      const result = command.validate();
      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should handle frontmatter with additional properties", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "command-with-extras.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "Command with extra properties",
          // Additional properties should be allowed but not validated
          extra: "property",
        } as any,
        body: "Body content",
        validate: false,
      });

      const result = command.validate();
      // The validation should pass as long as required fields are present
      expect(result.success).toBe(true);
    });
  });

  describe("CopilotCommandFrontmatterSchema", () => {
    it("should validate valid frontmatter with mode and description", () => {
      const validFrontmatter = {
        mode: "agent",
        description: "Test description",
      };

      const result = v.parse(CopilotCommandFrontmatterSchema, validFrontmatter);
      expect(result).toEqual(validFrontmatter);
    });

    it("should validate frontmatter without mode (mode is optional)", () => {
      const validFrontmatter = {
        description: "Test",
      };

      const result = v.parse(CopilotCommandFrontmatterSchema, validFrontmatter);
      expect(result).toEqual(validFrontmatter);
    });

    it("should accept frontmatter without description (description is optional)", () => {
      const frontmatter = {
        mode: "agent",
      };

      const result = v.parse(CopilotCommandFrontmatterSchema, frontmatter);
      expect(result.mode).toBe("agent");
      expect(result.description).toBeUndefined();
    });

    it("should validate frontmatter with any string mode (mode is optional string)", () => {
      const validFrontmatter = {
        mode: "custom-mode",
        description: "Test",
      };

      const result = v.parse(CopilotCommandFrontmatterSchema, validFrontmatter);
      expect(result).toEqual(validFrontmatter);
    });

    it("should throw error for frontmatter with invalid types", () => {
      const invalidFrontmatter = {
        mode: "agent",
        description: 123, // Should be string
      };

      expect(() => v.parse(CopilotCommandFrontmatterSchema, invalidFrontmatter)).toThrow();
    });
  });

  describe("edge cases", () => {
    it("should handle empty body content", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "empty-body.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "Command with empty body",
        },
        body: "",
        validate: true,
      });

      expect(command.getBody()).toBe("");
      expect(command.getFrontmatter()).toEqual({
        mode: "agent",
        description: "Command with empty body",
      });
    });

    it("should handle special characters in content", () => {
      const specialContent =
        "Special characters: @#$%^&*()\nUnicode: 你好世界 🌍\nQuotes: \"Hello 'World'\"";

      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "special-char.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "Special characters test",
        },
        body: specialContent,
        validate: true,
      });

      expect(command.getBody()).toBe(specialContent);
      expect(command.getBody()).toContain("@#$%^&*()");
      expect(command.getBody()).toContain("你好世界 🌍");
      expect(command.getBody()).toContain("\"Hello 'World'\"");
    });

    it("should handle very long content", () => {
      const longContent = "A".repeat(10000);

      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "long-content.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "Long content test",
        },
        body: longContent,
        validate: true,
      });

      expect(command.getBody()).toBe(longContent);
      expect(command.getBody().length).toBe(10000);
    });

    it("should handle multi-line description", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "multiline-desc.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "This is a multi-line\ndescription with\nmultiple lines",
        },
        body: "Test body",
        validate: true,
      });

      expect(command.getFrontmatter()).toEqual({
        mode: "agent",
        description: "This is a multi-line\ndescription with\nmultiple lines",
      });
    });

    it("should handle Windows-style line endings", () => {
      const windowsContent = "Line 1\r\nLine 2\r\nLine 3";

      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "windows-lines.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "Windows line endings test",
        },
        body: windowsContent,
        validate: true,
      });

      expect(command.getBody()).toBe(windowsContent);
    });
  });

  describe("integration with base classes", () => {
    it("should properly inherit from ToolCommand", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "test.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "Test",
        },
        body: "Body",
        validate: true,
      });

      // Check that it's an instance of parent classes
      expect(command).toBeInstanceOf(CopilotCommand);
      expect(command.getRelativeDirPath()).toBe(join(".github", "prompts"));
      expect(command.getRelativeFilePath()).toBe("test.prompt.md");
    });

    it("should handle outputRoot correctly", () => {
      const customOutputRoot = "/custom/base/dir";
      const command = new CopilotCommand({
        outputRoot: customOutputRoot,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "test.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "Test",
        },
        body: "Body",
        validate: true,
      });

      expect(command).toBeInstanceOf(CopilotCommand);
    });
  });

  describe("tool-specific field passthrough", () => {
    it("toRulesyncCommand should preserve extra fields in copilot section", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "test.prompt.md",
        frontmatter: {
          mode: "agent",
          description: "Test command",
          "custom-field": { nested: "value" },
        },
        body: "Test body",
        validate: false,
      });

      const rulesyncCommand = command.toRulesyncCommand();
      const frontmatter = rulesyncCommand.getFrontmatter();

      // The deprecated `mode` is migrated to `agent`; other extra fields persist.
      expect(frontmatter.copilot).toEqual({
        "custom-field": { nested: "value" },
        agent: "agent",
      });
    });

    it("should not include copilot section when no extra fields", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "test.prompt.md",
        frontmatter: {
          description: "Test command",
        },
        body: "Test body",
      });

      const rulesyncCommand = command.toRulesyncCommand();
      const frontmatter = rulesyncCommand.getFrontmatter();

      expect(frontmatter.copilot).toBeUndefined();
    });

    it("should migrate deprecated mode to agent in copilot section", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "test.prompt.md",
        frontmatter: {
          mode: "plan",
          description: "Test command",
        },
        body: "Test body",
        validate: false,
      });

      const rulesyncCommand = command.toRulesyncCommand();
      expect(rulesyncCommand.getFrontmatter().copilot).toEqual({ agent: "plan" });
    });

    it("should prefer explicit agent over deprecated mode", () => {
      const command = new CopilotCommand({
        outputRoot: testDir,
        relativeDirPath: join(".github", "prompts"),
        relativeFilePath: "test.prompt.md",
        frontmatter: {
          agent: "agent",
          mode: "plan",
          description: "Test command",
        },
        body: "Test body",
        validate: false,
      });

      const rulesyncCommand = command.toRulesyncCommand();
      expect(rulesyncCommand.getFrontmatter().copilot).toEqual({ agent: "agent" });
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

      const result = CopilotCommand.isTargetedByRulesyncCommand(rulesyncCommand);
      expect(result).toBe(true);
    });

    it("should return true for rulesync command with copilot target", () => {
      const rulesyncCommand = new RulesyncCommand({
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: { targets: ["copilot"], description: "Test" },
        body: "Body",
      });

      const result = CopilotCommand.isTargetedByRulesyncCommand(rulesyncCommand);
      expect(result).toBe(true);
    });

    it("should return true for rulesync command with copilot and other targets", () => {
      const rulesyncCommand = new RulesyncCommand({
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: { targets: ["cursor", "copilot", "cline"], description: "Test" },
        body: "Body",
      });

      const result = CopilotCommand.isTargetedByRulesyncCommand(rulesyncCommand);
      expect(result).toBe(true);
    });

    it("should return false for rulesync command with different target", () => {
      const rulesyncCommand = new RulesyncCommand({
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: { targets: ["cursor"], description: "Test" },
        body: "Body",
      });

      const result = CopilotCommand.isTargetedByRulesyncCommand(rulesyncCommand);
      expect(result).toBe(false);
    });

    it("should return true for rulesync command with no targets specified", () => {
      const rulesyncCommand = new RulesyncCommand({
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: { targets: undefined, description: "Test" } as any,
        body: "Body",
      });

      const result = CopilotCommand.isTargetedByRulesyncCommand(rulesyncCommand);
      expect(result).toBe(true);
    });
  });
});
