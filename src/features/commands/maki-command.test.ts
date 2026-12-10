import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { makiGlobalConfigDir } from "../../constants/maki-paths.js";
import { RULESYNC_COMMANDS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { MakiCommand } from "./maki-command.js";
import { RulesyncCommand } from "./rulesync-command.js";

describe("MakiCommand", () => {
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

  it("should use .maki/commands and the user commands directory", () => {
    expect(MakiCommand.getSettablePaths()).toEqual({
      relativeDirPath: join(".maki", "commands"),
    });
    expect(MakiCommand.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: join(makiGlobalConfigDir(), "commands"),
    });
  });

  it("should write description and the maki section's argument-hint", () => {
    const command = MakiCommand.fromRulesyncCommand({
      outputRoot: testDir,
      rulesyncCommand: new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "review.md",
        frontmatter: {
          targets: ["*"],
          description: "Review code for issues",
          maki: { "argument-hint": "<file>" },
        } as never,
        body: "Review $ARGUMENTS and suggest improvements.",
      }),
    });

    expect(command.getRelativeDirPath()).toBe(join(".maki", "commands"));
    expect(command.getRelativeFilePath()).toBe("review.md");
    expect(command.getFrontmatter()).toEqual({
      description: "Review code for issues",
      "argument-hint": "<file>",
    });
    expect(command.getBody()).toBe("Review $ARGUMENTS and suggest improvements.");
  });

  it("should import a command and keep argument-hint in the maki section", async () => {
    await writeFileContent(
      join(testDir, ".maki", "commands", "review.md"),
      "---\ndescription: Review code\nargument-hint: <file>\n---\nReview $ARGUMENTS.\n",
    );
    const command = await MakiCommand.fromFile({
      outputRoot: testDir,
      relativeFilePath: "review.md",
    });
    const rulesyncCommand = command.toRulesyncCommand();
    expect(rulesyncCommand.getFrontmatter()).toEqual({
      targets: ["*"],
      description: "Review code",
      maki: { "argument-hint": "<file>" },
    });
    expect(rulesyncCommand.getBody()).toBe("Review $ARGUMENTS.");
  });

  it("should only target maki or wildcard commands", () => {
    const make = (targets: string[]) =>
      new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        relativeFilePath: "a.md",
        frontmatter: { targets, description: "x" } as never,
        body: "x",
      });
    expect(MakiCommand.isTargetedByRulesyncCommand(make(["*"]))).toBe(true);
    expect(MakiCommand.isTargetedByRulesyncCommand(make(["maki"]))).toBe(true);
    expect(MakiCommand.isTargetedByRulesyncCommand(make(["cursor"]))).toBe(false);
  });
});
