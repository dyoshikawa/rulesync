import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { fileExists, writeFileContent } from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";
import { SubagentsProcessor } from "./subagents-processor.js";
import { WarpfactorySubagent } from "./warpfactory-subagent.js";

/**
 * The keys a v1alpha1 worker file's frontmatter accepts (`agent.schema.json`
 * served at https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1, which
 * sets `additionalProperties: false`). Generated frontmatter must stay within
 * them.
 */
const V1ALPHA1_WORKER_KEYS = new Set([
  "extends",
  "params",
  "networkPolicy",
  "prewarmedPool",
  "description",
  "workerRole",
  "agentType",
  "credentialStrategy",
  "spawnableBy",
  "model",
  "harness",
  "runner",
  "environmentId",
  "secrets",
  "mcpServers",
  "workerHost",
  "computerUseModel",
  "idleTimeoutMinutes",
  "assignmentCommands",
  "hooks",
  "required_repos",
  "requiredRepos",
]);

describe("WarpfactorySubagent", () => {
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

  const workersDir = () => join(testDir, "factory", "workers");

  const makeRulesyncSubagent = (frontmatter: Record<string, unknown>, body = "Review it.") =>
    new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: join(".rulesync", "subagents"),
      relativeFilePath: "reviewer.md",
      frontmatter: { targets: ["*"], name: "reviewer", ...frontmatter } as never,
      body,
      validate: true,
    });

  it("should write factory/workers and be a project-only target", () => {
    expect(WarpfactorySubagent.getSettablePaths().relativeDirPath).toBe(join("factory", "workers"));
    expect(SubagentsProcessor.getToolTargets()).toContain("warpfactory");
    expect(SubagentsProcessor.getToolTargets({ global: true })).not.toContain("warpfactory");
  });

  it("should write <name>/worker.md with description and the warpfactory section, never name", () => {
    const subagent = WarpfactorySubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: join("factory", "workers"),
      rulesyncSubagent: makeRulesyncSubagent({
        description: "Reviews pull requests.",
        warpfactory: {
          workerRole: "REVIEW",
          harness: { type: "claude-code", model: "claude-opus-4-6" },
          spawnableBy: ["foreman"],
        },
      }),
    });

    expect(subagent.getRelativeDirPath()).toBe(join("factory", "workers"));
    expect(subagent.getRelativeFilePath()).toBe(join("reviewer", "worker.md"));
    const { frontmatter, body } = parseFrontmatter(subagent.getFileContent());
    expect(frontmatter).toEqual({
      description: "Reviews pull requests.",
      workerRole: "REVIEW",
      harness: { type: "claude-code", model: "claude-opus-4-6" },
      spawnableBy: ["foreman"],
    });
    expect(body.trim()).toBe("Review it.");
    for (const key of Object.keys(frontmatter)) {
      expect(V1ALPHA1_WORKER_KEYS.has(key), key).toBe(true);
    }
  });

  it("should let the warpfactory section override description", () => {
    const subagent = WarpfactorySubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: join("factory", "workers"),
      rulesyncSubagent: makeRulesyncSubagent({
        description: "Generic description.",
        warpfactory: { description: "Factory description." },
      }),
    });

    expect(parseFrontmatter(subagent.getFileContent()).frontmatter).toEqual({
      description: "Factory description.",
    });
  });

  it("should drop warpfactory.name with a warning", () => {
    const logger = createMockLogger();
    const subagent = WarpfactorySubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: join("factory", "workers"),
      rulesyncSubagent: makeRulesyncSubagent({ warpfactory: { name: "Reviewer" } }),
      logger,
    });

    expect(parseFrontmatter(subagent.getFileContent()).frontmatter).toEqual({});
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"warpfactory.name"'));
  });

  it("should write only the prompt when there is no frontmatter to write", () => {
    const subagent = WarpfactorySubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: join("factory", "workers"),
      rulesyncSubagent: makeRulesyncSubagent({}, "Only a prompt."),
    });

    expect(subagent.getFileContent().trim()).toBe("Only a prompt.");
  });

  it("should import a worker with its directory as the name", async () => {
    await writeFileContent(
      join(workersDir(), "triage", "worker.md"),
      "---\ndescription: Triages issues.\nworkerRole: TRIAGE\nmodel: auto\n---\nTriage incoming issues.\n",
    );

    const subagent = await WarpfactorySubagent.fromFile({
      outputRoot: testDir,
      relativeFilePath: join("triage", "worker.md"),
    });
    const rulesyncSubagent = subagent.toRulesyncSubagent();

    expect(rulesyncSubagent.getRelativeFilePath()).toBe("triage.md");
    expect(rulesyncSubagent.getFrontmatter()).toEqual({
      targets: ["*"],
      name: "triage",
      description: "Triages issues.",
      warpfactory: { workerRole: "TRIAGE", model: "auto" },
    });
    expect(rulesyncSubagent.getBody()).toBe("Triage incoming issues.");
  });

  it("should import a worker without frontmatter", async () => {
    await writeFileContent(join(workersDir(), "helper", "worker.md"), "Help out.\n");

    const subagent = await WarpfactorySubagent.fromFile({
      outputRoot: testDir,
      relativeFilePath: join("helper", "worker.md"),
    });

    expect(subagent.toRulesyncSubagent().getFrontmatter()).toEqual({
      targets: ["*"],
      name: "helper",
    });
  });

  it("should target warpfactory and wildcard subagents only", () => {
    expect(
      WarpfactorySubagent.isTargetedByRulesyncSubagent(
        makeRulesyncSubagent({ targets: ["warpfactory"] }),
      ),
    ).toBe(true);
    expect(
      WarpfactorySubagent.isTargetedByRulesyncSubagent(makeRulesyncSubagent({ targets: ["warp"] })),
    ).toBe(false);
  });

  it("should import a workers/<name>/agent.md worker too", async () => {
    await writeFileContent(
      join(workersDir(), "planner", "agent.md"),
      "---\ndescription: Plans work.\n---\nPlan it.\n",
    );

    const processor = new SubagentsProcessor({
      outputRoot: testDir,
      toolTarget: "warpfactory",
      logger: createMockLogger(),
    });
    const [toolFile] = await processor.loadToolFiles();

    expect(toolFile).toBeInstanceOf(WarpfactorySubagent);
    expect((toolFile as WarpfactorySubagent).toRulesyncSubagent().getFrontmatter()).toEqual({
      targets: ["*"],
      name: "planner",
      description: "Plans work.",
    });
  });

  it("should import worker.md and ignore agent.md with a warning when a directory has both", async () => {
    await writeFileContent(
      join(workersDir(), "planner", "worker.md"),
      "---\ndescription: From worker.md.\n---\nPlan it.\n",
    );
    await writeFileContent(
      join(workersDir(), "planner", "agent.md"),
      "---\ndescription: From agent.md.\n---\nPlan it differently.\n",
    );
    const logger = createMockLogger();

    const processor = new SubagentsProcessor({
      outputRoot: testDir,
      toolTarget: "warpfactory",
      logger,
    });
    const toolFiles = await processor.loadToolFiles();

    expect(toolFiles).toHaveLength(1);
    expect(
      (toolFiles[0] as WarpfactorySubagent).toRulesyncSubagent().getFrontmatter().description,
    ).toBe("From worker.md.");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("agent.md is ignored"));
  });

  describe("@<alias>/<name> overrides", () => {
    const makeOverride = (relativeFilePath: string, frontmatter: Record<string, unknown> = {}) =>
      new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: join(".rulesync", "subagents"),
        relativeFilePath,
        frontmatter: { targets: ["*"], name: "reviewer", ...frontmatter } as never,
        body: "",
      });
    const convert = async (subagents: RulesyncSubagent[], toolTarget: ToolTarget) => {
      const logger = createMockLogger();
      const processor = new SubagentsProcessor({ outputRoot: testDir, toolTarget, logger });
      return { files: await processor.convertRulesyncFilesToToolFiles(subagents), logger };
    };

    it("should write the override at its path and fill in extends", async () => {
      const { files, logger } = await convert(
        [
          makeOverride(join("@platform", "reviewer.md"), { warpfactory: { model: "auto" } }),
          makeOverride(join("@platform", "Change Requested.md")),
        ],
        "warpfactory",
      );

      expect(files.map((file) => file.getRelativeFilePath())).toEqual([
        join("@platform", "reviewer", "worker.md"),
        join("@platform", "Change Requested", "worker.md"),
      ]);
      expect((files[0] as WarpfactorySubagent).getFrontmatter()).toEqual({
        model: "auto",
        extends: "platform/reviewer",
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should let the path win over a different extends, with a warning", async () => {
      const { files, logger } = await convert(
        [makeOverride(join("@platform", "reviewer.md"), { warpfactory: { extends: "other/x" } })],
        "warpfactory",
      );
      expect((files[0] as WarpfactorySubagent).getFrontmatter().extends).toBe("platform/reviewer");
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("platform/reviewer"));
    });

    it.each([
      "team/reviewer.md",
      "@platform/deep/reviewer.md",
      "team/@platform/reviewer.md",
      "@/reviewer.md",
      "@../reviewer.md",
      "@platform/...md",
      "@platform/../reviewer.md",
      "@plat form/reviewer.md",
      "@platform/ reviewer.md",
      "@platform/@reviewer.md",
    ])("should skip the nested path %s with a warning", async (path) => {
      const { files, logger } = await convert([makeOverride(path)], "warpfactory");
      expect(files).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('only supports flat subagent paths and "@<alias>/<name>.md"'),
      );
    });

    it.each(["copilot", "codexcli", "cursor"] as const)(
      "should still skip an override for the flat target %s",
      async (toolTarget) => {
        const { files, logger } = await convert(
          [makeOverride(join("@platform", "reviewer.md"), { description: "Reviews" })],
          toolTarget,
        );
        expect(files).toEqual([]);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringMatching(/only supports flat subagent paths\.$/),
        );
      },
    );

    it("should import overrides, scoped to warpfactory, and round-trip them", async () => {
      await writeFileContent(
        join(workersDir(), "@platform", "reviewer", "worker.md"),
        "---\nextends: platform/reviewer\nmodel: auto\n---\n",
      );
      await writeFileContent(
        join(workersDir(), "@platform", "tester", "agent.md"),
        "---\nextends: platform/tester\n---\n",
      );
      await writeFileContent(join(workersDir(), "@bad alias", "x", "worker.md"), "Body.\n");
      await writeFileContent(join(workersDir(), "reviewer", "worker.md"), "Local.\n");
      const logger = createMockLogger();
      const processor = new SubagentsProcessor({
        outputRoot: testDir,
        toolTarget: "warpfactory",
        logger,
      });

      const imported = (await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      )) as RulesyncSubagent[];

      expect(imported.map((file) => file.getRelativeFilePath())).toEqual([
        "reviewer.md",
        join("@platform", "reviewer.md"),
        join("@platform", "tester.md"),
      ]);
      expect(imported[1]!.getFrontmatter()).toEqual({
        targets: ["warpfactory"],
        name: "reviewer",
        warpfactory: { extends: "platform/reviewer", model: "auto" },
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("@bad alias"));

      const { files } = await convert(imported, "warpfactory");
      expect(files.map((file) => file.getRelativeFilePath())).toContain(
        join("@platform", "reviewer", "worker.md"),
      );
      expect(await processor.loadToolFiles({ forDeletion: true })).toEqual([]);
    });
  });

  it("should leave hand-written workers alone in the --delete sweep", async () => {
    const foreman = join(workersDir(), "foreman", "worker.md");
    await writeFileContent(foreman, "---\nworkerRole: FOREMAN\n---\nRoute the work.\n");

    const processor = new SubagentsProcessor({
      outputRoot: testDir,
      toolTarget: "warpfactory",
      logger: createMockLogger(),
    });

    expect(await processor.loadToolFiles({ forDeletion: true })).toEqual([]);
    expect(await processor.loadToolFiles()).toHaveLength(1);
    expect(await fileExists(foreman)).toBe(true);
  });
});
