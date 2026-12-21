import { describe, expect, it } from "vite-plus/test";

import { RULESYNC_COMMANDS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { GitlabduoPluginCommand } from "./gitlabduo-plugin-command.js";
import { RulesyncCommand } from "./rulesync-command.js";

const buildRulesyncCommand = (frontmatter: Record<string, unknown>) =>
  new RulesyncCommand({
    outputRoot: ".",
    relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
    relativeFilePath: "review-pr.md",
    frontmatter: frontmatter as RulesyncCommand["frontmatter"],
    body: "Review the current pull request.",
  });

describe("GitlabduoPluginCommand", () => {
  it("writes the description and body into commands/ at the plugin root", () => {
    expect(GitlabduoPluginCommand.getSettablePaths()).toEqual({ relativeDirPath: "commands" });

    const command = GitlabduoPluginCommand.fromRulesyncCommand({
      outputRoot: ".",
      rulesyncCommand: buildRulesyncCommand({ targets: ["*"], description: "Review a PR" }),
    });

    expect(command.getRelativeDirPath()).toBe("commands");
    expect(command.getRelativeFilePath()).toBe("review-pr.md");
    expect(command.getFileContent()).toContain("description: Review a PR");
    expect(command.getFileContent()).toContain("Review the current pull request.");
  });

  it("imports back to a rulesync command targeting every tool", () => {
    const command = GitlabduoPluginCommand.fromRulesyncCommand({
      outputRoot: ".",
      rulesyncCommand: buildRulesyncCommand({ targets: ["*"], description: "Review a PR" }),
    });

    expect(command.toRulesyncCommand().getFrontmatter()).toEqual({
      targets: ["*"],
      description: "Review a PR",
    });
  });

  it("is targeted by the wildcard and gitlabduo-plugin only", () => {
    expect(
      GitlabduoPluginCommand.isTargetedByRulesyncCommand(buildRulesyncCommand({ targets: ["*"] })),
    ).toBe(true);
    expect(
      GitlabduoPluginCommand.isTargetedByRulesyncCommand(
        buildRulesyncCommand({ targets: ["gitlabduo-plugin"] }),
      ),
    ).toBe(true);
    expect(
      GitlabduoPluginCommand.isTargetedByRulesyncCommand(
        buildRulesyncCommand({ targets: ["gitlabduo"] }),
      ),
    ).toBe(false);
  });
});
