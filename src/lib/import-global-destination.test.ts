import { readdir, symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ConfigResolver } from "../config/config-resolver.js";
import {
  RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
  RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { RulesProcessor } from "../features/rules/rules-processor.js";
import { SubagentsProcessor } from "../features/subagents/subagents-processor.js";
import { generate } from "../index.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import type { Feature } from "../types/features.js";
import type { ToolTarget } from "../types/tool-targets.js";
import {
  directoryExists,
  ensureDir,
  fileExists,
  removeDirectory,
  writeFileContent,
} from "../utils/file.js";
import { importFromTool } from "./import.js";

/** Runs a global import with the real processors and returns its warnings. */
async function importGlobally(params: { tool: ToolTarget; features: Feature[] }) {
  const logger = createMockLogger();
  const config = await ConfigResolver.resolve({
    targets: [params.tool],
    features: params.features,
    global: true,
  });
  const result = await importFromTool({ config, tool: params.tool, logger });
  return { result, warnings: logger.warn.mock.calls.map(([message]) => String(message)) };
}

describe("global import destination", () => {
  let projectDir: string;
  let homeDir: string;
  let cleanups: (() => Promise<void>)[];

  beforeEach(async () => {
    const project = await setupTestDirectory();
    const home = await setupTestDirectory({ home: true });
    projectDir = project.testDir;
    homeDir = home.testDir;
    cleanups = [project.cleanup, home.cleanup];
    vi.stubEnv("HOME_DIR", homeDir);
    vi.spyOn(process, "cwd").mockReturnValue(projectDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const cleanup of cleanups) await cleanup();
  });

  const matrix = [
    ...RulesProcessor.getToolTargets({ global: true }).map((tool) => ({
      tool,
      feature: "rules" as const,
      sourceDir: RULESYNC_RULES_RELATIVE_DIR_PATH,
    })),
    // Amp's subagents are a generated plugin file that import does not read.
    ...SubagentsProcessor.getToolTargets({ global: true })
      .filter((tool) => tool !== "amp")
      .map((tool) => ({
        tool,
        feature: "subagents" as const,
        sourceDir: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      })),
  ];

  it.each(matrix)(
    "writes $tool $feature only under the home directory",
    async ({ tool, feature, sourceDir }) => {
      const projectSource = join(projectDir, RULESYNC_RELATIVE_DIR_PATH);
      await writeFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md"),
        '---\nroot: true\ntargets: ["*"]\n---\n# Overview\n',
      );
      await writeFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "style.md"),
        '---\nroot: false\ntargets: ["*"]\n---\nUse tabs.\n',
      );
      await writeFileContent(
        join(projectDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
        '---\nname: planner\ntargets: ["*"]\ndescription: Plans\n---\nMake a plan.\n',
      );
      await generate({ targets: [tool], features: [feature], global: true });
      await removeDirectory(projectSource);

      await importGlobally({ tool, features: [feature] });

      expect(await readdir(join(homeDir, sourceDir))).not.toEqual([]);
      expect(await directoryExists(projectSource)).toBe(false);
    },
  );

  describe("warning about the directory generate reads", () => {
    const HINT = "so it does not see them";

    beforeEach(async () => {
      await writeFileContent(join(homeDir, ".claude", "CLAUDE.md"), "# Global\n");
    });

    it("names both directories and how to go on when they differ", async () => {
      const { warnings } = await importGlobally({ tool: "claudecode", features: ["rules"] });

      const warning = warnings.find((message) => message.includes(HINT));
      expect(warning).toContain(`The imported sources go to ${join(homeDir, ".rulesync")}`);
      expect(warning).toContain(`reads ${join(projectDir, ".rulesync")} `);
      // The sources of an ordinary project do not belong in the global output.
      expect(warning).toContain(`\`rulesync generate --global\` from ${homeDir}`);
      expect(warning).not.toContain("--input-roots");
      expect(warning).toContain("deletes the tool files you just imported");
      expect(warning).toContain("--dry-run");
    });

    it.each([{ hasSources: true }, { hasSources: false }])(
      "lists the current sources too in a directory of global sources (existing: $hasSources)",
      async ({ hasSources }) => {
        const own = join(projectDir, ".rulesync");
        const imported = join(homeDir, ".rulesync");
        await writeFileContent(
          join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
          JSON.stringify({ global: true }),
        );
        if (hasSources) await ensureDir(own);

        const { warnings } = await importGlobally({ tool: "claudecode", features: ["rules"] });

        const roots = hasSources ? `"${own}" "${imported}"` : `"${imported}"`;
        expect(warnings.find((message) => message.includes(HINT))).toContain(
          `run \`rulesync generate --global --input-roots ${roots}\` here`,
        );
      },
    );

    it("keeps the files of both directories when the suggested roots are used with delete", async () => {
      await writeFileContent(
        join(projectDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "own.md"),
        '---\nname: own\ntargets: ["*"]\ndescription: Own\n---\nOwn.\n',
      );
      const own = join(homeDir, ".claude", "agents", "own.md");
      const imported = join(homeDir, ".claude", "agents", "imported.md");
      await writeFileContent(imported, "---\nname: imported\ndescription: I\n---\nImported.\n");
      await importGlobally({ tool: "claudecode", features: ["subagents"] });

      await generate({
        targets: ["claudecode"],
        features: ["subagents"],
        global: true,
        delete: true,
        inputRoots: [join(projectDir, ".rulesync"), join(homeDir, ".rulesync")],
      });

      expect(await fileExists(own)).toBe(true);
      expect(await fileExists(imported)).toBe(true);
    });

    it("suggests only --input-roots when the home configuration reads elsewhere", async () => {
      vi.mocked(process.cwd).mockReturnValue(homeDir);
      await writeFileContent(
        join(homeDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({ inputRoots: ["shared"] }),
      );

      const { warnings } = await importGlobally({ tool: "claudecode", features: ["rules"] });

      const warning = warnings.find((message) => message.includes(HINT));
      expect(warning).toContain(`--input-roots "${join(homeDir, ".rulesync")}"`);
      expect(warning).toContain("instead of the current sources");
      expect(warning).not.toContain(`from ${homeDir}`);
    });

    it("warns once per run, and again when the sources were already imported", async () => {
      await writeFileContent(join(homeDir, ".claude", "commands", "a.md"), "Do it.\n");
      const params = { tool: "claudecode" as const, features: ["rules", "commands"] as Feature[] };

      const first = await importGlobally(params);
      const second = await importGlobally(params);

      expect(first.warnings.filter((message) => message.includes(HINT))).toHaveLength(1);
      expect(second.result.rulesCount + second.result.commandsCount).toBe(0);
      expect(second.warnings.filter((message) => message.includes(HINT))).toHaveLength(1);
    });

    it("does not warn when nothing was imported", async () => {
      const { warnings } = await importGlobally({ tool: "codexcli", features: ["rules"] });

      expect(warnings.join("\n")).not.toContain(HINT);
    });

    it("does not warn from the home directory", async () => {
      vi.mocked(process.cwd).mockReturnValue(homeDir);

      const { result, warnings } = await importGlobally({
        tool: "claudecode",
        features: ["rules"],
      });

      expect(result.rulesCount).toBe(1);
      expect(warnings.join("\n")).not.toContain(HINT);
    });

    it("does not warn when the current .rulesync links to the home one", async () => {
      await ensureDir(join(homeDir, ".rulesync"));
      await symlink(
        join(homeDir, ".rulesync"),
        join(projectDir, ".rulesync"),
        process.platform === "win32" ? "junction" : "dir",
      );

      const { result, warnings } = await importGlobally({
        tool: "claudecode",
        features: ["rules"],
      });

      expect(result.rulesCount).toBe(1);
      expect(warnings.join("\n")).not.toContain(HINT);
    });

    it.each([
      { name: "warns when no configured input root is the home one", includeHome: false },
      { name: "does not warn when one configured input root is the home one", includeHome: true },
    ])("$name", async ({ includeHome }) => {
      const shared = join(projectDir, "shared");
      const inputRoots = includeHome ? [shared, join(homeDir, ".rulesync")] : [shared];
      await writeFileContent(
        join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({ inputRoots }),
      );

      const { result, warnings } = await importGlobally({
        tool: "claudecode",
        features: ["rules"],
      });

      expect(result.rulesCount).toBe(1);
      expect(warnings.some((message) => message.includes(`reads ${shared} `))).toBe(!includeHome);
    });
  });

  describe("duplication checks from another directory", () => {
    it("warns about rules in ~/.rulesync that are already folded into the root file", async () => {
      await writeFileContent(
        join(homeDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "style.md"),
        '---\nroot: false\ntargets: ["*"]\n---\nUse tabs.\n',
      );
      await writeFileContent(join(homeDir, ".codex", "AGENTS.md"), "# Root\n\nUse tabs.\n");

      const { warnings } = await importGlobally({ tool: "codexcli", features: ["rules"] });

      expect(warnings.some((message) => message.includes("style.md in your home directory"))).toBe(
        true,
      );
    });

    it("does not warn about rules of the current directory", async () => {
      await writeFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "style.md"),
        '---\nroot: false\ntargets: ["*"]\n---\nUse tabs.\n',
      );
      await writeFileContent(join(homeDir, ".codex", "AGENTS.md"), "# Root\n");

      const { warnings } = await importGlobally({ tool: "codexcli", features: ["rules"] });

      expect(warnings.some((message) => message.includes("style.md"))).toBe(false);
    });

    it("skips a loop.md written from loop rules in ~/.rulesync", async () => {
      await writeFileContent(
        join(homeDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "loop-ci.md"),
        '---\ntargets: ["claudecode"]\nclaudecode:\n  channel: loop\n---\nCheck CI.\n',
      );
      await writeFileContent(join(homeDir, ".claude", "CLAUDE.md"), "# Global\n");
      await writeFileContent(join(homeDir, ".claude", "loop.md"), "Check CI.\n");

      const { result, warnings } = await importGlobally({
        tool: "claudecode",
        features: ["rules"],
      });

      expect(result.rulesCount).toBe(1);
      expect(warnings.join("\n")).toContain("These rules are in your home directory.");
      expect(await fileExists(join(homeDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "loop.md"))).toBe(
        false,
      );
    });
  });
});
