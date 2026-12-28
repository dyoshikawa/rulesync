import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_HOOKS_RELATIVE_FILE_PATH,
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_OVERVIEW_FILE_NAME,
  RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
  RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { ensureDir, fileExists, readFileContent, writeFileContent } from "../utils/file.js";
import {
  execFileAsync,
  rulesyncArgs,
  rulesyncCmd,
  runGenerate,
  runImport,
  useGlobalTestDirectories,
} from "./e2e-helper.js";

const ALL_GLOBAL_FEATURES = "rules,mcp,commands,skills,subagents,hooks,permissions";

const markdown = (frontmatter: string[], body: string) =>
  ["---", ...frontmatter, 'targets: ["*"]', "---", body].join("\n");

async function writeRulesyncSources(projectDir: string): Promise<void> {
  const files: Record<string, string> = {
    [join(RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME)]: markdown(
      ["root: true"],
      "Generated root rule.",
    ),
    [RULESYNC_MCP_RELATIVE_FILE_PATH]: JSON.stringify({
      mcpServers: { generated: { command: "node", args: ["server.js"] } },
    }),
    [join(RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "generated-command.md")]: markdown(
      ["description: Generated command"],
      "Generated command.",
    ),
    [join(RULESYNC_SKILLS_RELATIVE_DIR_PATH, "generated-skill", "SKILL.md")]: markdown(
      ["name: generated-skill", "description: Generated skill"],
      "Generated skill.",
    ),
    [join(RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "generated-agent.md")]: markdown(
      ["name: generated-agent", "description: Generated agent"],
      "Generated agent.",
    ),
    [RULESYNC_HOOKS_RELATIVE_FILE_PATH]: JSON.stringify({
      version: 1,
      hooks: { stop: [{ command: "generated-stop" }] },
    }),
    [RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH]: JSON.stringify({
      permission: { bash: { "rm -rf *": "deny" }, read: { "secret/**": "deny" } },
    }),
  };
  for (const [relativePath, content] of Object.entries(files)) {
    await writeFileContent(join(projectDir, relativePath), content);
  }
}

/** Files of a Codex home that rulesync does not manage. */
const UNRELATED_FILES: Record<string, string> = {
  "auth.json": '{"token":"keep"}',
  [join("sessions", "2026", "AGENTS.md")]: "A session file.",
  [join("sessions", "2026", "agent.toml")]: 'name = "session"',
  [join("rules", "default.rules")]: 'prefix_rule(pattern=["ls"], decision="allow")',
  [join("agents", "README.md")]: "Notes.",
  [join("skills", "hand-written", "SKILL.md")]: "Hand-written skill.",
  [join("prompts", "hand-written.md")]: "Hand-written prompt.",
};

