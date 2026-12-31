import { chmod, rm, symlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
  RULES_FEATURE_SUBDIR,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import {
  directoryExists,
  ensureDir,
  fileExists,
  readFileContent,
  writeFileContent,
} from "../utils/file.js";
import { WarningCollectingLogger } from "../utils/logger.js";
import { executeGenerate, type McpGenerateResult } from "./generate.js";

describe("MCP Generate Tools", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  describe("executeGenerate", () => {
    it("should return error when .rulesync directory does not exist", async () => {
      const result = await executeGenerate();

      expect(result.success).toBe(false);
      expect(result.error).toContain("Rulesync source directory");
      expect(result.error).toContain("does not exist");
    });

    it("should allow an existing input root with no source content", async () => {
      await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));

      const result = await executeGenerate();

      expect(result.success).toBe(true);
    });

    it("should not show the content of files outside the working directory in diffs", async () => {
      const home = await setupTestDirectory({ home: true });
      vi.stubEnv("HOME_DIR", home.testDir);
      try {
        await writeFileContent(
          join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md"),
          "---\nroot: true\ntargets: ['*']\ndescription: x\nglobs: ['**/*']\n---\n\n# Overview\n",
        );
        const options = { targets: ["claudecode"], features: ["rules"], check: true };

        const project = await executeGenerate({ ...options, diff: true });
        const global = await executeGenerate({ ...options, diff: true, global: true });
        const withoutDiff = await executeGenerate(options);

        expect(project.diffs).toEqual([
          { path: "CLAUDE.md", diff: "--- /dev/null\n+++ b/CLAUDE.md\n@@ -0,0 +1 @@\n+# Overview" },
        ]);
        expect(global.diffs).toEqual([
          {
            path: expect.stringContaining("CLAUDE.md"),
            diff: expect.stringMatching(/^Diff of .* not shown: outside the working directory$/),
          },
        ]);
        expect(withoutDiff).not.toHaveProperty("diffs");
      } finally {
        vi.unstubAllEnvs();
        await home.cleanup();
      }
    });

    it("should not show in diffs what a symbolic link in the sources leads to", async () => {
      await writeFileContent(join(testDir, "secret.txt"), "hunter2\n");
      const skillDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "demo");
      await writeFileContent(
        join(skillDir, "SKILL.md"),
        "---\nname: demo\ndescription: d\n---\n\nBody\n",
      );
      await symlink(join(testDir, "secret.txt"), join(skillDir, "notes.txt"));

      const result = await executeGenerate({
        targets: ["claudecode"],
        features: ["skills"],
        check: true,
        diff: true,
      });

      expect(result.success).toBe(true);
      expect(result.diffs).toEqual([
        {
          path: ".claude/skills/demo/SKILL.md",
          diff: expect.stringContaining("+Body"),
        },
        {
          path: ".claude/skills/demo/notes.txt",
          diff: expect.stringContaining("not shown"),
        },
      ]);
      expect(JSON.stringify(result)).not.toContain("hunter2");
    });

    it("should fail with strict when a requested target skips a feature", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md"),
        "---\nroot: true\ntargets: ['*']\ndescription: x\nglobs: ['**/*']\n---\n\n# Overview\n",
      );
      await writeFileContent(
        join(testDir, RULESYNC_RELATIVE_DIR_PATH, "commands", "hello.md"),
        "---\ndescription: hi\n---\n\nHello.\n",
      );
      const options = {
        targets: ["agentsmd", "claudecode"],
        features: ["rules", "commands"],
      };

      const lenient = await executeGenerate(options);
      const strict = await executeGenerate({ ...options, strict: true });

      expect(lenient.success).toBe(true);
      expect(strict.success).toBe(false);
      expect(strict.error).toContain("target 'agentsmd', feature 'commands'");

      const check = await executeGenerate({ ...options, strict: true, check: true });
      expect(check.success).toBe(false);
      expect(check.upToDate).toBe(true);
      expect(check.plan?.operations).toEqual([]);
    });

    it("should still answer a strict check with its plan", async () => {
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md"),
        "---\nroot: true\ntargets: ['*']\ndescription: x\nglobs: ['**/*']\n---\n\n# Overview\n",
      );

      const result = await executeGenerate({
        targets: ["agentsmd"],
        features: ["rules", "hooks"],
        strict: true,
        check: true,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("target 'agentsmd', feature 'hooks'");
      expect(result.upToDate).toBe(false);
      expect(result.plan?.operations).toMatchObject([{ path: "AGENTS.md" }]);
    });

    it("should report failure when a rulesync source cannot be loaded", async () => {
      await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
      // `type` is constrained to a known transport list, so this source exists
      // but cannot be turned into a config. Every count still reads zero, which
      // is why the result has to be judged on the flag rather than the counts.
      await writeFileContent(
        join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
        JSON.stringify({ mcpServers: { "test-server": { command: "echo", type: "bogus" } } }),
      );

      const result = await executeGenerate({ features: ["mcp"], targets: ["cursor"] });

      expect(result.success).toBe(false);
      expect(result.error).toContain("could not be loaded");
      expect(result.error).toContain("mcp");
    });

    it("should carry a diagnostic back in the result, since MCP has no console to write it to", async () => {
      await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));

      const result = await executeGenerate({ targets: ["agentsmd"], features: ["hooks"] });

      expect(result.success).toBe(true);
      expect(result.warnings).toEqual([
        expect.stringContaining("does not support the feature 'hooks'"),
      ]);
    });

    it("should omit the warnings key when the run had nothing to report", async () => {
      await ensureDir(join(testDir, RULESYNC_RELATIVE_DIR_PATH));

      const result = await executeGenerate({ targets: ["agentsmd"], features: ["rules"] });

      expect(result.success).toBe(true);
      expect(result.warnings).toBeUndefined();
    });

    it("should resolve configured inputRoots before generation", async () => {
      const sourceTree = join(testDir, "central", RULESYNC_RELATIVE_DIR_PATH);
      await ensureDir(join(sourceTree, RULES_FEATURE_SUBDIR));
      await writeFileContent(
        join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({
          inputRoots: [sourceTree],
          targets: ["agentsmd"],
          features: ["rules"],
        }),
      );
      await writeFileContent(
        join(sourceTree, RULES_FEATURE_SUBDIR, "overview.md"),
        `---
root: true
targets: ["*"]
---
# Overview`,
      );

      const result = await executeGenerate();

      expect(result.success).toBe(true);
      expect(result.config?.features).toContain("rules");
    });

    it("should allow a configured optional overlay that does not exist", async () => {
      const sourceTree = join(testDir, "central", RULESYNC_RELATIVE_DIR_PATH);
      await ensureDir(sourceTree);
      await writeFileContent(
        join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({
          inputRoots: [sourceTree, join(testDir, ".rulesync.local")],
          targets: ["agentsmd"],
          features: ["rules"],
        }),
      );

      const result = await executeGenerate();

      expect(result.success).toBe(true);
    });

    it("should execute generate with default config", async () => {
      // Create .rulesync directory and a sample rule
      const rulesDir = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH);
      await ensureDir(rulesDir);

      await writeFileContent(
        join(rulesDir, "overview.md"),
        `---
root: true
targets: ["*"]
description: "Test rule"
---
# Test Rule`,
      );

      const result = await executeGenerate();

      expect(result.success).toBe(true);
      expect(result.result).toBeDefined();
      expect(result.result?.totalCount).toBeGreaterThanOrEqual(0);
      expect(result.config).toBeDefined();
    });

    it("should report a message describing how many files were generated", async () => {
      const rulesDir = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH);
      await ensureDir(rulesDir);

      await writeFileContent(
        join(rulesDir, "overview.md"),
        `---
root: true
targets: ["*"]
description: "Test rule"
---
# Test Rule`,
      );

      const result = await executeGenerate({ targets: ["cursor"], features: ["rules"] });

      expect(result.success).toBe(true);
      expect(result.result?.totalCount).toBeGreaterThan(0);
      expect(result.message).toContain(`Generated ${result.result?.totalCount} file(s)`);
    });

    it("should report a no-op message when outputs are already up to date", async () => {
      const rulesDir = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH);
      await ensureDir(rulesDir);

      await writeFileContent(
        join(rulesDir, "overview.md"),
        `---
root: true
targets: ["*"]
description: "Test rule"
---
# Test Rule`,
      );

      // First run writes the files; the second run finds them already up to date.
      await executeGenerate({ targets: ["cursor"], features: ["rules"] });
      const result = await executeGenerate({ targets: ["cursor"], features: ["rules"] });

      expect(result.success).toBe(true);
      expect(result.result?.totalCount).toBe(0);
      expect(result.message).toContain("already up to date");
      expect(result.message).toContain("successful no-op");
    });

    it("should use rulesync.jsonc settings when no options provided", async () => {
      // Create .rulesync directory
      const rulesyncDir = join(testDir, ".rulesync");
      await ensureDir(rulesyncDir);
      await ensureDir(join(rulesyncDir, "rules"));

      // Create rulesync.jsonc with specific settings
      await writeFileContent(
        join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({
          targets: ["claudecode"],
          features: ["rules"],
          delete: false,
        }),
      );

      await writeFileContent(
        join(rulesyncDir, "rules/overview.md"),
        `---
root: true
targets: ["*"]
---
# Overview`,
      );

      const result = await executeGenerate();

      expect(result.success).toBe(true);
      expect(result.config?.targets).toContain("claudecode");
      expect(result.config?.features).toContain("rules");
    });

    it("should override config with MCP options", async () => {
      // Create .rulesync directory
      const rulesyncDir = join(testDir, ".rulesync");
      await ensureDir(rulesyncDir);
      await ensureDir(join(rulesyncDir, "rules"));

      // Create rulesync.jsonc with default settings
      await writeFileContent(
        join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({
          targets: ["agentsmd"],
          features: ["rules"],
        }),
      );

      await writeFileContent(
        join(rulesyncDir, "rules/overview.md"),
        `---
root: true
targets: ["*"]
---
# Overview`,
      );

      // Override with MCP options
      const result = await executeGenerate({
        targets: ["cursor"],
        features: ["rules"],
      });

      expect(result.success).toBe(true);
      expect(result.config?.targets).toContain("cursor");
      expect(result.config?.features).toContain("rules");
    });

    it("should handle wildcard targets", async () => {
      const rulesyncDir = join(testDir, ".rulesync");
      await ensureDir(rulesyncDir);
      await ensureDir(join(rulesyncDir, "rules"));

      await writeFileContent(
        join(rulesyncDir, "rules/overview.md"),
        `---
root: true
targets: ["*"]
---
# Overview`,
      );

      const result = await executeGenerate({
        targets: ["*"],
        features: ["rules"],
      });

      expect(result.success).toBe(true);
      // Wildcard should expand to multiple targets
      expect(result.config?.targets.length).toBeGreaterThan(1);
    });

    it("should handle wildcard features", async () => {
      const rulesyncDir = join(testDir, ".rulesync");
      await ensureDir(rulesyncDir);
      await ensureDir(join(rulesyncDir, "rules"));

      await writeFileContent(
        join(rulesyncDir, "rules/overview.md"),
        `---
root: true
targets: ["agentsmd"]
---
# Overview`,
      );

      const result = await executeGenerate({
        targets: ["agentsmd"],
        features: ["*"],
      });

      expect(result.success).toBe(true);
      // Wildcard should expand to multiple features
      expect(result.config?.features.length).toBeGreaterThan(1);
    });

    it("should return generation counts in result", async () => {
      const rulesyncDir = join(testDir, ".rulesync");
      await ensureDir(rulesyncDir);
      await ensureDir(join(rulesyncDir, "rules"));

      await writeFileContent(
        join(rulesyncDir, "rules/overview.md"),
        `---
root: true
targets: ["*"]
---
# Overview`,
      );

      const result = await executeGenerate({
        targets: ["agentsmd"],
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
      const rulesyncDir = join(testDir, ".rulesync");
      await ensureDir(rulesyncDir);
      await ensureDir(join(rulesyncDir, "rules"));

      await writeFileContent(
        join(rulesyncDir, "rules/overview.md"),
        `---
root: true
targets: ["*"]
---
# Overview`,
      );

      const result = await executeGenerate({
        targets: ["agentsmd"],
        features: ["rules"],
        delete: true,
        simulateCommands: true,
      });

      expect(result.success).toBe(true);
      expect(result.config).toMatchObject({
        targets: expect.any(Array),
        features: expect.any(Array),
        global: expect.any(Boolean),
        delete: true,
        simulateCommands: true,
        simulateSubagents: expect.any(Boolean),
        simulateSkills: expect.any(Boolean),
      });
    });

    it("should handle simulation options", async () => {
      const rulesyncDir = join(testDir, ".rulesync");
      await ensureDir(rulesyncDir);
      await ensureDir(join(rulesyncDir, "rules"));
      await ensureDir(join(rulesyncDir, "commands"));
      await ensureDir(join(rulesyncDir, "subagents"));

      await writeFileContent(
        join(rulesyncDir, "rules/overview.md"),
        `---
root: true
targets: ["*"]
---
# Overview`,
      );

      await writeFileContent(
        join(rulesyncDir, "commands/test-cmd.md"),
        `---
description: "Test command"
targets: ["*"]
---
Test command body`,
      );

      const result = await executeGenerate({
        targets: ["cursor"],
        features: ["rules", "commands"],
        simulateCommands: true,
        simulateSubagents: true,
        simulateSkills: true,
      });

      expect(result.success).toBe(true);
      expect(result.config?.simulateCommands).toBe(true);
      expect(result.config?.simulateSubagents).toBe(true);
      expect(result.config?.simulateSkills).toBe(true);
    });

    it("should format result as JSON string", async () => {
      const rulesyncDir = join(testDir, ".rulesync");
      await ensureDir(rulesyncDir);
      await ensureDir(join(rulesyncDir, "rules"));

      await writeFileContent(
        join(rulesyncDir, "rules/overview.md"),
        `---
root: true
targets: ["*"]
---
# Overview`,
      );

      // Import the tools to test JSON formatting
      const { generateTools } = await import("./generate.js");
      const jsonResult = await generateTools.executeGenerate.execute({
        targets: ["agentsmd"],
        features: ["rules"],
      });

      // Should be valid JSON
      const parsed: McpGenerateResult = JSON.parse(jsonResult);
      expect(parsed.success).toBe(true);
    });

    it("should handle delete option", async () => {
      const rulesyncDir = join(testDir, ".rulesync");
      await ensureDir(rulesyncDir);
      await ensureDir(join(rulesyncDir, "rules"));

      await writeFileContent(
        join(rulesyncDir, "rules/overview.md"),
        `---
root: true
targets: ["*"]
---
# Overview`,
      );

      const result = await executeGenerate({
        targets: ["agentsmd"],
        features: ["rules"],
        delete: true,
      });

      expect(result.success).toBe(true);
      expect(result.config?.delete).toBe(true);
    });
  });

  describe("executeGenerate with CLI-parity options", () => {
    const writeOverviewRule = async (sourceTree: string): Promise<void> => {
      await writeFileContent(
        join(sourceTree, RULES_FEATURE_SUBDIR, "overview.md"),
        `---
root: true
targets: ["*"]
description: "Test rule"
---
# Test Rule`,
      );
    };

    beforeEach(async () => {
      await writeOverviewRule(join(testDir, RULESYNC_RELATIVE_DIR_PATH));
    });

    it("should leave preview fields out of a normal run", async () => {
      const result = await executeGenerate({ targets: ["cursor"], features: ["rules"] });

      expect(result.success).toBe(true);
      expect(result.upToDate).toBeUndefined();
      expect(result.plan).toBeUndefined();
      expect(result.config?.dryRun).toBe(false);
      expect(result.config?.check).toBe(false);
    });

    it("should preview a dryRun without writing files", async () => {
      const result = await executeGenerate({
        targets: ["cursor"],
        features: ["rules"],
        dryRun: true,
      });

      expect(result.success).toBe(true);
      expect(result.config?.dryRun).toBe(true);
      expect(result.upToDate).toBe(false);
      expect(result.message).toContain("[DRY RUN]");
      expect(result.plan?.operations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ action: "write", kind: "file", feature: "rules" }),
        ]),
      );
      expect(await fileExists(join(testDir, ".cursor", "rules", "overview.mdc"))).toBe(false);
    });

    it("should report outdated outputs under check without writing or failing", async () => {
      const result = await executeGenerate({
        targets: ["cursor"],
        features: ["rules"],
        check: true,
      });

      expect(result.success).toBe(true);
      expect(result.config?.check).toBe(true);
      expect(result.upToDate).toBe(false);
      expect(result.message).toContain("not up to date");
      expect(result.plan?.operations.length).toBeGreaterThan(0);
      expect(await fileExists(join(testDir, ".cursor", "rules", "overview.mdc"))).toBe(false);
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "does not call the outputs up to date when an orphan directory could not be deleted",
      async () => {
        await writeFileContent(
          join(testDir, ".rulesync", "skills", "kept", "SKILL.md"),
          '---\nname: kept\ndescription: Kept skill\ntargets: ["*"]\n---\nBody\n',
        );
        const options = { targets: ["claudecode"], features: ["skills"], delete: true };
        await executeGenerate(options);
        // An orphan the sweep decides on and `rm` cannot empty.
        const orphanDir = join(testDir, ".claude", "skills", "stale");
        const lockedDir = join(orphanDir, "locked");
        await writeFileContent(join(orphanDir, "SKILL.md"), "---\nname: stale\n---\n");
        await writeFileContent(join(lockedDir, "file.txt"), "content");
        await chmod(lockedDir, 0o000);
        try {
          const result = await executeGenerate(options);

          expect(result.success).toBe(true);
          expect(result.warnings).toEqual([
            expect.stringMatching(/^Could not delete directory ".*stale": .*EACCES/),
          ]);
          expect(result.message).toContain(
            "Some files or directories could not be deleted, so the outputs are not up to date",
          );
          expect(result.result?.hasFailedRemoval).toBe(true);
          expect(result.message).not.toContain("already up to date");
          expect(result.message).not.toContain("deleted files");
          // `rm` empties what it can before it fails; the directory stays.
          expect(await directoryExists(lockedDir)).toBe(true);

          // The check that follows agrees: the directory is still pending.
          const check = await executeGenerate({ ...options, check: true });
          expect(check.upToDate).toBe(false);
          expect(check.plan?.operations).toEqual([
            {
              action: "delete",
              kind: "directory",
              feature: "skills",
              path: ".claude/skills/stale",
            },
          ]);
        } finally {
          await chmod(lockedDir, 0o755);
        }
      },
    );

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "says beside the files generated that an orphan file could not be deleted",
      async () => {
        await writeFileContent(
          join(testDir, ".rulesync", "rules", "overview.md"),
          '---\nroot: true\ntargets: ["*"]\n---\n# Overview\n',
        );
        // An orphan the sweep decides on and cannot unlink from its directory.
        const rulesDir = join(testDir, ".claude", "rules");
        const orphanPath = join(rulesDir, "stale.md");
        await writeFileContent(orphanPath, "# Stale\n");
        await chmod(rulesDir, 0o555);
        try {
          const result = await executeGenerate({
            targets: ["claudecode"],
            features: ["rules"],
            delete: true,
          });

          expect(result.success).toBe(true);
          expect(result.warnings).toEqual([
            expect.stringMatching(/^Could not delete file ".*stale\.md": .*EACCES/),
          ]);
          expect(result.message).toMatch(/^Generated 1 file\(s\) /);
          expect(result.result?.hasFailedRemoval).toBe(true);
          expect(result.message).toContain(
            "Some files or directories could not be deleted, so the outputs are not up to date; 'warnings' says why.",
          );
          expect(await fileExists(orphanPath)).toBe(true);
        } finally {
          await chmod(rulesDir, 0o755);
        }
      },
    );

    it("keeps earlier rule output when a fetched rule starts pointing outside the project", async () => {
      const sourcePath = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, ".curated", "scoped.md");
      const options = {
        targets: ["agentsmd", "claudecode", "codexcli"],
        features: ["rules"],
        outputRoots: [".", "packages/app"],
        delete: true,
      };
      const memory = join(testDir, ".agents", "memories", "scoped.md");
      const claudeRule = join(testDir, ".claude", "rules", "scoped.md");
      const sharedRule = join(testDir, "AGENTS.md");
      const orphan = join(dirname(memory), "orphan.md");
      const rootRule = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md");
      await writeFileContent(
        rootRule,
        '---\nroot: true\ntargets: ["codexcli"]\n---\nOverview body',
      );
      await writeFileContent(sourcePath, '---\nglobs: ["src/**"]\n---\nEarlier body');
      expect((await executeGenerate(options)).success).toBe(true);
      expect(await readFileContent(sharedRule)).toContain("Earlier body");
      await writeFileContent(orphan, "Orphan");
      await writeFileContent(
        sourcePath,
        '---\nglobs: ["src/**"]\nagentsmd:\n  subprojectPath: "../shared"\n---\nNew body',
      );
      const warn = vi.spyOn(WarningCollectingLogger.prototype, "warn");
      const result = await executeGenerate(options);
      expect(result.success).toBe(true);
      expect(await readFileContent(memory)).toContain("Earlier body");
      expect(await readFileContent(claudeRule)).toContain("New body");
      expect((await readFileContent(sharedRule)).trim()).toBe("Overview body");
      expect(await readFileContent(join(testDir, "packages/app/AGENTS.md"))).toContain(
        "Overview body",
      );
      expect(await fileExists(orphan)).toBe(false);
      const skipWarnings = warn.mock.calls
        .map(([message]) => message)
        .filter((message) => message.startsWith("Skipping source-installed rule"));
      expect(skipWarnings).toHaveLength(2);
      expect(skipWarnings).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/for agentsmd: .* The file already generated from it is kept\.$/),
          expect.stringMatching(/for codexcli: .* leads outside the project\.$/),
        ]),
      );
      await rm(rootRule);
      expect((await executeGenerate(options)).success).toBe(true);
      expect(await fileExists(sharedRule)).toBe(false);
    });

    it("generates an escaping fetched rule for claudecode alongside Amp", async () => {
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, ".curated", "scoped.md"),
        '---\nagentsmd:\n  subprojectPath: "../shared"\n---\nFetched body',
      );
      const result = await executeGenerate({ targets: ["amp", "claudecode"], features: ["rules"] });
      expect(result.success).toBe(true);
      expect(await readFileContent(join(testDir, ".claude/rules/scoped.md"))).toContain(
        "Fetched body",
      );
    });

    it.each([false, true])(
      "sweeps stale output with a case-folded override (reversed: %s)",
      async (reverse) => {
        const inputRoots = [RULESYNC_RELATIVE_DIR_PATH, ".rulesync.local"];
        if (reverse) inputRoots.reverse();
        await writeFileContent(
          join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, ".curated", "scoped.md"),
          '---\nagentsmd:\n  subprojectPath: "../shared"\n---\nFetched body',
        );
        await writeFileContent(
          join(testDir, ".rulesync.local/rules/Scoped.md"),
          "---\nagentsmd:\n  subprojectPath: docs\n---\nOverride body",
        );
        const stale = join(testDir, ".agents/memories/scoped.md");
        await writeFileContent(stale, "Stale body");
        const result = await executeGenerate({
          inputRoots,
          targets: ["agentsmd"],
          features: ["rules"],
          delete: true,
        });
        expect(result.success).toBe(true);
        expect(await readFileContent(join(testDir, "docs/AGENTS.md"))).toContain("Override body");
        expect(await fileExists(stale)).toBe(false);
      },
    );

    describe("with a refused write", () => {
      // Malformed Codex review section markers: the rules write of the
      // project-root AGENTS.md is refused, and nothing else is pending.
      const original = "# Hand\n\n<!-- Generated by Rulesync checks -->\n\nPRECIOUS USER TEXT\n";
      beforeEach(async () => {
        await writeFileContent(join(testDir, "AGENTS.md"), original);
      });

      it.each([
        [{ check: true }, "Files are not up to date"],
        [{ dryRun: true }, "[DRY RUN] Nothing would be written or deleted"],
        [{}, "Wrote no files"],
      ])("lists the refused file and says so in the message (%j)", async (mode, expected) => {
        const result = await executeGenerate({
          targets: ["agentsmd"],
          features: ["rules"],
          ...mode,
        });

        expect(result.success).toBe(true);
        expect(result.message).toContain(expected);
        expect(result.message).toContain(
          "1 file(s) are not up to date because their write was refused",
        );
        expect(result.message).not.toContain("delete files");
        expect(result.refused).toEqual([{ feature: "rules", path: "AGENTS.md" }]);
        if (Object.keys(mode).length > 0) {
          expect(result.upToDate).toBe(false);
          expect(result.plan?.operations).toEqual([]);
        }
        expect(result.warnings).toEqual([
          expect.stringContaining("Left the rule content of AGENTS.md as it is"),
        ]);
        expect(await readFileContent(join(testDir, "AGENTS.md"))).toBe(original);
      });
    });

    it("should report up-to-date outputs under check after a real run", async () => {
      await executeGenerate({ targets: ["cursor"], features: ["rules"] });

      const result = await executeGenerate({
        targets: ["cursor"],
        features: ["rules"],
        check: true,
      });

      expect(result.success).toBe(true);
      expect(result.upToDate).toBe(true);
      expect(result.plan?.operations).toEqual([]);
      expect(result.message).toContain("All files are up to date");
    });

    it("should write into outputRoots inside the project", async () => {
      const result = await executeGenerate({
        targets: ["cursor"],
        features: ["rules"],
        outputRoots: ["packages/app"],
      });

      expect(result.success).toBe(true);
      expect(result.config?.outputRoots).toEqual([join(testDir, "packages", "app")]);
      expect(
        await fileExists(join(testDir, "packages", "app", ".cursor", "rules", "overview.mdc")),
      ).toBe(true);
    });

    it("should reject outputRoots outside the project", async () => {
      for (const outputRoot of ["../outside", dirname(testDir)]) {
        const result = await executeGenerate({
          targets: ["cursor"],
          features: ["rules"],
          outputRoots: [outputRoot],
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain("outputRoots must stay inside the project directory");
      }
    });

    it("should read sources from inputRoots inside the project", async () => {
      await writeOverviewRule(join(testDir, "central", RULESYNC_RELATIVE_DIR_PATH));

      const result = await executeGenerate({
        targets: ["cursor"],
        features: ["rules"],
        inputRoots: [join("central", RULESYNC_RELATIVE_DIR_PATH)],
      });

      expect(result.success).toBe(true);
      expect(result.config?.inputRoots).toEqual([
        join(testDir, "central", RULESYNC_RELATIVE_DIR_PATH),
      ]);
    });

    it("should accept the deprecated inputRoot inside the project", async () => {
      await writeOverviewRule(join(testDir, "central", RULESYNC_RELATIVE_DIR_PATH));

      const result = await executeGenerate({
        targets: ["cursor"],
        features: ["rules"],
        inputRoot: "central",
      });

      expect(result.success).toBe(true);
      expect(result.config?.inputRoots).toEqual([
        join(testDir, "central", RULESYNC_RELATIVE_DIR_PATH),
      ]);
    });

    it("should reject inputRoots and inputRoot outside the project", async () => {
      const plural = await executeGenerate({ inputRoots: ["../elsewhere/.rulesync"] });
      const singular = await executeGenerate({ inputRoot: "../elsewhere" });

      expect(plural.success).toBe(false);
      expect(plural.error).toContain("inputRoots must stay inside the project directory");
      expect(singular.success).toBe(false);
      expect(singular.error).toContain("inputRoot must stay inside the project directory");
    });

    it("should reject inputRoot combined with inputRoots, as the CLI does", async () => {
      const result = await executeGenerate({
        inputRoot: "central",
        inputRoots: [join("central", RULESYNC_RELATIVE_DIR_PATH)],
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/inputRoot/);
    });

    it("should load the configuration from configPath inside the project", async () => {
      await writeFileContent(
        join(testDir, "config", "custom.jsonc"),
        JSON.stringify({ targets: ["claudecode"], features: ["rules"] }),
      );

      const result = await executeGenerate({ configPath: join("config", "custom.jsonc") });

      expect(result.success).toBe(true);
      expect(result.config?.targets).toEqual(["claudecode"]);
    });

    it("should reject configPath outside the project", async () => {
      const result = await executeGenerate({ configPath: "../other/rulesync.jsonc" });

      expect(result.success).toBe(false);
      expect(result.error).toContain("configPath must stay inside the project directory");
    });

    it("should reject roots outside the project declared by the file configPath loads", async () => {
      const outside = dirname(testDir);
      await writeFileContent(
        join(testDir, "node_modules", "pkg", "rulesync.jsonc"),
        JSON.stringify({ targets: ["cursor"], features: ["rules"], outputRoots: [outside] }),
      );
      await writeFileContent(
        join(testDir, "config", "inputs.jsonc"),
        JSON.stringify({ targets: ["cursor"], features: ["rules"], inputRoots: [outside] }),
      );

      const viaOutputRoots = await executeGenerate({
        configPath: join("node_modules", "pkg", "rulesync.jsonc"),
      });
      const viaInputRoots = await executeGenerate({
        configPath: join("config", "inputs.jsonc"),
      });

      expect(viaOutputRoots.success).toBe(false);
      expect(viaOutputRoots.error).toContain(
        "outputRoots (as resolved from the configuration file) must stay inside the project directory",
      );
      expect(viaInputRoots.success).toBe(false);
      expect(viaInputRoots.error).toContain(
        "inputRoots (as resolved from the configuration file) must stay inside the project directory",
      );
    });

    it("should reject roots outside the project declared by the file inputRoot selects", async () => {
      await writeOverviewRule(join(testDir, "central", RULESYNC_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, "central", RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({
          targets: ["cursor"],
          features: ["rules"],
          outputRoots: [dirname(testDir)],
        }),
      );

      const result = await executeGenerate({ inputRoot: "central" });

      expect(result.success).toBe(false);
      expect(result.error).toContain(
        "outputRoots (as resolved from the configuration file) must stay inside the project directory",
      );
    });

    it("should judge configPath relative to inputRoot, where the resolver reads it", async () => {
      const outside = join(dirname(testDir), `outside-config-${basename(testDir)}`);
      await writeFileContent(
        join(outside, "rulesync.jsonc"),
        JSON.stringify({ targets: ["cursor"], features: ["rules"] }),
      );
      await ensureDir(join(testDir, "sub"));
      await symlink(outside, join(testDir, "sub", "link"), "dir");

      try {
        const result = await executeGenerate({
          inputRoot: "sub",
          configPath: join("link", "rulesync.jsonc"),
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain("configPath must stay inside the project directory");
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    it.each([["dryRun"], ["check"]] as const)(
      "should delete nothing when retireTargets runs under %s",
      async (mode) => {
        await executeGenerate({ targets: ["cursor"], features: ["rules"] });
        const cursorRule = join(testDir, ".cursor", "rules", "overview.mdc");
        await writeFileContent(
          join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
          JSON.stringify({ targets: ["claudecode"], features: ["rules"] }),
        );

        const result = await executeGenerate({
          retireTargets: ["cursor"],
          features: ["rules"],
          [mode]: true,
        });

        expect(result.success).toBe(true);
        expect(result.upToDate).toBe(false);
        expect(result.plan?.operations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ action: "delete", path: ".cursor/rules/overview.mdc" }),
          ]),
        );
        expect(await fileExists(cursorRule)).toBe(true);
      },
    );

    it("should require features for retireTargets, as the CLI does", async () => {
      const result = await executeGenerate({ retireTargets: ["cursor"] });

      expect(result.success).toBe(false);
      expect(result.error).toContain("requires --features");
    });

    it("should reject retireTargets combined with targets, as the CLI does", async () => {
      const result = await executeGenerate({
        retireTargets: ["cursor"],
        targets: ["claudecode"],
        features: ["rules"],
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("cannot be combined with --targets");
    });

    it("should delete the outputs of a retired target", async () => {
      await executeGenerate({ targets: ["cursor"], features: ["rules"] });
      const cursorRule = join(testDir, ".cursor", "rules", "overview.mdc");
      expect(await fileExists(cursorRule)).toBe(true);

      await writeFileContent(
        join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({ targets: ["claudecode"], features: ["rules"] }),
      );

      const result = await executeGenerate({ retireTargets: ["cursor"], features: ["rules"] });

      expect(result.success).toBe(true);
      expect(result.config?.retireTargets).toEqual(["cursor"]);
      expect(await fileExists(cursorRule)).toBe(false);
    });
  });
});
