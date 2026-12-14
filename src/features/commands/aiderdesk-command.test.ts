import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_COMMANDS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import {
  AiderdeskCommand,
  translateAiderdeskBodyToRulesync,
  translateRulesyncBodyToAiderdesk,
} from "./aiderdesk-command.js";
import { CommandsProcessor } from "./commands-processor.js";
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

  it("should warn on import about a shell line whose backtick generate cannot keep", async () => {
    await writeFileContent(
      join(testDir, ".aider-desk", "commands", "stamp.md"),
      [
        "---",
        "description: Stamp the prompt",
        "---",
        "!echo `date`",
        "!echo $(date)",
        "!`whoami`",
        "![x](y.png)",
        "\\!`git diff` is the summary",
        "!git status",
        "Inline !`date` stays.",
      ].join("\r\n"),
    );
    const logger = createMockLogger();
    const processor = new CommandsProcessor({
      outputRoot: testDir,
      toolTarget: "aiderdesk",
      logger,
    });

    const [rulesyncCommand] = await processor.convertToolFilesToRulesyncFiles(
      await processor.loadToolFiles(),
    );

    const prefix = `AiderDesk command ${JSON.stringify(join(".aider-desk", "commands", "stamp.md"))}: AiderDesk runs the line`;
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `${prefix} "!echo \`date\`" as a shell command, but Rulesync's \`!\`cmd\`\` syntax cannot hold its backtick, so the line is imported as written and read as text`,
      ),
    );
    // A line that is exactly `` !`cmd` `` is Rulesync's own shell expansion,
    // not text, so it gets its own message.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `${prefix} "!\`whoami\`" as a shell command, so it runs the output of "whoami" as a command, but Rulesync reads the line as its \`!\`cmd\`\` expansion of "whoami": it is imported as written`,
      ),
    );
    expect((rulesyncCommand as RulesyncCommand).getBody().split("\r\n").slice(0, 3)).toEqual([
      "!echo `date`",
      "!`echo $(date)`",
      "!`whoami`",
    ]);
    // What the warnings are about: the first line comes back escaped, so
    // AiderDesk keeps it as text, and the third one runs `whoami` itself; the
    // `$(...)` form stays the same shell command.
    const regenerated = AiderdeskCommand.fromRulesyncCommand({
      outputRoot: testDir,
      rulesyncCommand: rulesyncCommand as RulesyncCommand,
    }).getBody();
    expect(regenerated.split("\r\n").slice(0, 3)).toEqual([
      "\\!echo `date`",
      "!echo $(date)",
      "!whoami",
    ]);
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