describe("E2E: CODEX_HOME", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  const setUp = async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    // The folder Apple documents for Codex in Xcode.
    const codexHome = join(homeDir, "Library", "Developer", "Xcode", "CodingAssistant", "codex");
    await writeRulesyncSources(projectDir);
    return { projectDir, homeDir, codexHome };
  };

  it("writes the codexcli files Codex reads there into CODEX_HOME and leaves the rest of it alone", async () => {
    const { homeDir, codexHome } = await setUp();
    const env = { HOME_DIR: homeDir, CODEX_HOME: codexHome };
    await writeFileContent(join(codexHome, "config.toml"), 'model = "hand-written"\n');
    for (const [relativePath, content] of Object.entries(UNRELATED_FILES)) {
      await writeFileContent(join(codexHome, relativePath), content);
    }

    const generate = (features: string) =>
      runGenerate({ target: "codexcli", features, global: true, deleteFiles: true, env });
    await generate(ALL_GLOBAL_FEATURES);

    expect(await readFileContent(join(codexHome, "AGENTS.md"))).toContain("Generated root rule.");
    expect(await readFileContent(join(codexHome, "agents", "generated-agent.toml"))).toContain(
      "Generated agent.",
    );
    expect(await readFileContent(join(codexHome, "hooks.json"))).toContain("generated-stop");
    expect(await readFileContent(join(codexHome, "rules", "rulesync.rules"))).toContain("rm");
    // Three features share the root-level config.toml with the user's own keys.
    const config = await readFileContent(join(codexHome, "config.toml"));
    expect(config).toContain('model = "hand-written"');
    expect(config).toContain("[mcp_servers.generated]");
    expect(config).toContain('"secret/**" = "deny"');

    // Skills, and commands emitted as skills, do not follow CODEX_HOME.
    for (const name of ["generated-skill", "generated-command"]) {
      expect(await fileExists(join(homeDir, ".agents", "skills", name, "SKILL.md"))).toBe(true);
    }
    expect(await fileExists(join(codexHome, ".agents"))).toBe(false);
    expect(await fileExists(join(codexHome, ".codex"))).toBe(false);
    expect(await fileExists(join(homeDir, ".codex"))).toBe(false);

    // A second run has nothing to do.
    await runGenerate({
      target: "codexcli",
      features: ALL_GLOBAL_FEATURES,
      global: true,
      check: true,
      env,
    });

    // With its source gone, only the generated subagent is swept.
    await writeFileContent(
      join(getProjectDir(), RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "generated-agent.md"),
      ["---", "name: generated-agent", 'targets: ["claudecode"]', "---", "Agent."].join("\n"),
    );
    await generate(ALL_GLOBAL_FEATURES);
    expect(await fileExists(join(codexHome, "agents", "generated-agent.toml"))).toBe(false);
    for (const [relativePath, content] of Object.entries(UNRELATED_FILES)) {
      expect((await readFileContent(join(codexHome, relativePath))).trim()).toBe(content);
    }
  });

  it("imports from CODEX_HOME into the rulesync home", async () => {
    const { homeDir, codexHome } = await setUp();
    await writeFileContent(join(codexHome, "AGENTS.md"), "Imported rule.\n");
    await writeFileContent(
      join(codexHome, "config.toml"),
      '[mcp_servers.imported]\ncommand = "node"\n\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "imported-inline"\n',
    );
    await writeFileContent(
      join(codexHome, "hooks.json"),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "imported" }] }] } }),
    );
    await writeFileContent(
      join(codexHome, "agents", "imported-agent.toml"),
      'name = "imported-agent"\ndescription = "Imported"\ndeveloper_instructions = "Imported."\n',
    );
    await writeFileContent(
      join(homeDir, ".agents", "skills", "imported-skill", "SKILL.md"),
      ["---", "name: imported-skill", "description: Imported", "---", "Imported."].join("\n"),
    );

    await runImport({
      target: "codexcli",
      features: "rules,mcp,skills,subagents,hooks",
      global: true,
      env: { HOME_DIR: homeDir, CODEX_HOME: codexHome },
    });

    for (const [relativePath, content] of [
      [join(RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME), "Imported rule."],
      [RULESYNC_MCP_RELATIVE_FILE_PATH, "imported"],
      [RULESYNC_HOOKS_RELATIVE_FILE_PATH, "imported-inline"],
      [join(RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "imported-agent.md"), "Imported."],
      [join(RULESYNC_SKILLS_RELATIVE_DIR_PATH, "imported-skill", "SKILL.md"), "Imported."],
    ] as const) {
      expect(await readFileContent(join(homeDir, relativePath))).toContain(content);
    }
    expect(await fileExists(join(codexHome, RULESYNC_RELATIVE_DIR_PATH))).toBe(false);
  });

  it("keeps project-scope output in the project whatever CODEX_HOME says", async () => {
    const { projectDir, homeDir } = await setUp();
    await runGenerate({
      target: "codexcli",
      features: ALL_GLOBAL_FEATURES,
      // A global run refuses this value.
      env: { HOME_DIR: homeDir, CODEX_HOME: homeDir },
    });
    expect(await fileExists(join(projectDir, "AGENTS.md"))).toBe(true);
    expect(await fileExists(join(projectDir, ".codex", "config.toml"))).toBe(true);
    expect(await fileExists(join(homeDir, "AGENTS.md"))).toBe(false);
  });

  it("does not need the directory for gitignore and install, but refuses to import and convert", async () => {
    const { projectDir, homeDir, codexHome } = await setUp();
    await writeFileContent(
      join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ targets: ["codexcli"], features: ["rules"], global: true }),
    );
    const run = (args: string[]) =>
      execFileAsync(rulesyncCmd, [...rulesyncArgs, ...args], {
        env: { ...process.env, HOME_DIR: homeDir, CODEX_HOME: codexHome, NODE_ENV: "e2e" },
      });

    await run(["gitignore"]);
    expect(await fileExists(join(projectDir, ".gitignore"))).toBe(true);
    await run(["install"]);

    for (const args of [
      ["import", "--global", "--targets", "codexcli", "--features", "rules"],
      ["convert", "--global", "--from", "codexcli", "--to", "claudecode", "--features", "rules"],
      ["convert", "--global", "--from", "claudecode", "--to", "codexcli", "--features", "rules"],
    ]) {
      await expect(run(args)).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("does not exist"),
      });
    }
    expect(await fileExists(codexHome)).toBe(false);
  });

  it("refuses a CODEX_HOME that is the home directory, inside the sources or missing", async () => {
    const { projectDir, homeDir, codexHome } = await setUp();
    const insideSources = join(projectDir, RULESYNC_RELATIVE_DIR_PATH, "sub");
    await ensureDir(insideSources);

    for (const value of [homeDir, insideSources, codexHome]) {
      const failure: unknown = await runGenerate({
        target: "codexcli",
        features: ALL_GLOBAL_FEATURES,
        global: true,
        deleteFiles: true,
        // `NODE_ENV: "e2e"` keeps the logger on, so the refusal reaches stderr.
        env: { HOME_DIR: homeDir, CODEX_HOME: value, NODE_ENV: "e2e" },
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ code: 1 });
      const { stdout = "", stderr = "" } = failure as { stdout?: string; stderr?: string };
      expect(`${stdout}${stderr}`).toContain("CODEX_HOME");
    }
    expect(await fileExists(join(homeDir, "AGENTS.md"))).toBe(false);
    expect(await fileExists(join(insideSources, "AGENTS.md"))).toBe(false);
    expect(await fileExists(codexHome)).toBe(false);
    expect(await fileExists(join(homeDir, ".agents"))).toBe(false);

    // Skills are not written there, so a missing directory does not matter.
    await runGenerate({
      target: "codexcli",
      features: "skills",
      global: true,
      env: { HOME_DIR: homeDir, CODEX_HOME: codexHome },
    });
    expect(await fileExists(join(homeDir, ".agents", "skills", "generated-skill"))).toBe(true);
  });
});
