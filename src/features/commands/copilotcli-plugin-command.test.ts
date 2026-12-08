import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { RULESYNC_COMMANDS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { CopilotcliPluginCommand } from "./copilotcli-plugin-command.js";
import { RulesyncCommand } from "./rulesync-command.js";

const buildRulesyncCommand = (frontmatter: Record<string, unknown>) =>
  new RulesyncCommand({
    outputRoot: ".",
    relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
    relativeFilePath: "review-pr.md",
    frontmatter: frontmatter as RulesyncCommand["frontmatter"],
    body: "Review pull request $ARGUMENTS.",
  });

describe("CopilotcliPluginCommand", () => {
  it("writes the description, copilotcli fields and body into com.github.copilot/commands/", () => {
    const command = CopilotcliPluginCommand.fromRulesyncCommand({
      outputRoot: ".",
      rulesyncCommand: buildRulesyncCommand({
        targets: ["*"],
        description: "Review a PR",
        copilotcli: { "argument-hint": "<number>" },
      }),
    });

    expect(command.getRelativeDirPath()).toBe(join("com.github.copilot", "commands"));
    expect(command.getRelativeFilePath()).toBe("review-pr.md");
    expect(command.getFileContent()).toContain("description: Review a PR");
    expect(command.getFileContent()).toContain("argument-hint: <number>");
    expect(command.getFileContent()).toContain("Review pull request $ARGUMENTS.");
  });

  it("round-trips extra fields through the copilotcli section", () => {
    const command = CopilotcliPluginCommand.fromRulesyncCommand({
      outputRoot: ".",
      rulesyncCommand: buildRulesyncCommand({
        targets: ["*"],
        description: "Review a PR",
        copilotcli: { "argument-hint": "<number>" },
      }),
    });

    expect(command.toRulesyncCommand().getFrontmatter()).toEqual({
      targets: ["*"],
      description: "Review a PR",
      copilotcli: { "argument-hint": "<number>" },
    });
  });

  it("is targeted by the wildcard and copilotcli-plugin only", () => {
    expect(
      CopilotcliPluginCommand.isTargetedByRulesyncCommand(buildRulesyncCommand({ targets: ["*"] })),
    ).toBe(true);
    expect(
      CopilotcliPluginCommand.isTargetedByRulesyncCommand(
        buildRulesyncCommand({ targets: ["copilotcli-plugin"] }),
      ),
    ).toBe(true);
    expect(
      CopilotcliPluginCommand.isTargetedByRulesyncCommand(
        buildRulesyncCommand({ targets: ["copilotcli"] }),
      ),
    ).toBe(false);
  });
});
