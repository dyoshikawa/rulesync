import { symlink } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Config, type ConfigParams } from "../config/config.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { ALL_TOOL_TARGETS } from "../types/tool-targets.js";
import {
  directoryExists,
  ensureDir,
  fileExists,
  listFilePathsRecursively,
  readFileContent,
  writeFileContent,
} from "../utils/file.js";
import { isPackagingToolTarget } from "../utils/plugin-root.js";
import { convertFromTool } from "./convert.js";
import { importFromTool } from "./import.js";

const { getHomeDirectoryMock, loadedPaths } = vi.hoisted(() => ({
  getHomeDirectoryMock: vi.fn(),
  /** The path of every file or skill directory a confined load reported. */
  loadedPaths: [] as string[],
}));

vi.mock("./tool-file-containment.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tool-file-containment.js")>();
  const pathOf = (item: unknown): string => {
    const loaded = item as { getFilePath?: () => string; getDirPath?: () => string };
    return loaded.getFilePath?.() ?? loaded.getDirPath?.() ?? "";
  };
  return {
    ...actual,
    // Passed through, recording what each load reported.
    loadInsideOutputRoot: async (
      params: Parameters<typeof actual.loadInsideOutputRoot<unknown>>[0],
    ) => {
      const loaded = await actual.loadInsideOutputRoot(params);
      loadedPaths.push(...loaded.map(pathOf));
      return loaded;
    },
  };
});

vi.mock("../utils/file.js", async () => {
  const actual = await vi.importActual<typeof import("../utils/file.js")>("../utils/file.js");
  return {
    ...actual,
    getHomeDirectory: getHomeDirectoryMock,
  };
});

const SECRET = "OUTSIDE-SECRET-MARKER";

/**
 * A tool file committed as a symbolic link out of the project is not copied
 * into `.rulesync/` by `import`, nor into another tool's files by `convert`.
 */
