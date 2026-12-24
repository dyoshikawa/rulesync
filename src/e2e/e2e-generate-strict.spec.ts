import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { ensureDir, fileExists, writeFileContent } from "../utils/file.js";
import { execFileAsync, rulesyncArgs, rulesyncCmd, useTestDirectory } from "./e2e-helper.js";

const ROOT_RULE = `---
root: true
targets: ["*"]
description: "Overview"
globs: ["**/*"]
---

# Overview
`;

const COMMAND = `---
description: "Say hello"
---

Say hello.
`;

async function runGenerate(
  extraArgs: string[],
  // agentsmd renders rules, but renders commands only when simulated.
  {
    targets = "agentsmd,claudecode",
    features = "rules,commands",
    env = {},
  }: { targets?: string; features?: string | null; env?: Record<string, string> } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const args = [
    ...rulesyncArgs,
    "generate",
    "--targets",
    targets,
    ...(features === null ? [] : ["--features", features]),
    ...extraArgs,
  ];
  try {
    const { stdout, stderr } = await execFileAsync(rulesyncCmd, args, {
      env: { ...process.env, NODE_ENV: "e2e", ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
    return { code, stdout, stderr };
  }
}

describe("E2E: generate --strict", () => {
  const { getTestDir } = useTestDirectory();

  async function writeSources(): Promise<void> {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md"),
      ROOT_RULE,
    );
    await writeFileContent(join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "hello.md"), COMMAND);
  }

  it("should keep exiting 0 without --strict when a target skips a feature", async () => {
    await writeSources();

    const result = await runGenerate([]);

    expect(result.code).toBe(0);
  });

  it("should exit 1 and name the target and feature with --strict", async () => {
    await writeSources();

    const result = await runGenerate(["--strict"]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("target 'agentsmd', feature 'commands'");
    // The targets that can render the feature are still written.
    expect(await fileExists(join(getTestDir(), ".claude", "commands", "hello.md"))).toBe(true);
  });

  it("should not fail --strict for targets or features that only came from *", async () => {
    await writeSources();

    const wildcardTargets = await runGenerate(["--strict"], { targets: "*", features: "commands" });
    const wildcardFeatures = await runGenerate(["--strict"], {
      targets: "agentsmd",
      features: "*",
    });

    expect(wildcardTargets.code).toBe(0);
    expect(wildcardFeatures.code).toBe(0);
  });

  it("should not fail --strict over the default features", async () => {
    await writeSources();

    const result = await runGenerate(["--strict"], {
      targets: "claudecode-plugin",
      features: null,
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("does not support the feature 'rules'");
  });

  it("should fail --strict for a misspelled feature or target", async () => {
    await writeSources();

    for (const features of ["rule", "*,rule"]) {
      const result = await runGenerate(["--strict"], { targets: "*", features });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("unknown feature(s) 'rule'");
    }
    for (const features of [null, "*", "rules"]) {
      const result = await runGenerate(["--strict"], { targets: "claude", features });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("- target 'claude': is not a known target");
    }
  });

  it("should fail --strict for a named target without an output root, whatever the features", async () => {
    await writeSources();

    for (const outputRoots of [{ claudecode: "." }, { claudecode: ".", agentsmd: [] }]) {
      await writeFileContent(join(getTestDir(), "rulesync.jsonc"), JSON.stringify({ outputRoots }));
      for (const features of [null, "*"]) {
        const result = await runGenerate(["--strict"], { targets: "agentsmd", features });
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("- target 'agentsmd': has no output root");
      }
    }
  });

  it("should list the skipped targets under --json, also for a packaging target with --global", async () => {
    await writeSources();
    const homeDir = join(getTestDir(), "home");
    await ensureDir(homeDir);

    const project = await runGenerate(["--strict", "--json"]);
    const global = await runGenerate(["--strict", "--json", "--global"], {
      targets: "claudecode-plugin",
      features: null,
      env: { HOME_DIR: homeDir },
    });

    expect(project.code).toBe(1);
    expect(JSON.parse(project.stderr).error.details.skippedTargets).toEqual([
      {
        target: "agentsmd",
        feature: "commands",
        reason: "only supports simulated 'commands'. Use '--simulate-commands' to enable it.",
      },
    ]);
    expect(global.code).toBe(1);
    expect(JSON.parse(global.stderr).error.details.skippedTargets).toEqual([
      {
        target: "claudecode-plugin",
        reason:
          "is a plugin packaging target and supports only project scope. Re-run without '--global'.",
      },
    ]);
  });

  it("should report the outcome of --check besides the --strict failure", async () => {
    await writeSources();

    const outdated = await runGenerate(["--strict", "--check"]);
    const outdatedJson = await runGenerate(["--strict", "--check", "--json"]);
    await runGenerate([]);
    const upToDate = await runGenerate(["--strict", "--check"]);

    expect(outdated.code).toBe(1);
    expect(outdated.stderr).toContain("target 'agentsmd', feature 'commands'");
    expect(outdated.stderr).toContain("Files are not up to date.");
    const { details } = JSON.parse(outdatedJson.stderr).error;
    expect(details.hasDiff).toBe(true);
    expect(details.refused).toEqual([]);
    expect(details.plan.operations.length).toBeGreaterThan(0);
    expect(upToDate.code).toBe(1);
    expect(upToDate.stderr).toContain("target 'agentsmd', feature 'commands'");
    expect(upToDate.stderr).toContain("All other files are up to date.");
  });

  it("should print the summary of what was written before failing --strict", async () => {
    await writeSources();

    const result = await runGenerate(["--strict"]);

    expect(result.stdout).toContain("All done! Written");
  });

  it("should exit 0 with --strict when nothing is skipped", async () => {
    await writeSources();

    const result = await runGenerate(["--strict", "--simulate-commands"]);

    expect(result.code).toBe(0);
  });
});
