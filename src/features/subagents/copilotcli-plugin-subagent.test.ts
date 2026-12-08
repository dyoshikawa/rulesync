import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { CopilotcliPluginSubagent } from "./copilotcli-plugin-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";

const buildRulesyncSubagent = (targets: string[] = ["*"]) =>
  new RulesyncSubagent({
    outputRoot: ".",
    relativeDirPath: ".rulesync/subagents",
    relativeFilePath: "planner.md",
    frontmatter: {
      targets,
      name: "planner",
      description: "Plans changes",
      copilotcli: { tools: ["view"] },
    } as never,
    body: "Plan carefully.",
    validate: false,
  });

describe("CopilotcliPluginSubagent", () => {
  it("writes com.github.copilot/agents/<name>.agent.md with the copilotcli section", () => {
    const subagent = CopilotcliPluginSubagent.fromRulesyncSubagent({
      outputRoot: ".",
      relativeDirPath: join("com.github.copilot", "agents"),
      rulesyncSubagent: buildRulesyncSubagent(),
    }) as CopilotcliPluginSubagent;

    expect(subagent.getRelativeDirPath()).toBe(join("com.github.copilot", "agents"));
    expect(subagent.getRelativeFilePath()).toBe("planner.agent.md");
    expect(subagent.getFrontmatter()).toEqual({
      name: "planner",
      description: "Plans changes",
      tools: ["view"],
    });
  });

  it("is targeted by the wildcard and copilotcli-plugin, not by copilotcli", () => {
    expect(CopilotcliPluginSubagent.isTargetedByRulesyncSubagent(buildRulesyncSubagent())).toBe(
      true,
    );
    expect(
      CopilotcliPluginSubagent.isTargetedByRulesyncSubagent(
        buildRulesyncSubagent(["copilotcli-plugin"]),
      ),
    ).toBe(true);
    expect(
      CopilotcliPluginSubagent.isTargetedByRulesyncSubagent(buildRulesyncSubagent(["copilotcli"])),
    ).toBe(false);
  });
});
