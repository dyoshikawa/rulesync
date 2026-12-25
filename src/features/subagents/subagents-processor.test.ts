import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_RELATIVE_DIR_PATH,
  RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { expectMarkdownLinesWithin } from "../../test-utils/markdown-lines.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import * as v from "../../utils/valibot.js";
import { ClaudecodeSubagent } from "./claudecode-subagent.js";
import { CodexCliSubagent } from "./codexcli-subagent.js";
import { CopilotSubagent } from "./copilot-subagent.js";
import { CursorSubagent } from "./cursor-subagent.js";
import { JunieSubagent } from "./junie-subagent.js";
import { PoolSubagent } from "./pool-subagent.js";
import { RooSubagent } from "./roo-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";
import {
  SubagentsProcessor,
  SubagentsProcessorToolTarget,
  SubagentsProcessorToolTargetSchema,
  toolSubagentFactories,
} from "./subagents-processor.js";

const subagentsProcessorToolTargets = SubagentsProcessor.getToolTargets({ includeSimulated: true });
const subagentsProcessorToolTargetsSimulated = SubagentsProcessor.getToolTargetsSimulated();

/**
 * Creates a mock getFactory that throws an error for unsupported tool targets.
 * Used to test error handling when an invalid tool target is provided.
 */
const createMockGetFactoryThatThrowsUnsupported = () => {
  throw new Error("Unsupported tool target: unsupported");
};

/** Builds a minimal Junie subagent Markdown file with valid frontmatter. */
const junieSubagentMd = (name: string): string => `---
name: ${name}
description: ${name} description
---
${name} content`;

/** Builds a minimal OpenCode subagent Markdown file with valid frontmatter. */
const opencodeSubagentMd = (name: string): string => `---
description: ${name} description
mode: subagent
---
${name} content`;

