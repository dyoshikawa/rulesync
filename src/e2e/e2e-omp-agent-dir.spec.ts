import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_HOOKS_RELATIVE_FILE_PATH,
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_OVERVIEW_FILE_NAME,
  RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
  RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { fileExists, readFileContent, writeFileContent } from "../utils/file.js";
import { runGenerate, runImport, useGlobalTestDirectories } from "./e2e-helper.js";

describe("E2E: oh-my-pi agent directory overrides", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  async function writeSources(projectDir: string): Promise<void> {
    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      [
        "---",
        "root: true",
        'targets: ["*"]',
        'description: "Profile rule"',
        'globs: ["**/*"]',
        "---",
        "Generated profile rule.",
      ].join("\n"),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { generated: { command: "node", args: ["server.js"] } } }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "generated-command.md"),
      [
        "---",
        'description: "Generated command"',
        'targets: ["*"]',
        "---",
        "Generated profile command.",
      ].join("\n"),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "generated-skill", "SKILL.md"),
      [
        "---",
        "name: generated-skill",
        'description: "Generated skill"',
        'targets: ["*"]',
        "---",
        "Generated profile skill.",
      ].join("\n"),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "generated-agent.md"),
      [
        "---",
        "name: generated-agent",
        'description: "Generated agent"',
        'targets: ["*"]',
        "---",
        "Generated profile agent.",
      ].join("\n"),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: "generated-start" }] } }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { bash: { "git status": "allow" } } }),
    );
  }

  it("should write every global feature into the OMP_PROFILE agent directory", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const agentDir = join(homeDir, ".omp", "profiles", "work", "agent");
    const env = { HOME_DIR: homeDir, OMP_PROFILE: "work" };

    await writeSources(projectDir);

    await runGenerate({
      target: "omp",
      features: "rules,mcp,commands,skills,subagents,hooks,permissions",
      global: true,
      env,
    });

    expect(await readFileContent(join(agentDir, "AGENTS.md"))).toContain("Generated profile rule");
    expect(await readFileContent(join(agentDir, "mcp.json"))).toContain("generated");
    expect(await readFileContent(join(agentDir, "commands", "generated-command.md"))).toContain(
      "Generated profile command",
    );
    expect(
      await readFileContent(join(agentDir, "skills", "generated-skill", "SKILL.md")),
    ).toContain("Generated profile skill");
    expect(await readFileContent(join(agentDir, "agents", "generated-agent.md"))).toContain(
      "Generated profile agent",
    );
    expect(await readFileContent(join(agentDir, "extensions", "rulesync-hooks.ts"))).toContain(
      "generated-start",
    );
    expect(await readFileContent(join(agentDir, "config.yml"))).toContain("git status");
    // Nothing lands in the default profile, and the agent directory never
    // grows a nested `.omp/` of its own.
    expect(await fileExists(join(homeDir, ".omp", "agent"))).toBe(false);
    expect(await fileExists(join(agentDir, ".omp"))).toBe(false);

    await writeFileContent(
      join(agentDir, "mcp.json"),
      JSON.stringify({ mcpServers: { imported: { command: "node", args: ["imported.js"] } } }),
    );
    await writeFileContent(
      join(agentDir, "skills", "imported-skill", "SKILL.md"),
      [
        "---",
        "name: imported-skill",
        'description: "Imported skill"',
        "---",
        "Imported profile skill.",
      ].join("\n"),
    );
    await writeFileContent(
      join(agentDir, "config.yml"),
      ["tools:", "  approval:", "    read: allow"].join("\n"),
    );

    await runImport({ target: "omp", features: "mcp,skills,permissions", global: true, env });

    // The `.rulesync/` sources written back by `import --global` stay under
    // the rulesync home, not inside the oh-my-pi profile.
    expect(await readFileContent(join(homeDir, RULESYNC_MCP_RELATIVE_FILE_PATH))).toContain(
      "imported",
    );
    expect(
      await readFileContent(
        join(homeDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "imported-skill", "SKILL.md"),
      ),
    ).toContain("Imported profile skill");
    expect(await readFileContent(join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH))).toContain(
      "read",
    );
    expect(await fileExists(join(agentDir, ".rulesync"))).toBe(false);
  });

  it("should follow PI_CODING_AGENT_DIR in the default profile", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const agentDir = join(homeDir, "custom-omp-agent");

    await writeSources(projectDir);

    await runGenerate({
      target: "omp",
      features: "rules,permissions",
      global: true,
      env: { HOME_DIR: homeDir, PI_CODING_AGENT_DIR: agentDir },
    });

    expect(await readFileContent(join(agentDir, "AGENTS.md"))).toContain("Generated profile rule");
    expect(await readFileContent(join(agentDir, "config.yml"))).toContain("git status");
    expect(await fileExists(join(homeDir, ".omp"))).toBe(false);
  });
});
