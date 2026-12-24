import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_HOOKS_RELATIVE_FILE_PATH,
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_OVERVIEW_FILE_NAME,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { fileExists, readFileContent, writeFileContent } from "../utils/file.js";
import { runGenerate, runImport, useGlobalTestDirectories } from "./e2e-helper.js";

describe("E2E: DSH_HOME", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("should use the custom harness home for every global feature", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const dshHome = join(homeDir, "custom-dsh");
    const env = { HOME_DIR: homeDir, DSH_HOME: dshHome };
    const features = "rules,mcp,skills,hooks";

    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      "---\nroot: true\ntargets: ['*']\n---\nGenerated custom-home rule.\n",
    );
    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { generated: { command: "node", args: ["server.js"] } } }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "generated-skill", "SKILL.md"),
      "---\nname: generated-skill\ndescription: Generated skill\ntargets: ['*']\n---\nSkill body.\n",
    );
    await writeFileContent(
      join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({ version: 1, hooks: { stop: [{ command: "generated-stop" }] } }),
    );

    await runGenerate({ target: "dsh", features, global: true, env });
    await runGenerate({ target: "dsh", features, global: true, env, check: true });

    expect(await readFileContent(join(dshHome, "AGENTS.md"))).toContain(
      "Generated custom-home rule",
    );
    expect(await readFileContent(join(dshHome, "skills", "generated-skill", "SKILL.md"))).toContain(
      "Skill body",
    );
    expect(await readFileContent(join(dshHome, "plugins", "rulesync-hooks.mjs"))).toContain(
      "generated-stop",
    );
    const patch = await readFileContent(join(dshHome, "cordis.patch.yml"));
    expect(patch).toContain("name: ./plugins/rulesync-hooks.mjs");
    expect(patch).toContain("serverName: generated");
    expect(await fileExists(join(homeDir, ".dsh"))).toBe(false);

    await writeFileContent(join(dshHome, "AGENTS.md"), "Imported custom-home rule.\n");
    await runImport({ target: "dsh", features: "rules,mcp,skills", global: true, env });

    // Like an import from ~/.dsh, the rule goes to the working directory.
    expect(
      await readFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      ),
    ).toContain("Imported custom-home rule");
    expect(await readFileContent(join(homeDir, RULESYNC_MCP_RELATIVE_FILE_PATH))).toContain(
      "server.js",
    );
    expect(
      await fileExists(
        join(homeDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "generated-skill", "SKILL.md"),
      ),
    ).toBe(true);
    expect(await fileExists(join(dshHome, ".rulesync"))).toBe(false);
  });
});
