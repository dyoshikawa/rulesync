import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_CONFIG_RELATIVE_FILE_PATH } from "../constants/rulesync-paths.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { ensureDir, fileExists, writeFileContent } from "../utils/file.js";
import { executeImport, type McpImportResult } from "./import.js";
import { ruleTools } from "./rules.js";
import { skillTools } from "./skills.js";

const { getHomeDirectoryMock } = vi.hoisted(() => {
  return {
    getHomeDirectoryMock: vi.fn(),
  };
});

vi.mock("../utils/file.js", async () => {
  const actual = await vi.importActual<typeof import("../utils/file.js")>("../utils/file.js");
  return {
    ...actual,
    getHomeDirectory: getHomeDirectoryMock,
  };
});

describe("MCP Import Tools", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
    getHomeDirectoryMock.mockClear();
  });

  describe("executeImport", () => {
    it("should return error when target is not provided", async () => {
      const result = await executeImport({ target: "" });

      expect(result.success).toBe(false);
      expect(result.error).toContain("target is required");
    });

    it("should execute import with specified target", async () => {
      // Create CLAUDE.md file to import from
      await writeFileContent(
        join(testDir, "CLAUDE.md"),
        `# Claude Code Rules

This is a test rule file.
`,
      );

      const result = await executeImport({
        target: "claudecode",
        features: ["rules"],
      });

      expect(result.success).toBe(true);
      expect(result.result).toBeDefined();
      expect(result.config?.target).toBe("claudecode");
      expect(result.config?.features).toContain("rules");
    });

    it("should use rulesync.jsonc settings when no features provided", async () => {
      // Create rulesync.jsonc with specific settings
      await writeFileContent(
        join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({
          features: ["rules", "ignore"],
        }),
      );

      // Create CLAUDE.md file to import from
      await writeFileContent(
        join(testDir, "CLAUDE.md"),
        `# Claude Code Rules

This is a test rule file.
`,
      );

      const result = await executeImport({
        target: "claudecode",
      });

      expect(result.success).toBe(true);
      expect(result.config?.features).toContain("rules");
    });

    it("should override config with MCP options", async () => {
      // Create rulesync.jsonc with default settings
      await writeFileContent(
        join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({
          features: ["rules"],
        }),
      );

      // Create CLAUDE.md file to import from
      await writeFileContent(
        join(testDir, "CLAUDE.md"),
        `# Claude Code Rules

This is a test rule file.
`,
      );

      // Override with MCP options
      const result = await executeImport({
        target: "claudecode",
        features: ["rules", "ignore", "mcp"],
      });

      expect(result.success).toBe(true);
      expect(result.config?.features).toContain("rules");
      expect(result.config?.features).toContain("ignore");
      expect(result.config?.features).toContain("mcp");
    });

    it("carries a diagnostic back in the result, since MCP has no console to write it to", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(
        join(testDir, ".factory", "settings.local.json"),
        JSON.stringify({ commandAllowlist: ["git *"] }),
      );

      const result = await executeImport({
        target: "factorydroid",
        features: ["permissions"],
      });

      expect(result.success).toBe(true);
      expect(result.warnings).toEqual([
        expect.stringContaining("settings.local.json is a machine-local overrides file"),
      ]);
    });

    it("reports the same diagnostic to a later call, since each call is its own run", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(
        join(testDir, ".factory", "settings.local.json"),
        JSON.stringify({ commandAllowlist: ["git *"] }),
      );

      await executeImport({ target: "factorydroid", features: ["permissions"] });
      const second = await executeImport({ target: "factorydroid", features: ["permissions"] });

      // Asserted positively: a once-per-run warning that the first call had
      // spent for the whole process would leave this empty rather than equal.
      expect(second.warnings).toEqual([
        expect.stringContaining("settings.local.json is a machine-local overrides file"),
      ]);
    });

    it("still reports the warnings when the import fails part-way through", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(
        join(testDir, ".factory", "settings.local.json"),
        JSON.stringify({ commandAllowlist: ["git *"] }),
      );
      // A file where the output directory has to go: the read (and its
      // warning) succeeds, the write that follows cannot.
      await writeFileContent(join(testDir, ".rulesync"), "not a directory");

      const result = await executeImport({
        target: "factorydroid",
        features: ["permissions"],
      });

      expect(result.success).toBe(false);
      expect(result.warnings).toEqual([
        expect.stringContaining("settings.local.json is a machine-local overrides file"),
      ]);
    });

    it("reports a warning raised where no logger was threaded through", async () => {
      // `ConfigResolver` warns through the shared fallback rather than through
      // a logger the caller handed it, and it runs before the import proper. A
      // scope that started later would leave this one on a stderr the calling
      // agent never sees, and the missing `warnings` key would read as
      // "nothing was wrong" about an output scope that silently changed.
      await writeFileContent(
        join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({ global: true, inputRoot: "." }),
      );
      await writeFileContent(join(testDir, "CLAUDE.md"), "# Claude Code Rules\n");

      const result = await executeImport({ target: "claudecode", features: ["rules"] });

      expect(result.warnings).toEqual([expect.stringContaining('Ignoring "global: true"')]);
    });

    it("omits the warnings key when the import had nothing to report", async () => {
      await writeFileContent(join(testDir, "CLAUDE.md"), "# Claude Code Rules\n");

      const result = await executeImport({ target: "claudecode", features: ["rules"] });

      expect(result.success).toBe(true);
      expect(result.warnings).toBeUndefined();
    });

    it.skipIf(process.platform === "win32")(
      "does not import a rule linked outside the project, so a later get cannot return it",
      async () => {
        const outside = await setupTestDirectory();
        try {
          await writeFileContent(
            join(outside.testDir, "secret.md"),
            "# Secret\n\nOUTSIDE-SECRET\n",
          );
          await ensureDir(join(testDir, ".claude", "rules"));
          await symlink(
            join(outside.testDir, "secret.md"),
            join(testDir, ".claude", "rules", "k.md"),
          );

          const result = await executeImport({ target: "claudecode", features: ["rules"] });

          expect(result.success).toBe(true);
          expect(result.result?.rulesCount).toBe(0);
          expect(result.warnings).toEqual(
            expect.arrayContaining([
              expect.stringContaining('Not reading ".claude/rules/k.md" on import'),
            ]),
          );
          expect(await fileExists(join(testDir, ".rulesync", "rules", "k.md"))).toBe(false);
          await expect(
            ruleTools.getRule.execute({ relativePathFromCwd: ".rulesync/rules/k.md" }),
          ).rejects.toThrow();
        } finally {
          await outside.cleanup();
        }
      },
    );

    it.skipIf(process.platform === "win32")(
      "does not import a skill's supporting file linked outside the project, so a later get cannot return it",
      async () => {
        const outside = await setupTestDirectory();
        try {
          await writeFileContent(join(outside.testDir, "notes.md"), "OUTSIDE-SECRET\n");
          await writeFileContent(
            join(testDir, ".claude", "skills", "ok", "SKILL.md"),
            ["---", "name: ok", "description: A skill", "---", "Body."].join("\n"),
          );
          await symlink(
            join(outside.testDir, "notes.md"),
            join(testDir, ".claude", "skills", "ok", "notes.md"),
          );

          const result = await executeImport({ target: "claudecode", features: ["skills"] });

          expect(result.success).toBe(true);
          expect(result.result?.skillsCount).toBe(1);
          expect(result.warnings).toEqual(
            expect.arrayContaining([
              expect.stringContaining('Not reading ".claude/skills/ok/notes.md" on import'),
            ]),
          );
          const skill = await skillTools.getSkill.execute({
            relativeDirPathFromCwd: join(".rulesync", "skills", "ok"),
          });
          expect(skill).toContain("Body.");
          expect(skill).not.toContain("OUTSIDE-SECRET");
        } finally {
          await outside.cleanup();
        }
      },
    );

    it("should return import counts in result", async () => {
      // Create CLAUDE.md file to import from
      await writeFileContent(
        join(testDir, "CLAUDE.md"),
        `# Claude Code Rules

This is a test rule file.
`,
      );

      const result = await executeImport({
        target: "claudecode",
        features: ["rules"],
      });

      expect(result.success).toBe(true);
      expect(result.result).toMatchObject({
        rulesCount: expect.any(Number),
        ignoreCount: expect.any(Number),
        mcpCount: expect.any(Number),
        commandsCount: expect.any(Number),
        subagentsCount: expect.any(Number),
        skillsCount: expect.any(Number),
        hooksCount: expect.any(Number),
        permissionsCount: expect.any(Number),
        checksCount: expect.any(Number),
        totalCount: expect.any(Number),
      });
    });

    it("should return config in result", async () => {
      // Create CLAUDE.md file to import from
      await writeFileContent(
        join(testDir, "CLAUDE.md"),
        `# Claude Code Rules

This is a test rule file.
`,
      );

      const result = await executeImport({
        target: "claudecode",
        features: ["rules"],
      });

      expect(result.success).toBe(true);
      expect(result.config).toMatchObject({
        target: "claudecode",
        features: expect.any(Array),
        global: expect.any(Boolean),
      });
    });

    it("should format result as JSON string", async () => {
      // Create CLAUDE.md file to import from
      await writeFileContent(
        join(testDir, "CLAUDE.md"),
        `# Claude Code Rules

This is a test rule file.
`,
      );

      // Import the tools to test JSON formatting
      const { importTools } = await import("./import.js");
      const jsonResult = await importTools.executeImport.execute({
        target: "claudecode",
        features: ["rules"],
      });

      // Should be valid JSON
      const parsed: McpImportResult = JSON.parse(jsonResult);
      expect(parsed.success).toBe(true);
    });

    it("should handle import with no files to import", async () => {
      // Don't create any files, import should still succeed with 0 counts
      const result = await executeImport({
        target: "claudecode",
        features: ["rules"],
      });

      expect(result.success).toBe(true);
      expect(result.result?.totalCount).toBe(0);
    });

    it("should handle cursor import", async () => {
      // Create .cursorrules file to import from
      await writeFileContent(
        join(testDir, ".cursorrules"),
        `# Cursor Rules

This is a test cursor rule file.
`,
      );

      const result = await executeImport({
        target: "cursor",
        features: ["rules"],
      });

      expect(result.success).toBe(true);
      expect(result.config?.target).toBe("cursor");
    });

    it("should handle copilot import", async () => {
      // Create .github/copilot-instructions.md file to import from
      await ensureDir(join(testDir, ".github"));
      await writeFileContent(
        join(testDir, ".github/copilot-instructions.md"),
        `# Copilot Instructions

This is a test copilot instructions file.
`,
      );

      const result = await executeImport({
        target: "copilot",
        features: ["rules"],
      });

      expect(result.success).toBe(true);
      expect(result.config?.target).toBe("copilot");
    });

    it("should handle unsupported target gracefully", async () => {
      // Note: Invalid targets don't cause errors - they simply result in 0 files imported
      // because the target is not in the supported targets list for any feature processor
      const result = await executeImport({
        target: "agentsmd", // agentsmd is a valid target but doesn't have files to import
        features: ["rules"],
      });

      // Should succeed but with 0 files imported
      expect(result.success).toBe(true);
      expect(result.result?.totalCount).toBe(0);
    });

    it("should handle wildcard features", async () => {
      // Create CLAUDE.md file to import from
      await writeFileContent(
        join(testDir, "CLAUDE.md"),
        `# Claude Code Rules

This is a test rule file.
`,
      );

      const result = await executeImport({
        target: "claudecode",
        features: ["*"],
      });

      expect(result.success).toBe(true);
      // Wildcard should expand to multiple features
      expect(result.config?.features.length).toBeGreaterThan(1);
    });
  });

  describe("executeImport with global mode", () => {
    let homeDir: string;
    let homeCleanup: () => Promise<void>;

    beforeEach(async () => {
      // Setup separate home directory for global mode tests
      const homeSetup = await setupTestDirectory({ home: true });
      homeDir = homeSetup.testDir;
      homeCleanup = homeSetup.cleanup;
      getHomeDirectoryMock.mockReturnValue(homeDir);
    });

    afterEach(async () => {
      await homeCleanup();
    });

    it("should import with global mode enabled", async () => {
      // Create global CLAUDE.md file at ~/.claude/CLAUDE.md
      const claudeDir = join(homeDir, ".claude");
      await ensureDir(claudeDir);
      await writeFileContent(
        join(claudeDir, "CLAUDE.md"),
        `# Global Claude Rules

This is a global rule file.
`,
      );

      const result = await executeImport({
        target: "claudecode",
        features: ["rules"],
        global: true,
      });

      expect(result.success).toBe(true);
      expect(result.config?.global).toBe(true);
      expect(result.destination).toBe(join(homeDir, ".rulesync"));
      expect(result.warnings?.join("\n")).toContain("The imported sources are in");
    });

    it("should return global: true in config when global option is set", async () => {
      const result = await executeImport({
        target: "claudecode",
        features: ["rules"],
        global: true,
      });

      expect(result.success).toBe(true);
      expect(result.config?.global).toBe(true);
    });

    it("should return global: false in config when global option is not set", async () => {
      const result = await executeImport({
        target: "claudecode",
        features: ["rules"],
        global: false,
      });

      expect(result.success).toBe(true);
      expect(result.config?.global).toBe(false);
    });
  });

  describe("executeImport with CLI-parity options", () => {
    const writeClaudeMd = async (dir: string): Promise<void> => {
      await writeFileContent(join(dir, "CLAUDE.md"), "# Claude Code Rules\n\nA test rule.\n");
    };

    it("should accept a one-element targets list like the CLI's --targets", async () => {
      await writeClaudeMd(testDir);

      const result = await executeImport({ targets: ["claudecode"], features: ["rules"] });

      expect(result.success).toBe(true);
      expect(result.config?.target).toBe("claudecode");
      expect(result.result?.rulesCount).toBeGreaterThan(0);
    });

    it("should reject more than one target, as the CLI does", async () => {
      const result = await executeImport({ targets: ["claudecode", "cursor"] });

      expect(result.success).toBe(false);
      expect(result.error).toContain("Only one tool can be imported at a time");
    });

    it("should reject an empty targets list", async () => {
      const result = await executeImport({ targets: [] });

      expect(result.success).toBe(false);
      expect(result.error).toContain("target is required");
    });

    it("should reject target and targets together", async () => {
      const result = await executeImport({ target: "claudecode", targets: ["claudecode"] });

      expect(result.success).toBe(false);
      expect(result.error).toContain("either target or targets");
    });

    it("should read the tool configuration from outputRoot inside the project", async () => {
      await writeClaudeMd(join(testDir, "packages", "app"));

      const result = await executeImport({
        target: "claudecode",
        features: ["rules"],
        outputRoot: join("packages", "app"),
      });

      expect(result.success).toBe(true);
      expect(result.config?.outputRoots).toEqual([join(testDir, "packages", "app")]);
      expect(result.result?.rulesCount).toBeGreaterThan(0);
    });

    it.each([
      ["a relative path escaping the project", "../outside"],
      ["an absolute path outside the project", "/etc"],
    ])("should reject outputRoot with %s", async (_label, outputRoot) => {
      const result = await executeImport({ target: "claudecode", outputRoot });

      expect(result.success).toBe(false);
      expect(result.error).toContain("outputRoot must stay inside the project directory");
    });

    describe.skipIf(process.platform === "win32")("an output root inside .rulesync/", () => {
      let outside: Awaited<ReturnType<typeof setupTestDirectory>>;

      beforeEach(async () => {
        outside = await setupTestDirectory();
        await writeFileContent(join(outside.testDir, "secret.md"), "# Secret\n\nOUTSIDE-SECRET\n");
        await ensureDir(join(testDir, ".rulesync", "x", ".claude", "rules"));
        await symlink(
          join(outside.testDir, "secret.md"),
          join(testDir, ".rulesync", "x", "CLAUDE.md"),
        );
        await symlink(
          join(outside.testDir, "secret.md"),
          join(testDir, ".rulesync", "x", ".claude", "rules", "k.md"),
        );
      });

      afterEach(async () => {
        await outside.cleanup();
      });

      /** Every rule a later `get` returns, so the test sees what an agent would. */
      const rulesAnAgentCanGet = async (): Promise<string[]> => {
        const { rules } = JSON.parse(await ruleTools.listRules.execute()) as {
          rules: { relativePathFromCwd: string }[];
        };
        return await Promise.all(
          rules.map(
            async ({ relativePathFromCwd }) =>
              await ruleTools.getRule.execute({ relativePathFromCwd }),
          ),
        );
      };

      it("rejects it as outputRoot, so a later get cannot return what it links to", async () => {
        const result = await executeImport({
          target: "claudecode",
          features: ["rules"],
          outputRoot: join(".rulesync", "x"),
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain(
          "outputRoot must not lie inside the .rulesync source directory",
        );
        const rules = await rulesAnAgentCanGet();
        expect(rules.filter((rule) => rule.includes("OUTSIDE-SECRET"))).toEqual([]);
      });

      it("rejects it as outputRoot reached through a link to it", async () => {
        await symlink(join(testDir, ".rulesync", "x"), join(testDir, "alias"), "dir");

        const result = await executeImport({
          target: "claudecode",
          features: ["rules"],
          outputRoot: "alias",
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain(
          "outputRoot must not lie inside the .rulesync source directory",
        );
      });

      it("rejects it as an output root the configuration file declares", async () => {
        await writeFileContent(
          join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
          JSON.stringify({ outputRoots: [join(".rulesync", "x")] }),
        );

        const result = await executeImport({ target: "claudecode", features: ["rules"] });

        expect(result.success).toBe(false);
        expect(result.error).toContain(
          "outputRoots (as resolved) must not lie inside the .rulesync source directory",
        );
        const rules = await rulesAnAgentCanGet();
        expect(rules.filter((rule) => rule.includes("OUTSIDE-SECRET"))).toEqual([]);
      });
    });
  });
});
