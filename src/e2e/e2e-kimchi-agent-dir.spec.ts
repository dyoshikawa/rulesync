import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_OVERVIEW_FILE_NAME,
  RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
  RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { fileExists, readFileContent, writeFileContent } from "../utils/file.js";
import { runGenerate, runImport, useGlobalTestDirectories } from "./e2e-helper.js";

const FEATURES = "rules,mcp,subagents,skills,permissions";

describe("E2E: KIMCHI_CODING_AGENT_DIR", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("should use the moved agent directory for every global feature", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const agentDir = join(homeDir, "kimchi-work");
    const env = { HOME_DIR: homeDir, KIMCHI_CODING_AGENT_DIR: agentDir };

    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      '---\nroot: true\ntargets: ["*"]\n---\nGenerated rule.\n',
    );
    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { generated: { command: "node" } } }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
      "---\nname: planner\ndescription: Plans\n---\nPlan it.\n",
    );
    await writeFileContent(
      join(projectDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "lint-fix", "SKILL.md"),
      "---\nname: lint-fix\ndescription: Lints\n---\nLint it.\n",
    );
    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { bash: { "sudo *": "deny" } } }),
    );
    await writeFileContent(
      join(agentDir, "mcp.json"),
      JSON.stringify({ settings: { toolPrefix: "none" } }),
    );

    await runGenerate({ target: "kimchi", features: FEATURES, global: true, env });

    expect(await readFileContent(join(agentDir, "AGENTS.md"))).toContain("Generated rule.");
    expect(JSON.parse(await readFileContent(join(agentDir, "mcp.json")))).toEqual({
      settings: { toolPrefix: "none" },
      mcpServers: { generated: { command: "node" } },
    });
    expect(await readFileContent(join(agentDir, "agents", "planner.md"))).toContain("Plan it.");
    expect(await readFileContent(join(agentDir, "skills", "lint-fix", "SKILL.md"))).toContain(
      "Lint it.",
    );
    expect(JSON.parse(await readFileContent(join(agentDir, "permissions.json")))).toEqual({
      deny: ["bash(sudo *)"],
    });
    expect(await fileExists(join(homeDir, ".config", "kimchi"))).toBe(false);

    await runImport({ target: "kimchi", features: FEATURES, global: true, env });

    for (const path of [
      join(RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      RULESYNC_MCP_RELATIVE_FILE_PATH,
      join(RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
      join(RULESYNC_SKILLS_RELATIVE_DIR_PATH, "lint-fix", "SKILL.md"),
      RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
    ]) {
      expect(await fileExists(join(homeDir, path))).toBe(true);
    }
    expect(await fileExists(join(agentDir, ".rulesync"))).toBe(false);
  });
});
