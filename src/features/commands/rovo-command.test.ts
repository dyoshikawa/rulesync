import { join } from "node:path";

import { dump, load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_COMMANDS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { RovoCommand } from "./rovo-command.js";
import { RovodevCommand } from "./rovodev-command.js";
import { RulesyncCommand } from "./rulesync-command.js";

describe("RovoCommand", () => {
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

  const makeRulesyncCommand = (targets: string[]) =>
    new RulesyncCommand({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
      relativeFilePath: "review-pr.md",
      frontmatter: { targets, description: "Review a pull request" } as never,
      body: "Check the diff.",
    });

  it("should write prompts to ~/.rovo/prompts, leaving rovodev on ~/.rovodev/prompts", () => {
    expect(RovoCommand.getSettablePaths({ global: true }).relativeDirPath).toBe(
      join(".rovo", "prompts"),
    );
    expect(RovodevCommand.getSettablePaths({ global: true }).relativeDirPath).toBe(
      join(".rovodev", "prompts"),
    );
  });

  it("should convert a rulesync command into a RovoCommand under ~/.rovo/prompts", () => {
    const command = RovoCommand.fromRulesyncCommand({
      outputRoot: testDir,
      rulesyncCommand: makeRulesyncCommand(["rovo"]),
      global: true,
    });

    expect(command).toBeInstanceOf(RovoCommand);
    expect(command.getRelativeDirPath()).toBe(join(".rovo", "prompts"));
    expect(command.getFileContent()).toBe("Check the diff.");
  });

  it("should be targeted by rovo only", () => {
    expect(RovoCommand.isTargetedByRulesyncCommand(makeRulesyncCommand(["rovo"]))).toBe(true);
    expect(RovoCommand.isTargetedByRulesyncCommand(makeRulesyncCommand(["rovodev"]))).toBe(false);
    expect(RovodevCommand.isTargetedByRulesyncCommand(makeRulesyncCommand(["rovo"]))).toBe(false);
  });

  it("should rebuild ~/.rovo/prompts.yml, keeping external entries and warning on dropped ones", async () => {
    const logger = createMockLogger();
    await writeFileContent(
      join(testDir, ".rovo", "prompts.yml"),
      dump({
        keep: true,
        prompts: [
          { name: "stale", content_file: "prompts/stale.md" },
          { name: "custom", description: "Mine", content_file: "custom/mine.md" },
        ],
      }),
    );
    await writeFileContent(
      join(testDir, ".rovodev", "prompts.yml"),
      dump({ rovodevOnly: true, prompts: [] }),
    );
    const command = RovoCommand.fromRulesyncCommand({
      outputRoot: testDir,
      rulesyncCommand: makeRulesyncCommand(["rovo"]),
      global: true,
    });

    const [manifest, ...rest] = await RovoCommand.getAuxiliaryFiles({
      toolCommands: [command],
      outputRoot: testDir,
      global: true,
      logger,
    });

    expect(rest).toEqual([]);
    expect(manifest?.getRelativeDirPath()).toBe(".rovo");
    expect(manifest?.getRelativeFilePath()).toBe("prompts.yml");
    expect(load(manifest?.getFileContent() ?? "")).toEqual({
      keep: true,
      prompts: [
        {
          name: "review-pr",
          description: "Review a pull request",
          content_file: "prompts/review-pr.md",
        },
        { name: "custom", description: "Mine", content_file: "custom/mine.md" },
      ],
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Rovo CLI:"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("~/.rovo/prompts.yml"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"stale"'));
  });

  it("should keep rovodev's global manifest at ~/.rovodev/prompts.yml", async () => {
    const command = RovodevCommand.fromRulesyncCommand({
      outputRoot: testDir,
      rulesyncCommand: makeRulesyncCommand(["rovodev"]),
      global: true,
    });

    const [manifest] = await RovodevCommand.getAuxiliaryFiles({
      toolCommands: [command],
      outputRoot: testDir,
      global: true,
    });

    expect(manifest?.getRelativeDirPath()).toBe(".rovodev");
    expect(manifest?.getRelativeFilePath()).toBe("prompts.yml");
  });

  it("should read the description back from ~/.rovo/prompts.yml on import", async () => {
    await writeFileContent(join(testDir, ".rovo", "prompts", "review-pr.md"), "Check the diff.");
    await writeFileContent(
      join(testDir, ".rovo", "prompts.yml"),
      dump({
        prompts: [
          {
            name: "review-pr",
            description: "From ~/.rovo",
            content_file: "prompts/review-pr.md",
          },
        ],
      }),
    );
    await writeFileContent(
      join(testDir, ".rovodev", "prompts.yml"),
      dump({ prompts: [{ name: "review-pr", description: "From ~/.rovodev" }] }),
    );

    const command = await RovoCommand.fromFile({
      outputRoot: testDir,
      relativeFilePath: "review-pr.md",
      global: true,
    });

    expect(command).toBeInstanceOf(RovoCommand);
    expect(command.getDescription()).toBe("From ~/.rovo");
    expect(command.toRulesyncCommand().getFrontmatter()).toEqual({
      targets: ["*"],
      description: "From ~/.rovo",
    });
  });

  it("should name Rovo CLI when a prompt name is empty", () => {
    expect(
      () =>
        new RovoCommand({
          outputRoot: testDir,
          relativeDirPath: join(".rovo", "prompts"),
          relativeFilePath: ".md",
          name: "",
          description: "",
          body: "",
          validate: true,
        }),
    ).toThrow("Rovo CLI saved-prompt name must not be empty");
  });

  it("should build a RovoCommand for deletion", () => {
    const command = RovoCommand.forDeletion({
      outputRoot: testDir,
      relativeDirPath: join(".rovo", "prompts"),
      relativeFilePath: "old.md",
      global: true,
    });

    expect(command).toBeInstanceOf(RovoCommand);
    expect(command.getName()).toBe("old");
  });
});