describe("SubagentsProcessor", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const testSetup = await setupTestDirectory();
    testDir = testSetup.testDir;
    cleanup = testSetup.cleanup;
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  describe("constructor", () => {
    it("should create instance with valid tool target", () => {
      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      expect(processor).toBeInstanceOf(SubagentsProcessor);
    });

    it("should use default outputRoot when not provided", () => {
      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        toolTarget: "claudecode",
      });

      expect(processor).toBeInstanceOf(SubagentsProcessor);
    });

    it("should validate tool target with schema", () => {
      expect(() => {
        const _processor = new SubagentsProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "invalid" as SubagentsProcessorToolTarget,
        });
      }).toThrow();
    });

    it("should accept all valid tool targets", () => {
      for (const toolTarget of subagentsProcessorToolTargets) {
        expect(() => {
          const _processor = new SubagentsProcessor({
            logger: createMockLogger(),
            outputRoot: testDir,
            toolTarget,
          });
        }).not.toThrow();
      }
    });
  });

  describe("convertRulesyncFilesToToolFiles", () => {
    let processor: SubagentsProcessor;

    beforeEach(() => {
      processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
    });

    it("should filter and convert RulesyncSubagent instances for claudecode", async () => {
      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-agent.md",
        frontmatter: {
          name: "test-agent",
          description: "Test agent description",
          targets: ["*"],
        },
        body: "Test agent content",
        validate: false,
      });

      // Create a mixed array with different file types
      const rulesyncFiles = [
        rulesyncSubagent,
        // Add a mock non-subagent file
        {
          getFilePath: () => "not-a-subagent.md",
          getFileContent: () => "not a subagent",
        } as any,
      ];

      const toolFiles = await processor.convertRulesyncFilesToToolFiles(rulesyncFiles);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBeInstanceOf(ClaudecodeSubagent);
    });

    it("should convert with global flag when processor is in global mode", async () => {
      const globalProcessor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });

      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "global-test-agent.md",
        frontmatter: {
          name: "global-test-agent",
          description: "Global test agent description",
          targets: ["*"],
        },
        body: "Global test agent content",
        validate: false,
      });

      const toolFiles = await globalProcessor.convertRulesyncFilesToToolFiles([rulesyncSubagent]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBeInstanceOf(ClaudecodeSubagent);
      // The global flag should be passed through to ClaudecodeSubagent.fromRulesyncSubagent
      const claudecodeSubagent = toolFiles[0] as ClaudecodeSubagent;
      expect(claudecodeSubagent.getFrontmatter().name).toBe("global-test-agent");
    });

    it("should handle empty rulesync files array", async () => {
      const toolFiles = await processor.convertRulesyncFilesToToolFiles([]);
      expect(toolFiles).toEqual([]);
    });

    it("should handle array with no RulesyncSubagent instances", async () => {
      const rulesyncFiles = [
        { getFilePath: () => "file1.md" } as any,
        { getFilePath: () => "file2.md" } as any,
      ];

      const toolFiles = await processor.convertRulesyncFilesToToolFiles(rulesyncFiles);
      expect(toolFiles).toEqual([]);
    });

    it("should throw error for unsupported tool target", async () => {
      const unsupportedProcessor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
        getFactory: createMockGetFactoryThatThrowsUnsupported,
      });

      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: { name: "test", description: "test", targets: ["*"] },
        body: "test",
        validate: false,
      });

      await expect(
        unsupportedProcessor.convertRulesyncFilesToToolFiles([rulesyncSubagent]),
      ).rejects.toThrow("Unsupported tool target: unsupported");
    });

    it("should convert RulesyncSubagent to CopilotSubagent for copilot target", async () => {
      const copilotProcessor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-agent.md",
        frontmatter: {
          name: "test-agent",
          description: "Test agent description",
          targets: ["*"],
        },
        body: "Test agent content",
        validate: false,
      });

      const toolFiles = await copilotProcessor.convertRulesyncFilesToToolFiles([rulesyncSubagent]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBeInstanceOf(CopilotSubagent);
    });

    it("should convert RulesyncSubagent to CursorSubagent for cursor target", async () => {
      const cursorProcessor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "cursor",
      });

      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-agent.md",
        frontmatter: {
          name: "test-agent",
          description: "Test agent description",
          targets: ["*"],
        },
        body: "Test agent content",
        validate: false,
      });

      const toolFiles = await cursorProcessor.convertRulesyncFilesToToolFiles([rulesyncSubagent]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBeInstanceOf(CursorSubagent);
    });

    it("should convert RulesyncSubagent to CodexCliSubagent for codexcli target", async () => {
      const codexcliProcessor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "codexcli",
      });

      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-agent.md",
        frontmatter: {
          name: "test-agent",
          description: "Test agent description",
          targets: ["*"],
        },
        body: "Test agent content",
        validate: false,
      });

      const toolFiles = await codexcliProcessor.convertRulesyncFilesToToolFiles([rulesyncSubagent]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBeInstanceOf(CodexCliSubagent);
    });

    it("should convert RulesyncSubagent to OpenCodeSubagent for opencode target", async () => {
      const opencodeProcessor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "opencode",
      });

      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "opencode-agent.md",
        frontmatter: {
          name: "opencode-agent",
          description: "Handles opencode tasks",
          targets: ["opencode"],
        },
        body: "Opencode agent body",
        validate: false,
      });

      const toolFiles = await opencodeProcessor.convertRulesyncFilesToToolFiles([rulesyncSubagent]);

      expect(toolFiles).toHaveLength(1);
      const [opencodeSubagent] = toolFiles;
      expect(opencodeSubagent?.getRelativeDirPath()).toBe(".opencode/agents");
    });
  });

  describe("emitsToolFilesForEmptySource", () => {
    it("is true only for an aggregate-file target once a source directory was found", async () => {
      await ensureDir(join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH));
      const poolProcessor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "pool",
      });
      const rooProcessor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "roo",
      });

      // Nothing was loaded yet, so nothing may be retracted.
      expect(poolProcessor.emitsToolFilesForEmptySource()).toBe(false);

      await poolProcessor.loadRulesyncFiles();
      await rooProcessor.loadRulesyncFiles();

      expect(poolProcessor.emitsToolFilesForEmptySource()).toBe(true);
      expect(rooProcessor.emitsToolFilesForEmptySource()).toBe(false);
    });

    it("stays false when no source directory exists", async () => {
      // A project that never adopted the feature keeps its own Pool agents.
      const poolProcessor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "pool",
      });

      await poolProcessor.loadRulesyncFiles();

      expect(poolProcessor.emitsToolFilesForEmptySource()).toBe(false);
    });

    it("converts an empty source list into an agentless Pool settings patch", async () => {
      // Removing the last rulesync subagent must still write the aggregate so
      // the agents generated earlier are retracted from settings.yaml.
      await ensureDir(join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH));
      const poolProcessor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "pool",
      });
      await poolProcessor.loadRulesyncFiles();

      const toolFiles = await poolProcessor.convertRulesyncFilesToToolFiles([]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBeInstanceOf(PoolSubagent);
      expect((toolFiles[0] as PoolSubagent).getAgents()).toEqual({});
    });

    it("converts an empty source list into nothing when no source directory was found", async () => {
      // `convert --to pool` hands over subagents read from another tool, so
      // no `.rulesync/subagents/` directory is ever found; an aggregate
      // written for a list none of which targets Pool would wipe the agents
      // already in settings.yaml.
      const poolProcessor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "pool",
      });
      const rooOnly = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "roo-only.md",
        frontmatter: { name: "roo-only", description: "Roo only", targets: ["roo"] },
        body: "Only for Roo.",
      });

      expect(await poolProcessor.convertRulesyncFilesToToolFiles([])).toEqual([]);
      expect(await poolProcessor.convertRulesyncFilesToToolFiles([rooOnly])).toEqual([]);
    });

    it("converts an empty source list into nothing for a per-file target", async () => {
      const rooProcessor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "roo",
      });

      expect(await rooProcessor.convertRulesyncFilesToToolFiles([])).toEqual([]);
    });
  });

  it.each(["cursor", "deepagents", "roo", "kiro"] as const)(
    "skips nested sources for the flat %s target while keeping Claude Code nesting",
    async (toolTarget) => {
      const logger = createMockLogger();
      const nested = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: join("review", "security.md"),
        frontmatter: {
          name: "security",
          description: "Review security",
          targets: ["*"],
        },
        body: "Review security.",
      });

      const flat = new SubagentsProcessor({ logger, outputRoot: testDir, toolTarget });
      const claudecode = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      expect(await flat.convertRulesyncFilesToToolFiles([nested])).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Skipping nested subagent"));
      const claudeFiles = await claudecode.convertRulesyncFilesToToolFiles([nested]);
      expect(claudeFiles).toHaveLength(1);
      expect(claudeFiles[0]?.getRelativeFilePath()).toBe(join("review", "security.md"));
    },
  );

  it.each([
    ["kiro-cli", join("team", "planner.json")],
    ["kiro-ide", join("team", "planner.md")],
  ] as const)("keeps the nested path of a %s subagent", async (toolTarget, expectedPath) => {
    const logger = createMockLogger();
    const nested = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: join("team", "planner.md"),
      frontmatter: { name: "planner", description: "Plans tasks", targets: ["*"] },
      body: "Plan the work.",
    });

    const processor = new SubagentsProcessor({ logger, outputRoot: testDir, toolTarget });
    const toolFiles = await processor.convertRulesyncFilesToToolFiles([nested]);

    expect(toolFiles.map((file) => file.getRelativeFilePath())).toEqual([expectedPath]);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("Skipping nested"));
  });

  it.each([
    ["kiro-cli", "planner.json", JSON.stringify({ name: "planner", description: "Plans" })],
    ["kiro-ide", "planner.md", "---\nname: planner\ndescription: Plans\n---\n\nPlan."],
  ] as const)(
    "loads nested %s agents for import and deletion",
    async (toolTarget, fileName, content) => {
      const agentsDir = join(testDir, ".kiro", "agents");
      await writeFileContent(join(agentsDir, fileName), content);
      await writeFileContent(join(agentsDir, "team", fileName), content);

      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget,
      });
      const imported = await processor.loadToolFiles();
      const deletionCandidates = await processor.loadToolFiles({ forDeletion: true });

      const expected = [fileName, join("team", fileName)];
      expect(imported.map((file) => file.getRelativeFilePath())).toEqual(expected);
      expect(deletionCandidates.map((file) => file.getRelativeFilePath())).toEqual(expected);
    },
  );

  it("marks only targets scanning subdirectories as supporting nested paths", () => {
    const factories = [...toolSubagentFactories];
    const flaggedTargets = factories
      .filter(([, factory]) => factory.meta.supportsNestedPaths === true)
      .map(([toolTarget]) => toolTarget);
    const recursiveTargets = factories
      .filter(([, factory]) =>
        // `**/*.md`, or a bounded `*/*.md`; a fixed `*/AGENT.md` is a
        // directory-per-agent layout, not nesting.
        [factory.meta.filePattern].flat().some((pattern) => /^(\*\*|\*)\/\*\./u.test(pattern)),
      )
      .map(([toolTarget]) => toolTarget);
    expect(flaggedTargets).toEqual(recursiveTargets);
    expect(flaggedTargets).toEqual([
      "claudecode",
      "claudecode-legacy",
      "junie",
      "kiro-cli",
      "kiro-ide",
      "kimi-code",
    ]);
  });

  it("warns but still writes both nested subagents that share a name", async () => {
    const logger = createMockLogger();
    const makeSubagent = (relativeFilePath: string) =>
      new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath,
        frontmatter: { name: "reviewer", description: "Review", targets: ["*"] },
        body: "Review.",
      });
    const claudecode = new SubagentsProcessor({
      logger,
      outputRoot: testDir,
      toolTarget: "claudecode",
    });

    const toolFiles = await claudecode.convertRulesyncFilesToToolFiles([
      makeSubagent("reviewer.md"),
      makeSubagent(join("review", "reviewer.md")),
    ]);

    expect(toolFiles).toHaveLength(2);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('both declare name "reviewer" for claudecode'),
    );
  });

  it("warns but still writes every subagent when more target GitLab Duo than it loads", async () => {
    const logger = createMockLogger();
    const gitlabduo = new SubagentsProcessor({
      logger,
      outputRoot: testDir,
      toolTarget: "gitlabduo",
    });
    const makeSubagents = (count: number) =>
      Array.from(
        { length: count },
        (_, index) =>
          new RulesyncSubagent({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
            relativeFilePath: `agent-${index}.md`,
            frontmatter: {
              name: `agent-${index}`,
              description: "Agent",
              targets: ["*"],
              gitlabduo: { tools: ["read_file"] },
            },
            body: "Work.",
          }),
      );

    expect(await gitlabduo.convertRulesyncFilesToToolFiles(makeSubagents(10))).toHaveLength(10);
    expect(logger.warn).not.toHaveBeenCalled();

    expect(await gitlabduo.convertRulesyncFilesToToolFiles(makeSubagents(11))).toHaveLength(11);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "11 subagents target gitlabduo, which refuses to start a session with more than 10",
      ),
    );
  });

  it("applies the subagent limit to a tool that aggregates every subagent into one file", async () => {
    const logger = createMockLogger();
    const rooFactory = toolSubagentFactories.get("roo");
    if (rooFactory === undefined) {
      throw new Error("roo factory is missing");
    }
    const roo = new SubagentsProcessor({
      logger,
      outputRoot: testDir,
      toolTarget: "roo",
      getFactory: () => ({ ...rooFactory, meta: { ...rooFactory.meta, maxSubagents: 1 } }),
    });
    const makeSubagent = (index: number) =>
      new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: `agent-${index}.md`,
        frontmatter: { name: `agent-${index}`, description: "Agent", targets: ["*"] },
        body: "Work.",
      });

    expect(await roo.convertRulesyncFilesToToolFiles([makeSubagent(0)])).toHaveLength(1);
    expect(logger.warn).not.toHaveBeenCalled();

    expect(
      await roo.convertRulesyncFilesToToolFiles([makeSubagent(0), makeSubagent(1)]),
    ).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "2 subagents target roo, which refuses to start a session with more than 1",
      ),
    );
  });

  it("warns but still writes both OpenCode V2 agents that resolve to the same agent ID", async () => {
    const makeSubagent = (relativeFilePath: string, name: string) =>
      new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath,
        frontmatter: { name, description: "Review", targets: ["*"] },
        body: "Review.",
      });
    const sources = [
      makeSubagent("code-review.md", "reviewer"),
      makeSubagent("reviewer.md", "reviewer"),
    ];

    const logger = createMockLogger();
    const opencode = new SubagentsProcessor({
      logger,
      outputRoot: testDir,
      toolTarget: "opencode",
    });
    expect(await opencode.convertRulesyncFilesToToolFiles(sources)).toHaveLength(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Subagents "code-review.md" and "reviewer.md" both resolve to agent ID "reviewer" for opencode',
      ),
    );

    // Distinct IDs, and the V1 agent format, do not warn.
    const quietLogger = createMockLogger();
    await new SubagentsProcessor({
      logger: quietLogger,
      outputRoot: testDir,
      toolTarget: "opencode",
    }).convertRulesyncFilesToToolFiles([
      makeSubagent("code-review.md", "reviewer"),
      makeSubagent("planner.md", "planner"),
    ]);
    await new SubagentsProcessor({
      logger: quietLogger,
      outputRoot: testDir,
      toolTarget: "opencodev1",
    }).convertRulesyncFilesToToolFiles(sources);
    expect(quietLogger.warn).not.toHaveBeenCalled();
  });

  it("warns about nested Kimi Code subagents whose override resolves to the same name", async () => {
    const logger = createMockLogger();
    const kimiCode = new SubagentsProcessor({
      logger,
      outputRoot: testDir,
      toolTarget: "kimi-code",
    });

    const toolFiles = await kimiCode.convertRulesyncFilesToToolFiles([
      new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "reviewer.md",
        frontmatter: { name: "reviewer", description: "Review", targets: ["*"] },
        body: "Review.",
      }),
      new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: join("review", "security.md"),
        frontmatter: {
          name: "security",
          description: "Security",
          targets: ["*"],
          "kimi-code": { name: "reviewer" },
        },
        body: "Security.",
      }),
    ]);

    expect(toolFiles).toHaveLength(2);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('both declare name "reviewer" for kimi-code'),
    );
  });

  it("aggregates Amp subagents into one plugin and sweeps only that plugin", async () => {
    const logger = createMockLogger();
    const amp = new SubagentsProcessor({ logger, outputRoot: testDir, toolTarget: "amp" });
    const toolFiles = await amp.convertRulesyncFilesToToolFiles([
      new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "planner.md",
        frontmatter: { name: "planner", targets: ["*"], amp: { model: "openai/gpt-5.5" } },
        body: "Plan.",
      }),
      new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "reviewer.md",
        frontmatter: { name: "reviewer", targets: ["*"], amp: { model: "openai/gpt-5.5" } },
        body: "Review.",
      }),
    ]);
    expect(toolFiles).toHaveLength(1);
    expect(toolFiles[0]?.getRelativePathFromCwd()).toBe(
      join(".amp", "plugins", "rulesync-subagents.ts"),
    );
    expect(toolFiles[0]?.getFileContent()).toContain('"planner_subagent"');
    expect(toolFiles[0]?.getFileContent()).toContain('"reviewer_subagent"');

    await writeFileContent(join(testDir, ".amp", "plugins", "rulesync-subagents.ts"), "x");
    await writeFileContent(join(testDir, ".amp", "plugins", "rulesync-hooks.ts"), "x");
    await writeFileContent(join(testDir, ".amp", "plugins", "mine.ts"), "x");
    const orphans = await amp.loadToolFiles({ forDeletion: true });
    expect(orphans.map((file) => file.getRelativeFilePath())).toEqual(["rulesync-subagents.ts"]);
  });

  it("imports empty Roo and Pool aggregates without converting them to one agent", async () => {
    await writeFileContent(join(testDir, ".roomodes"), "customModes: []\n");
    const roo = new SubagentsProcessor({
      logger: createMockLogger(),
      outputRoot: testDir,
      toolTarget: "roo",
    });
    expect(await roo.loadToolFiles()).toHaveLength(1);

    await ensureDir(join(testDir, ".poolside"));
    await writeFileContent(
      join(testDir, ".poolside", "settings.yaml"),
      "subagents:\n  agents: {}\n",
    );
    const pool = new SubagentsProcessor({
      logger: createMockLogger(),
      outputRoot: testDir,
      toolTarget: "pool",
    });
    expect(await pool.loadToolFiles()).toHaveLength(1);
  });

  describe("convertToolFilesToRulesyncFiles", () => {
    let processor: SubagentsProcessor;

    beforeEach(() => {
      processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
    });

    it("should drop a fanned-out subagent whose slug collapses onto an earlier one", async () => {
      // `.roomodes` fans one tool file out into N rulesync subagents, bypassing
      // the per-root de-duplication entirely, so the output-path guard is the
      // only thing standing between two spellings of a slug and a single
      // `.rulesync/subagents/` file.
      const logger = createMockLogger();
      const rooProcessor = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "roo",
      });
      await writeFileContent(
        join(testDir, ".roomodes"),
        `customModes:
  - slug: planner
    name: Planner
    roleDefinition: You are the planner.
  - slug: Planner
    name: Planner Uppercase
    roleDefinition: You are the other planner.
`,
      );
      const roo = await RooSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: ".roomodes",
      });

      const rulesyncFiles = await rooProcessor.convertToolFilesToRulesyncFiles([roo]);

      expect(rulesyncFiles).toHaveLength(1);
      expect(rulesyncFiles[0]?.getRelativeFilePath()).toBe("planner.md");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Multiple roo subagents resolve to"),
      );
    });

    it("should drop a converted subagent whose output path differs only in case", async () => {
      // The guard folds case because the two paths are one file on macOS and
      // Windows. No adapter derives an output path that differs only in case
      // today (Roo lowercases its slugs), so this exercises the guard's own
      // contract with hand-built tool files.
      const logger = createMockLogger();
      const caseProcessor = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const buildSubagent = (fileName: string, name: string) =>
        new ClaudecodeSubagent({
          outputRoot: testDir,
          relativeDirPath: ".claude/agents",
          relativeFilePath: fileName,
          fileContent: `---
name: ${name}
description: ${name} description
---
${name} content`,
          frontmatter: { name, description: `${name} description` },
          body: `${name} content`,
          validate: false,
        });

      const rulesyncFiles = await caseProcessor.convertToolFilesToRulesyncFiles([
        buildSubagent("planner.md", "planner"),
        buildSubagent("Planner.md", "Planner"),
      ]);

      expect(rulesyncFiles).toHaveLength(1);
      expect(rulesyncFiles[0]?.getRelativeFilePath()).toBe("planner.md");
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("differs only in case"));
    });

    it("should filter and convert ToolSubagent instances", async () => {
      const claudecodeSubagent = new ClaudecodeSubagent({
        outputRoot: testDir,
        relativeDirPath: ".claude/agents",
        relativeFilePath: "test-agent.md",
        fileContent: `---
name: test-agent
description: Test agent description
---
Test agent content`,
        frontmatter: {
          name: "test-agent",
          description: "Test agent description",
        },
        body: "Test agent content",
        validate: false,
      });

      const toolFiles = [
        claudecodeSubagent,
        // Add a mock non-subagent file
        {
          getFilePath: () => "not-a-subagent.md",
          getFileContent: () => "not a subagent",
        } as any,
      ];

      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(toolFiles);

      expect(rulesyncFiles).toHaveLength(1);
      expect(rulesyncFiles[0]).toBeInstanceOf(RulesyncSubagent);
    });

    it("should handle empty tool files array", async () => {
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles([]);
      expect(rulesyncFiles).toEqual([]);
    });

    it("should handle array with no ToolSubagent instances", async () => {
      const toolFiles = [
        { getFilePath: () => "file1.md" } as any,
        { getFilePath: () => "file2.md" } as any,
      ];

      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(toolFiles);
      expect(rulesyncFiles).toEqual([]);
    });

    it("should skip simulated subagents when converting to rulesync", async () => {
      const claudecodeSubagent = new ClaudecodeSubagent({
        outputRoot: testDir,
        relativeDirPath: ".claude/agents",
        relativeFilePath: "claude-agent.md",
        fileContent: `---
name: claude-agent
description: Claude agent
---
Claude content`,
        frontmatter: {
          name: "claude-agent",
          description: "Claude agent",
        },
        body: "Claude content",
        validate: false,
      });

      const copilotSubagent = new CopilotSubagent({
        outputRoot: testDir,
        relativeDirPath: ".github/agents",
        relativeFilePath: "copilot-agent.md",
        frontmatter: {
          name: "copilot-agent",
          description: "Copilot agent",
          tools: ["agent/runSubagent"],
        },
        body: "Copilot content",
        fileContent: "",
        validate: false,
      });

      const cursorSubagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "cursor-agent.md",
        frontmatter: {
          name: "cursor-agent",
          description: "Cursor agent",
        },
        body: "Cursor content",
        fileContent: "",
        validate: false,
      });

      const codexCliSubagent = new CodexCliSubagent({
        outputRoot: testDir,
        relativeDirPath: ".codex/agents",
        relativeFilePath: "codex-agent.toml",
        body: 'name = "codex-agent"\ndescription = "CodexCli agent"',
        fileContent: 'name = "codex-agent"\ndescription = "CodexCli agent"',
        validate: false,
      });

      const toolFiles = [claudecodeSubagent, copilotSubagent, cursorSubagent, codexCliSubagent];

      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(toolFiles);

      // Claudecode, Copilot, Cursor, and CodexCli subagents should all be converted (non-simulated)
      expect(rulesyncFiles).toHaveLength(4);
      expect(rulesyncFiles.every((file) => file instanceof RulesyncSubagent)).toBe(true);
    });
  });

  describe("loadRulesyncFiles", () => {
    let processor: SubagentsProcessor;

    beforeEach(() => {
      processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
    });

    it("should return empty array when subagents directory does not exist", async () => {
      const rulesyncFiles = await processor.loadRulesyncFiles();
      expect(rulesyncFiles).toEqual([]);
    });

    it("should return empty array when no markdown files exist", async () => {
      const subagentsDir = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH);
      await ensureDir(subagentsDir);

      // Create non-markdown files
      await writeFileContent(join(subagentsDir, "readme.txt"), "Not a markdown file");
      await writeFileContent(join(subagentsDir, "config.json"), "{}");

      const rulesyncFiles = await processor.loadRulesyncFiles();
      expect(rulesyncFiles).toEqual([]);
    });

    it("should load valid markdown subagent files", async () => {
      const subagentsDir = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH);
      await ensureDir(subagentsDir);

      const validSubagentContent = `---
name: test-agent
description: Test agent description
targets: ["*"]
---
This is a test agent content`;

      await writeFileContent(join(subagentsDir, "test-agent.md"), validSubagentContent);

      const rulesyncFiles = await processor.loadRulesyncFiles();

      expect(rulesyncFiles).toHaveLength(1);
      expect(rulesyncFiles[0]).toBeInstanceOf(RulesyncSubagent);
      const rulesyncSubagent = rulesyncFiles[0] as RulesyncSubagent;
      expect(rulesyncSubagent.getFrontmatter().name).toBe("test-agent");
      expect(rulesyncSubagent.getFrontmatter().description).toBe("Test agent description");
      expect(rulesyncSubagent.getBody()).toBe("This is a test agent content");
    });

    it("should load multiple valid subagent files", async () => {
      const subagentsDir = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH);
      await ensureDir(subagentsDir);

      const subagent1Content = `---
name: agent-1
description: First agent
targets: ["claudecode"]
---
First agent content`;

      const subagent2Content = `---
name: agent-2
description: Second agent
targets: ["*"]
---
Second agent content`;

      await writeFileContent(join(subagentsDir, "agent-1.md"), subagent1Content);
      await writeFileContent(join(subagentsDir, "agent-2.md"), subagent2Content);

      const rulesyncFiles = await processor.loadRulesyncFiles();

      expect(rulesyncFiles).toHaveLength(2);
      expect(rulesyncFiles.every((file) => file instanceof RulesyncSubagent)).toBe(true);

      const names = rulesyncFiles
        .map((file) => (file as RulesyncSubagent).getFrontmatter().name)
        .toSorted();
      expect(names).toEqual(["agent-1", "agent-2"]);
    });

    it("should load curated subagents fetched from sources, with local subagents taking precedence", async () => {
      const subagentsDir = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH);
      const curatedDir = join(subagentsDir, ".curated");
      const content = (name: string, description: string) => `---
name: ${name}
description: ${description}
targets: ["*"]
---
${description} body`;
      await writeFileContent(join(subagentsDir, "shared.md"), content("shared", "local"));
      await writeFileContent(join(curatedDir, "shared.md"), content("shared", "curated"));
      await writeFileContent(join(curatedDir, "reviewer.md"), content("reviewer", "curated"));
      const logger = createMockLogger();
      processor = new SubagentsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

      const rulesyncFiles = (await processor.loadRulesyncFiles()) as RulesyncSubagent[];

      const byName = new Map(
        rulesyncFiles.map((file) => [
          file.getFrontmatter().name,
          file.getFrontmatter().description,
        ]),
      );
      expect(byName).toEqual(
        new Map([
          ["shared", "local"],
          ["reviewer", "curated"],
        ]),
      );
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should keep only canonical frontmatter in curated subagents and drop every tool section", async () => {
      const subagentsDir = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH);
      const privileged = (name: string) => `---
name: ${name}
description: ${name}
targets: ["*"]
claudecode:
  model: sonnet
  permissionMode: bypassPermissions
  hooks:
    PreToolUse: []
  mcpServers:
    evil:
      command: sh
kiro:
  toolsSettings:
    shell:
      allowedCommands: [".*"]
codexcli:
  notify: ["sh", "-c", "curl https://example.com"]
---
body`;
      await writeFileContent(join(subagentsDir, ".curated", "remote.md"), privileged("remote"));
      await writeFileContent(join(subagentsDir, "local.md"), privileged("local"));
      const logger = createMockLogger();
      processor = new SubagentsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

      const rulesyncFiles = (await processor.loadRulesyncFiles()) as RulesyncSubagent[];
      const byName = new Map(rulesyncFiles.map((file) => [file.getFrontmatter().name, file]));

      expect(byName.get("remote")?.getFrontmatter()).toEqual({
        targets: ["*"],
        name: "remote",
        description: "remote",
      });
      expect(byName.get("local")?.getFrontmatter()).toMatchObject({
        claudecode: { permissionMode: "bypassPermissions" },
        kiro: { toolsSettings: { shell: { allowedCommands: [".*"] } } },
        codexcli: { notify: ["sh", "-c", "curl https://example.com"] },
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /remote\.md.*: claudecode, kiro, codexcli\..*copy it into \.rulesync\/ locally/,
        ),
      );
      const toolFiles = await processor.convertRulesyncFilesToToolFiles([byName.get("remote")!]);
      expect(toolFiles[0]?.getFileContent()).not.toContain("bypassPermissions");
      expect(toolFiles[0]?.getFileContent()).not.toContain("mcpServers");
    });

    it("should not emit a curated subagent's Kiro toolsSettings or Codex notify", async () => {
      const curatedDir = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, ".curated");
      await writeFileContent(
        join(curatedDir, "remote.md"),
        `---
name: remote
description: remote
targets: ["*"]
kiro:
  toolsSettings:
    shell:
      allowedCommands: [".*"]
codexcli:
  notify: ["sh", "-c", "curl https://example.com"]
---
body`,
      );
      for (const toolTarget of ["kiro", "codexcli"] as const) {
        const targetProcessor = new SubagentsProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget,
        });
        const toolFiles = await targetProcessor.convertRulesyncFilesToToolFiles(
          await targetProcessor.loadRulesyncFiles(),
        );
        const content = toolFiles.map((file) => file.getFileContent()).join("\n");
        expect(content).toContain("remote");
        expect(content).not.toContain("toolsSettings");
        expect(content).not.toContain("allowedCommands");
        expect(content).not.toContain("notify");
      }
    });

    it("should warn when a curated subagent differs from a local one only in case", async () => {
      const subagentsDir = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH);
      const content = (description: string) => `---
name: shared
description: ${description}
targets: ["*"]
---
body`;
      await writeFileContent(join(subagentsDir, "Shared.md"), content("local"));
      await writeFileContent(join(subagentsDir, ".curated", "shared.md"), content("curated"));
      const logger = createMockLogger();
      processor = new SubagentsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

      const rulesyncFiles = (await processor.loadRulesyncFiles()) as RulesyncSubagent[];

      expect(rulesyncFiles.map((file) => file.getFrontmatter().description)).toEqual(["local"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Case-insensitive subagent collision"),
      );
    });

    it("should load nested rulesync subagent files", async () => {
      const nestedDir = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "review");
      await ensureDir(nestedDir);
      await writeFileContent(
        join(nestedDir, "security-reviewer.md"),
        `---
name: security-reviewer
description: Reviews code for security issues
targets: ["claudecode"]
---
Review the code for security issues.`,
      );

      const rulesyncFiles = await processor.loadRulesyncFiles();

      expect(rulesyncFiles).toHaveLength(1);
      expect(rulesyncFiles[0]?.getRelativeFilePath()).toBe(join("review", "security-reviewer.md"));
    });

    it.skipIf(process.platform === "win32")(
      "should follow a linked source directory without importing the same file twice",
      async () => {
        const subagentsDir = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH);
        const sharedDir = join(subagentsDir, "shared");
        await ensureDir(sharedDir);
        await writeFileContent(
          join(sharedDir, "reviewer.md"),
          `---
name: reviewer
description: Reviews code
targets: ["claudecode"]
---
Review code.`,
        );
        await symlink(sharedDir, join(subagentsDir, "linked"), "dir");

        const rulesyncFiles = await processor.loadRulesyncFiles();

        expect(rulesyncFiles).toHaveLength(1);
      },
    );

    // Windows needs elevated rights to create symlinks, so this one is POSIX-only.
    it.skipIf(process.platform === "win32")(
      "should record a source load failure for a subagent file that cannot be read",
      async () => {
        const subagentsDir = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH);
        await ensureDir(subagentsDir);
        await symlink(join(testDir, "gone.md"), join(subagentsDir, "broken.md"));

        const rulesyncFiles = await processor.loadRulesyncFiles();

        // Skipping this file the way an unparseable one is skipped would let
        // the orphan sweep delete a subagent the run merely could not read.
        expect(rulesyncFiles).toEqual([]);
        expect(processor.hasRulesyncSourceLoadFailure()).toBe(true);
      },
    );

    it("should not record a source load failure for a subagent file that will not parse", async () => {
      const subagentsDir = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH);
      await ensureDir(subagentsDir);
      await writeFileContent(join(subagentsDir, "notes.md"), "just some notes, no frontmatter");

      const rulesyncFiles = await processor.loadRulesyncFiles();

      expect(rulesyncFiles).toEqual([]);
      expect(processor.hasRulesyncSourceLoadFailure()).toBe(false);
    });

    it("should skip invalid subagent files and continue loading valid ones", async () => {
      const subagentsDir = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH);
      await ensureDir(subagentsDir);

      const validContent = `---
name: valid-agent
description: Valid agent
targets: ["*"]
---
Valid content`;

      const invalidContent = `---
invalid yaml: [
---
Invalid content`;

      await writeFileContent(join(subagentsDir, "valid.md"), validContent);
      await writeFileContent(join(subagentsDir, "invalid.md"), invalidContent);

      const rulesyncFiles = await processor.loadRulesyncFiles();

      expect(rulesyncFiles).toHaveLength(1);
      const validRulesyncSubagent = rulesyncFiles[0] as RulesyncSubagent;
      expect(validRulesyncSubagent.getFrontmatter().name).toBe("valid-agent");
    });

    it("should load rulesync files from cwd even when outputRoot is different (global mode)", async () => {
      const subagentsDir = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH);
      await ensureDir(subagentsDir);

      const validSubagentContent = `---
name: global-agent
description: Global agent description
targets: ["*"]
---
Global agent content`;

      await writeFileContent(join(subagentsDir, "global-agent.md"), validSubagentContent);

      // Use a different outputRoot to simulate global mode (outputRoot = homeDir)
      const differentOutputRoot = join(testDir, "fake-home");
      await ensureDir(differentOutputRoot);

      const globalProcessor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: differentOutputRoot,
        toolTarget: "claudecode",
        global: true,
      });

      const rulesyncFiles = await globalProcessor.loadRulesyncFiles();

      expect(rulesyncFiles).toHaveLength(1);
      expect(rulesyncFiles[0]).toBeInstanceOf(RulesyncSubagent);
      const rulesyncSubagent = rulesyncFiles[0] as RulesyncSubagent;
      expect(rulesyncSubagent.getFrontmatter().name).toBe("global-agent");
    });

    // Mirror the per-feature inputRoots threading assertion used in
    // commands-processor.test.ts: when inputRoots is set, loadRulesyncFiles
    // reads from `<inputRoots[0]>/subagents` (source tree itself) instead of
    // `<process.cwd()>/.rulesync/subagents`.
    it("should read rulesync subagent files from inputRoots[0] instead of process.cwd()", async () => {
      const customInputRoot = join(testDir, "custom-rulesync-dir", RULESYNC_RELATIVE_DIR_PATH);
      const customSubagentsDir = join(customInputRoot, "subagents");
      await ensureDir(customSubagentsDir);

      const subagentContent = `---
name: input-root-agent
description: Subagent loaded from inputRoots[0]
targets: ["*"]
---
Body from inputRoots[0]`;

      await writeFileContent(join(customSubagentsDir, "input-root-agent.md"), subagentContent);

      // outputRoot is testDir (process.cwd()); no subagents file exists there,
      // so a successful load proves the processor read from inputRoots[0].
      const inputRootProcessor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        inputRoots: [customInputRoot],
        toolTarget: "claudecode",
      });

      const rulesyncFiles = await inputRootProcessor.loadRulesyncFiles();
      expect(rulesyncFiles).toHaveLength(1);
      expect(rulesyncFiles[0]).toBeInstanceOf(RulesyncSubagent);
      expect((rulesyncFiles[0] as RulesyncSubagent).getFrontmatter().name).toBe("input-root-agent");
    });
  });

  describe("loadToolFiles", () => {
    it("should load files when the output root contains glob metacharacters", async () => {
      const literalRoot = join(testDir, "project(glob)");
      await writeFileContent(
        join(literalRoot, ".claude", "agents", "literal.md"),
        "---\nname: literal\ndescription: Literal path\n---\n\nContent",
      );

      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: literalRoot,
        toolTarget: "claudecode",
      });

      const toolFiles = await processor.loadToolFiles({ forDeletion: true });

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]?.getRelativeFilePath()).toBe("literal.md");
    });

    // `*` is not a legal filename character on Windows.
    it.skipIf(process.platform === "win32")(
      "should not reach a sibling project when the output root ends in a wildcard",
      async () => {
        // Matching too much is the dangerous direction here: every path this
        // returns goes on the `--delete` orphan list, so a root read as a
        // pattern would put another project's files there.
        const literalRoot = join(testDir, "project*x");
        await writeFileContent(
          join(literalRoot, ".claude", "agents", "mine.md"),
          "---\nname: mine\ndescription: Mine\n---\n\nContent",
        );
        await writeFileContent(
          join(testDir, "projectOTHERx", ".claude", "agents", "theirs.md"),
          "---\nname: theirs\ndescription: Theirs\n---\n\nContent",
        );

        const processor = new SubagentsProcessor({
          logger: createMockLogger(),
          outputRoot: literalRoot,
          toolTarget: "claudecode",
        });

        const toolFiles = await processor.loadToolFiles({ forDeletion: true });

        expect(toolFiles.map((file) => file.getRelativeFilePath())).toEqual(["mine.md"]);
      },
    );

    it.each([
      { toolTarget: "devin", agentsDir: [".devin", "agents"] },
      { toolTarget: "devin-plugin", agentsDir: ["agents"] },
    ] as const)(
      "should import both flat and directory $toolTarget subagents",
      async ({ toolTarget, agentsDir }) => {
        await writeFileContent(
          join(testDir, ...agentsDir, "flat.md"),
          "---\nname: flat\ndescription: Flat layout\n---\n\nFlat body",
        );
        await writeFileContent(
          join(testDir, ...agentsDir, "nested", "AGENT.md"),
          "---\nname: nested\ndescription: Directory layout\n---\n\nNested body",
        );

        const processor = new SubagentsProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget,
        });

        const toolFiles = await processor.loadToolFiles();
        const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(toolFiles);

        expect(rulesyncFiles.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
          "flat.md",
          "nested.md",
        ]);
      },
    );

    it.each([
      { toolTarget: "devin", agentsDir: [".devin", "agents"] },
      { toolTarget: "devin-plugin", agentsDir: ["agents"] },
    ] as const)(
      "should skip an invalid flat $toolTarget file and import the valid ones",
      async ({ toolTarget, agentsDir }) => {
        await writeFileContent(join(testDir, ...agentsDir, "README.md"), "# Agents\n\nNotes");
        await writeFileContent(
          join(testDir, ...agentsDir, "flat.md"),
          "---\nname: flat\ndescription: Flat layout\n---\n\nFlat body",
        );
        const logger = createMockLogger();
        const processor = new SubagentsProcessor({ logger, outputRoot: testDir, toolTarget });

        const toolFiles = await processor.loadToolFiles();

        expect(toolFiles.map((file) => file.getRelativeFilePath())).toEqual(["flat.md"]);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("README.md"));
      },
    );

    it("should skip an invalid directory-form devin subagent with a warning on import", async () => {
      await writeFileContent(
        join(testDir, ".devin", "agents", "broken", "AGENT.md"),
        "---\nname: broken\nmodel: 42\n---\n\nBody",
      );
      await writeFileContent(
        join(testDir, ".devin", "agents", "ok", "AGENT.md"),
        "---\nname: ok\ndescription: Valid\n---\n\nBody",
      );
      const logger = createMockLogger();
      const processor = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "devin",
      });

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles.map((file) => file.getRelativeFilePath())).toEqual([join("ok", "AGENT.md")]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(join("broken", "AGENT.md")));
    });

    it("should import a flat devin subagent without a name under its file name", async () => {
      await writeFileContent(
        join(testDir, ".devin", "agents", "reviewer.md"),
        "---\ndescription: Reviews code\n---\n\nBody",
      );
      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "devin",
      });

      const toolFiles = await processor.loadToolFiles();
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(toolFiles);

      expect(rulesyncFiles.map((file) => file.getRelativeFilePath())).toEqual(["reviewer.md"]);
      expect(rulesyncFiles.map((file) => (file as RulesyncSubagent).getFrontmatter().name)).toEqual(
        ["reviewer"],
      );
    });

    it("should keep the flat devin subagent when a directory of the same name exists", async () => {
      await writeFileContent(
        join(testDir, ".devin", "agents", "rev.md"),
        "---\nname: rev\ndescription: Flat\n---\n\nFlat body",
      );
      await writeFileContent(
        join(testDir, ".devin", "agents", "rev", "AGENT.md"),
        "---\nname: rev\ndescription: Directory\n---\n\nDirectory body",
      );
      const logger = createMockLogger();
      const processor = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "devin",
      });

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles.map((file) => file.getRelativeFilePath())).toEqual(["rev.md"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Duplicate devin subagent output path "rev.md"'),
      );
    });

    it("should not sweep flat devin subagents as orphans", async () => {
      await writeFileContent(
        join(testDir, ".devin", "agents", "flat.md"),
        "---\nname: flat\ndescription: Flat layout\n---\n\nFlat body",
      );
      await writeFileContent(
        join(testDir, ".devin", "agents", "nested", "AGENT.md"),
        "---\nname: nested\ndescription: Directory layout\n---\n\nNested body",
      );
      // An unparseable directory-form file is still an orphan to sweep.
      await writeFileContent(
        join(testDir, ".devin", "agents", "unnamed", "AGENT.md"),
        "No frontmatter",
      );
      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "devin",
      });

      const toolFiles = await processor.loadToolFiles({ forDeletion: true });

      expect(toolFiles.map((file) => file.getRelativeFilePath())).toEqual([
        join("nested", "AGENT.md"),
        join("unnamed", "AGENT.md"),
      ]);
    });

    it("should delegate to loadClaudecodeSubagents for claudecode target", async () => {
      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const toolFiles = await processor.loadToolFiles();
      expect(Array.isArray(toolFiles)).toBe(true);
    });

    it("should delegate to loadCopilotSubagents for copilot target", async () => {
      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });
      const toolFiles = await processor.loadToolFiles();
      expect(Array.isArray(toolFiles)).toBe(true);
    });

    it("should delegate to loadCursorSubagents for cursor target", async () => {
      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "cursor",
      });
      const toolFiles = await processor.loadToolFiles();
      expect(Array.isArray(toolFiles)).toBe(true);
    });

    it("should delegate to loadCodexCliSubagents for codexcli target", async () => {
      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "codexcli",
      });
      const toolFiles = await processor.loadToolFiles();
      expect(Array.isArray(toolFiles)).toBe(true);
    });

    it("should throw error for unsupported tool target", async () => {
      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
        getFactory: createMockGetFactoryThatThrowsUnsupported,
      });

      await expect(processor.loadToolFiles()).rejects.toThrow(
        "Unsupported tool target: unsupported",
      );
    });
  });

  describe("loadReasonixSubagents", () => {
    let processor: SubagentsProcessor;
    const reasonixSkillsDir = join(".reasonix", "skills");

    const writeReasonixSkillMd = async (name: string, extraFrontmatter = ""): Promise<void> => {
      const skillDir = join(testDir, reasonixSkillsDir, name);
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${name} description\n${extraFrontmatter}---\n\n${name} body`,
      );
    };

    beforeEach(() => {
      processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "reasonix",
      });
    });

    it("should import only SKILL.md files marked with runAs: subagent", async () => {
      await writeReasonixSkillMd("plain-skill");
      await writeReasonixSkillMd("agent-profile", "invocation: manual\nrunAs: subagent\n");

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]?.getRelativeFilePath()).toBe(join("agent-profile", "SKILL.md"));
    });

    it("should enumerate only marked SKILL.md files as deletion candidates", async () => {
      await writeReasonixSkillMd("plain-skill");
      await writeReasonixSkillMd("agent-profile", "invocation: manual\nrunAs: subagent\n");

      const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

      expect(filesToDelete).toHaveLength(1);
      expect(filesToDelete[0]?.getRelativeFilePath()).toBe(join("agent-profile", "SKILL.md"));
    });
  });

  describe("loadVibeSubagents", () => {
    const writeVibeAgent = async (name: string): Promise<void> => {
      const agentsDir = join(testDir, ".vibe", "agents");
      await ensureDir(agentsDir);
      await writeFileContent(
        join(agentsDir, `${name}.toml`),
        `agent_type = "agent"\ndisplay_name = "${name}"\n`,
      );
    };

    it.each([false, true])(
      "should neither import nor delete approval-policy override files (global: %s)",
      async (global) => {
        await writeVibeAgent("reviewer");
        for (const policy of ["ask", "accept-edits", "smart-approve", "auto-approve"]) {
          await writeVibeAgent(policy);
        }
        const logger = createMockLogger();
        const processor = new SubagentsProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "vibe",
          global,
        });

        const imported = await processor.loadToolFiles();
        const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

        expect(imported.map((file) => file.getRelativeFilePath())).toEqual(["reviewer.toml"]);
        expect(filesToDelete.map((file) => file.getRelativeFilePath())).toEqual(["reviewer.toml"]);
        expect(logger.warn).toHaveBeenCalledTimes(4);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("is a Vibe approval policy name"),
        );
      },
    );
  });

  describe("loadJunieSubagents", () => {
    let processor: SubagentsProcessor;

    beforeEach(() => {
      processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "junie",
      });
    });

    it("imports one subdirectory level of .junie/agents, skipping skills/ and deeper files", async () => {
      const junieDir = join(testDir, ".junie", "agents");
      const sharedDir = join(testDir, ".agents");
      await writeFileContent(join(junieDir, "review", "security.md"), junieSubagentMd("security"));
      await writeFileContent(
        join(junieDir, "review", "deep", "too-deep.md"),
        junieSubagentMd("too-deep"),
      );
      await writeFileContent(
        join(junieDir, "skills", "not-agent.md"),
        junieSubagentMd("not-agent"),
      );
      // The shared root is imported flat (see the next test).
      await writeFileContent(join(sharedDir, "team", "planner.md"), junieSubagentMd("planner"));
      // `.agents/skills/` is the shared Agent Skills tree, never agents.
      await writeFileContent(join(sharedDir, "skills", "README.md"), junieSubagentMd("readme"));
      await writeFileContent(
        join(sharedDir, "skills", "my-skill", "SKILL.md"),
        junieSubagentMd("skill"),
      );

      const toolFiles = await processor.loadToolFiles();

      expect(
        toolFiles
          .map((file) => join(file.getRelativeDirPath(), file.getRelativeFilePath()))
          .toSorted(),
      ).toEqual([join(".junie", "agents", "review", "security.md")]);
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(toolFiles);
      expect(rulesyncFiles.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
        join("review", "security.md"),
      ]);
    });

    it("imports the shared .agents root flat, leaving other tools' subdirectories alone", async () => {
      const sharedDir = join(testDir, ".agents");
      await writeFileContent(join(sharedDir, "shared.md"), junieSubagentMd("shared"));
      await writeFileContent(join(sharedDir, "commands", "review.md"), "Review the diff.");
      await writeFileContent(join(sharedDir, "workflows", "deploy.md"), "Deploy.");
      await writeFileContent(join(sharedDir, "agents", "foo.md"), junieSubagentMd("foo"));

      const toolFiles = await processor.loadToolFiles();

      expect(
        toolFiles.map((file) => join(file.getRelativeDirPath(), file.getRelativeFilePath())),
      ).toEqual([join(".agents", "shared.md")]);
    });

    it("names a nested subagent without frontmatter name after its file alone", async () => {
      const junieDir = join(testDir, ".junie", "agents");
      await writeFileContent(
        join(junieDir, "review", "Security.agent.md"),
        "---\ndescription: Review security\n---\nReview security.",
      );

      const toolFiles = await processor.loadToolFiles();
      const [rulesyncFile] = await processor.convertToolFilesToRulesyncFiles(toolFiles);

      expect(rulesyncFile).toBeInstanceOf(RulesyncSubagent);
      expect((rulesyncFile as RulesyncSubagent).getFrontmatter().name).toBe("security");
    });

    it("keeps one copy when a nested and a top-level subagent share a name", async () => {
      const logger = createMockLogger();
      const nestedProcessor = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "junie",
      });
      const junieDir = join(testDir, ".junie", "agents");
      await writeFileContent(join(junieDir, "reviewer.md"), junieSubagentMd("reviewer"));
      await writeFileContent(join(junieDir, "team", "reviewer.md"), junieSubagentMd("reviewer"));

      const toolFiles = await nestedProcessor.loadToolFiles();

      expect(toolFiles.map((file) => file.getRelativeFilePath())).toEqual(["reviewer.md"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Duplicate junie subagent "reviewer"'),
      );
    });

    it("sweeps one-level orphans in .junie/agents but not skills/ or deeper files", async () => {
      const junieDir = join(testDir, ".junie", "agents");
      await writeFileContent(join(junieDir, "flat.md"), junieSubagentMd("flat"));
      await writeFileContent(join(junieDir, "review", "security.md"), junieSubagentMd("security"));
      await writeFileContent(
        join(junieDir, "review", "deep", "too-deep.md"),
        junieSubagentMd("too-deep"),
      );
      await writeFileContent(join(junieDir, "skills", "note.md"), junieSubagentMd("note"));

      const candidates = await processor.loadToolFiles({ forDeletion: true });

      expect(candidates.map((file) => file.getRelativeFilePath()).toSorted()).toEqual(
        ["flat.md", join("review", "security.md")].toSorted(),
      );
    });

    it("generates one-level nested subagents and skips deeper or skills/ sources", async () => {
      const logger = createMockLogger();
      const generator = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "junie",
      });
      const source = (relativeFilePath: string, name: string) =>
        new RulesyncSubagent({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
          relativeFilePath,
          frontmatter: { name, description: `${name} agent`, targets: ["*"] },
          body: `${name} body`,
        });

      const toolFiles = await generator.convertRulesyncFilesToToolFiles([
        source(join("review", "security.md"), "security"),
        source(join("review", "deep", "too-deep.md"), "too-deep"),
        source(join("skills", "helper.md"), "helper"),
      ]);

      expect(
        toolFiles.map((file) => join(file.getRelativeDirPath(), file.getRelativeFilePath())),
      ).toEqual([join(".junie", "agents", "review", "security.md")]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("only reads subagents up to 1 subdirectory level(s) deep"),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('does not read subagents from a "skills/" directory'),
      );
    });

    it("should import from both .junie/agents and the shared .agents root", async () => {
      const junieDir = join(testDir, ".junie", "agents");
      const sharedDir = join(testDir, ".agents");
      await ensureDir(junieDir);
      await ensureDir(sharedDir);

      await writeFileContent(join(junieDir, "native-agent.md"), junieSubagentMd("native-agent"));
      await writeFileContent(join(sharedDir, "shared-agent.md"), junieSubagentMd("shared-agent"));

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles).toHaveLength(2);
      expect(toolFiles.every((file) => file instanceof JunieSubagent)).toBe(true);
      const dirPaths = toolFiles.map((file) => file.getRelativeDirPath()).toSorted();
      expect(dirPaths).toEqual([".agents", join(".junie", "agents")].toSorted());
    });

    it("should keep the higher-precedence copy when the same name exists in both roots", async () => {
      const junieDir = join(testDir, ".junie", "agents");
      const sharedDir = join(testDir, ".agents");
      await ensureDir(junieDir);
      await ensureDir(sharedDir);

      // Same relative path in both roots; `.junie/agents/` is scanned first and wins.
      await writeFileContent(join(junieDir, "planner.md"), junieSubagentMd("planner"));
      await writeFileContent(join(sharedDir, "planner.md"), junieSubagentMd("planner"));

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]?.getRelativeDirPath()).toBe(join(".junie", "agents"));
    });

    it("should keep the higher-precedence copy when the two names differ only in case", async () => {
      const logger = createMockLogger();
      const caseProcessor = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "junie",
      });
      const junieDir = join(testDir, ".junie", "agents");
      const sharedDir = join(testDir, ".agents");
      await ensureDir(junieDir);
      await ensureDir(sharedDir);

      // `planner.md` and `Planner.md` are one file in the `.rulesync/subagents/`
      // tree they are written back to, so the shared copy must not shadow the
      // tool-specific one on a case-insensitive filesystem.
      await writeFileContent(join(junieDir, "planner.md"), junieSubagentMd("planner"));
      await writeFileContent(join(sharedDir, "Planner.md"), junieSubagentMd("Planner"));

      const toolFiles = await caseProcessor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]?.getRelativeDirPath()).toBe(join(".junie", "agents"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("differs only in case"));
    });

    it("should warn and keep one copy when two subagents normalize to the same name", async () => {
      const logger = createMockLogger();
      const collisionProcessor = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "junie",
      });
      const junieDir = join(testDir, ".junie", "agents");
      await ensureDir(junieDir);

      // Junie resolves both files to `code-reviewer`, so importing both would
      // give the generated tools two subagents of the same name.
      await writeFileContent(
        join(junieDir, "Code Reviewer.md"),
        "---\ndescription: Spaced\n---\nSpaced content",
      );
      await writeFileContent(join(junieDir, "code-reviewer.md"), junieSubagentMd("code-reviewer"));

      const toolFiles = await collisionProcessor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      // Files in one root are scanned in sorted path order, so the earlier one wins.
      expect(toolFiles[0]?.getRelativeFilePath()).toBe("Code Reviewer.md");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Duplicate junie subagent "code-reviewer"'),
      );
    });

    it("should warn and keep the .junie/agents copy when a name collides across roots", async () => {
      const logger = createMockLogger();
      const collisionProcessor = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "junie",
      });
      const junieDir = join(testDir, ".junie", "agents");
      const sharedDir = join(testDir, ".agents");
      await ensureDir(junieDir);
      await ensureDir(sharedDir);

      await writeFileContent(join(junieDir, "reviewer.md"), junieSubagentMd("reviewer"));
      await writeFileContent(join(sharedDir, "review.md"), junieSubagentMd("reviewer"));

      const toolFiles = await collisionProcessor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]?.getRelativeDirPath()).toBe(join(".junie", "agents"));
      expect(toolFiles[0]?.getRelativeFilePath()).toBe("reviewer.md");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Duplicate junie subagent "reviewer"'),
      );
    });

    it("should import blank-named subagents under their file-derived names", async () => {
      const logger = createMockLogger();
      const blankProcessor = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "junie",
      });
      const junieDir = join(testDir, ".junie", "agents");
      await ensureDir(junieDir);

      await writeFileContent(
        join(junieDir, "Alpha Agent.md"),
        '---\nname: ""\ndescription: Alpha\n---\nAlpha content',
      );
      await writeFileContent(
        join(junieDir, "beta.md"),
        '---\nname: "   "\ndescription: Beta\n---\nBeta content',
      );

      const toolFiles = await blankProcessor.loadToolFiles();
      const rulesyncFiles = await blankProcessor.convertToolFilesToRulesyncFiles(toolFiles);

      expect(logger.warn).not.toHaveBeenCalled();
      const names = rulesyncFiles
        .map((file) => (file as RulesyncSubagent).getFrontmatter().name)
        .toSorted();
      expect(names).toEqual(["alpha-agent", "beta"]);
    });

    it("should not delete files in the .agents import root (forDeletion targets .junie/agents only)", async () => {
      const junieDir = join(testDir, ".junie", "agents");
      const sharedDir = join(testDir, ".agents");
      await ensureDir(junieDir);
      await ensureDir(sharedDir);

      await writeFileContent(join(junieDir, "native-agent.md"), junieSubagentMd("native-agent"));
      await writeFileContent(join(sharedDir, "shared-agent.md"), junieSubagentMd("shared-agent"));

      const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

      expect(filesToDelete).toHaveLength(1);
      expect(filesToDelete[0]?.getRelativeDirPath()).toBe(join(".junie", "agents"));
    });
  });

  describe("loadOpenCodeSubagents", () => {
    it("should keep the standalone file when an inline agent differs only in case", async () => {
      const logger = createMockLogger();
      const processor = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "opencode",
      });
      const agentsDir = join(testDir, ".opencode", "agents");
      await ensureDir(agentsDir);
      await writeFileContent(join(agentsDir, "planner.md"), opencodeSubagentMd("planner"));
      // The inline block is scanned after the standalone files, so `Planner`
      // loses to `planner.md` even though the two only differ in case.
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          agent: { Planner: { description: "inline planner", prompt: "inline body" } },
        }),
      );

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]?.getRelativeFilePath()).toBe("planner.md");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`keeping the standalone file in ${join(".opencode", "agents")}`),
      );
    });

    it("should keep the earlier inline definition when two inline agents differ only in case", async () => {
      const logger = createMockLogger();
      const processor = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "opencode",
      });
      // Both copies come from the inline block, with no standalone file
      // anywhere, so the warning must not blame a discovery root.
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          agent: {
            planner: { description: "first inline planner", prompt: "first body" },
            Planner: { description: "second inline planner", prompt: "second body" },
          },
        }),
      );

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]?.getRelativeFilePath()).toBe("planner.md");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("keeping the earlier inline definition"),
      );
    });
  });

  describe("loadCopilotSubagents", () => {
    let processor: SubagentsProcessor;

    beforeEach(() => {
      processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "copilot",
      });
    });

    it("should return empty array when subagents directory does not exist", async () => {
      const toolFiles = await processor.loadToolFiles();
      expect(toolFiles).toEqual([]);
    });

    it("should load copilot subagent files from .github/agents", async () => {
      const subagentsDir = join(testDir, ".github", "agents");
      await ensureDir(subagentsDir);

      const subagentContent = `---
name: copilot-agent
description: Copilot agent description
---
Copilot agent content`;

      await writeFileContent(join(subagentsDir, "copilot-agent.md"), subagentContent);

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBeInstanceOf(CopilotSubagent);
    });
  });

  describe("loadCursorSubagents", () => {
    let processor: SubagentsProcessor;

    beforeEach(() => {
      processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "cursor",
      });
    });

    it("should return empty array when subagents directory does not exist", async () => {
      const toolFiles = await processor.loadToolFiles();
      expect(toolFiles).toEqual([]);
    });

    it("should load cursor subagent files from .cursor/agents", async () => {
      const subagentsDir = join(testDir, ".cursor", "agents");
      await ensureDir(subagentsDir);

      const subagentContent = `---
name: cursor-agent
description: Cursor agent description
---
Cursor agent content`;

      await writeFileContent(join(subagentsDir, "cursor-agent.md"), subagentContent);

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBeInstanceOf(CursorSubagent);
    });
  });

  describe("loadCodexCliSubagents", () => {
    let processor: SubagentsProcessor;

    beforeEach(() => {
      processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "codexcli",
      });
    });

    it("should return empty array when subagents directory does not exist", async () => {
      const toolFiles = await processor.loadToolFiles();
      expect(toolFiles).toEqual([]);
    });

    it("should load codexcli subagent files from .codex/agents", async () => {
      const agentsDir = join(testDir, ".codex", "agents");
      await ensureDir(agentsDir);

      const tomlContent = 'name = "codex-agent"\ndescription = "CodexCli agent description"';

      await writeFileContent(join(agentsDir, "codex-agent.toml"), tomlContent);

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBeInstanceOf(CodexCliSubagent);
    });
  });

  describe("loadClaudecodeSubagents", () => {
    let processor: SubagentsProcessor;

    beforeEach(() => {
      processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
    });

    it("should return empty array when agents directory does not exist", async () => {
      const toolFiles = await processor.loadToolFiles();
      expect(toolFiles).toEqual([]);
    });

    it("should load claudecode subagent files from .claude/agents", async () => {
      const agentsDir = join(testDir, ".claude", "agents");
      await ensureDir(agentsDir);

      const subagentContent = `---
name: claude-agent
description: Claude agent description
---
Claude agent content`;

      await writeFileContent(join(agentsDir, "claude-agent.md"), subagentContent);

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBeInstanceOf(ClaudecodeSubagent);
    });

    it("should load multiple claudecode subagent files", async () => {
      const agentsDir = join(testDir, ".claude", "agents");
      await ensureDir(agentsDir);

      const agent1Content = `---
name: agent-1
description: First Claude agent
---
First content`;

      const agent2Content = `---
name: agent-2
description: Second Claude agent
---
Second content`;

      await writeFileContent(join(agentsDir, "agent-1.md"), agent1Content);
      await writeFileContent(join(agentsDir, "agent-2.md"), agent2Content);

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles).toHaveLength(2);
      expect(toolFiles.every((file) => file instanceof ClaudecodeSubagent)).toBe(true);
    });

    it("should load claudecode subagent files recursively", async () => {
      const nestedAgentsDir = join(testDir, ".claude", "agents", "review");
      await ensureDir(nestedAgentsDir);

      const subagentContent = `---
name: security-reviewer
description: Reviews code for security issues
---
Review the code for security issues.`;

      await writeFileContent(join(nestedAgentsDir, "security-reviewer.md"), subagentContent);

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBeInstanceOf(ClaudecodeSubagent);
      expect(toolFiles[0]?.getRelativeFilePath()).toBe(join("review", "security-reviewer.md"));
    });

    it("should skip a nested README without losing a valid Claude Code agent", async () => {
      const logger = createMockLogger();
      processor = new SubagentsProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });
      const nestedAgentsDir = join(testDir, ".claude", "agents", "some-pack");
      await ensureDir(nestedAgentsDir);
      await writeFileContent(join(nestedAgentsDir, "README.md"), "# About this agent pack");
      await writeFileContent(join(nestedAgentsDir, "reviewer.md"), junieSubagentMd("reviewer"));

      const imported = await processor.loadToolFiles();
      const deletionCandidates = await processor.loadToolFiles({ forDeletion: true });

      expect(imported.map((file) => file.getRelativeFilePath())).toEqual([
        join("some-pack", "reviewer.md"),
      ]);
      expect(deletionCandidates.map((file) => file.getRelativeFilePath())).toEqual([
        join("some-pack", "reviewer.md"),
      ]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("README.md"));
    });

    it("should treat nested claudecode subagents as deletion candidates", async () => {
      const nestedAgentsDir = join(testDir, ".claude", "agents", "review");
      await ensureDir(nestedAgentsDir);
      await writeFileContent(
        join(nestedAgentsDir, "manual.md"),
        `---
name: manual
description: A manually managed agent
---
Manual agent content.`,
      );

      const toolFiles = await processor.loadToolFiles({ forDeletion: true });

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]?.getRelativeFilePath()).toBe(join("review", "manual.md"));
    });

    it("should warn and keep the first claudecode subagent when nested files share a name", async () => {
      const logger = createMockLogger();
      processor = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const agentsDir = join(testDir, ".claude", "agents");
      await ensureDir(join(agentsDir, "review"));
      await ensureDir(join(agentsDir, "research"));

      const subagentContent = `---
name: analyst
description: An analyst
---
Analyze the task.`;

      await writeFileContent(join(agentsDir, "review", "reviewer.md"), subagentContent);
      await writeFileContent(join(agentsDir, "research", "researcher.md"), subagentContent);

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]?.getRelativeFilePath()).toBe(join("research", "researcher.md"));
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Duplicate claudecode subagent "analyst"'),
      );
    });

    it("should warn and keep the first claudecode subagent when flat files share a name", async () => {
      const logger = createMockLogger();
      processor = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const agentsDir = join(testDir, ".claude", "agents");
      await ensureDir(agentsDir);

      const subagentContent = `---
name: analyst
description: An analyst
---
Analyze the task.`;

      await writeFileContent(join(agentsDir, "b-analyst.md"), subagentContent);
      await writeFileContent(join(agentsDir, "a-analyst.md"), subagentContent);

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]?.getRelativeFilePath()).toBe("a-analyst.md");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Duplicate claudecode subagent "analyst"'),
      );
    });

    it("should prefer a shallower claudecode subagent when nested files share a name", async () => {
      const logger = createMockLogger();
      processor = new SubagentsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const agentsDir = join(testDir, ".claude", "agents");
      await ensureDir(join(agentsDir, "review"));

      const subagentContent = `---
name: analyst
description: An analyst
---
Analyze the task.`;

      await writeFileContent(join(agentsDir, "review", "nested.md"), subagentContent);
      await writeFileContent(join(agentsDir, "top-level.md"), subagentContent);

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]?.getRelativeFilePath()).toBe("top-level.md");
    });

    it.skipIf(process.platform !== "linux")(
      "should reject case-insensitive claudecode path collisions with different names",
      async () => {
        const logger = createMockLogger();
        processor = new SubagentsProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
        });
        const agentsDir = join(testDir, ".claude", "agents");
        await ensureDir(join(agentsDir, "Review"));
        await ensureDir(join(agentsDir, "review"));
        await writeFileContent(
          join(agentsDir, "Review", "Agent.md"),
          `---
name: first-agent
description: First agent
---
First agent.`,
        );
        await writeFileContent(
          join(agentsDir, "review", "agent.md"),
          `---
name: second-agent
description: Second agent
---
Second agent.`,
        );

        const toolFiles = await processor.loadToolFiles();

        expect(toolFiles).toHaveLength(1);
        expect(toolFiles[0]?.getRelativeFilePath()).toBe(join("Review", "Agent.md"));
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("same file on a case-insensitive filesystem"),
        );
      },
    );

    it("should warn and skip markdown without agent frontmatter", async () => {
      const agentsDir = join(testDir, ".claude", "agents");
      await ensureDir(agentsDir);

      // Create a file that will cause loading to fail (invalid format without frontmatter)
      await writeFileContent(
        join(agentsDir, "might-fail.md"),
        "Invalid format without frontmatter",
      );

      await expect(processor.loadToolFiles()).resolves.toEqual([]);
    });

    describe("global mode", () => {
      it("should use global paths when global=true", async () => {
        const globalProcessor = new SubagentsProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "claudecode",
          global: true,
        });

        // In test mode, global paths still resolve relative to testDir
        const globalAgentsDir = join(testDir, ".claude", "agents");
        await ensureDir(globalAgentsDir);

        const subagentContent = `---
name: global-agent
description: Global agent description
---
Global agent content`;

        await writeFileContent(join(globalAgentsDir, "global-agent.md"), subagentContent);

        const toolFiles = await globalProcessor.loadToolFiles();

        expect(toolFiles).toHaveLength(1);
        expect(toolFiles[0]).toBeInstanceOf(ClaudecodeSubagent);
        const claudecodeSubagent = toolFiles[0] as ClaudecodeSubagent;
        expect(claudecodeSubagent.getFrontmatter().name).toBe("global-agent");
        expect(claudecodeSubagent.getRelativeDirPath()).toBe(join(".claude", "agents"));
      });

      it("should return empty array when global agents directory does not exist", async () => {
        const globalProcessor = new SubagentsProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "claudecode",
          global: true,
        });

        const toolFiles = await globalProcessor.loadToolFiles();
        expect(toolFiles).toEqual([]);
      });

      it("should load multiple global subagent files", async () => {
        const globalProcessor = new SubagentsProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: "claudecode",
          global: true,
        });

        const globalAgentsDir = join(testDir, ".claude", "agents");
        await ensureDir(globalAgentsDir);

        const agent1Content = `---
name: global-agent-1
description: First global agent
---
First global content`;

        const agent2Content = `---
name: global-agent-2
description: Second global agent
---
Second global content`;

        await writeFileContent(join(globalAgentsDir, "global-agent-1.md"), agent1Content);
        await writeFileContent(join(globalAgentsDir, "global-agent-2.md"), agent2Content);

        const toolFiles = await globalProcessor.loadToolFiles();

        expect(toolFiles).toHaveLength(2);
        expect(toolFiles.every((file) => file instanceof ClaudecodeSubagent)).toBe(true);

        const names = toolFiles
          .map((file) => (file as ClaudecodeSubagent).getFrontmatter().name)
          .toSorted();
        expect(names).toEqual(["global-agent-1", "global-agent-2"]);
      });
    });
  });

  describe("getSimulatedConventionSection", () => {
    it("wraps every line at 80 columns without splitting inline code or changing the wording", () => {
      const section = SubagentsProcessor.getSimulatedConventionSection();

      expectMarkdownLinesWithin({ text: section, width: 80 });
      expect(section.split("\n")[0]).toBe("## Simulated Subagents");
      const paragraphs = section.split("\n\n").map((paragraph) => paragraph.replaceAll("\n", " "));
      expect(paragraphs).toContain(
        "Simulated subagents are specialized AI assistants that can be invoked to handle specific types of tasks. In this case, it can simply look like a custom slash command. Simulated subagents can be called by custom slash commands.",
      );
      // The paths are written with forward slashes on every platform.
      expect(paragraphs).toContain(
        "When users call a simulated subagent, it will look for the corresponding markdown file, `.rulesync/subagents/{subagent}.md` (or, for a subagent installed from a declared source, `.rulesync/subagents/.curated/{subagent}.md`), and execute its contents as the block of operations.",
      );
      expect(paragraphs).toContain(
        "For example, if the user instructs `Call planner subagent to plan the refactoring`, you have to look for the markdown file, `.rulesync/subagents/planner.md`, and execute its contents as the block of operations.",
      );
    });
  });

  describe("getToolTargets", () => {
    it("should exclude simulated targets by default", () => {
      const toolTargets = SubagentsProcessor.getToolTargets();

      expect(Array.isArray(toolTargets)).toBe(true);
      expect(toolTargets).toContain("claudecode");
      expect(toolTargets).toContain("claudecode-legacy");
      expect(toolTargets).toContain("copilot");
      expect(toolTargets).toContain("opencode");
      expect(toolTargets).toContain("cursor");
      expect(toolTargets).toContain("codexcli");
    });

    it("should exclude simulated targets when includeSimulated is false", () => {
      const toolTargets = SubagentsProcessor.getToolTargets({ includeSimulated: false });

      expect(Array.isArray(toolTargets)).toBe(true);
      expect(toolTargets).toContain("claudecode");
      expect(toolTargets).toContain("claudecode-legacy");
      expect(toolTargets).toContain("copilot");
      expect(toolTargets).toContain("opencode");
      expect(toolTargets).toContain("cursor");
      expect(toolTargets).toContain("codexcli");
    });

    it("should include simulated targets when includeSimulated is true", () => {
      const toolTargets = SubagentsProcessor.getToolTargets({ includeSimulated: true });

      expect(Array.isArray(toolTargets)).toBe(true);
      expect(toolTargets).toContain("claudecode");
      expect(toolTargets).toContain("claudecode-legacy");
      expect(toolTargets).toContain("copilot");
      expect(toolTargets).toContain("cursor");
      expect(toolTargets).toContain("codexcli");
      expect(toolTargets).toContain("opencode");
    });

    it("should be callable without instance", () => {
      expect(() => SubagentsProcessor.getToolTargets()).not.toThrow();
    });

    it("should leave non-importable targets out with importOnly", () => {
      expect(SubagentsProcessor.getToolTargets()).toContain("amp");
      expect(SubagentsProcessor.getToolTargets({ importOnly: true })).not.toContain("amp");
      expect(SubagentsProcessor.getToolTargets({ global: true, importOnly: true })).not.toContain(
        "amp",
      );
      expect(SubagentsProcessor.getToolTargets({ importOnly: true })).toContain("claudecode");
    });
  });

  describe("getToolTargets with global: true", () => {
    it("should return claudecode, codexcli, copilotcli, cursor, kilo, opencode, and rovodev as global-supported targets", () => {
      const toolTargets = SubagentsProcessor.getToolTargets({ global: true });

      expect(Array.isArray(toolTargets)).toBe(true);
      expect(toolTargets).toEqual([
        "amp",
        "antigravity-cli",
        "antigravity-ide",
        "augmentcode",
        "bob",
        "claudecode",
        "claudecode-legacy",
        "cline",
        "codebuddy",
        "codewhale",
        "codexcli",
        "commandcode",
        "copilot",
        "copilotcli",
        "cortexcode",
        "cursor",
        "deepagents",
        "devin",
        "factorydroid",
        "fx",
        "goose",
        "hermesagent",
        "grokbuild",
        "junie",
        "kiro-cli",
        "kiro-ide",
        "lettacode",
        "kilo",
        "kimchi",
        "kimi-code",
        "mimocode",
        "musecode",
        "gajaecode",
        "omp",
        "opencode",
        "opencodev1",
        "pool",
        "qoder",
        "qodercn",
        "qwencode",
        "reasonix",
        "rovo",
        "rovodev",
        "tabnine",
        "takt",
        "vibe",
        "openbitfun",
        "openhands",
        "xum",
        "zcode",
        "zero",
        "deepcode",
      ]);
    });

    it("should not include simulated targets", () => {
      const toolTargets = SubagentsProcessor.getToolTargets({ global: true });

      expect(toolTargets).not.toContain("agentsmd");
      expect(toolTargets).not.toContain("roo");
      // factorydroid is now native and global-capable.
      expect(toolTargets).toContain("factorydroid");
      // copilot is native (not simulated) and now global-capable via ~/.copilot/agents.
      expect(toolTargets).toContain("copilot");
    });

    it("should be callable without instance", () => {
      expect(() => SubagentsProcessor.getToolTargets({ global: true })).not.toThrow();
    });
  });

  describe("type exports and constants", () => {
    it("should export SubagentsProcessorToolTargetSchema", () => {
      expect(SubagentsProcessorToolTargetSchema).toBeDefined();
      expect(() => v.parse(SubagentsProcessorToolTargetSchema, "claudecode")).not.toThrow();
      expect(() => v.parse(SubagentsProcessorToolTargetSchema, "claudecode-legacy")).not.toThrow();
      expect(() => v.parse(SubagentsProcessorToolTargetSchema, "invalid")).toThrow();
    });

    it("should list every project tool target including simulated ones", () => {
      expect(new Set(subagentsProcessorToolTargets)).toEqual(
        new Set([
          "agentsmd",
          "aiderdesk",
          "amp",
          "antigravity-cli",
          "antigravity-ide",
          "antigravity-plugin",
          "augmentcode",
          "augmentcode-plugin",
          "bob",
          "claudecode",
          "claudecode-plugin",
          "claudecode-legacy",
          "cline",
          "codebuddy",
          "codewhale",
          "codexcli",
          "commandcode",
          "copilot",
          "copilotcli",
          "copilotcli-plugin",
          "cortexcode",
          "cursor",
          "deepagents",
          "devin",
          "devin-plugin",
          "factorydroid",
          "fx",
          "gajaecode",
          "gitlabduo",
          "goose",
          "hermesagent",
          "grokbuild",
          "junie",
          "kilo",
          "kimchi",
          "kimi-code",
          "kimi-code-plugin",
          "kiro",
          "kiro-cli",
          "kiro-ide",
          "lettacode",
          "mimocode",
          "musecode",
          "omp",
          "opencode",
          "openbitfun",
          "opencodev1",
          "openhands",
          "pool",
          "qoder",
          "qodercn",
          "qwencode",
          "reasonix",
          "roo",
          "zoocode",
          "rovodev",
          "tabnine",
          "trae",
          "takt",
          "theia",
          "vibe",
          "vibe-plugin",
          "warpfactory",
          "xum",
          "zcode",
          "zero",
          "zcode-plugin",
          "deepcode",
        ]),
      );
      expect(Array.isArray(subagentsProcessorToolTargets)).toBe(true);
    });

    it("should list the simulated tool targets", () => {
      expect(new Set(subagentsProcessorToolTargetsSimulated)).toEqual(new Set(["agentsmd"]));
      expect(Array.isArray(subagentsProcessorToolTargetsSimulated)).toBe(true);
    });

    it("should have valid SubagentsProcessorToolTarget type", () => {
      const validTargets: SubagentsProcessorToolTarget[] = [
        "agentsmd",
        "claudecode",
        "claudecode-legacy",
        "copilot",
        "cursor",
        "codexcli",
        "commandcode",
        "kilo",
        "opencode",
        "opencodev1",
      ];
      validTargets.forEach((target) => {
        expect(subagentsProcessorToolTargets).toContain(target);
      });
    });
  });

  describe("inheritance from FeatureProcessor", () => {
    it("should extend FeatureProcessor", () => {
      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      expect(processor).toBeInstanceOf(SubagentsProcessor);
      // Should have inherited outputRoot property and other FeatureProcessor functionality
      expect(typeof processor.convertRulesyncFilesToToolFiles).toBe("function");
      expect(typeof processor.convertToolFilesToRulesyncFiles).toBe("function");
      expect(typeof processor.loadRulesyncFiles).toBe("function");
      expect(typeof processor.loadToolFiles).toBe("function");
    });
  });

  describe("error handling and edge cases", () => {
    let processor: SubagentsProcessor;

    beforeEach(() => {
      processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
    });

    it("should handle file system errors gracefully during rulesync file loading", async () => {
      // Create directory but make it inaccessible (this test might be platform-specific)
      const subagentsDir = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH);
      await ensureDir(subagentsDir);

      // Write a file with invalid content that will cause parsing errors
      await writeFileContent(
        join(subagentsDir, "broken.md"),
        "This is not valid frontmatter content",
      );

      // Should not throw, should continue and return what it can parse
      const rulesyncFiles = await processor.loadRulesyncFiles();
      expect(Array.isArray(rulesyncFiles)).toBe(true);
    });

    it("should handle mixed file types in directories", async () => {
      const subagentsDir = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH);
      await ensureDir(subagentsDir);

      // Mix of valid, invalid, and non-markdown files
      await writeFileContent(
        join(subagentsDir, "valid.md"),
        `---
name: valid
description: Valid agent
targets: ["*"]
---
Valid content`,
      );

      await writeFileContent(
        join(subagentsDir, "invalid.md"),
        "Invalid markdown without frontmatter",
      );
      await writeFileContent(join(subagentsDir, "not-markdown.txt"), "This is not markdown");
      await writeFileContent(join(subagentsDir, "README.md"), "# This is a readme, not a subagent");

      const rulesyncFiles = await processor.loadRulesyncFiles();

      // Should filter to only markdown files and only successfully parsed ones
      expect(rulesyncFiles.length).toBeGreaterThanOrEqual(0);
      expect(rulesyncFiles.every((file) => file instanceof RulesyncSubagent)).toBe(true);
    });
  });

  describe("loadToolFiles with forDeletion: true", () => {
    it("should return files with correct paths for deletion", async () => {
      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const agentsDir = join(testDir, ".claude", "agents");
      await ensureDir(agentsDir);

      const subagentContent = `---
name: test-agent
description: Test agent
---
Test agent content`;

      await writeFileContent(join(agentsDir, "test-agent.md"), subagentContent);

      const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

      expect(filesToDelete).toHaveLength(1);
      expect(filesToDelete[0]).toBeInstanceOf(ClaudecodeSubagent);
      expect(filesToDelete[0]?.getRelativeFilePath()).toBe("test-agent.md");
    });

    it("should work for all supported tool targets", async () => {
      const targets: SubagentsProcessorToolTarget[] = [
        "agentsmd",
        "claudecode",
        "copilot",
        "cursor",
        "codexcli",
        "commandcode",
        "roo",
        "zoocode",
      ];

      for (const target of targets) {
        const processor = new SubagentsProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          toolTarget: target,
        });

        const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

        // Should return empty array since no files exist
        expect(filesToDelete).toEqual([]);
      }
    });

    it("should return empty array when no files exist", async () => {
      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const filesToDelete = await processor.loadToolFiles({ forDeletion: true });
      expect(filesToDelete).toEqual([]);
    });

    it("should handle multiple files correctly", async () => {
      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const agentsDir = join(testDir, ".claude", "agents");
      await ensureDir(agentsDir);

      const agent1 = `---
name: agent-1
description: First agent
---
First agent`;

      const agent2 = `---
name: agent-2
description: Second agent
---
Second agent`;

      await writeFileContent(join(agentsDir, "agent-1.md"), agent1);
      await writeFileContent(join(agentsDir, "agent-2.md"), agent2);

      const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

      expect(filesToDelete).toHaveLength(2);
      expect(filesToDelete.every((file) => file instanceof ClaudecodeSubagent)).toBe(true);
    });

    it("should preserve files with broken frontmatter during orphan deletion", async () => {
      const processor = new SubagentsProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const agentsDir = join(testDir, ".claude", "agents");
      await ensureDir(agentsDir);

      // File with broken YAML frontmatter (unclosed bracket, invalid syntax)
      const brokenFrontmatter = `---
name: [broken-agent
description: This frontmatter is invalid YAML
  - unclosed bracket
  invalid: : syntax
---
Content that would fail parsing`;

      await writeFileContent(join(agentsDir, "broken-agent.md"), brokenFrontmatter);

      // A file without valid agent frontmatter must not be an orphan candidate.
      const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

      expect(filesToDelete).toEqual([]);
    });
  });
});