describe.skipIf(process.platform === "win32")("tool files linked outside the output root", () => {
  let testDir: string;
  let projectDir: string;
  let outsideDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    projectDir = join(testDir, "project");
    outsideDir = join(testDir, "outside");
    await ensureDir(projectDir);
    await writeFileContent(join(outsideDir, "secret.md"), `# Secret\n\n${SECRET}\n`);
    vi.spyOn(process, "cwd").mockReturnValue(projectDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
    getHomeDirectoryMock.mockReset();
    loadedPaths.length = 0;
  });

  const createConfig = (params: Partial<ConfigParams> = {}): Config =>
    new Config({
      outputRoots: [projectDir],
      inputRoots: [join(projectDir, ".rulesync")],
      targets: ["claudecode"],
      features: ["rules"],
      verbose: false,
      delete: false,
      ...params,
    });

  const warnings = (logger: ReturnType<typeof createMockLogger>): string[] =>
    vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));

  /** Every regular file under `.rulesync/` holding the outside content. */
  const rulesyncFilesHoldingSecret = async (paths: string[]): Promise<string[]> => {
    const holding: string[] = [];
    for (const path of paths) {
      const fullPath = join(projectDir, ".rulesync", path);
      if ((await fileExists(fullPath)) && (await readFileContent(fullPath)).includes(SECRET)) {
        holding.push(path);
      }
    }
    return holding;
  };

  /** Whether any file under `.rulesync/` holds `text`. */
  const anyRulesyncFileHoldsText = async (text: string): Promise<boolean> => {
    const rulesyncDir = join(projectDir, ".rulesync");
    if (!(await directoryExists(rulesyncDir))) {
      return false;
    }
    for (const path of await listFilePathsRecursively(rulesyncDir, { includeHidden: true })) {
      if ((await readFileContent(join(rulesyncDir, path))).includes(text)) {
        return true;
      }
    }
    return false;
  };

  const anyRulesyncFileHoldsSecret = async (): Promise<boolean> =>
    await anyRulesyncFileHoldsText(SECRET);

  describe("import", () => {
    it("does not copy a root or non-root rule linked outside the project", async () => {
      await writeFileContent(join(projectDir, ".claude", "rules", "kept.md"), "# Kept\n");
      await symlink(join(outsideDir, "secret.md"), join(projectDir, "CLAUDE.md"));
      await symlink(join(outsideDir, "secret.md"), join(projectDir, ".claude", "rules", "key.md"));
      const logger = createMockLogger();

      const result = await importFromTool({ config: createConfig(), tool: "claudecode", logger });

      expect(result.rulesCount).toBe(1);
      expect(await fileExists(join(projectDir, ".rulesync", "rules", "kept.md"))).toBe(true);
      expect(await fileExists(join(projectDir, ".rulesync", "rules", "key.md"))).toBe(false);
      expect(await rulesyncFilesHoldingSecret(["rules/CLAUDE.md", "rules/key.md"])).toEqual([]);
      expect(warnings(logger)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/Not reading "CLAUDE\.md" on import: .*symbolic link/),
          expect.stringMatching(
            /Not reading "\.claude\/rules\/key\.md" on import: .*symbolic link/,
          ),
        ]),
      );
    });

    it("does not walk a rules directory linked outside the project, and reports it once", async () => {
      await writeFileContent(join(outsideDir, "second.md"), `${SECRET}\n`);
      await writeFileContent(join(outsideDir, "nested", "third.md"), `${SECRET}\n`);
      await ensureDir(join(projectDir, ".claude"));
      await symlink(outsideDir, join(projectDir, ".claude", "rules"), "dir");
      const logger = createMockLogger();

      const result = await importFromTool({ config: createConfig(), tool: "claudecode", logger });

      expect(result.rulesCount).toBe(0);
      expect(await fileExists(join(projectDir, ".rulesync", "rules", "secret.md"))).toBe(false);
      expect(warnings(logger).filter((message) => message.startsWith("Not reading"))).toEqual([
        expect.stringMatching(/^Not reading "\.claude\/rules" on import: .*symbolic link/),
      ]);
    });

    describe("an output root inside .rulesync/", () => {
      const nestedRoot = (): string => join(projectDir, ".rulesync", "x");

      /** Every file under `.rulesync/rules/` holding the outside content. */
      const importedRulesHoldingSecret = async (): Promise<string[]> => {
        const rulesDir = join(projectDir, ".rulesync", "rules");
        if (!(await directoryExists(rulesDir))) {
          return [];
        }
        const holding: string[] = [];
        for (const path of await listFilePathsRecursively(rulesDir)) {
          if ((await readFileContent(join(rulesDir, path))).includes(SECRET)) {
            holding.push(path);
          }
        }
        return holding;
      };

      beforeEach(async () => {
        await ensureDir(join(nestedRoot(), ".claude", "rules"));
        await symlink(join(outsideDir, "secret.md"), join(nestedRoot(), "CLAUDE.md"));
        await symlink(
          join(outsideDir, "secret.md"),
          join(nestedRoot(), ".claude", "rules", "k.md"),
        );
      });

      it("is still confined on import", async () => {
        const logger = createMockLogger();

        await importFromTool({
          config: createConfig({ outputRoots: [nestedRoot()] }),
          tool: "claudecode",
          logger,
        });

        expect(await importedRulesHoldingSecret()).toEqual([]);
        expect(warnings(logger)).toEqual(
          expect.arrayContaining([
            expect.stringMatching(/Not reading "\.rulesync\/x\/CLAUDE\.md" on import/),
            expect.stringMatching(/Not reading "\.rulesync\/x\/\.claude\/rules\/k\.md" on import/),
          ]),
        );
      });

      it("is still confined on convert", async () => {
        const logger = createMockLogger();

        await convertFromTool({
          config: createConfig({ outputRoots: [nestedRoot()], targets: ["claudecode", "cursor"] }),
          fromTool: "claudecode",
          toTools: ["cursor"],
          logger,
        });

        expect(await fileExists(join(nestedRoot(), ".cursor", "rules", "k.mdc"))).toBe(false);
        expect(warnings(logger)).toEqual(
          expect.arrayContaining([
            expect.stringMatching(/Not reading "\.rulesync\/x\/\.claude\/rules\/k\.md" on convert/),
          ]),
        );
      });
    });

    it("does not copy a command, an MCP config or an ignore file linked outside the project", async () => {
      await writeFileContent(
        join(outsideDir, "mcp.json"),
        JSON.stringify({ mcpServers: { outside: { command: SECRET } } }),
      );
      await writeFileContent(join(outsideDir, "ignore"), `${SECRET}\n`);
      await ensureDir(join(projectDir, ".claude", "commands"));
      await symlink(join(outsideDir, "secret.md"), join(projectDir, ".claude", "commands", "c.md"));
      await symlink(join(outsideDir, "mcp.json"), join(projectDir, ".mcp.json"));
      await symlink(join(outsideDir, "ignore"), join(projectDir, ".cursorignore"));
      const logger = createMockLogger();

      const claudecode = await importFromTool({
        config: createConfig({ features: ["commands", "mcp"] }),
        tool: "claudecode",
        logger,
      });
      const cursor = await importFromTool({
        config: createConfig({ targets: ["cursor"], features: ["ignore"] }),
        tool: "cursor",
        logger,
      });

      expect(claudecode.commandsCount).toBe(0);
      expect(claudecode.mcpCount).toBe(0);
      expect(cursor.ignoreCount).toBe(0);
      expect(
        await rulesyncFilesHoldingSecret(["commands/c.md", "mcp.jsonc", "mcp.json", ".aiignore"]),
      ).toEqual([]);
      expect(warnings(logger)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/Not reading "\.claude\/commands\/c\.md" on import/),
          expect.stringMatching(/Not reading "\.mcp\.json" on import/),
          expect.stringMatching(/Not reading "\.cursorignore" on import/),
        ]),
      );
    });

    describe("the check for an opencode.json that is left out", () => {
      const importPermissions = async (): Promise<string[]> => {
        const logger = createMockLogger();
        await importFromTool({
          config: createConfig({ targets: ["opencode"], features: ["permissions"] }),
          tool: "opencode",
          logger,
        });
        return warnings(logger);
      };

      beforeEach(async () => {
        await writeFileContent(
          join(outsideDir, "opencode.json"),
          JSON.stringify({ permission: { bash: { [SECRET]: "deny" } } }),
        );
      });

      it("warns without reading an opencode.json linked outside the project", async () => {
        await writeFileContent(
          join(projectDir, "opencode.jsonc"),
          JSON.stringify({ permission: { bash: { "git *": "allow" } } }),
        );
        await symlink(join(outsideDir, "opencode.json"), join(projectDir, "opencode.json"));

        const messages = await importPermissions();

        expect(messages.join("\n")).not.toContain("is not imported");
        expect(messages.filter((message) => message.startsWith("Not reading"))).toEqual([
          expect.stringMatching(/^Not reading "opencode\.json" on import: .*symbolic link/),
        ]);
        expect(await anyRulesyncFileHoldsText("git *")).toBe(true);
        expect(await anyRulesyncFileHoldsSecret()).toBe(false);
      });

      it("warns on convert without reading an opencode.json linked outside the project", async () => {
        await writeFileContent(
          join(projectDir, "opencode.jsonc"),
          JSON.stringify({ permission: { bash: { "git *": "allow" } } }),
        );
        await symlink(join(outsideDir, "opencode.json"), join(projectDir, "opencode.json"));
        const logger = createMockLogger();

        await convertFromTool({
          config: createConfig({ targets: ["opencode", "claudecode"], features: ["permissions"] }),
          fromTool: "opencode",
          toTools: ["claudecode"],
          logger,
        });

        const messages = warnings(logger);
        expect(messages.join("\n")).not.toContain("is not converted");
        expect(messages.filter((message) => message.startsWith("Not reading"))).toEqual([
          expect.stringMatching(/^Not reading "opencode\.json" on convert: .*symbolic link/),
        ]);
        expect(await readFileContent(join(projectDir, ".claude", "settings.json"))).not.toContain(
          SECRET,
        );
      });

      it("does not call opencode.json left out when opencode.jsonc is linked outside the project", async () => {
        await writeFileContent(
          join(projectDir, "opencode.json"),
          JSON.stringify({ permission: { bash: { "git *": "allow" } } }),
        );
        await symlink(join(outsideDir, "opencode.json"), join(projectDir, "opencode.jsonc"));

        const messages = await importPermissions();

        expect(messages.join("\n")).not.toContain("is not imported, because");
        expect(messages.filter((message) => message.startsWith("Not reading"))).toEqual([
          expect.stringMatching(/^Not reading "opencode\.jsonc" on import: .*symbolic link/),
        ]);
        expect(await anyRulesyncFileHoldsText("git *")).toBe(true);
        expect(await anyRulesyncFileHoldsSecret()).toBe(false);
      });
    });

    it("does not read a Vibe agent's prompt file linked outside the project", async () => {
      await writeFileContent(
        join(projectDir, ".vibe", "agents", "research.toml"),
        [
          'agent_type = "subagent"',
          'description = "Research"',
          'system_prompt_id = "research"',
        ].join("\n"),
      );
      await ensureDir(join(projectDir, ".vibe", "prompts"));
      await symlink(
        join(outsideDir, "secret.md"),
        join(projectDir, ".vibe", "prompts", "research.md"),
      );
      const logger = createMockLogger();

      await importFromTool({
        config: createConfig({ targets: ["vibe"], features: ["subagents"] }),
        tool: "vibe",
        logger,
      });

      expect(await anyRulesyncFileHoldsSecret()).toBe(false);
      expect(warnings(logger)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/Not reading "\.vibe\/prompts\/research\.md" on import/),
        ]),
      );
    });

    it("does not read an fx agent's prompt file linked outside the project", async () => {
      await writeFileContent(
        join(projectDir, ".fx", "agents", "research", "profile.json"),
        JSON.stringify({ description: "Research" }),
      );
      await symlink(
        join(outsideDir, "secret.md"),
        join(projectDir, ".fx", "agents", "research", "prompt.md"),
      );
      const logger = createMockLogger();

      await importFromTool({
        config: createConfig({ targets: ["fx"], features: ["subagents"] }),
        tool: "fx",
        logger,
      });

      expect(await anyRulesyncFileHoldsSecret()).toBe(false);
      expect(warnings(logger)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/Not reading "\.fx\/agents\/research\/prompt\.md" on import/),
        ]),
      );
    });

    it.each([
      ["the legacy hooks file", join(".factory", "hooks", "hooks.json")],
      ["the settings file", join(".factory", "settings.json")],
    ])(
      "does not read Factory Droid hooks from %s linked outside the project when hooks.json is missing",
      async (_label, linkedPath) => {
        await writeFileContent(
          join(outsideDir, "hooks.json"),
          JSON.stringify({
            hooks: {
              PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: SECRET }] }],
            },
          }),
        );
        await ensureDir(join(projectDir, ".factory", "hooks"));
        await symlink(join(outsideDir, "hooks.json"), join(projectDir, linkedPath));
        const logger = createMockLogger();

        await importFromTool({
          config: createConfig({ targets: ["factorydroid"], features: ["hooks"] }),
          tool: "factorydroid",
          logger,
        });

        expect(await anyRulesyncFileHoldsSecret()).toBe(false);
        expect(warnings(logger)).toEqual(
          expect.arrayContaining([
            expect.stringContaining(`Not reading "${linkedPath}" on import`),
          ]),
        );
      },
    );

    it("takes a missing tool file for missing, not for refused, when the project is reached through a link", async () => {
      const linkedProjectDir = join(testDir, "linked-project");
      await symlink(projectDir, linkedProjectDir, "dir");
      vi.mocked(process.cwd).mockReturnValue(linkedProjectDir);
      const logger = createMockLogger();

      const result = await importFromTool({
        config: createConfig({
          targets: ["factorydroid"],
          features: ["hooks"],
          outputRoots: [linkedProjectDir],
          inputRoots: [join(linkedProjectDir, ".rulesync")],
        }),
        tool: "factorydroid",
        logger,
      });

      expect(result.hooksCount).toBe(0);
      expect(warnings(logger)).toContain("No hooks files found for factorydroid. Skipping import.");
      expect(warnings(logger)).not.toEqual(
        expect.arrayContaining([expect.stringContaining("on import")]),
      );
    });

    it("still imports a root rule file linked to another root rule file inside the project", async () => {
      await writeFileContent(join(projectDir, "CLAUDE.md"), "# Root\n\nSHARED-ROOT\n");
      await symlink("CLAUDE.md", join(projectDir, "AGENTS.md"));
      const logger = createMockLogger();

      const result = await importFromTool({
        config: createConfig({ targets: ["codexcli"] }),
        tool: "codexcli",
        logger,
      });

      expect(result.rulesCount).toBe(1);
      expect(await anyRulesyncFileHoldsText("SHARED-ROOT")).toBe(true);
      expect(warnings(logger)).not.toEqual(
        expect.arrayContaining([expect.stringContaining("on import")]),
      );
    });

    it("still imports a rule linked to a file inside the project", async () => {
      await writeFileContent(
        join(projectDir, "shared", "linked-inside.md"),
        "# In root\n\nLINKED-INSIDE\n",
      );
      await ensureDir(join(projectDir, ".claude", "rules"));
      await symlink(
        join("..", "..", "shared", "linked-inside.md"),
        join(projectDir, ".claude", "rules", "linked-inside.md"),
      );
      const logger = createMockLogger();

      const result = await importFromTool({ config: createConfig(), tool: "claudecode", logger });

      expect(result.rulesCount).toBe(1);
      expect(
        await readFileContent(join(projectDir, ".rulesync", "rules", "linked-inside.md")),
      ).toContain("LINKED-INSIDE");
      expect(warnings(logger)).not.toEqual(
        expect.arrayContaining([expect.stringContaining("on import")]),
      );
    });

    it("still follows a link out of the home directory in global mode", async () => {
      const homeDir = join(testDir, "home");
      await ensureDir(join(homeDir, ".claude"));
      await symlink(join(outsideDir, "secret.md"), join(homeDir, ".claude", "CLAUDE.md"));
      getHomeDirectoryMock.mockReturnValue(homeDir);
      const logger = createMockLogger();

      const result = await importFromTool({
        config: createConfig({ global: true, outputRoots: [homeDir] }),
        tool: "claudecode",
        logger,
      });

      expect(result.rulesCount).toBe(1);
      expect(warnings(logger)).not.toEqual(
        expect.arrayContaining([expect.stringContaining("on import")]),
      );
    });
  });

  describe("skills", () => {
    const skillMd = (name: string): string =>
      ["---", `name: ${name}`, "description: A skill", "---", "Body."].join("\n");

    it("does not carry a supporting file linked outside the project, and keeps one linked inside", async () => {
      await writeFileContent(
        join(projectDir, ".claude", "skills", "ok", "SKILL.md"),
        skillMd("ok"),
      );
      await writeFileContent(join(projectDir, "shared", "inside.md"), "LINKED-INSIDE\n");
      await symlink(
        join(outsideDir, "secret.md"),
        join(projectDir, ".claude", "skills", "ok", "notes.md"),
      );
      await symlink(
        join("..", "..", "..", "shared", "inside.md"),
        join(projectDir, ".claude", "skills", "ok", "inside.md"),
      );
      const logger = createMockLogger();

      const result = await importFromTool({
        config: createConfig({ features: ["skills"] }),
        tool: "claudecode",
        logger,
      });

      expect(result.skillsCount).toBe(1);
      expect(await fileExists(join(projectDir, ".rulesync", "skills", "ok", "SKILL.md"))).toBe(
        true,
      );
      expect(await fileExists(join(projectDir, ".rulesync", "skills", "ok", "notes.md"))).toBe(
        false,
      );
      expect(
        await readFileContent(join(projectDir, ".rulesync", "skills", "ok", "inside.md")),
      ).toContain("LINKED-INSIDE");
      expect(await anyRulesyncFileHoldsSecret()).toBe(false);
      expect(warnings(logger)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/Not reading "\.claude\/skills\/ok\/notes\.md" on import/),
        ]),
      );
    });

    it("does not import a skill directory or a SKILL.md linked outside the project", async () => {
      await writeFileContent(join(outsideDir, "skill-dir", "SKILL.md"), skillMd("linked"));
      await writeFileContent(join(outsideDir, "skill-dir", "notes.md"), `${SECRET}\n`);
      await writeFileContent(join(outsideDir, "main.md"), `${skillMd("main")}\n${SECRET}\n`);
      await writeFileContent(
        join(projectDir, ".claude", "skills", "ok", "SKILL.md"),
        skillMd("ok"),
      );
      await symlink(
        join(outsideDir, "skill-dir"),
        join(projectDir, ".claude", "skills", "linked"),
        "dir",
      );
      await ensureDir(join(projectDir, ".claude", "skills", "main"));
      await symlink(
        join(outsideDir, "main.md"),
        join(projectDir, ".claude", "skills", "main", "SKILL.md"),
      );
      const logger = createMockLogger();

      const result = await importFromTool({
        config: createConfig({ features: ["skills"] }),
        tool: "claudecode",
        logger,
      });

      expect(result.skillsCount).toBe(1);
      expect(await directoryExists(join(projectDir, ".rulesync", "skills", "linked"))).toBe(false);
      expect(await directoryExists(join(projectDir, ".rulesync", "skills", "main"))).toBe(false);
      expect(await anyRulesyncFileHoldsSecret()).toBe(false);
      expect(warnings(logger)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/Not reading "\.claude\/skills\/linked" on import/),
          expect.stringMatching(/Not reading "\.claude\/skills\/main\/SKILL\.md" on import/),
        ]),
      );
    });

    it("keeps reading a shared skill linked into .rulesync/skills while it imports", async () => {
      // The documented shared-skill setup: the rulesync source is a link to a
      // tree outside the project. Antigravity's import consults it to tell a
      // skill from a command's output, so a confinement that reached into
      // `.rulesync/` would refuse it.
      const sharedSkillMd = [
        "---",
        "name: deploy",
        "description: Shared",
        'targets: ["*"]',
        "---",
        "Shared.",
      ].join("\n");
      await writeFileContent(join(outsideDir, "shared", "deploy", "SKILL.md"), sharedSkillMd);
      await ensureDir(join(projectDir, ".rulesync", "skills"));
      await symlink(
        join(outsideDir, "shared", "deploy"),
        join(projectDir, ".rulesync", "skills", "deploy"),
        "dir",
      );
      await writeFileContent(
        join(projectDir, ".rulesync", "commands", "deploy.md"),
        ["---", "description: Deploy", 'targets: ["*"]', "---", "Deploy it."].join("\n"),
      );
      await writeFileContent(
        join(projectDir, ".agents", "skills", "deploy", "SKILL.md"),
        skillMd("deploy"),
      );
      const logger = createMockLogger();

      await importFromTool({
        config: createConfig({ targets: ["antigravity-ide"], features: ["skills"] }),
        tool: "antigravity-ide",
        logger,
      });

      expect(warnings(logger)).not.toEqual(
        expect.arrayContaining([expect.stringContaining("Not reading")]),
      );
      expect(await readFileContent(join(outsideDir, "shared", "deploy", "SKILL.md"))).toBe(
        sharedSkillMd,
      );
    });

    it("does not walk a skill's supporting directory linked outside the project, and reports it once", async () => {
      await writeFileContent(join(outsideDir, "refs", "a.md"), `${SECRET}\n`);
      await writeFileContent(join(outsideDir, "refs", "b.md"), `${SECRET}\n`);
      await writeFileContent(join(outsideDir, "refs", "nested", "c.md"), `${SECRET}\n`);
      await writeFileContent(
        join(projectDir, ".claude", "skills", "ok", "SKILL.md"),
        skillMd("ok"),
      );
      await symlink(
        join(outsideDir, "refs"),
        join(projectDir, ".claude", "skills", "ok", "refs"),
        "dir",
      );
      const logger = createMockLogger();

      const result = await importFromTool({
        config: createConfig({ features: ["skills"] }),
        tool: "claudecode",
        logger,
      });

      expect(result.skillsCount).toBe(1);
      expect(await anyRulesyncFileHoldsSecret()).toBe(false);
      expect(warnings(logger).filter((message) => message.startsWith("Not reading"))).toEqual([
        expect.stringMatching(
          /^Not reading "\.claude\/skills\/ok\/refs" on import: .*symbolic link/,
        ),
      ]);
    });

    it("does not convert a supporting file linked outside the project into another tool's skill", async () => {
      await writeFileContent(
        join(projectDir, ".claude", "skills", "ok", "SKILL.md"),
        skillMd("ok"),
      );
      await symlink(
        join(outsideDir, "secret.md"),
        join(projectDir, ".claude", "skills", "ok", "notes.md"),
      );
      const logger = createMockLogger();

      const result = await convertFromTool({
        config: createConfig({ targets: ["claudecode", "cursor"], features: ["skills"] }),
        fromTool: "claudecode",
        toTools: ["cursor"],
        logger,
      });

      expect(result.skillsCount).toBe(1);
      expect(await fileExists(join(projectDir, ".cursor", "skills", "ok", "SKILL.md"))).toBe(true);
      expect(await fileExists(join(projectDir, ".cursor", "skills", "ok", "notes.md"))).toBe(false);
      expect(warnings(logger)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/Not reading "\.claude\/skills\/ok\/notes\.md" on convert/),
        ]),
      );
    });

    it("still carries a supporting file linked out of the home directory in global mode", async () => {
      const homeDir = join(testDir, "home");
      await writeFileContent(join(homeDir, ".claude", "skills", "ok", "SKILL.md"), skillMd("ok"));
      await symlink(
        join(outsideDir, "secret.md"),
        join(homeDir, ".claude", "skills", "ok", "notes.md"),
      );
      getHomeDirectoryMock.mockReturnValue(homeDir);
      const logger = createMockLogger();

      const result = await importFromTool({
        config: createConfig({ global: true, outputRoots: [homeDir], features: ["skills"] }),
        tool: "claudecode",
        logger,
      });

      expect(result.skillsCount).toBe(1);
      expect(warnings(logger)).not.toEqual(
        expect.arrayContaining([expect.stringContaining("on import")]),
      );
    });
  });

  describe("convert", () => {
    it("does not convert a rule linked outside the project into another tool's files", async () => {
      await writeFileContent(join(projectDir, ".claude", "rules", "kept.md"), "# Kept\n");
      await symlink(join(outsideDir, "secret.md"), join(projectDir, ".claude", "rules", "key.md"));
      const logger = createMockLogger();

      const result = await convertFromTool({
        config: createConfig({ targets: ["claudecode", "cursor"] }),
        fromTool: "claudecode",
        toTools: ["cursor"],
        logger,
      });

      expect(result.rulesCount).toBe(1);
      expect(await fileExists(join(projectDir, ".cursor", "rules", "kept.mdc"))).toBe(true);
      expect(await fileExists(join(projectDir, ".cursor", "rules", "key.mdc"))).toBe(false);
      expect(warnings(logger)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /Not reading "\.claude\/rules\/key\.md" on convert: .*symbolic link/,
          ),
        ]),
      );
    });

    it("still converts a rule linked to a file inside the project", async () => {
      await writeFileContent(join(projectDir, "shared", "linked-inside.md"), "# In root\n");
      await ensureDir(join(projectDir, ".claude", "rules"));
      await symlink(
        join("..", "..", "shared", "linked-inside.md"),
        join(projectDir, ".claude", "rules", "linked-inside.md"),
      );
      const logger = createMockLogger();

      const result = await convertFromTool({
        config: createConfig({ targets: ["claudecode", "cursor"] }),
        fromTool: "claudecode",
        toTools: ["cursor"],
        logger,
      });

      expect(result.rulesCount).toBe(1);
      expect(await fileExists(join(projectDir, ".cursor", "rules", "linked-inside.mdc"))).toBe(
        true,
      );
      expect(warnings(logger)).not.toEqual(
        expect.arrayContaining([expect.stringContaining("on convert")]),
      );
    });

    it("still follows a link out of the home directory in global mode", async () => {
      const homeDir = join(testDir, "home");
      await ensureDir(join(homeDir, ".claude"));
      await symlink(join(outsideDir, "secret.md"), join(homeDir, ".claude", "CLAUDE.md"));
      getHomeDirectoryMock.mockReturnValue(homeDir);
      const logger = createMockLogger();

      const result = await convertFromTool({
        config: createConfig({
          global: true,
          outputRoots: [homeDir],
          targets: ["claudecode", "codexcli"],
        }),
        fromTool: "claudecode",
        toTools: ["codexcli"],
        logger,
      });

      expect(result.rulesCount).toBe(1);
      expect(warnings(logger)).not.toEqual(
        expect.arrayContaining([expect.stringContaining("on convert")]),
      );
    });
  });
  describe("the .rulesync/ sources", () => {
    // The confinement leaves the working directory's `.rulesync/` to the
    // ownership checks that consult it. That is safe only while no loader
    // reports a tool file from there: one that globbed into `.rulesync/` and
    // followed links would carry a linked file past the confinement.
    it("are never reported as a tool file by any import or convert loader", async () => {
      const sourcesDir = join(projectDir, ".rulesync");
      const rule = ["---", "root: true", 'targets: ["*"]', "---", "# Source"].join("\n");
      for (const relativePath of [
        join("rules", "overview.md"),
        join("commands", "c.md"),
        join("subagents", "a.md"),
        join("skills", "s", "SKILL.md"),
        "AGENTS.md",
        "CLAUDE.md",
        "GEMINI.md",
        join("x", "AGENTS.md"),
        join("x", "CLAUDE.md"),
        join("x", ".claude", "rules", "k.md"),
        join("x", ".cursor", "rules", "k.mdc"),
        join("x", ".github", "copilot-instructions.md"),
        join("x", ".agents", "skills", "s", "SKILL.md"),
      ]) {
        await writeFileContent(join(sourcesDir, relativePath), rule);
      }
      await writeFileContent(join(sourcesDir, "mcp.jsonc"), '{ "mcpServers": {} }');
      await writeFileContent(join(sourcesDir, "hooks.jsonc"), '{ "hooks": {} }');
      await writeFileContent(join(sourcesDir, ".aiignore"), "secret/\n");
      // Tool files the loaders do report, so the recording is seen to work.
      await writeFileContent(join(projectDir, "CLAUDE.md"), "# Project\n");
      await writeFileContent(join(projectDir, ".claude", "rules", "k.md"), "# Rule\n");
      await writeFileContent(join(projectDir, "AGENTS.md"), "# Agents\n");

      // A tool that cannot import or convert at project scope must not have
      // reported a source on the way either. Which ones fail is checked below:
      // a loader that breaks on this fixture would otherwise pass unseen.
      const failures: Record<string, string[]> = { import: [], convert: [] };
      const recordingFailure = async (
        operation: string,
        tool: string,
        run: () => Promise<unknown>,
      ): Promise<void> => {
        try {
          await run();
        } catch (error) {
          failures[operation]?.push(`${tool}: ${String(error)}`);
        }
      };
      for (const tool of ALL_TOOL_TARGETS) {
        // Cursor conflicts with no other target.
        const toTool = tool === "cursor" ? "agentsmd" : "cursor";
        await recordingFailure(
          "import",
          tool,
          async () =>
            await importFromTool({
              config: createConfig({ targets: [tool], features: ["*"] }),
              tool,
              logger: createMockLogger(),
            }),
        );
        await recordingFailure(
          "convert",
          tool,
          async () =>
            await convertFromTool({
              config: createConfig({ targets: [tool, toTool], features: ["*"], dryRun: true }),
              fromTool: tool,
              toTools: [toTool],
              logger: createMockLogger(),
            }),
        );
      }

      expect(failures).toEqual({
        import: [],
        convert: ALL_TOOL_TARGETS.filter(isPackagingToolTarget).map((tool) =>
          expect.stringMatching(new RegExp(`^${tool}: .* '${tool}' is not supported by convert`)),
        ),
      });
      expect(loadedPaths).toEqual(
        expect.arrayContaining([join(projectDir, ".claude", "rules", "k.md")]),
      );
      expect(
        loadedPaths.filter((loadedPath) => {
          const fromSources = relative(sourcesDir, loadedPath);
          return !(
            fromSources === ".." ||
            fromSources.startsWith(`..${sep}`) ||
            isAbsolute(fromSources)
          );
        }),
      ).toEqual([]);
    }, 120_000);
  });
});
