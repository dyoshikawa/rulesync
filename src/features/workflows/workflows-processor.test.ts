import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { CLAUDECODE_WORKFLOWS_DIR_PATH } from "../../constants/claudecode-paths.js";
import { CLAUDECODE_PLUGIN_WORKFLOWS_DIR } from "../../constants/plugin-paths.js";
import {
  RULESYNC_RELATIVE_DIR_PATH,
  RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { ZCODE_WORKFLOWS_DIR_PATH } from "../../constants/zcode-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { ClaudecodePluginWorkflow } from "./claudecode-plugin-workflow.js";
import { ClaudecodeWorkflow } from "./claudecode-workflow.js";
import { hasWorkflowMetaExport, RulesyncWorkflow } from "./rulesync-workflow.js";
import { WorkflowsProcessor } from "./workflows-processor.js";
import { ZcodeWorkflow } from "./zcode-workflow.js";

const WORKFLOW_SCRIPT = `export const meta = {
  name: 'audit-routes',
  description: 'Audit every route handler for missing auth checks',
}

const found = await agent('List every .ts file under src/routes/.')
return found
`;

describe("WorkflowsProcessor.getToolTargets", () => {
  it("returns claudecode, claudecode-plugin and zcode at project scope", () => {
    expect(WorkflowsProcessor.getToolTargets()).toEqual([
      "claudecode",
      "claudecode-plugin",
      "zcode",
    ]);
  });

  it("returns claudecode and zcode at global scope", () => {
    expect(WorkflowsProcessor.getToolTargets({ global: true })).toEqual(["claudecode", "zcode"]);
  });

  it("exposes factories only for workflow targets", () => {
    expect(WorkflowsProcessor.getFactory("claudecode")?.class).toBe(ClaudecodeWorkflow);
    expect(WorkflowsProcessor.getFactory("claudecode-plugin")?.class).toBe(
      ClaudecodePluginWorkflow,
    );
    expect(WorkflowsProcessor.getFactory("zcode")?.class).toBe(ZcodeWorkflow);
    expect(WorkflowsProcessor.getFactory("cursor")).toBeUndefined();
  });

  it("rejects an unsupported tool target", () => {
    expect(
      () => new WorkflowsProcessor({ toolTarget: "cursor", logger: createMockLogger() }),
    ).toThrow(/Invalid tool target for WorkflowsProcessor/);
  });
});

describe("hasWorkflowMetaExport", () => {
  it("detects the meta export", () => {
    expect(hasWorkflowMetaExport(WORKFLOW_SCRIPT)).toBe(true);
    expect(hasWorkflowMetaExport("export const  meta={name:'a'}")).toBe(true);
    expect(hasWorkflowMetaExport("const meta = {}")).toBe(false);
  });
});

describe("WorkflowsProcessor", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup();
  });

  it("loads only .js scripts from .rulesync/workflows", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH, "audit-routes.js"),
      WORKFLOW_SCRIPT,
    );
    await writeFileContent(
      join(testDir, RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH, "notes.md"),
      "# not a workflow",
    );
    const logger = createMockLogger();
    const processor = new WorkflowsProcessor({
      outputRoot: testDir,
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      toolTarget: "claudecode",
      logger,
    });

    const files = await processor.loadRulesyncFiles();

    expect(files).toHaveLength(1);
    expect(files[0]).toBeInstanceOf(RulesyncWorkflow);
    expect(files[0]?.getRelativeFilePath()).toBe("audit-routes.js");
    expect(files[0]?.getFileContent()).toBe(WORKFLOW_SCRIPT);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("warns when a script has no meta export but still loads it", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH, "bare.js"),
      "return 1\n",
    );
    const logger = createMockLogger();
    const processor = new WorkflowsProcessor({
      outputRoot: testDir,
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      toolTarget: "claudecode",
      logger,
    });

    const files = await processor.loadRulesyncFiles();

    expect(files).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("export const meta"));
  });

  it("returns nothing when the workflows directory is missing", async () => {
    const processor = new WorkflowsProcessor({
      outputRoot: testDir,
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      toolTarget: "claudecode",
      logger: createMockLogger(),
    });

    expect(await processor.loadRulesyncFiles()).toEqual([]);
  });

  it.each([
    { toolTarget: "claudecode" as const, global: false, dir: CLAUDECODE_WORKFLOWS_DIR_PATH },
    { toolTarget: "claudecode" as const, global: true, dir: CLAUDECODE_WORKFLOWS_DIR_PATH },
    {
      toolTarget: "claudecode-plugin" as const,
      global: false,
      dir: CLAUDECODE_PLUGIN_WORKFLOWS_DIR,
    },
  ])(
    "writes the script verbatim for $toolTarget (global: $global)",
    async ({ toolTarget, global, dir }) => {
      const processor = new WorkflowsProcessor({
        outputRoot: testDir,
        toolTarget,
        global,
        logger: createMockLogger(),
      });
      const rulesyncWorkflow = new RulesyncWorkflow({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH,
        relativeFilePath: "audit-routes.js",
        fileContent: WORKFLOW_SCRIPT,
      });

      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncWorkflow]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]?.getRelativeDirPath()).toBe(dir);
      expect(toolFiles[0]?.getRelativeFilePath()).toBe("audit-routes.js");
      expect(toolFiles[0]?.getFileContent()).toBe(WORKFLOW_SCRIPT);
    },
  );

  it("imports .claude/workflows scripts back to .rulesync/workflows verbatim", async () => {
    await writeFileContent(
      join(testDir, CLAUDECODE_WORKFLOWS_DIR_PATH, "audit-routes.js"),
      WORKFLOW_SCRIPT,
    );
    await writeFileContent(join(testDir, CLAUDECODE_WORKFLOWS_DIR_PATH, "README.md"), "# docs");
    const processor = new WorkflowsProcessor({
      outputRoot: testDir,
      toolTarget: "claudecode",
      logger: createMockLogger(),
    });

    const toolFiles = await processor.loadToolFiles();
    const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(toolFiles);

    expect(rulesyncFiles).toHaveLength(1);
    expect(rulesyncFiles[0]?.getRelativeDirPath()).toBe(RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH);
    expect(rulesyncFiles[0]?.getRelativeFilePath()).toBe("audit-routes.js");
    expect(rulesyncFiles[0]?.getFileContent()).toBe(WORKFLOW_SCRIPT);
  });

  it("lists only generated .js scripts for deletion", async () => {
    await writeFileContent(join(testDir, CLAUDECODE_WORKFLOWS_DIR_PATH, "old.js"), WORKFLOW_SCRIPT);
    await writeFileContent(join(testDir, CLAUDECODE_WORKFLOWS_DIR_PATH, "keep.txt"), "x");
    const processor = new WorkflowsProcessor({
      outputRoot: testDir,
      toolTarget: "claudecode",
      logger: createMockLogger(),
    });

    const files = await processor.loadToolFiles({ forDeletion: true });

    expect(files.map((file) => file.getRelativeFilePath())).toEqual(["old.js"]);
  });

  it("writes a ZCode .dwf.ts file with a metadata block built from meta", async () => {
    const processor = new WorkflowsProcessor({
      outputRoot: testDir,
      toolTarget: "zcode",
      logger: createMockLogger(),
    });
    const rulesyncWorkflow = new RulesyncWorkflow({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH,
      relativeFilePath: "audit-routes.js",
      fileContent: WORKFLOW_SCRIPT,
    });

    const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncWorkflow]);

    expect(toolFiles).toHaveLength(1);
    expect(toolFiles[0]?.getRelativeDirPath()).toBe(ZCODE_WORKFLOWS_DIR_PATH);
    expect(toolFiles[0]?.getRelativeFilePath()).toBe("audit-routes.dwf.ts");
    expect(toolFiles[0]?.getFileContent()).toBe(
      `/* zcode-workflow\ndescription: Audit every route handler for missing auth checks\n*/\n${WORKFLOW_SCRIPT}`,
    );
  });

  it("skips a workflow ZCode cannot load, with a warning", async () => {
    const logger = createMockLogger();
    const processor = new WorkflowsProcessor({
      outputRoot: testDir,
      toolTarget: "zcode",
      logger,
    });
    const rulesyncWorkflow = new RulesyncWorkflow({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH,
      relativeFilePath: "audit routes.js",
      fileContent: WORKFLOW_SCRIPT,
    });

    expect(await processor.convertRulesyncFilesToToolFiles([rulesyncWorkflow])).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("not a usable name"));
  });

  it("imports .zcode/workflows/*.dwf.ts back to .rulesync/workflows without the block", async () => {
    await writeFileContent(
      join(testDir, ZCODE_WORKFLOWS_DIR_PATH, "audit-routes.dwf.ts"),
      `/* zcode-workflow\ndescription: Audit routes\n*/\n${WORKFLOW_SCRIPT}`,
    );
    await writeFileContent(join(testDir, ZCODE_WORKFLOWS_DIR_PATH, "draft.workflow.js"), "x");
    const logger = createMockLogger();
    const processor = new WorkflowsProcessor({
      outputRoot: testDir,
      toolTarget: "zcode",
      logger,
    });

    const toolFiles = await processor.loadToolFiles();
    const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(toolFiles);

    expect(rulesyncFiles).toHaveLength(1);
    expect(rulesyncFiles[0]?.getRelativeDirPath()).toBe(RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH);
    expect(rulesyncFiles[0]?.getRelativeFilePath()).toBe("audit-routes.js");
    expect(rulesyncFiles[0]?.getFileContent()).toBe(WORKFLOW_SCRIPT);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("warns when importing a ZCode workflow whose args would be lost", async () => {
    await writeFileContent(
      join(testDir, ZCODE_WORKFLOWS_DIR_PATH, "audit-routes.dwf.ts"),
      `/* zcode-workflow\ndescription: Audit routes\nargs:\n  dir:\n    type: string\n*/\n${WORKFLOW_SCRIPT}`,
    );
    const logger = createMockLogger();
    const processor = new WorkflowsProcessor({
      outputRoot: testDir,
      toolTarget: "zcode",
      logger,
    });

    const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
      await processor.loadToolFiles(),
    );

    expect(rulesyncFiles[0]?.getFileContent()).toBe(WORKFLOW_SCRIPT);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("`args`"));
  });

  it("lists only .dwf.ts files for ZCode deletion", async () => {
    await writeFileContent(join(testDir, ZCODE_WORKFLOWS_DIR_PATH, "old.dwf.ts"), "x");
    await writeFileContent(join(testDir, ZCODE_WORKFLOWS_DIR_PATH, "keep.workflow.js"), "x");
    const processor = new WorkflowsProcessor({
      outputRoot: testDir,
      toolTarget: "zcode",
      logger: createMockLogger(),
    });

    const files = await processor.loadToolFiles({ forDeletion: true });

    expect(files.map((file) => file.getRelativeFilePath())).toEqual(["old.dwf.ts"]);
  });
});
