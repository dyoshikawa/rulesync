import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { fileExists, writeFileContent } from "../utils/file.js";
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
  { targets = "agentsmd,claudecode", features = "rules,commands" } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const args = [
    ...rulesyncArgs,
    "generate",
    "--targets",
    targets,
    "--features",
    features,
    ...extraArgs,
  ];
  try {
    const { stdout, stderr } = await execFileAsync(rulesyncCmd, args, {
      env: { ...process.env, NODE_ENV: "e2e" },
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

  it("should exit 0 with --strict when nothing is skipped", async () => {
    await writeSources();

    const result = await runGenerate(["--strict", "--simulate-commands"]);

    expect(result.code).toBe(0);
  });
});
