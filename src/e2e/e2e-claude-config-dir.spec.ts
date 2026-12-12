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

const ALL_GLOBAL_FEATURES = "rules,mcp,commands,skills,subagents,hooks,permissions";

async function writeRulesyncSources(projectDir: string): Promise<void> {
  await writeFileContent(
    join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
    [
      "---",
      "root: true",
      'targets: ["*"]',
      'description: "Config dir root rule"',
      'globs: ["**/*"]',
      "---",
      "Generated config-dir root rule.",
    ].join("\n"),
  );
  await writeFileContent(
    join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "style.md"),
    [
      "---",
      'targets: ["*"]',
      'description: "Config dir non-root rule"',
      'globs: ["**/*.ts"]',
      "---",
      "Generated config-dir non-root rule.",
    ].join("\n"),
  );
  await writeFileContent(
    join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
    JSON.stringify({ mcpServers: { generated: { command: "node", args: ["server.js"] } } }),
  );
  await writeFileContent(
    join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "generated-command.md"),
    ["---", 'targets: ["*"]', 'description: "Generated command"', "---", "Generated command."].join(
      "\n",
    ),
  );
  await writeFileContent(
    join(projectDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "generated-skill", "SKILL.md"),
    [
      "---",
      "name: generated-skill",
      'description: "Generated skill"',
      'targets: ["*"]',
      "---",
      "Generated skill.",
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
      "Generated agent.",
    ].join("\n"),
  );
  await writeFileContent(
    join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
    JSON.stringify({ version: 1, hooks: { stop: [{ command: "generated-stop" }] } }),
  );
  await writeFileContent(
    join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
    JSON.stringify({ permission: { bash: { "rm -rf *": "deny" } } }),
  );
}

describe("E2E: CLAUDE_CONFIG_DIR", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("writes every claudecode global feature into CLAUDE_CONFIG_DIR and imports back to the rulesync home", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    // The directory Xcode points its Claude Agent at.
    const configDir = join(
      homeDir,
      "Library",
      "Developer",
      "Xcode",
      "CodingAssistant",
      "ClaudeAgentConfig",
    );
    const env = { HOME_DIR: homeDir, CLAUDE_CONFIG_DIR: configDir };

    await writeRulesyncSources(projectDir);
    await runGenerate({ target: "claudecode", features: ALL_GLOBAL_FEATURES, global: true, env });

    expect(await readFileContent(join(configDir, "CLAUDE.md"))).toContain(
      "Generated config-dir root rule.",
    );
    expect(await readFileContent(join(configDir, "rules", "style.md"))).toContain(
      "Generated config-dir non-root rule.",
    );
    expect(await readFileContent(join(configDir, ".claude.json"))).toContain("generated");
    expect(await readFileContent(join(configDir, "commands", "generated-command.md"))).toContain(
      "Generated command.",
    );
    expect(
      await readFileContent(join(configDir, "skills", "generated-skill", "SKILL.md")),
    ).toContain("Generated skill.");
    expect(await readFileContent(join(configDir, "agents", "generated-agent.md"))).toContain(
      "Generated agent.",
    );
    const settings = await readFileContent(join(configDir, "settings.json"));
    expect(settings).toContain("generated-stop");
    expect(settings).toContain("rm -rf");
    // Nothing lands in the default locations or in a nested `.claude`.
    expect(await fileExists(join(homeDir, ".claude"))).toBe(false);
    expect(await fileExists(join(homeDir, ".claude.json"))).toBe(false);
    expect(await fileExists(join(configDir, ".claude"))).toBe(false);

    // Importing reads the same relocated directory, and the sources go to the
    // rulesync home rather than into the Claude configuration directory.
    await writeFileContent(join(configDir, "CLAUDE.md"), "Imported config-dir rule.\n");
    await writeFileContent(
      join(configDir, ".claude.json"),
      JSON.stringify({ mcpServers: { imported: { command: "node", args: ["imported.js"] } } }),
    );
    await writeFileContent(
      join(configDir, "skills", "imported-skill", "SKILL.md"),
      ["---", "name: imported-skill", 'description: "Imported skill"', "---", "Imported."].join(
        "\n",
      ),
    );

    await runImport({ target: "claudecode", features: "rules,mcp,skills", global: true, env });

    // Every feature goes where a default-home import puts it (the root rule
    // keeps its `CLAUDE.md` file name, as it does from `~/.claude/CLAUDE.md`).
    expect(
      await readFileContent(join(homeDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "CLAUDE.md")),
    ).toContain("Imported config-dir rule.");
    expect(await readFileContent(join(homeDir, RULESYNC_MCP_RELATIVE_FILE_PATH))).toContain(
      "imported",
    );
    expect(
      await readFileContent(
        join(homeDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "imported-skill", "SKILL.md"),
      ),
    ).toContain("Imported.");
    expect(await fileExists(join(configDir, ".rulesync"))).toBe(false);
  });

  it("keeps project-scope output in the project when CLAUDE_CONFIG_DIR is set", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const configDir = join(homeDir, "claude-work");

    await writeRulesyncSources(projectDir);
    await runGenerate({
      target: "claudecode",
      features: "rules,commands",
      env: { HOME_DIR: homeDir, CLAUDE_CONFIG_DIR: configDir },
    });

    expect(await fileExists(join(projectDir, "CLAUDE.md"))).toBe(true);
    expect(await fileExists(join(projectDir, ".claude", "commands", "generated-command.md"))).toBe(
      true,
    );
    expect(await fileExists(configDir)).toBe(false);
  });

  it("refuses a CLAUDE_CONFIG_DIR that is the home directory or inside the sources", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeRulesyncSources(projectDir);
    for (const configDir of [homeDir, join(projectDir, ".rulesync", "sub")]) {
      const failure: unknown = await runGenerate({
        target: "claudecode",
        features: "rules,commands,skills",
        global: true,
        deleteFiles: true,
        // `NODE_ENV: "e2e"` keeps the logger on, so the refusal reaches stderr.
        env: { HOME_DIR: homeDir, CLAUDE_CONFIG_DIR: configDir, NODE_ENV: "e2e" },
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ code: 1 });
      const { stdout = "", stderr = "" } = failure as { stdout?: string; stderr?: string };
      expect(`${stdout}${stderr}`).toContain("CLAUDE_CONFIG_DIR");
    }

    expect(await fileExists(join(homeDir, "CLAUDE.md"))).toBe(false);
    expect(await fileExists(join(homeDir, "commands"))).toBe(false);
    expect(await fileExists(join(projectDir, ".rulesync", "sub"))).toBe(false);
    expect(
      await fileExists(
        join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "generated-command.md"),
      ),
    ).toBe(true);
  });
});
