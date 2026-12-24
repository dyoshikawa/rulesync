import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_HOOKS_RELATIVE_FILE_PATH,
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_OVERVIEW_FILE_NAME,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { fileExists, readFileContent, writeFileContent } from "../utils/file.js";
import { runGenerate, runImport, useGlobalTestDirectories } from "./e2e-helper.js";

describe("E2E: FREEHAND_HOME", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("should use the custom Freehand home for every global feature", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const freehandHome = join(homeDir, "custom-freehand");
    const env = { HOME_DIR: homeDir, FREEHAND_HOME: freehandHome };

    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      [
        "---",
        "root: true",
        'targets: ["*"]',
        'description: "Custom Freehand home rule"',
        'globs: ["**/*"]',
        "---",
        "Generated custom-home rule.",
      ].join("\n"),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { generated: { command: "node", args: ["server.js"] } } }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "generated-skill", "SKILL.md"),
      [
        "---",
        "name: generated-skill",
        'description: "Generated skill"',
        'targets: ["*"]',
        "---",
        "Generated custom-home skill.",
      ].join("\n"),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "generated-command.md"),
      [
        "---",
        'targets: ["*"]',
        'description: "Generated command"',
        "---",
        "Generated custom-home command.",
      ].join("\n"),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({ version: 1, hooks: { stop: [{ command: "generated-stop" }] } }),
    );
    await writeFileContent(
      join(freehandHome, "config.json"),
      JSON.stringify({ model: "gpt-6.1-sol" }),
    );

    await runGenerate({
      target: "freehand",
      features: "rules,mcp,commands,skills,hooks",
      global: true,
      env,
    });

    expect(await readFileContent(join(freehandHome, "AGENTS.md"))).toContain(
      "Generated custom-home rule",
    );
    expect(
      await readFileContent(join(freehandHome, "skills", "generated-skill", "SKILL.md")),
    ).toContain("Generated custom-home skill");
    expect(await readFileContent(join(freehandHome, "commands", "generated-command.md"))).toContain(
      "Generated custom-home command",
    );
    expect(JSON.parse(await readFileContent(join(freehandHome, "config.json")))).toEqual({
      model: "gpt-6.1-sol",
      mcp_servers: { generated: { command: "node", args: ["server.js"] } },
      hooks: { post_turn: [{ command: "generated-stop" }] },
    });
    expect(await fileExists(join(homeDir, ".freehand"))).toBe(false);

    await writeFileContent(join(freehandHome, "AGENTS.md"), "Imported custom-home rule.\n");
    await writeFileContent(
      join(freehandHome, "skills", "imported-skill", "SKILL.md"),
      [
        "---",
        "name: imported-skill",
        'description: "Imported skill"',
        "---",
        "Imported custom-home skill.",
      ].join("\n"),
    );
    await writeFileContent(
      join(freehandHome, "commands", "imported-command.md"),
      ["---", 'description: "Imported command"', "---", "Imported custom-home command."].join("\n"),
    );
    await writeFileContent(
      join(freehandHome, "config.json"),
      JSON.stringify({
        mcp_servers: { imported: { command: "node", args: ["imported.js"] } },
        hooks: { post_turn: ["imported-stop"] },
      }),
    );

    await runImport({
      target: "freehand",
      features: "rules,mcp,commands,skills,hooks",
      global: true,
      env,
    });

    expect(
      await readFileContent(
        join(homeDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      ),
    ).toContain("Imported custom-home rule");
    expect(await readFileContent(join(homeDir, RULESYNC_MCP_RELATIVE_FILE_PATH))).toContain(
      "imported.js",
    );
    expect(
      await readFileContent(
        join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "imported-command.md"),
      ),
    ).toContain("Imported custom-home command");
    expect(
      await readFileContent(
        join(homeDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "imported-skill", "SKILL.md"),
      ),
    ).toContain("Imported custom-home skill");
    expect(await readFileContent(join(homeDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH))).toContain(
      "imported-stop",
    );
    expect(await fileExists(join(freehandHome, ".rulesync"))).toBe(false);
  });
});
