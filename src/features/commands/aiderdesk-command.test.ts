import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_COMMANDS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import {
  AiderdeskCommand,
  translateAiderdeskBodyToRulesync,
  translateRulesyncBodyToAiderdesk,
} from "./aiderdesk-command.js";
import { RulesyncCommand } from "./rulesync-command.js";

describe("AiderdeskCommand", () => {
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

  const makeRulesyncCommand = ({
    targets = ["*"],
    relativeFilePath = "review.md",
  }: { targets?: string[]; relativeFilePath?: string } = {}) =>
    new RulesyncCommand({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
      relativeFilePath,
      frontmatter: {
        targets,
        description: "Review the diff",
        aiderdesk: { includeContext: false, skills: "writing-tests" },
      } as never,
      body: "Review $ARGUMENTS.\n!`git diff HEAD`\nInline !`date` stays.",
    });

  it("should use .aider-desk/commands in both scopes", () => {
    const expected = join(".aider-desk", "commands");
    expect(AiderdeskCommand.getSettablePaths().relativeDirPath).toBe(expected);
    expect(AiderdeskCommand.getSettablePaths({ global: true }).relativeDirPath).toBe(expected);
  });

  it("should write the description, the aiderdesk section and the translated body", () => {
    const command = AiderdeskCommand.fromRulesyncCommand({
      outputRoot: testDir,
      rulesyncCommand: makeRulesyncCommand({ relativeFilePath: join("git", "review.md") }),
    });

    expect(command.getRelativeDirPath()).toBe(join(".aider-desk", "commands"));
    expect(command.getRelativeFilePath()).toBe(join("git", "review.md"));
    expect(command.getFrontmatter()).toEqual({
      description: "Review the diff",
      includeContext: false,
      skills: "writing-tests",
    });
    expect(command.getBody()).toBe("Review {{ARGUMENTS}}.\n!git diff HEAD\nInline !`date` stays.");
  });

  it("should import a command file back into the universal syntax", async () => {
    await writeFileContent(
      join(testDir, ".aider-desk", "commands", "review.md"),
      [
        "---",
        "description: Review the diff",
        "autoApprove: true",
        "arguments:",
        "  - description: Focus",
        "    required: false",
        "---",
        "Review {{ARGUMENTS}} and {{1}}.",
        "!git diff HEAD",
      ].join("\n"),
    );

    const command = await AiderdeskCommand.fromFile({
      outputRoot: testDir,
      relativeFilePath: "review.md",
    });
    const rulesyncCommand = command.toRulesyncCommand();

    expect(rulesyncCommand.getFrontmatter()).toEqual({
      targets: ["*"],
      description: "Review the diff",
      aiderdesk: {
        autoApprove: true,
        arguments: [{ description: "Focus", required: false }],
      },
    });
    expect(rulesyncCommand.getBody()).toBe("Review $ARGUMENTS and {{1}}.\n!`git diff HEAD`");
  });

  it("should escape lines AiderDesk would otherwise run as shell commands", () => {
    const body = [
      "![diagram](docs/flow.png)",
      "!`git diff` is the summary",
      "!`git status`",
      "Keep !`inline` text.",
    ].join("\n");

    const translated = translateRulesyncBodyToAiderdesk(body);

    expect(translated).toBe(
      [
        "\\![diagram](docs/flow.png)",
        "\\!`git diff` is the summary",
        "!git status",
        "Keep !`inline` text.",
      ].join("\n"),
    );
    // AiderDesk trims the whole template, so the escape must survive on line 1.
    expect(translated.trim().startsWith("!")).toBe(false);
    expect(translateAiderdeskBodyToRulesync(translated)).toBe(body);
  });

  it("should leave a Markdown image and a backtick line alone on import", () => {
    expect(translateAiderdeskBodyToRulesync("![x](y.png)\n!echo `a`")).toBe(
      "![x](y.png)\n!echo `a`",
    );
  });

  it("should keep CRLF line endings", () => {
    expect(translateRulesyncBodyToAiderdesk("!`ls`\r\nDo $ARGUMENTS\r\n")).toBe(
      "!ls\r\nDo {{ARGUMENTS}}\r\n",
    );
  });

  it("should round-trip the body translation", () => {
    const body = "Do $ARGUMENTS\n!`echo $ARGUMENTS`\ntext !`inline` here";
    expect(translateAiderdeskBodyToRulesync(translateRulesyncBodyToAiderdesk(body))).toBe(body);
    expect(translateRulesyncBodyToAiderdesk(body)).toBe(
      "Do {{ARGUMENTS}}\n!echo {{ARGUMENTS}}\ntext !`inline` here",
    );
  });

  it("should only target aiderdesk or wildcard commands", () => {
    expect(AiderdeskCommand.isTargetedByRulesyncCommand(makeRulesyncCommand())).toBe(true);
    expect(
      AiderdeskCommand.isTargetedByRulesyncCommand(makeRulesyncCommand({ targets: ["aiderdesk"] })),
    ).toBe(true);
    expect(
      AiderdeskCommand.isTargetedByRulesyncCommand(makeRulesyncCommand({ targets: ["cursor"] })),
    ).toBe(false);
  });
});
