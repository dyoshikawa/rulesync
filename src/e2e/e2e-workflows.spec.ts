import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH } from "../constants/rulesync-paths.js";
import { WorkflowsProcessor } from "../features/workflows/workflows-processor.js";
import { fileExists, readFileContent, writeFileContent } from "../utils/file.js";
import {
  assertGenerateMatrixCoversTargets,
  runGenerate,
  runImport,
  useGlobalTestDirectories,
  useTestDirectory,
} from "./e2e-helper.js";

const WORKFLOW_SCRIPT = `export const meta = {
  name: 'audit-routes',
  description: 'Audit every route handler for missing auth checks',
}

const found = await agent('List every .ts file under src/routes/.')
return found
`;

// ZCode saves a workflow as `<name>.dwf.ts` behind a YAML metadata block.
const ZCODE_WORKFLOW_FILE = `/* zcode-workflow
description: Audit every route handler for missing auth checks
*/
${WORKFLOW_SCRIPT}`;

const workflowsGenerateTargets = [
  {
    target: "claudecode",
    outputPath: join(".claude", "workflows", "audit-routes.js"),
    expected: WORKFLOW_SCRIPT,
  },
  {
    target: "claudecode-plugin",
    outputPath: join("workflows", "audit-routes.js"),
    expected: WORKFLOW_SCRIPT,
  },
  {
    target: "zcode",
    outputPath: join(".zcode", "workflows", "audit-routes.dwf.ts"),
    expected: ZCODE_WORKFLOW_FILE,
  },
] as const;

describe("e2e: workflows", () => {
  const { getTestDir } = useTestDirectory();

  it.each(workflowsGenerateTargets)(
    "writes .rulesync/workflows scripts for $target",
    async ({ target, outputPath, expected }) => {
      const testDir = getTestDir();
      await writeFileContent(
        join(testDir, RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH, "audit-routes.js"),
        WORKFLOW_SCRIPT,
      );

      await runGenerate({ target, features: "workflows" });

      expect(await readFileContent(join(testDir, outputPath))).toBe(expected);
    },
  );

  it("removes a stale generated workflow with --delete", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH, "audit-routes.js"),
      WORKFLOW_SCRIPT,
    );
    await writeFileContent(join(testDir, ".claude", "workflows", "stale.js"), WORKFLOW_SCRIPT);

    await runGenerate({ target: "claudecode", features: "workflows", deleteFiles: true });

    expect(await fileExists(join(testDir, ".claude", "workflows", "stale.js"))).toBe(false);
    expect(await fileExists(join(testDir, ".claude", "workflows", "audit-routes.js"))).toBe(true);
  });

  it("imports .claude/workflows scripts into .rulesync/workflows", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, ".claude", "workflows", "audit-routes.js"),
      WORKFLOW_SCRIPT,
    );

    await runImport({ target: "claudecode", features: "workflows" });

    expect(
      await readFileContent(join(testDir, RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH, "audit-routes.js")),
    ).toBe(WORKFLOW_SCRIPT);
  });

  it("imports .zcode/workflows files into .rulesync/workflows", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, ".zcode", "workflows", "audit-routes.dwf.ts"),
      ZCODE_WORKFLOW_FILE,
    );

    await runImport({ target: "zcode", features: "workflows" });

    expect(
      await readFileContent(join(testDir, RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH, "audit-routes.js")),
    ).toBe(WORKFLOW_SCRIPT);
  });

  it("covers every workflows target in the generate matrix", () => {
    assertGenerateMatrixCoversTargets({
      processor: WorkflowsProcessor,
      testedTargets: workflowsGenerateTargets.map(({ target }) => target),
    });
  });
});

describe("e2e: workflows (global mode)", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("writes ~/.claude/workflows for claudecode", async () => {
    const homeDir = getHomeDir();
    await writeFileContent(
      join(getProjectDir(), RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH, "audit-routes.js"),
      WORKFLOW_SCRIPT,
    );

    await runGenerate({
      target: "claudecode",
      features: "workflows",
      global: true,
      env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
    });

    expect(await readFileContent(join(homeDir, ".claude", "workflows", "audit-routes.js"))).toBe(
      WORKFLOW_SCRIPT,
    );
  });

  it("writes ~/.zcode/workflows for zcode", async () => {
    const homeDir = getHomeDir();
    await writeFileContent(
      join(getProjectDir(), RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH, "audit-routes.js"),
      WORKFLOW_SCRIPT,
    );

    await runGenerate({
      target: "zcode",
      features: "workflows",
      global: true,
      env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
    });

    expect(await readFileContent(join(homeDir, ".zcode", "workflows", "audit-routes.dwf.ts"))).toBe(
      ZCODE_WORKFLOW_FILE,
    );
  });
});
