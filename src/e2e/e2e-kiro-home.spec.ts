import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_AIIGNORE_RELATIVE_FILE_PATH,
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

const ALL_GLOBAL_FEATURES = "rules,ignore,mcp,commands,skills,subagents,hooks,permissions";

async function writeRulesyncSources(projectDir: string): Promise<void> {
  await writeFileContent(
    join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
    [
      "---",
      "root: true",
      'targets: ["*"]',
      'description: "Custom Kiro home rule"',
      'globs: ["**/*"]',
      "---",
      "Generated custom-home rule.",
    ].join("\n"),
  );
  await writeFileContent(join(projectDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), "secret/\n");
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

describe("E2E: KIRO_HOME", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("writes every kiro-cli global feature into KIRO_HOME and imports back to the rulesync home", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const kiroHome = join(homeDir, "kiro-work");
    const env = { HOME_DIR: homeDir, KIRO_HOME: kiroHome };

    await writeRulesyncSources(projectDir);
    await runGenerate({ target: "kiro-cli", features: ALL_GLOBAL_FEATURES, global: true, env });

    expect(await readFileContent(join(kiroHome, "steering", "product.md"))).toContain(
      "Generated custom-home rule",
    );
    expect(await readFileContent(join(kiroHome, "settings", "kiroignore"))).toContain("secret/");
    expect(await readFileContent(join(kiroHome, "settings", "mcp.json"))).toContain("generated");
    expect(await readFileContent(join(kiroHome, "prompts", "generated-command.md"))).toContain(
      "Generated command.",
    );
    expect(
      await readFileContent(join(kiroHome, "skills", "generated-skill", "SKILL.md")),
    ).toContain("Generated skill.");
    expect(await readFileContent(join(kiroHome, "agents", "generated-agent.json"))).toContain(
      "Generated agent.",
    );
    expect(await readFileContent(join(kiroHome, "hooks", "rulesync.json"))).toContain(
      "generated-stop",
    );
    expect(await readFileContent(join(kiroHome, "settings", "permissions.yaml"))).toContain(
      "rm -rf",
    );
    // Nothing lands in the default directory or in a nested `.kiro`.
    expect(await fileExists(join(homeDir, ".kiro"))).toBe(false);
    expect(await fileExists(join(kiroHome, ".kiro"))).toBe(false);

    // Importing reads the same relocated directory, and the sources go to the
    // rulesync home rather than into the Kiro profile.
    await writeFileContent(
      join(kiroHome, "steering", "product.md"),
      "Imported custom-home rule.\n",
    );
    await writeFileContent(
      join(kiroHome, "settings", "mcp.json"),
      JSON.stringify({ mcpServers: { imported: { command: "node", args: ["imported.js"] } } }),
    );
    await writeFileContent(
      join(kiroHome, "skills", "imported-skill", "SKILL.md"),
      ["---", "name: imported-skill", 'description: "Imported skill"', "---", "Imported."].join(
        "\n",
      ),
    );
    await writeFileContent(
      join(kiroHome, "hooks", "rulesync.json"),
      JSON.stringify({
        version: "v1",
        hooks: [
          {
            name: "imported",
            trigger: "Stop",
            action: { type: "command", command: "imported-stop" },
          },
        ],
      }),
    );
    await writeFileContent(
      join(kiroHome, "settings", "permissions.yaml"),
      [
        "rules:",
        "  - capability: shell",
        "    effect: deny",
        "    match:",
        '      - "git push *"',
      ].join("\n"),
    );

    await runImport({
      target: "kiro-cli",
      features: "rules,mcp,skills,hooks,permissions",
      global: true,
      env,
    });

    // Kiro steering imports always land in the working directory, with or
    // without KIRO_HOME; the other features go where a default-home import
    // puts them.
    expect(
      await readFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      ),
    ).toContain("Imported custom-home rule");
    expect(await readFileContent(join(homeDir, RULESYNC_MCP_RELATIVE_FILE_PATH))).toContain(
      "imported",
    );
    expect(
      await readFileContent(
        join(homeDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "imported-skill", "SKILL.md"),
      ),
    ).toContain("Imported.");
    expect(await readFileContent(join(homeDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH))).toContain(
      "imported-stop",
    );
    expect(await readFileContent(join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH))).toContain(
      "git push *",
    );
    expect(await fileExists(join(kiroHome, ".rulesync"))).toBe(false);
  });

  it("keeps kiro-ide on ~/.kiro while kiro-cli follows KIRO_HOME", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const kiroHome = join(homeDir, "kiro-work");
    const env = { HOME_DIR: homeDir, KIRO_HOME: kiroHome };

    await writeRulesyncSources(projectDir);
    await runGenerate({ target: "kiro-ide", features: "rules,mcp", global: true, env });

    expect(await fileExists(join(homeDir, ".kiro", "steering", "product.md"))).toBe(true);
    expect(await fileExists(join(homeDir, ".kiro", "settings", "mcp.json"))).toBe(true);
    expect(await fileExists(kiroHome)).toBe(false);
  });

  it("falls back to ~/.kiro for a KIRO_HOME value Kiro ignores", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeRulesyncSources(projectDir);
    for (const kiroHome of ["relative/kiro", homeDir]) {
      await runGenerate({
        target: "kiro-cli",
        features: "rules,mcp",
        global: true,
        env: { HOME_DIR: homeDir, KIRO_HOME: kiroHome },
      });

      expect(await readFileContent(join(homeDir, ".kiro", "steering", "product.md"))).toContain(
        "Generated custom-home rule",
      );
      expect(await fileExists(join(homeDir, ".kiro", "settings", "mcp.json"))).toBe(true);
      expect(await fileExists(join(homeDir, "steering"))).toBe(false);
    }
  });
});
