import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_COMMANDS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { CommandsProcessor } from "./commands-processor.js";
import { FreehandCommand } from "./freehand-command.js";
import { RulesyncCommand } from "./rulesync-command.js";

describe("FreehandCommand", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  const originalFreehandHome = process.env.FREEHAND_HOME;
  const originalHomeDir = process.env.HOME_DIR;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
    if (originalFreehandHome === undefined) delete process.env.FREEHAND_HOME;
    else process.env.FREEHAND_HOME = originalFreehandHome;
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
  });

  const makeRulesyncCommand = ({
    relativeFilePath = "review.md",
  }: { relativeFilePath?: string } = {}) =>
    new RulesyncCommand({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
      relativeFilePath,
      frontmatter: { targets: ["*"], description: "Review the diff" },
      body: "Review $ARGUMENTS.",
    });

  it("should use .freehand/commands in both scopes", () => {
    const expected = join(".freehand", "commands");
    expect(FreehandCommand.getSettablePaths().relativeDirPath).toBe(expected);
    expect(FreehandCommand.getSettablePaths({ global: true }).relativeDirPath).toBe(expected);
  });

  it("should use commands/ under FREEHAND_HOME in global scope only", () => {
    process.env.FREEHAND_HOME = join(testDir, "custom-freehand");
    expect(FreehandCommand.getSettablePaths({ global: true }).relativeDirPath).toBe("commands");
    expect(FreehandCommand.getSettablePaths().relativeDirPath).toBe(join(".freehand", "commands"));
  });

  it("should be a native command target in both scopes", () => {
    expect(CommandsProcessor.getToolTargets()).toContain("freehand");
    expect(CommandsProcessor.getToolTargets({ global: true })).toContain("freehand");
  });

  it("should write the description and keep $ARGUMENTS as it is", () => {
    const command = FreehandCommand.fromRulesyncCommand({
      outputRoot: testDir,
      rulesyncCommand: makeRulesyncCommand(),
    });

    expect(command.getRelativeDirPath()).toBe(join(".freehand", "commands"));
    expect(command.getRelativeFilePath()).toBe("review.md");
    expect(command.getFrontmatter()).toEqual({ description: "Review the diff" });
    expect(command.getFileContent()).toContain("description: Review the diff");
    expect(command.getBody()).toBe("Review $ARGUMENTS.");
  });

  it("should import a command file back", async () => {
    await writeFileContent(
      join(testDir, ".freehand", "commands", "fix-issue.md"),
      ["---", "description: Fix an issue", "---", "Fix issue $ARGUMENTS."].join("\n"),
    );

    const command = await FreehandCommand.fromFile({
      outputRoot: testDir,
      relativeFilePath: "fix-issue.md",
    });
    const rulesyncCommand = command.toRulesyncCommand();

    expect(rulesyncCommand.getFrontmatter()).toEqual({
      targets: ["*"],
      description: "Fix an issue",
    });
    expect(rulesyncCommand.getBody()).toBe("Fix issue $ARGUMENTS.");
  });

  // The home directory, where the other Freehand features are imported to, so
  // that a later global generate finds all of them in one place.
  it.each([
    { home: "~/.freehand", freehandHome: undefined },
    { home: "FREEHAND_HOME", freehandHome: "custom-freehand" },
  ])(
    "should import a global command from $home into the rulesync home",
    async ({ freehandHome }) => {
      if (freehandHome !== undefined) process.env.FREEHAND_HOME = join(testDir, freehandHome);
      process.env.HOME_DIR = testDir;
      const outputRoot = join(testDir, freehandHome ?? ".");
      const { relativeDirPath } = FreehandCommand.getSettablePaths({ global: true });
      await writeFileContent(
        join(outputRoot, relativeDirPath, "fix-issue.md"),
        ["---", "description: Fix an issue", "---", "Fix it."].join("\n"),
      );

      const command = await FreehandCommand.fromFile({
        outputRoot,
        relativeFilePath: "fix-issue.md",
        global: true,
      });

      expect(command.toRulesyncCommand().getOutputRoot()).toBe(testDir);
    },
  );

  it("should refuse a command name Freehand would not load", () => {
    const accepted = ["review.md", "Fix_Issue-2.md", `${"a".repeat(40)}.md`];
    for (const relativeFilePath of accepted) {
      expect(
        FreehandCommand.getWriteBlockReason({
          rulesyncCommand: makeRulesyncCommand({ relativeFilePath }),
          global: false,
        }),
      ).toBeNull();
    }

    const refused = ["-review.md", "review.v2.md", "review pr.md", `${"a".repeat(41)}.md`];
    for (const relativeFilePath of refused) {
      expect(
        FreehandCommand.getWriteBlockReason({
          rulesyncCommand: makeRulesyncCommand({ relativeFilePath }),
          global: false,
        }),
      ).toContain("Freehand loads a command only when its file name");
    }
  });

  it("should refuse a command named after one of Freehand's own commands", () => {
    for (const relativeFilePath of ["diff.md", "Help.md", "exit.md", "branch.md"]) {
      expect(
        FreehandCommand.getWriteBlockReason({
          rulesyncCommand: makeRulesyncCommand({ relativeFilePath }),
          global: false,
        }),
      ).toContain("one of Freehand's own commands");
    }
    // `init` and `review` are built-in prompts a command file replaces.
    for (const relativeFilePath of ["init.md", "review.md"]) {
      expect(
        FreehandCommand.getWriteBlockReason({
          rulesyncCommand: makeRulesyncCommand({ relativeFilePath }),
          global: false,
        }),
      ).toBeNull();
    }
  });
});
