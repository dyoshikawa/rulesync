import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ChecksProcessor } from "../features/checks/checks-processor.js";
import { CommandsProcessor } from "../features/commands/commands-processor.js";
import { HooksProcessor } from "../features/hooks/hooks-processor.js";
import { IgnoreProcessor } from "../features/ignore/ignore-processor.js";
import { McpProcessor } from "../features/mcp/mcp-processor.js";
import { PermissionsProcessor } from "../features/permissions/permissions-processor.js";
import { RulesProcessor } from "../features/rules/rules-processor.js";
import { ensureAntigravityPluginManifests } from "../features/shared/antigravity-plugin-manifest.js";
import { ensureCodexcliPluginManifests } from "../features/shared/codexcli-plugin-manifest.js";
import { ensureCommandcodePluginManifests } from "../features/shared/commandcode-plugin-manifest.js";
import { ensureCopilotcliPluginManifests } from "../features/shared/copilotcli-plugin-manifest.js";
import { RulesyncSkill } from "../features/skills/rulesync-skill.js";
import { SkillsProcessor } from "../features/skills/skills-processor.js";
import { RulesyncSubagent } from "../features/subagents/rulesync-subagent.js";
import { SubagentsProcessor } from "../features/subagents/subagents-processor.js";
import { mockProcessorBase } from "../test-utils/mock-feature-processor.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { PACKAGING_TOOL_TARGETS } from "../types/tool-targets.js";
import { intersection } from "../utils/array.js";
import {
  directoryExists,
  fileExists,
  isPresentButUnresolvable,
  readFileContentOrNull,
} from "../utils/file.js";
import { assertPluginRootSafe } from "../utils/plugin-root.js";
import {
  formatStrictFailure,
  generate,
  GENERATION_STEP_GRAPH,
  inspectInputRoots,
  mergeSweepWrittenPaths,
  resolveExecutionOrder,
} from "./generate.js";

const logger = createMockLogger();

const createMockSkillsProcessor = () => ({
  loadToolDirsToDelete: vi.fn().mockResolvedValue([]),
  loadToolFlatFilesToDelete: vi.fn().mockResolvedValue([]),
  removeOrphanFlatFiles: vi.fn().mockResolvedValue(0),
  listUnreadableSourceDirs: vi.fn().mockResolvedValue([]),
  removeOrphanFilesInAiDirs: vi.fn().mockResolvedValue(0),
  ...mockProcessorBase(),
  loadRulesyncDirs: vi.fn().mockResolvedValue([]),
  convertRulesyncDirsToToolDirs: vi.fn().mockResolvedValue([]),
  writeAiDirs: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
});

vi.mock("../features/checks/checks-processor.js");
vi.mock("../features/rules/rules-processor.js");
vi.mock("../features/ignore/ignore-processor.js");
vi.mock("../features/mcp/mcp-processor.js");
vi.mock("../features/subagents/subagents-processor.js");
vi.mock("../features/commands/commands-processor.js");
vi.mock("../features/hooks/hooks-processor.js");
vi.mock("../features/skills/skills-processor.js");
vi.mock("../features/permissions/permissions-processor.js");
vi.mock("../utils/file.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/file.js")>();
  return {
    ...actual,
    directoryExists: vi.fn(),
    fileExists: vi.fn(),
    isPresentButUnresolvable: vi.fn(),
    readFileContentOrNull: vi.fn(),
    addTrailingNewline: actual.addTrailingNewline,
  };
});
vi.mock("../features/shared/antigravity-plugin-manifest.js", () => ({
  ensureAntigravityPluginManifests: vi
    .fn()
    .mockResolvedValue({ count: 0, paths: [], hasDiff: false, sourceLoadFailed: false }),
}));
vi.mock("../features/shared/commandcode-plugin-manifest.js", () => ({
  ensureCommandcodePluginManifests: vi
    .fn()
    .mockResolvedValue({ count: 0, paths: [], hasDiff: false, sourceLoadFailed: false }),
}));
vi.mock("../features/shared/codexcli-plugin-manifest.js", () => ({
  ensureCodexcliPluginManifests: vi
    .fn()
    .mockResolvedValue({ count: 0, paths: [], hasDiff: false, sourceLoadFailed: false }),
}));
vi.mock("../features/shared/copilotcli-plugin-manifest.js", () => ({
  ensureCopilotcliPluginManifests: vi
    .fn()
    .mockResolvedValue({ count: 0, paths: [], hasDiff: false, sourceLoadFailed: false }),
}));
vi.mock("../utils/plugin-root.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/plugin-root.js")>();
  return {
    ...actual,
    assertPluginRootSafe: vi.fn(),
  };
});
vi.mock("../utils/array.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/array.js")>()),
  intersection: vi.fn(),
}));

describe("inspectInputRoots", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("should classify existing roots without requiring source content", async () => {
    vi.mocked(directoryExists).mockResolvedValue(true);

    const result = await inspectInputRoots(["/project/.rulesync"]);

    expect(result).toEqual({
      existing: ["/project/.rulesync"],
      missing: [],
      message: undefined,
    });
    expect(directoryExists).toHaveBeenCalledWith("/project/.rulesync");
  });

  it("should suggest init when the default source directory is missing", async () => {
    vi.spyOn(process, "cwd").mockReturnValue("/project");
    vi.mocked(directoryExists).mockResolvedValue(false);

    const result = await inspectInputRoots(["/project/.rulesync"]);

    expect(result).toEqual({
      existing: [],
      missing: ["/project/.rulesync"],
      message:
        "Rulesync source directory '/project/.rulesync' does not exist. Run 'rulesync init' first.",
    });
  });

  it("should explain how to fix a missing explicit input root", async () => {
    vi.mocked(directoryExists).mockResolvedValue(false);

    const result = await inspectInputRoots(["/shared/.rulesync"]);

    expect(result.message).toBe(
      "Configured primary input root '/shared/.rulesync' does not exist. Create the directory or update your input root setting ('inputRoots', or the deprecated 'inputRoot').",
    );
  });

  it("should strip control characters from a configured input root", async () => {
    // The path comes from a config file that can be checked into a repository,
    // so an erase-line sequence must not reach the terminal. This message needs
    // only a configured root, not an existing one, so it is the cheapest of
    // these paths to reach.
    const eraseLine = "\u001b[2K";
    vi.mocked(directoryExists).mockResolvedValue(false);

    const result = await inspectInputRoots([`/shared/${eraseLine}.rulesync`]);

    // The escape introducer is what makes the sequence act on the terminal; the
    // remaining `[2K` is inert printable text and is left visible.
    expect(result.message).toBe(
      "Configured primary input root '/shared/[2K.rulesync' does not exist. Create the directory or update your input root setting ('inputRoots', or the deprecated 'inputRoot').",
    );
  });

  it("should distinguish a primary input root that exists but is not a directory", async () => {
    vi.spyOn(process, "cwd").mockReturnValue("/project");
    vi.mocked(directoryExists).mockResolvedValue(false);
    // `Once` so the stub does not leak into the sibling tests, which rely on
    // the default falsy `fileExists`.
    vi.mocked(fileExists).mockResolvedValueOnce(true);

    const result = await inspectInputRoots(["/project/.rulesync"]);

    expect(result.message).toBe(
      "Configured primary input root '/project/.rulesync' exists but is not a directory. Point your input root setting ('inputRoots', or the deprecated 'inputRoot') at a directory.",
    );
  });

  it("should allow missing optional overlays while retaining their classification", async () => {
    vi.mocked(directoryExists).mockImplementation(async (path) => path === "/project/.rulesync");

    const result = await inspectInputRoots([
      "/project/.rulesync",
      "/team/.rulesync",
      "/personal/.rulesync",
    ]);

    expect(result).toEqual({
      existing: ["/project/.rulesync"],
      missing: ["/team/.rulesync", "/personal/.rulesync"],
      message: undefined,
    });
  });

  it("should stop the run when an optional overlay root cannot be resolved", async () => {
    vi.mocked(directoryExists).mockImplementation(async (path) => path === "/project/.rulesync");
    // A symlink into a tree that has been moved away answers `false` from both
    // probes, so without this it read as "no overlay configured here" and
    // `--delete` swept away everything that root had generated.
    vi.mocked(isPresentButUnresolvable).mockImplementation(
      async (path) => path === "/project/.rulesync.local",
    );

    const result = await inspectInputRoots(["/project/.rulesync", "/project/.rulesync.local"]);

    expect(result.message).toBe(
      "Configured input root '/project/.rulesync.local' exists but could not be resolved. A symbolic link whose target is missing is the usual cause.",
    );
  });

  it("should reject an optional overlay path that exists but is not a directory", async () => {
    vi.mocked(directoryExists).mockImplementation(async (path) => path === "/project/.rulesync");
    vi.mocked(fileExists).mockImplementation(async (path) => path === "/project/.rulesync.local");

    const result = await inspectInputRoots(["/project/.rulesync", "/project/.rulesync.local"]);

    expect(result.message).toBe(
      "Configured optional input root '/project/.rulesync.local' exists but is not a directory.",
    );
  });

  it("should require the default primary root even when a later overlay exists", async () => {
    vi.mocked(directoryExists).mockImplementation(async (path) => path === "/personal/.rulesync");

    const result = await inspectInputRoots(["/project/.rulesync", "/personal/.rulesync"]);

    expect(result).toEqual({
      existing: ["/personal/.rulesync"],
      missing: ["/project/.rulesync"],
      message:
        "Rulesync source directory '/project/.rulesync' does not exist. Run 'rulesync init' first.",
    });
  });
});

const createMockAiFile = (filePath: string, content: string) => ({
  getFilePath: () => filePath,
  getFileContent: () => content,
  getClaimedDirPaths: () => [],
});

// Real rulesync instances (not mocks) for the skill/subagent collision-warning
// tests: generate.ts filters loaded files by instanceof, so plain objects
// would be silently dropped.
const makeRulesyncSubagent = (name: string) =>
  new RulesyncSubagent({
    frontmatter: { name, description: "d", targets: ["*"] },
    body: "subagent body",
    relativeDirPath: join(".rulesync", "subagents"),
    relativeFilePath: `${name}.md`,
  });

const makeRulesyncSkill = (name: string) =>
  new RulesyncSkill({
    dirName: name,
    frontmatter: { name, description: "d", targets: ["*"] },
    body: "skill body",
    validate: false,
  });

/**
 * Build a minimal processor mock whose `writeAiFiles` is the supplied spy, used
 * by the execution-order tests to observe invocation order on a shared output
 * file. `convertRulesyncFilesToToolFiles` returns an empty array because these
 * tests only assert call order, not generated content; `writeAiFiles` is invoked
 * unconditionally in `processFeatureGeneration` (see generate.ts), so the empty
 * array does not skip the write.
 */
const createMockProcessorWith = (writeAiFiles: ReturnType<typeof vi.fn>) => ({
  loadToolFiles: vi.fn().mockResolvedValue([]),
  removeOrphanAiFiles: vi.fn().mockResolvedValue(0),
  ...mockProcessorBase(),
  loadRulesyncFiles: vi.fn().mockResolvedValue([{ file: "test" }]),
  convertRulesyncFilesToToolFiles: vi.fn().mockResolvedValue([]),
  writeAiFiles,
});

describe("generate", () => {
  let mockConfig: {
    getVerbose: ReturnType<typeof vi.fn>;
    getSilent: ReturnType<typeof vi.fn>;
    getOutputRoots: ReturnType<typeof vi.fn>;
    getTargets: ReturnType<typeof vi.fn>;
    getConfigFileTargets: ReturnType<typeof vi.fn>;
    getConfigFileFeatures: ReturnType<typeof vi.fn>;
    getConfigFileFeatureOptions: ReturnType<typeof vi.fn>;
    getFeatures: ReturnType<typeof vi.fn>;
    getFeatureOptions: ReturnType<typeof vi.fn>;
    getDelete: ReturnType<typeof vi.fn>;
    getRetireTargets: ReturnType<typeof vi.fn>;
    getCheck: ReturnType<typeof vi.fn>;
    getGlobal: ReturnType<typeof vi.fn>;
    getSimulateCommands: ReturnType<typeof vi.fn>;
    getPreserveUnownedHooks: ReturnType<typeof vi.fn>;
    getPreserveUnmanagedRuleContent: ReturnType<typeof vi.fn>;
    getPreserveUnownedSkills: ReturnType<typeof vi.fn>;
    getPreservedSkillNames: ReturnType<typeof vi.fn>;
    isNamedRequest: ReturnType<typeof vi.fn>;
    isNamedTarget: ReturnType<typeof vi.fn>;
    getUnknownFeatures: ReturnType<typeof vi.fn>;
    getPreserveUnownedMcpServers: ReturnType<typeof vi.fn>;
    getFlattenedCommandNaming: ReturnType<typeof vi.fn>;
    getSimulateSubagents: ReturnType<typeof vi.fn>;
    getSimulateSkills: ReturnType<typeof vi.fn>;
    getLanguage: ReturnType<typeof vi.fn>;
    getDeriveSubprojectPathFromGlobs: ReturnType<typeof vi.fn>;
    isPreviewMode: ReturnType<typeof vi.fn>;
    getInputRoots: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockConfig = {
      getVerbose: vi.fn().mockReturnValue(false),
      getSilent: vi.fn().mockReturnValue(false),
      getOutputRoots: vi.fn().mockReturnValue(["."]),
      getTargets: vi.fn().mockReturnValue(["claudecode"]),
      getConfigFileTargets: vi.fn().mockReturnValue(["claudecode"]),
      // Defaults to the (possibly CLI-overridden) features, like `Config` does
      // when no config file selection is recorded.
      getConfigFileFeatures: vi.fn((target: string): unknown =>
        (mockConfig.getFeatures as (target: string) => unknown)(target),
      ),
      getFeatures: vi.fn().mockReturnValue(["rules"]),
      getFeatureOptions: vi.fn().mockReturnValue(undefined),
      getConfigFileFeatureOptions: vi.fn().mockReturnValue(undefined),
      getDelete: vi.fn().mockReturnValue(false),
      getRetireTargets: vi.fn().mockReturnValue([]),
      getCheck: vi.fn().mockReturnValue(false),
      getGlobal: vi.fn().mockReturnValue(false),
      getSimulateCommands: vi.fn().mockReturnValue(false),
      getPreserveUnownedHooks: vi.fn().mockReturnValue(false),
      getPreserveUnmanagedRuleContent: vi.fn().mockReturnValue(false),
      getPreserveUnownedSkills: vi.fn().mockReturnValue(false),
      getPreservedSkillNames: vi.fn().mockReturnValue([]),
      isNamedRequest: vi.fn().mockReturnValue(true),
      isNamedTarget: vi.fn().mockReturnValue(true),
      getUnknownFeatures: vi.fn().mockReturnValue([]),
      getPreserveUnownedMcpServers: vi.fn().mockReturnValue(false),
      getFlattenedCommandNaming: vi.fn().mockReturnValue("basename"),
      getSimulateSubagents: vi.fn().mockReturnValue(false),
      getSimulateSkills: vi.fn().mockReturnValue(false),
      getLanguage: vi.fn().mockReturnValue(undefined),
      getDeriveSubprojectPathFromGlobs: vi.fn().mockReturnValue(false),
      isPreviewMode: vi.fn().mockReturnValue(false),
      getInputRoots: vi.fn().mockReturnValue([process.cwd()]),
    };

    vi.mocked(intersection).mockImplementation((a, b) => a.filter((item) => b.includes(item)));

    // Mock readFileContentOrNull to return null (file doesn't exist) by default
    vi.mocked(readFileContentOrNull).mockResolvedValue(null);

    vi.mocked(RulesProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(IgnoreProcessor.getToolTargets).mockImplementation(({ global = false } = {}) =>
      global ? ["kiro-cli"] : ["claudecode"],
    );
    vi.mocked(McpProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(SubagentsProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(CommandsProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(HooksProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(SkillsProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(PermissionsProcessor.getToolTargets).mockReturnValue(["claudecode"]);
    vi.mocked(ChecksProcessor.getToolTargets).mockReturnValue(["claudecode"]);

    const createMockProcessor = () => ({
      loadToolFiles: vi.fn().mockResolvedValue([]),
      removeOrphanAiFiles: vi.fn().mockResolvedValue(0),
      ...mockProcessorBase(),
      loadRulesyncFiles: vi.fn().mockResolvedValue([{ file: "test" }]),
      convertRulesyncFilesToToolFiles: vi
        .fn()
        .mockResolvedValue([createMockAiFile("/path/to/file", "content")]),
      writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
    });

    vi.mocked(RulesProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as RulesProcessor;
    });
    vi.mocked(IgnoreProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as IgnoreProcessor;
    });
    vi.mocked(McpProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as McpProcessor;
    });
    vi.mocked(SubagentsProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as SubagentsProcessor;
    });
    vi.mocked(CommandsProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as CommandsProcessor;
    });
    vi.mocked(HooksProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as HooksProcessor;
    });
    vi.mocked(PermissionsProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as PermissionsProcessor;
    });
    vi.mocked(ChecksProcessor).mockImplementation(function () {
      return createMockProcessor() as unknown as ChecksProcessor;
    });
    vi.mocked(SkillsProcessor).mockImplementation(function () {
      return createMockSkillsProcessor() as unknown as SkillsProcessor;
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("skipped targets", () => {
    it("should report each target a requested feature was skipped for", async () => {
      mockConfig.getTargets.mockReturnValue(["claudecode", "agentsmd"]);
      mockConfig.getFeatures.mockReturnValue(["commands"]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.skippedTargets).toEqual([
        {
          target: "agentsmd",
          feature: "commands",
          reason: "does not support the feature 'commands'.",
        },
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        "Target 'agentsmd' does not support the feature 'commands'. Skipping.",
      );
    });

    it.each([
      ["*", true],
      // The default features, or those a wildcard brought in.
      ["default", false],
    ])("should report a named target without an output root once (%s)", async (_, isNamed) => {
      mockConfig.isNamedRequest.mockReturnValue(isNamed);
      mockConfig.getTargets.mockReturnValue(["claudecode", "agentsmd"]);
      mockConfig.getFeatures.mockReturnValue(["rules", "commands"]);
      mockConfig.getOutputRoots.mockImplementation((target?: string) =>
        target === "agentsmd" ? [] : ["."],
      );

      const result = await generate({ logger, config: mockConfig as never });

      const reason = "has no output root in 'outputRoots', so nothing is generated for it.";
      expect(result.skippedTargets).toEqual([{ target: "agentsmd", reason }]);
      expect(vi.mocked(logger.warn).mock.calls.flat()).toEqual([
        `Target 'agentsmd' ${reason} Skipping.`,
      ]);
    });

    it("should stay quiet about a switched-off target without an output root", async () => {
      mockConfig.getTargets.mockReturnValue(["claudecode", "agentsmd"]);
      mockConfig.getFeatures.mockImplementation((target?: string) =>
        target === "agentsmd" ? [] : ["rules"],
      );
      mockConfig.getOutputRoots.mockImplementation((target?: string) =>
        target === "agentsmd" ? [] : ["."],
      );

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.skippedTargets).toEqual([]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should stay quiet about a wildcard's target without an output root", async () => {
      mockConfig.getTargets.mockReturnValue(["claudecode", "agentsmd"]);
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.isNamedTarget.mockReturnValue(false);
      mockConfig.isNamedRequest.mockReturnValue(false);
      mockConfig.getOutputRoots.mockImplementation((target?: string) =>
        target === "agentsmd" ? [] : ["."],
      );

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.skippedTargets).toEqual([]);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("outputRoots"));
    });

    it("should tell in the reason what would enable the feature", async () => {
      mockConfig.getTargets.mockReturnValue(["claudecode-plugin"]);
      mockConfig.getFeatures.mockReturnValue(["skills"]);
      mockConfig.getGlobal.mockReturnValue(true);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.skippedTargets).toEqual([
        {
          target: "claudecode-plugin",
          reason:
            "is a plugin packaging target and supports only project scope. Re-run without '--global'.",
        },
      ]);
    });

    it("should report a target that does not exist once, without control characters", async () => {
      mockConfig.getTargets.mockReturnValue(["claude\u009b2J"]);
      mockConfig.getFeatures.mockReturnValue(["rules", "commands"]);
      mockConfig.isNamedRequest.mockReturnValue(false);

      const result = await generate({ logger, config: mockConfig as never });

      const reason = "is not a known target, so nothing is generated for it.";
      expect(result.skippedTargets).toEqual([{ target: "claude2J", reason }]);
      expect(vi.mocked(logger.warn).mock.calls.flat()).toEqual([
        `Target 'claude2J' ${reason} Skipping.`,
      ]);
    });

    it("should not report a named target that has no feature", async () => {
      mockConfig.getTargets.mockReturnValue(["claudecode"]);
      mockConfig.getFeatures.mockReturnValue([]);
      mockConfig.getOutputRoots.mockReturnValue([]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.skippedTargets).toEqual([]);
    });

    it("should warn about a feature that does not exist", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.getUnknownFeatures.mockReturnValue(["ru\u202ele"]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.unknownFeatures).toEqual(["rule"]);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Unknown feature 'rule'. Valid features: rules,"),
      );
    });

    it("should report no skipped target when every target renders the feature", async () => {
      mockConfig.getTargets.mockReturnValue(["claudecode"]);
      mockConfig.getFeatures.mockReturnValue(["rules"]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.skippedTargets).toEqual([]);
    });
  });

  describe("rules feature", () => {
    it("should generate rules when feature is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.rulesCount).toBe(1);
      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
          simulateCommands: false,
          simulateSubagents: false,
          simulateSkills: false,
          skills: [],
          dryRun: false,
        }),
      );
    });

    it("should keep the config file's include selection when --targets replaces the targets", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.getFeatureOptions.mockReturnValue(undefined);
      mockConfig.getConfigFileFeatureOptions.mockImplementation((target: string, feature: string) =>
        target === "claudecode" && feature === "rules" ? { include: ["git-safety"] } : undefined,
      );

      await generate({ logger, config: mockConfig as never });

      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          toolTarget: "claudecode",
          featureOptions: { include: ["git-safety"] },
        }),
      );
    });

    describe("claudecodeRulesCoTarget", () => {
      const stubFactory = () =>
        vi.mocked(RulesProcessor.getFactory).mockImplementation(
          (target) =>
            ({
              meta: target === "amp" ? { readsClaudecodeRulesDir: true } : {},
            }) as unknown as ReturnType<typeof RulesProcessor.getFactory>,
        );
      const ampCall = () =>
        vi
          .mocked(RulesProcessor)
          .mock.calls.map(([params]) => params)
          .find((params) => params.toolTarget === "amp");

      beforeEach(() => {
        vi.mocked(RulesProcessor.getToolTargets).mockReturnValue(["amp", "claudecode"]);
        stubFactory();
      });

      afterEach(() => {
        // `clearAllMocks` keeps implementations, so undo the stubs here.
        vi.mocked(RulesProcessor.getFactory).mockReset();
        vi.mocked(RulesProcessor.getToolTargets).mockReturnValue(["claudecode"]);
      });

      it("should tell amp that claudecode writes rules into the same output root", async () => {
        mockConfig.getTargets.mockReturnValue(["amp", "claudecode"]);
        mockConfig.getConfigFileTargets.mockReturnValue(["amp", "claudecode"]);

        await generate({ logger, config: mockConfig as never });

        expect(ampCall()?.claudecodeRulesCoTarget).toEqual({ featureOptions: undefined });
        expect(
          vi
            .mocked(RulesProcessor)
            .mock.calls.find(([params]) => params.toolTarget === "claudecode")?.[0]
            .claudecodeRulesCoTarget,
        ).toBeUndefined();
      });

      it("should pass claudecode's include option", async () => {
        mockConfig.getTargets.mockReturnValue(["amp", "claudecode"]);
        mockConfig.getConfigFileTargets.mockReturnValue(["amp", "claudecode"]);
        mockConfig.getFeatureOptions.mockImplementation((target: string) =>
          target === "claudecode" ? { include: ["git-safety"] } : undefined,
        );

        await generate({ logger, config: mockConfig as never });

        expect(ampCall()?.claudecodeRulesCoTarget).toEqual({
          featureOptions: { include: ["git-safety"] },
        });
      });

      it("should count a claudecode target of the config file alone only by its files on disk", async () => {
        // `.claude/rules/` may not exist (a fresh clone that ignores it), so
        // a run without claudecode has to look before amp drops its copy.
        mockConfig.getTargets.mockReturnValue(["amp"]);
        mockConfig.getConfigFileTargets.mockReturnValue(["amp", "claudecode"]);
        mockConfig.getConfigFileFeatureOptions.mockReturnValue({ include: ["ts"] });

        await generate({ logger, config: mockConfig as never });

        expect(ampCall()?.claudecodeRulesCoTarget).toEqual({
          featureOptions: { include: ["ts"] },
          onlyFilesOnDisk: true,
        });
      });

      it.each([
        { name: "in this run", targets: ["agentsmd", "amp", "claudecode"] },
        { name: "in the config file only", targets: ["amp", "claudecode"] },
      ])(
        "should not set it when a target sharing amp's rule paths generates rules $name",
        async ({ targets }) => {
          vi.mocked(RulesProcessor.getToolTargets).mockReturnValue([
            "agentsmd",
            "amp",
            "claudecode",
          ]);
          vi.mocked(RulesProcessor.sharesProjectRulePaths).mockImplementation(
            ({ toolTarget, otherTarget }) => toolTarget === "amp" && otherTarget === "agentsmd",
          );
          mockConfig.getTargets.mockReturnValue(targets);
          mockConfig.getConfigFileTargets.mockReturnValue(["agentsmd", "amp", "claudecode"]);

          await generate({ logger, config: mockConfig as never });

          expect(ampCall()?.claudecodeRulesCoTarget).toBeUndefined();
          vi.mocked(RulesProcessor.sharesProjectRulePaths).mockReset();
        },
      );

      it("should not set it when the output root is not the project root", async () => {
        mockConfig.getTargets.mockReturnValue(["amp", "claudecode"]);
        mockConfig.getConfigFileTargets.mockReturnValue(["amp", "claudecode"]);
        mockConfig.getOutputRoots.mockReturnValue(["packages/app"]);

        await generate({ logger, config: mockConfig as never });

        expect(ampCall()?.claudecodeRulesCoTarget).toBeUndefined();
      });

      it("should not set it when claudecode generates no rules or writes elsewhere", async () => {
        mockConfig.getTargets.mockReturnValue(["amp", "claudecode"]);
        mockConfig.getConfigFileTargets.mockReturnValue(["amp", "claudecode"]);
        mockConfig.getFeatures.mockImplementation((target: string) =>
          target === "claudecode" ? ["mcp"] : ["rules"],
        );
        await generate({ logger, config: mockConfig as never });
        expect(ampCall()?.claudecodeRulesCoTarget).toBeUndefined();

        vi.mocked(RulesProcessor).mockClear();
        mockConfig.getFeatures.mockReturnValue(["rules"]);
        mockConfig.getOutputRoots.mockImplementation((target?: string) =>
          target === "claudecode" ? ["other"] : ["."],
        );
        await generate({ logger, config: mockConfig as never });
        expect(ampCall()?.claudecodeRulesCoTarget).toBeUndefined();
      });

      it("should not set it in global mode", async () => {
        mockConfig.getGlobal.mockReturnValue(true);
        mockConfig.getTargets.mockReturnValue(["amp", "claudecode"]);
        mockConfig.getConfigFileTargets.mockReturnValue(["amp", "claudecode"]);

        await generate({ logger, config: mockConfig as never });

        expect(ampCall()?.claudecodeRulesCoTarget).toBeUndefined();
      });
    });

    it("should return 0 rules when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.rulesCount).toBe(0);
      expect(RulesProcessor).not.toHaveBeenCalled();
    });

    it("should pass skills to RulesProcessor", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules", "skills"]);

      const mockSkill = new RulesyncSkill({
        outputRoot: ".",
        relativeDirPath: ".rulesync/skills/test",
        dirName: "test",
        frontmatter: { name: "test-skill", targets: ["*"], description: "Test skill" },
        body: "Test skill body",
      });
      const mockSkillsProcessor = {
        loadToolDirsToDelete: vi.fn().mockResolvedValue([]),
        loadToolFlatFilesToDelete: vi.fn().mockResolvedValue([]),
        removeOrphanFlatFiles: vi.fn().mockResolvedValue(0),
        listUnreadableSourceDirs: vi.fn().mockResolvedValue([]),
        removeOrphanFilesInAiDirs: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncDirs: vi.fn().mockResolvedValue([mockSkill]),
        convertRulesyncDirsToToolDirs: vi.fn().mockResolvedValue([]),
        writeAiDirs: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
      };
      vi.mocked(SkillsProcessor).mockImplementation(function () {
        return mockSkillsProcessor as unknown as SkillsProcessor;
      });

      await generate({ logger, config: mockConfig as never });

      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          skills: [mockSkill],
        }),
      );
    });

    it("should remove orphan files when delete option is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.getDelete.mockReturnValue(true);

      const existingFiles = [{ file: "existing", getFilePath: () => "/path/to/existing" }];
      const generatedFiles = [
        {
          tool: "converted",
          getFilePath: () => "/path/to/converted",
          getClaimedDirPaths: () => [],
        },
      ];
      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue(existingFiles),
        removeOrphanAiFiles: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncFiles: vi.fn().mockResolvedValue([{ file: "test" }]),
        convertRulesyncFilesToToolFiles: vi.fn().mockResolvedValue(generatedFiles),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
      };
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return mockProcessor as unknown as RulesProcessor;
      });

      await generate({ logger, config: mockConfig as never });

      expect(mockProcessor.loadToolFiles).toHaveBeenCalledWith({ forDeletion: true });
      expect(mockProcessor.removeOrphanAiFiles).toHaveBeenCalledWith(existingFiles, generatedFiles);
    });

    it("should not delete files that are regenerated (only orphans)", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.getDelete.mockReturnValue(true);

      // Same file path for both existing and generated - should not be deleted
      const samePath = "/path/to/file";
      const existingFiles = [{ file: "existing", getFilePath: () => samePath }];
      const generatedFiles = [
        { tool: "converted", getFilePath: () => samePath, getClaimedDirPaths: () => [] },
      ];
      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue(existingFiles),
        removeOrphanAiFiles: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncFiles: vi.fn().mockResolvedValue([{ file: "test" }]),
        convertRulesyncFilesToToolFiles: vi.fn().mockResolvedValue(generatedFiles),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
      };
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return mockProcessor as unknown as RulesProcessor;
      });

      await generate({ logger, config: mockConfig as never });

      // The run-scoped sweep plan already claimed this path when it was written, so
      // the existing file never reaches the processor's own orphan comparison.
      expect(mockProcessor.removeOrphanAiFiles).toHaveBeenCalledWith([], generatedFiles);
      // Verify writeAiFiles was called first (files are generated before orphan removal)
      const writeCall = mockProcessor.writeAiFiles.mock.invocationCallOrder[0] ?? 0;
      const removeCall = mockProcessor.removeOrphanAiFiles.mock.invocationCallOrder[0] ?? 0;
      expect(writeCall).toBeLessThan(removeCall);
    });

    it("should process multiple base directories", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.getOutputRoots.mockReturnValue(["dir1", "dir2"]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.rulesCount).toBe(2);
      expect(RulesProcessor).toHaveBeenCalledTimes(2);
      expect(RulesProcessor).toHaveBeenCalledWith(expect.objectContaining({ outputRoot: "dir1" }));
      expect(RulesProcessor).toHaveBeenCalledWith(expect.objectContaining({ outputRoot: "dir2" }));
    });

    describe("check mode with a shared root file owned by another target (#3198)", () => {
      const makeRootFile = (toolTarget: string) => ({
        getFilePath: () => "/repo/AGENTS.md",
        getFileContent: () => `root for ${toolTarget}`,
        getRelativePathFromCwd: () => "AGENTS.md",
        getClaimedDirPaths: () => [],
      });

      // Every target emits `./AGENTS.md`; the last target in config order owns it.
      const setUp = ({
        cliTargets,
        diskMatches,
        sourceLoadFails = () => false,
        refuses = () => false,
      }: {
        cliTargets: string[];
        diskMatches: (toolTarget: string) => boolean;
        sourceLoadFails?: (toolTarget: string) => boolean;
        refuses?: (toolTarget: string) => boolean;
      }) => {
        const processors = new Map<string, { writeAiFiles: ReturnType<typeof vi.fn> }>();
        mockConfig.getCheck.mockReturnValue(true);
        mockConfig.isPreviewMode.mockReturnValue(true);
        mockConfig.getTargets.mockReturnValue(cliTargets);
        mockConfig.getConfigFileTargets.mockReturnValue(["codexcli", "claudecode", "opencode"]);
        vi.mocked(RulesProcessor.getToolTargets).mockReturnValue([
          "codexcli",
          "claudecode",
          "opencode",
        ]);
        vi.mocked(RulesProcessor.getFactory).mockReturnValue({
          class: {
            getSettablePaths: () => ({
              root: { relativeDirPath: ".", relativeFilePath: "AGENTS.md" },
            }),
          },
          meta: {},
        } as unknown as ReturnType<typeof RulesProcessor.getFactory>);
        vi.mocked(RulesProcessor).mockImplementation(function ({
          toolTarget,
        }: {
          toolTarget: string;
        }) {
          const processor = {
            loadToolFiles: vi.fn().mockResolvedValue([]),
            removeOrphanAiFiles: vi.fn().mockResolvedValue(0),
            ...mockProcessorBase(),
            loadRulesyncFiles: vi.fn().mockResolvedValue([{ file: "test" }]),
            convertRulesyncFilesToToolFiles: vi.fn().mockResolvedValue([makeRootFile(toolTarget)]),
            writeAiFiles: vi.fn().mockImplementation(async (files: unknown[]) => {
              if (files.length > 0 && refuses(toolTarget)) {
                return { count: 0, paths: [], refusedPaths: ["AGENTS.md"] };
              }
              const changed = files.length > 0 && !diskMatches(toolTarget) ? 1 : 0;
              return { count: changed, paths: changed ? ["AGENTS.md"] : [] };
            }),
            hasRulesyncSourceLoadFailure: vi.fn().mockReturnValue(sourceLoadFails(toolTarget)),
          };
          processors.set(toolTarget, processor);
          return processor as unknown as RulesProcessor;
        } as never);
        return processors;
      };

      afterEach(() => {
        // `clearAllMocks` keeps return values, so undo the factory stub here.
        vi.mocked(RulesProcessor.getFactory).mockReset();
      });

      it("should compare the skipped root file against the owner's output when the owner is not checked", async () => {
        const processors = setUp({
          cliTargets: ["codexcli"],
          diskMatches: () => false,
        });

        const result = await generate({ logger, config: mockConfig as never });

        // codexcli does not own AGENTS.md, so its own write sees nothing...
        expect(processors.get("codexcli")?.writeAiFiles).toHaveBeenCalledWith([]);
        // ...but the owner's expected content is still compared against disk.
        expect(processors.get("opencode")?.writeAiFiles).toHaveBeenCalledWith([
          expect.objectContaining({ getFileContent: expect.any(Function) }),
        ]);
        const [ownerFile] = processors.get("opencode")?.writeAiFiles.mock.calls[0]?.[0] ?? [];
        expect(ownerFile.getFileContent()).toBe("root for opencode");
        expect(result.hasDiff).toBe(true);
      });

      it("should report a diff, and the refused path, when the owner's write is refused", async () => {
        setUp({
          cliTargets: ["codexcli"],
          diskMatches: () => true,
          refuses: (toolTarget) => toolTarget === "opencode",
        });

        const result = await generate({ logger, config: mockConfig as never });

        expect(result.hasDiff).toBe(true);
        expect(result.refusedPathsByFeature).toEqual({ rules: ["AGENTS.md"] });
      });

      it("should report a diff, and the refused path, when a target's own write is refused", async () => {
        setUp({
          cliTargets: ["codexcli", "opencode"],
          diskMatches: () => true,
          refuses: (toolTarget) => toolTarget === "opencode",
        });

        const result = await generate({ logger, config: mockConfig as never });

        expect(result.rulesCount).toBe(0);
        expect(result.hasDiff).toBe(true);
        expect(result.refusedPathsByFeature).toEqual({ rules: ["AGENTS.md"] });
      });

      it("should report no diff when the disk matches the owner's output", async () => {
        const processors = setUp({
          cliTargets: ["codexcli"],
          diskMatches: (toolTarget) => toolTarget === "opencode",
        });

        const result = await generate({ logger, config: mockConfig as never });

        expect(processors.get("opencode")?.writeAiFiles).toHaveBeenCalledTimes(1);
        expect(result.hasDiff).toBe(false);
      });

      it("should not re-check the root file when the owner is part of the run", async () => {
        const processors = setUp({
          cliTargets: ["codexcli", "opencode"],
          diskMatches: (toolTarget) => toolTarget === "opencode",
        });

        const result = await generate({ logger, config: mockConfig as never });

        expect(RulesProcessor).toHaveBeenCalledTimes(2);
        expect(processors.get("codexcli")?.writeAiFiles).toHaveBeenCalledTimes(1);
        expect(processors.get("codexcli")?.writeAiFiles).toHaveBeenCalledWith([]);
        expect(processors.get("opencode")?.writeAiFiles).toHaveBeenCalledTimes(1);
        expect(result.hasDiff).toBe(false);
      });

      it("should not let a target without rules in the config file own the root file", async () => {
        const processors = setUp({
          cliTargets: ["codexcli"],
          diskMatches: (toolTarget) => toolTarget === "claudecode",
        });
        // opencode is last but only configured for MCP, so it never writes
        // AGENTS.md; claudecode is the last target that does.
        mockConfig.getConfigFileFeatures.mockImplementation((target: string) =>
          target === "opencode" ? ["mcp"] : ["rules"],
        );

        const result = await generate({ logger, config: mockConfig as never });

        expect(processors.has("opencode")).toBe(false);
        expect(processors.get("claudecode")?.writeAiFiles).toHaveBeenCalledTimes(1);
        expect(result.hasDiff).toBe(false);
      });

      it("should judge targets in the run by the run's features, not the config file's (#1894)", async () => {
        const processors = setUp({
          cliTargets: ["codexcli", "opencode"],
          diskMatches: (toolTarget) => toolTarget === "opencode",
        });
        // The config file only enables MCP, but `--features rules` makes both
        // targets in the run write AGENTS.md, so opencode still owns it.
        mockConfig.getConfigFileFeatures.mockReturnValue(["mcp"]);

        const result = await generate({ logger, config: mockConfig as never });

        expect(processors.get("codexcli")?.writeAiFiles).toHaveBeenCalledTimes(1);
        expect(processors.get("codexcli")?.writeAiFiles).toHaveBeenCalledWith([]);
        expect(result.hasDiff).toBe(false);
      });

      it("should compare the non-owner's output when the owner does not write to that output root", async () => {
        const processors = setUp({
          cliTargets: ["codexcli"],
          diskMatches: () => false,
        });
        mockConfig.getOutputRoots.mockImplementation((target?: string) =>
          target === "opencode" ? ["elsewhere"] : ["."],
        );

        const result = await generate({ logger, config: mockConfig as never });

        expect(processors.has("opencode")).toBe(false);
        const codexcliWrites = processors.get("codexcli")?.writeAiFiles.mock.calls ?? [];
        expect(codexcliWrites).toHaveLength(2);
        expect(codexcliWrites[0]?.[0]).toEqual([]);
        expect(codexcliWrites[1]?.[0]?.[0]?.getFileContent()).toBe("root for codexcli");
        expect(result.hasDiff).toBe(true);
      });

      it("should build the owner's output with the owner's rules options from the config file", async () => {
        setUp({ cliTargets: ["codexcli"], diskMatches: () => true });
        mockConfig.getConfigFileFeatureOptions.mockImplementation(
          (target: string, feature: string) =>
            target === "opencode" && feature === "rules"
              ? { ruleDiscoveryMode: "none" }
              : undefined,
        );

        await generate({ logger, config: mockConfig as never });

        expect(mockConfig.getConfigFileFeatureOptions).toHaveBeenCalledWith("opencode", "rules");
        expect(RulesProcessor).toHaveBeenCalledWith(
          expect.objectContaining({
            toolTarget: "opencode",
            featureOptions: { ruleDiscoveryMode: "none" },
          }),
        );
      });

      it("should propagate a source load failure from the owner's processor", async () => {
        setUp({
          cliTargets: ["codexcli"],
          diskMatches: () => true,
          sourceLoadFails: (toolTarget) => toolTarget === "opencode",
        });

        const result = await generate({ logger, config: mockConfig as never });

        expect(result.hasDiff).toBe(false);
        expect(result.sourceLoadFailed).toBe(true);
      });
    });
  });

  describe("ignore feature", () => {
    it("should generate ignore files when feature is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["ignore"]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.ignoreCount).toBe(1);
      expect(IgnoreProcessor).toHaveBeenCalled();
    });

    it("should return 0 ignore files when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.ignoreCount).toBe(0);
      expect(IgnoreProcessor).not.toHaveBeenCalled();
    });

    it("should skip ignore generation for targets without global support", async () => {
      mockConfig.getFeatures.mockReturnValue(["ignore"]);
      mockConfig.getGlobal.mockReturnValue(true);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.ignoreCount).toBe(0);
      expect(IgnoreProcessor).not.toHaveBeenCalled();
    });

    it("should generate Kiro ignore files in global mode", async () => {
      mockConfig.getFeatures.mockReturnValue(["ignore"]);
      mockConfig.getGlobal.mockReturnValue(true);
      mockConfig.getTargets.mockReturnValue(["kiro-cli"]);
      mockConfig.getConfigFileTargets.mockReturnValue(["kiro-cli"]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.ignoreCount).toBe(1);
      expect(IgnoreProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          toolTarget: "kiro-cli",
          global: true,
        }),
      );
    });

    it("should fail the run on an ignore error instead of reporting success", async () => {
      // Ignore files keep secrets out of AI tools' reach; a swallowed error
      // used to exit 0 "up to date" while nothing was written (see #2486 for
      // the permissions counterpart).
      mockConfig.getFeatures.mockReturnValue(["ignore"]);
      vi.mocked(IgnoreProcessor).mockImplementation(function () {
        throw new Error("Test error");
      });

      await expect(generate({ logger, config: mockConfig as never })).rejects.toThrow("Test error");
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("Test error"));
    });

    it("should skip writing when no rulesync files found", async () => {
      mockConfig.getFeatures.mockReturnValue(["ignore"]);

      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        ...mockProcessorBase(),
        loadRulesyncFiles: vi.fn().mockResolvedValue([]),
        convertRulesyncFilesToToolFiles: vi.fn().mockResolvedValue([]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
      };
      vi.mocked(IgnoreProcessor).mockImplementation(function () {
        return mockProcessor as unknown as IgnoreProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.ignoreCount).toBe(0);
      expect(mockProcessor.convertRulesyncFilesToToolFiles).not.toHaveBeenCalled();
      expect(mockProcessor.writeAiFiles).not.toHaveBeenCalled();
    });

    it("should still convert and write when the processor emits files for an empty source", async () => {
      // A processor whose output is one aggregate file (Pool subagents) must
      // write it even with no source, so entries generated earlier get retracted.
      mockConfig.getFeatures.mockReturnValue(["ignore"]);

      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        ...mockProcessorBase(),
        emitsToolFilesForEmptySource: vi.fn().mockReturnValue(true),
        loadRulesyncFiles: vi.fn().mockResolvedValue([]),
        convertRulesyncFilesToToolFiles: vi
          .fn()
          .mockResolvedValue([{ getFilePath: () => "out", getClaimedDirPaths: () => [] }]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: ["out"] }),
      };
      vi.mocked(IgnoreProcessor).mockImplementation(function () {
        return mockProcessor as unknown as IgnoreProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.ignoreCount).toBe(1);
      expect(mockProcessor.convertRulesyncFilesToToolFiles).toHaveBeenCalledWith([]);
      expect(mockProcessor.writeAiFiles).toHaveBeenCalled();
    });

    it("should not retract for an empty source when loading the source failed", async () => {
      mockConfig.getFeatures.mockReturnValue(["ignore"]);

      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        ...mockProcessorBase(),
        emitsToolFilesForEmptySource: vi.fn().mockReturnValue(true),
        hasRulesyncSourceLoadFailure: vi.fn().mockReturnValue(true),
        loadRulesyncFiles: vi.fn().mockResolvedValue([]),
        convertRulesyncFilesToToolFiles: vi
          .fn()
          .mockResolvedValue([{ getFilePath: () => "out", getClaimedDirPaths: () => [] }]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: ["out"] }),
      };
      vi.mocked(IgnoreProcessor).mockImplementation(function () {
        return mockProcessor as unknown as IgnoreProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.ignoreCount).toBe(0);
      expect(mockProcessor.convertRulesyncFilesToToolFiles).not.toHaveBeenCalled();
      expect(mockProcessor.writeAiFiles).not.toHaveBeenCalled();
    });
  });

  describe("mcp feature", () => {
    it("should generate MCP files when feature is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["mcp"]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.mcpCount).toBe(1);
      expect(McpProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
          dryRun: false,
        }),
      );
    });

    it("should pass preserveUnownedMcpServers from the config to McpProcessor", async () => {
      mockConfig.getFeatures.mockReturnValue(["mcp"]);
      mockConfig.getPreserveUnownedMcpServers.mockReturnValue(true);

      await generate({ logger, config: mockConfig as never });

      expect(McpProcessor).toHaveBeenCalledWith(
        expect.objectContaining({ preserveUnownedMcpServers: true }),
      );
    });

    it("should return 0 MCP files when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.mcpCount).toBe(0);
      expect(McpProcessor).not.toHaveBeenCalled();
    });
  });

  describe("commands feature", () => {
    it("should generate commands when feature is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["commands"]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.commandsCount).toBe(1);
      expect(CommandsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
          dryRun: false,
        }),
      );
    });

    it("should return 0 commands when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.commandsCount).toBe(0);
      expect(CommandsProcessor).not.toHaveBeenCalled();
    });

    it("should pass includeSimulated flag to getToolTargets", async () => {
      mockConfig.getFeatures.mockReturnValue(["commands"]);
      mockConfig.getSimulateCommands.mockReturnValue(true);

      await generate({ logger, config: mockConfig as never });

      expect(CommandsProcessor.getToolTargets).toHaveBeenCalledWith({
        global: false,
        includeSimulated: true,
      });
    });
  });

  describe("subagents feature", () => {
    it("should generate subagents when feature is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["subagents"]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.subagentsCount).toBe(1);
      expect(SubagentsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
          dryRun: false,
        }),
      );
    });

    it("should return 0 subagents when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.subagentsCount).toBe(0);
      expect(SubagentsProcessor).not.toHaveBeenCalled();
    });

    it("should pass includeSimulated flag to getToolTargets", async () => {
      mockConfig.getFeatures.mockReturnValue(["subagents"]);
      mockConfig.getSimulateSubagents.mockReturnValue(true);

      await generate({ logger, config: mockConfig as never });

      expect(SubagentsProcessor.getToolTargets).toHaveBeenCalledWith({
        global: false,
        includeSimulated: true,
      });
    });
  });

  describe("single-file features sharing one generation loop", () => {
    // Pins what each of these features does per target and output root, so the
    // loop they share can be changed without the features drifting apart.
    const cases = [
      {
        feature: "mcp",
        processorClass: McpProcessor,
        extraOptions: (toolTarget: string) => ({
          featureOptions: { marker: `${toolTarget}/mcp` },
          preserveUnownedMcpServers: false,
        }),
      },
      {
        feature: "commands",
        processorClass: CommandsProcessor,
        extraOptions: () => ({
          flattenedCommandNaming: "basename",
          // Both targets generate commands into both output roots.
          runToolTargets: ["claudecode", "cursor"],
        }),
      },
      {
        feature: "subagents",
        processorClass: SubagentsProcessor,
        extraOptions: () => ({}),
      },
      {
        feature: "hooks",
        processorClass: HooksProcessor,
        extraOptions: () => ({ preserveUnownedHooks: false }),
      },
      {
        feature: "checks",
        processorClass: ChecksProcessor,
        extraOptions: () => ({}),
      },
    ] as const;

    it.each(cases)(
      "should build, write, collect and sweep $feature per target and output root",
      async ({ feature, processorClass, extraOptions }) => {
        const supported = ["claudecode", "cursor"] as const;
        mockConfig.getTargets.mockReturnValue([...supported, "codexcli"]);
        mockConfig.getConfigFileTargets.mockReturnValue([...supported, "codexcli"]);
        mockConfig.getOutputRoots.mockReturnValue(["/a", "/b"]);
        mockConfig.getFeatures.mockReturnValue([feature]);
        mockConfig.getFeatureOptions.mockImplementation((toolTarget: string, name: string) => ({
          marker: `${toolTarget}/${name}`,
        }));
        mockConfig.getDelete.mockReturnValue(true);
        vi.mocked(processorClass.getToolTargets).mockReturnValue([...supported]);

        const created: Array<{
          removeOrphanAiFiles: ReturnType<typeof vi.fn>;
          toolFiles: ReturnType<typeof createMockAiFile>[];
        }> = [];
        vi.mocked(processorClass).mockImplementation(function (args: {
          toolTarget: string;
          outputRoot: string;
        }) {
          const label = `${args.toolTarget}:${args.outputRoot}`;
          const toolFiles = [createMockAiFile(`${args.outputRoot}/${args.toolTarget}`, label)];
          const removeOrphanAiFiles = vi.fn().mockResolvedValue(0);
          created.push({ removeOrphanAiFiles, toolFiles });
          return {
            loadToolFiles: vi.fn().mockResolvedValue([]),
            removeOrphanAiFiles,
            ...mockProcessorBase(),
            loadRulesyncFiles: vi.fn().mockResolvedValue([{ file: "test" }]),
            convertRulesyncFilesToToolFiles: vi.fn().mockResolvedValue(toolFiles),
            writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [label] }),
          } as never;
        } as never);

        const mockLogger = createMockLogger();
        const result = await generate({ logger: mockLogger, config: mockConfig as never });

        const resultRecord = result as unknown as Record<string, unknown>;
        expect(resultRecord[`${feature}Count`]).toBe(4);
        expect(resultRecord[`${feature}Paths`]).toEqual([
          "claudecode:/a",
          "claudecode:/b",
          "cursor:/a",
          "cursor:/b",
        ]);
        expect(result.hasDiff).toBe(true);
        expect(result.sourceLoadFailed).toBe(false);

        expect(vi.mocked(processorClass).mock.calls.map(([args]) => args)).toEqual(
          supported.flatMap((toolTarget) =>
            ["/a", "/b"].map((outputRoot) => ({
              outputRoot,
              inputRoots: [process.cwd()],
              toolTarget,
              global: false,
              dryRun: false,
              logger: mockLogger,
              ...extraOptions(toolTarget),
            })),
          ),
        );

        expect(created).toHaveLength(4);
        for (const { removeOrphanAiFiles, toolFiles } of created) {
          expect(removeOrphanAiFiles).toHaveBeenCalledWith([], toolFiles);
        }

        expect(mockLogger.warn).toHaveBeenCalledWith(
          `Target 'codexcli' does not support the feature '${feature}'. Skipping.`,
        );
      },
    );
  });

  describe("shared output directories", () => {
    /**
     * A fake `.agents/agents/` that several targets write into, so the sweep is
     * exercised against state the *run* produced rather than against each
     * processor's own expectation of it.
     */
    const mountSharedDirectory = (params: { initialFilePaths: string[] }) => {
      const disk = new Set(params.initialFilePaths);
      const createProcessorForTarget = ({ toolTarget }: { toolTarget: string }) => {
        const generated = [createMockAiFile(`/repo/.agents/agents/${toolTarget}.md`, "body")];
        return {
          loadToolFiles: vi
            .fn()
            .mockImplementation(async () => [...disk].map((p) => createMockAiFile(p, "body"))),
          removeOrphanAiFiles: vi
            .fn()
            .mockImplementation(
              async (existing: ReturnType<typeof createMockAiFile>[], keep: typeof generated) => {
                const kept = new Set(keep.map((f) => f.getFilePath()));
                const orphans = existing.filter((f) => !kept.has(f.getFilePath()));
                for (const orphan of orphans) disk.delete(orphan.getFilePath());
                return orphans.length;
              },
            ),
          ...mockProcessorBase(),
          loadRulesyncFiles: vi.fn().mockResolvedValue([{ file: "test" }]),
          convertRulesyncFilesToToolFiles: vi.fn().mockResolvedValue(generated),
          // Counts only what actually changed on the fake disk, so an
          // already-synchronized tree reports no diff -- exactly what
          // `generate --check` keys on.
          writeAiFiles: vi.fn().mockImplementation(async () => {
            const written = generated.filter((file) => !disk.has(file.getFilePath()));
            for (const file of written) disk.add(file.getFilePath());
            return { count: written.length, paths: [] };
          }),
        };
      };

      mockConfig.getFeatures.mockReturnValue(["subagents"]);
      mockConfig.getDelete.mockReturnValue(true);
      mockConfig.getTargets.mockReturnValue(["antigravity-cli", "antigravity-ide"]);
      mockConfig.getConfigFileTargets.mockReturnValue(["antigravity-cli", "antigravity-ide"]);
      vi.mocked(SubagentsProcessor.getToolTargets).mockReturnValue([
        "antigravity-cli",
        "antigravity-ide",
      ]);
      vi.mocked(SubagentsProcessor).mockImplementation(function ({
        toolTarget,
      }: {
        toolTarget: string;
      }) {
        return createProcessorForTarget({ toolTarget }) as unknown as SubagentsProcessor;
      } as never);

      return disk;
    };

    it("should keep a file a sibling target wrote into the same directory", async () => {
      const disk = mountSharedDirectory({ initialFilePaths: [] });

      await generate({ logger, config: mockConfig as never });

      // Without a run-scoped claim on the written paths, whichever target swept
      // last would delete the other's file and only one would survive.
      expect([...disk].toSorted()).toEqual([
        "/repo/.agents/agents/antigravity-cli.md",
        "/repo/.agents/agents/antigravity-ide.md",
      ]);
    });

    it("should still delete a genuine orphan from the shared directory", async () => {
      const disk = mountSharedDirectory({
        initialFilePaths: ["/repo/.agents/agents/left-over.md"],
      });

      await generate({ logger, config: mockConfig as never });

      expect(disk.has("/repo/.agents/agents/left-over.md")).toBe(false);
    });

    it("should report no diff for an already-synchronized shared directory", async () => {
      // The first target's sweep would otherwise run before the second target
      // has written, delete its file, and have it immediately rewritten -- a
      // delete/rewrite churn that makes `generate --check` report a permanently
      // out-of-date tree. Holding every sweep back until the last step has
      // written is what keeps this stable.
      const disk = mountSharedDirectory({
        initialFilePaths: [
          "/repo/.agents/agents/antigravity-cli.md",
          "/repo/.agents/agents/antigravity-ide.md",
        ],
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect([...disk].toSorted()).toEqual([
        "/repo/.agents/agents/antigravity-cli.md",
        "/repo/.agents/agents/antigravity-ide.md",
      ]);
      expect(result.hasDiff).toBe(false);
    });
  });

  describe("skills feature", () => {
    it("should generate skills when feature is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["skills"]);

      const mockSkillsProcessor = {
        loadToolDirsToDelete: vi.fn().mockResolvedValue([]),
        loadToolFlatFilesToDelete: vi.fn().mockResolvedValue([]),
        removeOrphanFlatFiles: vi.fn().mockResolvedValue(0),
        listUnreadableSourceDirs: vi.fn().mockResolvedValue([]),
        removeOrphanFilesInAiDirs: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncDirs: vi.fn().mockResolvedValue([]),
        convertRulesyncDirsToToolDirs: vi.fn().mockResolvedValue([
          {
            dir: "skill",
            getDirPath: () => "/path/to/skill",
            getOutputRoot: () => "/path/to",
            getRelativeDirPath: () => ".",
            ownsDirTree: () => true,
            getMainFile: () => undefined,
            getOtherFiles: () => [],
          },
        ]),
        writeAiDirs: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
      };
      vi.mocked(SkillsProcessor).mockImplementation(function () {
        return mockSkillsProcessor as unknown as SkillsProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.skillsCount).toBe(1);
      expect(SkillsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: false,
          dryRun: false,
        }),
      );
    });

    it("should return 0 skills when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.skillsCount).toBe(0);
      expect(result.skills).toEqual([]);
      expect(SkillsProcessor).not.toHaveBeenCalled();
    });

    it("should collect RulesyncSkill instances", async () => {
      mockConfig.getFeatures.mockReturnValue(["skills"]);

      const mockSkill = new RulesyncSkill({
        outputRoot: ".",
        relativeDirPath: ".rulesync/skills/test",
        dirName: "test",
        frontmatter: { name: "test-skill", targets: ["*"], description: "Test skill" },
        body: "Test skill body",
      });
      const mockSkillsProcessor = {
        loadToolDirsToDelete: vi.fn().mockResolvedValue([]),
        loadToolFlatFilesToDelete: vi.fn().mockResolvedValue([]),
        removeOrphanFlatFiles: vi.fn().mockResolvedValue(0),
        listUnreadableSourceDirs: vi.fn().mockResolvedValue([]),
        removeOrphanFilesInAiDirs: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncDirs: vi.fn().mockResolvedValue([mockSkill]),
        convertRulesyncDirsToToolDirs: vi.fn().mockResolvedValue([]),
        writeAiDirs: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
      };
      vi.mocked(SkillsProcessor).mockImplementation(function () {
        return mockSkillsProcessor as unknown as SkillsProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.skills).toContain(mockSkill);
    });

    it("should remove orphan skill dirs when delete option is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["skills"]);
      mockConfig.getDelete.mockReturnValue(true);

      const existingDirs = [
        {
          dir: "existing-skill",
          getDirPath: () => "/path/to/existing",
          getOutputRoot: () => "/path/to",
          getRelativeDirPath: () => ".",
          ownsDirTree: () => true,
          getMainFile: () => undefined,
          getOtherFiles: () => [],
        },
      ];
      const generatedDirs = [
        {
          dir: "generated-skill",
          getDirPath: () => "/path/to/generated",
          getOutputRoot: () => "/path/to",
          getRelativeDirPath: () => ".",
          ownsDirTree: () => true,
          getMainFile: () => undefined,
          getOtherFiles: () => [],
        },
      ];
      const mockSkillsProcessor = {
        loadToolDirsToDelete: vi.fn().mockResolvedValue(existingDirs),
        loadToolFlatFilesToDelete: vi.fn().mockResolvedValue([]),
        removeOrphanFlatFiles: vi.fn().mockResolvedValue(0),
        listUnreadableSourceDirs: vi.fn().mockResolvedValue([]),
        removeOrphanFilesInAiDirs: vi.fn().mockResolvedValue(0),
        removeOrphanAiDirs: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncDirs: vi.fn().mockResolvedValue([]),
        convertRulesyncDirsToToolDirs: vi.fn().mockResolvedValue(generatedDirs),
        writeAiDirs: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
      };
      vi.mocked(SkillsProcessor).mockImplementation(function () {
        return mockSkillsProcessor as unknown as SkillsProcessor;
      });

      await generate({ logger, config: mockConfig as never });

      expect(mockSkillsProcessor.loadToolDirsToDelete).toHaveBeenCalled();
      expect(mockSkillsProcessor.removeOrphanAiDirs).toHaveBeenCalledWith(
        existingDirs,
        generatedDirs,
      );
      // Verify writeAiDirs was called first (dirs are generated before orphan removal)
      const writeCall = mockSkillsProcessor.writeAiDirs.mock.invocationCallOrder[0] ?? 0;
      const removeCall = mockSkillsProcessor.removeOrphanAiDirs.mock.invocationCallOrder[0] ?? 0;
      expect(writeCall).toBeLessThan(removeCall);
    });

    it("should report a diff when only a flat skill file was swept", async () => {
      // A tool that flattens into a shared root contributes no directory to
      // remove, so the file half of the sweep is the only thing that can
      // report the run as having changed anything — which is what `--check`
      // reads to decide whether the tree is up to date.
      mockConfig.getFeatures.mockReturnValue(["skills"]);
      mockConfig.getDelete.mockReturnValue(true);

      const existingFlatFiles = [
        {
          getDirPath: () => "/path/to/.takt/facets/knowledge",
          getFlatFilePath: () => "/path/to/.takt/facets/knowledge/stale.md",
          ownsDirTree: () => false,
          getMainFile: () => ({ name: "stale.md", body: "" }),
          getOtherFiles: () => [],
        },
      ];
      const mockSkillsProcessor = {
        loadToolDirsToDelete: vi.fn().mockResolvedValue([]),
        loadToolFlatFilesToDelete: vi.fn().mockResolvedValue(existingFlatFiles),
        removeOrphanFlatFiles: vi.fn().mockResolvedValue(1),
        listUnreadableSourceDirs: vi.fn().mockResolvedValue([]),
        removeOrphanFilesInAiDirs: vi.fn().mockResolvedValue(0),
        removeOrphanAiDirs: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncDirs: vi.fn().mockResolvedValue([]),
        convertRulesyncDirsToToolDirs: vi.fn().mockResolvedValue([]),
        writeAiDirs: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
      };
      vi.mocked(SkillsProcessor).mockImplementation(function () {
        return mockSkillsProcessor as unknown as SkillsProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(mockSkillsProcessor.removeOrphanFlatFiles).toHaveBeenCalledWith({
        existingFlatFiles,
        generatedDirs: [],
      });
      expect(result.hasDiff).toBe(true);
    });

    it("should report a diff when an orphan skill dir could not be deleted", async () => {
      // Such a directory is in no count and in no removed path, so without the
      // processor's own word for it the run would read as having nothing to do.
      mockConfig.getFeatures.mockReturnValue(["skills"]);
      mockConfig.getDelete.mockReturnValue(true);

      const mockSkillsProcessor = {
        loadToolDirsToDelete: vi.fn().mockResolvedValue([]),
        loadToolFlatFilesToDelete: vi.fn().mockResolvedValue([]),
        removeOrphanFlatFiles: vi.fn().mockResolvedValue(0),
        listUnreadableSourceDirs: vi.fn().mockResolvedValue([]),
        removeOrphanFilesInAiDirs: vi.fn().mockResolvedValue(0),
        removeOrphanAiDirs: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        hasFailedRemoval: vi.fn().mockReturnValue(true),
        loadRulesyncDirs: vi.fn().mockResolvedValue([]),
        convertRulesyncDirsToToolDirs: vi.fn().mockResolvedValue([]),
        writeAiDirs: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
      };
      vi.mocked(SkillsProcessor).mockImplementation(function () {
        return mockSkillsProcessor as unknown as SkillsProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.hasDiff).toBe(true);
      expect(result.hasFailedRemoval).toBe(true);
      expect(result.deletedPathsByFeature.skills ?? []).toEqual([]);
    });

    it.each([
      { source: "with a source", rulesyncFiles: [{ file: "test" }] },
      { source: "without a source", rulesyncFiles: [] },
    ])(
      "should carry a file feature's failed removal to the result ($source)",
      async ({ rulesyncFiles }) => {
        // The file sweeps of a feature with sources and of one without both
        // ask the processor, so a file it could not delete is not lost.
        mockConfig.getFeatures.mockReturnValue(["rules"]);
        mockConfig.getDelete.mockReturnValue(true);
        const mockProcessor = {
          loadToolFiles: vi.fn().mockResolvedValue([]),
          removeOrphanAiFiles: vi.fn().mockResolvedValue(0),
          ...mockProcessorBase(),
          hasFailedRemoval: vi.fn().mockReturnValue(true),
          loadRulesyncFiles: vi.fn().mockResolvedValue(rulesyncFiles),
          convertRulesyncFilesToToolFiles: vi.fn().mockResolvedValue([]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
        };
        vi.mocked(RulesProcessor).mockImplementation(function () {
          return mockProcessor as unknown as RulesProcessor;
        });

        const result = await generate({ logger, config: mockConfig as never });

        expect(mockProcessor.removeOrphanAiFiles).toHaveBeenCalled();
        expect(result.hasDiff).toBe(true);
        expect(result.hasFailedRemoval).toBe(true);
        expect(result.deletedPathsByFeature.rules ?? []).toEqual([]);
      },
    );

    it("should not report a failed removal when every sweep removed what it decided on", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.getDelete.mockReturnValue(true);
      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        removeOrphanAiFiles: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncFiles: vi.fn().mockResolvedValue([{ file: "test" }]),
        convertRulesyncFilesToToolFiles: vi.fn().mockResolvedValue([]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
      };
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return mockProcessor as unknown as RulesProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.hasFailedRemoval).toBe(false);
      expect(result.hasDiff).toBe(false);
    });

    it("should report a diff when only a file inside a kept skill dir was swept", async () => {
      // A stale companion file inside a directory this run still generates is
      // removed by neither sweep above, so the third one is the only thing that
      // can report the run as having changed anything. Without that, `--check`
      // would call a tree with a stale file in it up to date.
      mockConfig.getFeatures.mockReturnValue(["skills"]);
      mockConfig.getDelete.mockReturnValue(true);

      const generatedDirs = [
        {
          getDirPath: () => "/path/to/.claude/skills/kept",
          getOutputRoot: () => "/path/to",
          getRelativeDirPath: () => ".claude/skills",
          ownsDirTree: () => true,
          getMainFile: () => ({ name: "SKILL.md", body: "" }),
          getOtherFiles: () => [],
        },
      ];
      const mockSkillsProcessor = {
        loadToolDirsToDelete: vi.fn().mockResolvedValue([]),
        loadToolFlatFilesToDelete: vi.fn().mockResolvedValue([]),
        removeOrphanFlatFiles: vi.fn().mockResolvedValue(0),
        listUnreadableSourceDirs: vi.fn().mockResolvedValue([]),
        removeOrphanFilesInAiDirs: vi.fn().mockResolvedValue(1),
        removeOrphanAiDirs: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncDirs: vi.fn().mockResolvedValue([]),
        convertRulesyncDirsToToolDirs: vi.fn().mockResolvedValue(generatedDirs),
        writeAiDirs: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
      };
      vi.mocked(SkillsProcessor).mockImplementation(function () {
        return mockSkillsProcessor as unknown as SkillsProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      // The directories this run generated, not a re-enumeration of the disk:
      // the sweep has to see the tree as the sweeps before it left it.
      expect(mockSkillsProcessor.removeOrphanFilesInAiDirs).toHaveBeenCalledWith({
        generatedDirs,
        isClaimed: expect.any(Function),
      });
      expect(result.hasDiff).toBe(true);
    });

    it("should keep whole skills it did not generate but sweep inside generated ones with preserveUnownedSkills", async () => {
      mockConfig.getFeatures.mockReturnValue(["skills"]);
      mockConfig.getDelete.mockReturnValue(true);
      mockConfig.getPreserveUnownedSkills.mockReturnValue(true);

      const generatedDirs = [
        {
          getDirPath: () => "/path/to/.claude/skills/kept",
          getOutputRoot: () => "/path/to",
          getRelativeDirPath: () => ".claude/skills",
          ownsDirTree: () => true,
          getMainFile: () => ({ name: "SKILL.md", body: "" }),
          getOtherFiles: () => [],
        },
      ];
      const mockSkillsProcessor = {
        loadToolDirsToDelete: vi.fn().mockResolvedValue([]),
        loadToolFlatFilesToDelete: vi.fn().mockResolvedValue([]),
        removeOrphanFlatFiles: vi.fn().mockResolvedValue(0),
        listUnreadableSourceDirs: vi.fn().mockResolvedValue([]),
        removeOrphanFilesInAiDirs: vi.fn().mockResolvedValue(1),
        removeOrphanAiDirs: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncDirs: vi.fn().mockResolvedValue([]),
        convertRulesyncDirsToToolDirs: vi.fn().mockResolvedValue(generatedDirs),
        writeAiDirs: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
      };
      vi.mocked(SkillsProcessor).mockImplementation(function () {
        return mockSkillsProcessor as unknown as SkillsProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(mockSkillsProcessor.loadToolDirsToDelete).not.toHaveBeenCalled();
      expect(mockSkillsProcessor.removeOrphanAiDirs).not.toHaveBeenCalled();
      expect(mockSkillsProcessor.loadToolFlatFilesToDelete).not.toHaveBeenCalled();
      expect(mockSkillsProcessor.removeOrphanFlatFiles).not.toHaveBeenCalled();
      expect(mockSkillsProcessor.removeOrphanFilesInAiDirs).toHaveBeenCalledWith({
        generatedDirs,
        isClaimed: expect.any(Function),
      });
      // `--check` reports the stale file the in-directory sweep would remove.
      expect(result.hasDiff).toBe(true);
    });

    it("should sweep every unowned skill except the named ones with a preserveUnownedSkills list", async () => {
      mockConfig.getFeatures.mockReturnValue(["skills"]);
      mockConfig.getDelete.mockReturnValue(true);
      // Besides a swept candidate, a name counts as found when it is on disk
      // but never swept — a linked or hidden skill, a command's skill — or is
      // a flattening tool's `<name>.md` stem, which the processor lists.
      mockConfig.getPreservedSkillNames.mockReturnValue([
        "lark-doc",
        "typo",
        "linked-skill",
        ".hidden-skill",
        "CMD1",
        "flat-skill",
      ]);

      const candidate = (dirName: string, flatFilePath?: string) => ({
        getDirName: () => dirName,
        getDirPath: () => `/path/to/.claude/skills/${dirName}`,
        getFlatFilePath: () => flatFilePath,
      });
      const removedDir = candidate("removed");
      const removedFlatFile = candidate("removed", "/path/to/.takt/facets/knowledge/removed.md");
      const mockSkillsProcessor = {
        loadToolDirsToDelete: vi
          .fn()
          .mockResolvedValue([candidate("lark-doc"), removedDir, candidate("LARK-DOC")]),
        loadToolFlatFilesToDelete: vi
          .fn()
          .mockResolvedValue([
            candidate("lark-doc", "/path/to/.takt/facets/knowledge/lark-doc.md"),
            removedFlatFile,
          ]),
        listSweepRootEntryNames: vi
          .fn()
          .mockResolvedValue([
            "lark-doc",
            "removed",
            "linked-skill",
            ".hidden-skill",
            "CMD1",
            "flat-skill.md",
            "flat-skill",
          ]),
        removeOrphanFlatFiles: vi.fn().mockResolvedValue(1),
        listUnreadableSourceDirs: vi.fn().mockResolvedValue([]),
        removeOrphanFilesInAiDirs: vi.fn().mockResolvedValue(0),
        removeOrphanAiDirs: vi.fn().mockResolvedValue(1),
        ...mockProcessorBase(),
        loadRulesyncDirs: vi.fn().mockResolvedValue([]),
        convertRulesyncDirsToToolDirs: vi.fn().mockResolvedValue([]),
        writeAiDirs: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
      };
      vi.mocked(SkillsProcessor).mockImplementation(function () {
        return mockSkillsProcessor as unknown as SkillsProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(mockSkillsProcessor.removeOrphanAiDirs).toHaveBeenCalledWith([removedDir], []);
      expect(mockSkillsProcessor.removeOrphanFlatFiles).toHaveBeenCalledWith({
        existingFlatFiles: [removedFlatFile],
        generatedDirs: [],
      });
      expect(result.hasDiff).toBe(true);
      // A listed name no swept directory holds is reported once; a found one is not.
      const preserveWarnings = vi
        .mocked(logger.warn)
        .mock.calls.map(([message]) => String(message))
        .filter((message) => message.includes("preserveUnownedSkills"));
      expect(preserveWarnings).toEqual([
        '"preserveUnownedSkills" lists "typo", but no skill of that name was found in the ' +
          "skills directories swept by this run; check the name for a typo.",
      ]);
    });

    it("should not warn about preserved skill names without delete", async () => {
      mockConfig.getFeatures.mockReturnValue(["skills"]);
      mockConfig.getDelete.mockReturnValue(false);
      mockConfig.getPreservedSkillNames.mockReturnValue(["typo"]);
      vi.mocked(SkillsProcessor).mockImplementation(function () {
        return createMockSkillsProcessor() as unknown as SkillsProcessor;
      });

      await generate({ logger, config: mockConfig as never });

      expect(
        vi
          .mocked(logger.warn)
          .mock.calls.some(([message]) => String(message).includes("preserveUnownedSkills")),
      ).toBe(false);
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "should go on without a tree claim when a skill directory's links cannot be read",
      async () => {
        // The orphan sweep keeps a path it cannot follow; the tree claim has to
        // be just as forgiving instead of rejecting the whole run with EACCES.
        // `writeAiDirs` is mocked here: the real one walks the same paths first.
        const { testDir, cleanup } = await setupTestDirectory();
        const lockedDir = join(testDir, "locked");
        await mkdir(join(lockedDir, "skills"), { recursive: true });
        await chmod(lockedDir, 0o000);
        try {
          mockConfig.getFeatures.mockReturnValue(["skills"]);
          mockConfig.getDelete.mockReturnValue(true);
          const mockSkillsProcessor = {
            ...createMockSkillsProcessor(),
            removeOrphanAiDirs: vi.fn().mockResolvedValue(0),
          };
          mockSkillsProcessor.convertRulesyncDirsToToolDirs.mockResolvedValue([
            {
              getDirPath: () => join(lockedDir, "skills", "foo"),
              getOutputRoot: () => testDir,
              getRelativeDirPath: () => join("locked", "skills"),
              ownsDirTree: () => true,
              getMainFile: () => undefined,
              getOtherFiles: () => [],
            },
          ]);
          vi.mocked(SkillsProcessor).mockImplementation(function () {
            return mockSkillsProcessor as unknown as SkillsProcessor;
          });

          await expect(generate({ logger, config: mockConfig as never })).resolves.toBeDefined();
          expect(mockSkillsProcessor.removeOrphanAiDirs).toHaveBeenCalled();
        } finally {
          await chmod(lockedDir, 0o755);
          await cleanup();
        }
      },
    );
  });

  describe("permissions feature", () => {
    it("should generate permissions when feature is enabled", async () => {
      mockConfig.getFeatures.mockReturnValue(["permissions"]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.permissionsCount).toBe(1);
      expect(PermissionsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          dryRun: false,
        }),
      );
    });

    it("should return 0 permissions when feature is not enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.permissionsCount).toBe(0);
      expect(PermissionsProcessor).not.toHaveBeenCalled();
    });

    it("should generate permissions in global mode when target supports it", async () => {
      mockConfig.getFeatures.mockReturnValue(["permissions"]);
      mockConfig.getGlobal.mockReturnValue(true);
      vi.mocked(PermissionsProcessor.getToolTargets).mockImplementation((params) =>
        params?.global ? ["claudecode"] : ["claudecode"],
      );

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.permissionsCount).toBe(1);
      expect(PermissionsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          outputRoot: ".",
          toolTarget: "claudecode",
          global: true,
        }),
      );
    });

    it("should fail the run on a permissions error instead of reporting success", async () => {
      // A malformed shared config used to be swallowed with a warning while
      // the run exited 0 "up to date" — the MCP feature failed on the same
      // file. Both features must agree that a broken file fails the run.
      mockConfig.getFeatures.mockReturnValue(["permissions"]);
      vi.mocked(PermissionsProcessor).mockImplementation(function () {
        throw new Error("Test error");
      });

      await expect(generate({ logger, config: mockConfig as never })).rejects.toThrow("Test error");
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("Test error"));
    });
  });

  describe("execution order constraints", () => {
    it("should run ignore before permissions to prevent shared settings.json data loss", async () => {
      mockConfig.getFeatures.mockReturnValue(["ignore", "permissions"]);

      const ignoreWriteAiFiles = vi.fn().mockResolvedValue({ count: 1, paths: [] });
      const permissionsWriteAiFiles = vi.fn().mockResolvedValue({ count: 1, paths: [] });

      vi.mocked(IgnoreProcessor).mockImplementation(function () {
        return createMockProcessorWith(ignoreWriteAiFiles) as unknown as IgnoreProcessor;
      });
      vi.mocked(PermissionsProcessor).mockImplementation(function () {
        return createMockProcessorWith(permissionsWriteAiFiles) as unknown as PermissionsProcessor;
      });

      await generate({ logger, config: mockConfig as never });

      expect(ignoreWriteAiFiles).toHaveBeenCalled();
      expect(permissionsWriteAiFiles).toHaveBeenCalled();
      const ignoreCall = ignoreWriteAiFiles.mock.invocationCallOrder[0] ?? 0;
      const permissionsCall = permissionsWriteAiFiles.mock.invocationCallOrder[0] ?? 0;
      expect(ignoreCall).toBeLessThan(permissionsCall);
    });

    it("should run mcp before rules to prevent shared kilo.jsonc data loss", async () => {
      mockConfig.getFeatures.mockReturnValue(["mcp", "rules"]);

      const mcpWriteAiFiles = vi.fn().mockResolvedValue({ count: 1, paths: [] });
      const rulesWriteAiFiles = vi.fn().mockResolvedValue({ count: 1, paths: [] });

      vi.mocked(McpProcessor).mockImplementation(function () {
        return createMockProcessorWith(mcpWriteAiFiles) as unknown as McpProcessor;
      });
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return createMockProcessorWith(rulesWriteAiFiles) as unknown as RulesProcessor;
      });

      await generate({ logger, config: mockConfig as never });

      expect(mcpWriteAiFiles).toHaveBeenCalled();
      expect(rulesWriteAiFiles).toHaveBeenCalled();
      const mcpCall = mcpWriteAiFiles.mock.invocationCallOrder[0] ?? 0;
      const rulesCall = rulesWriteAiFiles.mock.invocationCallOrder[0] ?? 0;
      expect(mcpCall).toBeLessThan(rulesCall);
    });
  });

  describe("all features combined", () => {
    it("should generate all features when all are enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([
        "rules",
        "ignore",
        "mcp",
        "commands",
        "subagents",
        "skills",
        "hooks",
        "permissions",
      ]);

      const mockSkillsProcessor = {
        loadToolDirsToDelete: vi.fn().mockResolvedValue([]),
        loadToolFlatFilesToDelete: vi.fn().mockResolvedValue([]),
        removeOrphanFlatFiles: vi.fn().mockResolvedValue(0),
        listUnreadableSourceDirs: vi.fn().mockResolvedValue([]),
        removeOrphanFilesInAiDirs: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncDirs: vi.fn().mockResolvedValue([]),
        convertRulesyncDirsToToolDirs: vi.fn().mockResolvedValue([]),
        writeAiDirs: vi.fn().mockResolvedValue({ count: 1, paths: [] }),
      };
      vi.mocked(SkillsProcessor).mockImplementation(function () {
        return mockSkillsProcessor as unknown as SkillsProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.rulesCount).toBe(1);
      expect(result.ignoreCount).toBe(1);
      expect(result.mcpCount).toBe(1);
      expect(result.commandsCount).toBe(1);
      expect(result.subagentsCount).toBe(1);
      expect(result.skillsCount).toBe(1);
      expect(result.hooksCount).toBe(1);
      expect(result.permissionsCount).toBe(1);
    });

    it("should return empty result when no features are enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.rulesCount).toBe(0);
      expect(result.ignoreCount).toBe(0);
      expect(result.mcpCount).toBe(0);
      expect(result.commandsCount).toBe(0);
      expect(result.subagentsCount).toBe(0);
      expect(result.skillsCount).toBe(0);
      expect(result.hooksCount).toBe(0);
      expect(result.permissionsCount).toBe(0);
      expect(result.skills).toEqual([]);
    });
  });

  describe("plugin root safety check", () => {
    it.each(PACKAGING_TOOL_TARGETS)(
      "should check every output root of packaging target %s in project mode",
      async (target) => {
        mockConfig.getTargets.mockReturnValue([target]);
        mockConfig.getOutputRoots.mockReturnValue(["/plugins/a", "/plugins/b"]);
        mockConfig.getFeatures.mockReturnValue(["rules"]);

        await generate({ logger, config: mockConfig as never });

        expect(assertPluginRootSafe).toHaveBeenCalledWith({
          toolTarget: target,
          outputRoot: "/plugins/a",
        });
        expect(assertPluginRootSafe).toHaveBeenCalledWith({
          toolTarget: target,
          outputRoot: "/plugins/b",
        });
      },
    );
  });

  describe("Antigravity plugin manifest", () => {
    it("ensures a manifest in every antigravity-plugin output root in project mode", async () => {
      mockConfig.getTargets.mockReturnValue(["antigravity-plugin"]);
      mockConfig.getOutputRoots.mockReturnValue(["/plugins/a", "/plugins/b"]);
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      vi.mocked(ensureAntigravityPluginManifests).mockResolvedValueOnce({
        count: 2,
        paths: ["plugin.json", "plugin.json"],
        hasDiff: true,
        sourceLoadFailed: false,
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(ensureAntigravityPluginManifests).toHaveBeenCalledWith(
        expect.objectContaining({ outputRoots: ["/plugins/a", "/plugins/b"] }),
      );
      expect(result.pluginManifestCount).toBe(2);
      expect(result.pluginManifestPaths).toEqual(["plugin.json", "plugin.json"]);
      expect(result.hasDiff).toBe(true);
    });

    it("ensures no manifest when antigravity-plugin is not a target", async () => {
      mockConfig.getTargets.mockReturnValue(["claudecode-plugin"]);
      mockConfig.getOutputRoots.mockReturnValue(["/plugins/a"]);
      mockConfig.getFeatures.mockReturnValue(["rules"]);

      const result = await generate({ logger, config: mockConfig as never });

      expect(ensureAntigravityPluginManifests).toHaveBeenCalledWith(
        expect.objectContaining({ outputRoots: [] }),
      );
      expect(result.pluginManifestCount).toBe(0);
    });

    it("ensures no manifest in global mode", async () => {
      mockConfig.getGlobal.mockReturnValue(true);
      mockConfig.getTargets.mockReturnValue(["antigravity-plugin"]);
      mockConfig.getOutputRoots.mockReturnValue(["/home/user"]);
      mockConfig.getFeatures.mockReturnValue(["rules"]);

      await generate({ logger, config: mockConfig as never });

      expect(ensureAntigravityPluginManifests).toHaveBeenCalledWith(
        expect.objectContaining({ outputRoots: [] }),
      );
    });
  });

  describe("Copilot CLI plugin manifest", () => {
    it("ensures a manifest in every copilotcli-plugin output root in project mode", async () => {
      mockConfig.getTargets.mockReturnValue(["copilotcli-plugin"]);
      mockConfig.getOutputRoots.mockReturnValue(["/plugins/a", "/plugins/b"]);
      mockConfig.getFeatures.mockReturnValue(["skills"]);
      vi.mocked(ensureCopilotcliPluginManifests).mockResolvedValueOnce({
        count: 1,
        paths: ["plugin.json"],
        hasDiff: true,
        sourceLoadFailed: false,
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(ensureCopilotcliPluginManifests).toHaveBeenCalledWith(
        expect.objectContaining({ outputRoots: ["/plugins/a", "/plugins/b"] }),
      );
      expect(ensureAntigravityPluginManifests).toHaveBeenCalledWith(
        expect.objectContaining({ outputRoots: [] }),
      );
      expect(result.pluginManifestCount).toBe(1);
      expect(result.pluginManifestPaths).toEqual(["plugin.json"]);
      expect(result.hasDiff).toBe(true);
    });

    it("ensures no manifest in global mode", async () => {
      mockConfig.getGlobal.mockReturnValue(true);
      mockConfig.getTargets.mockReturnValue(["copilotcli-plugin"]);
      mockConfig.getOutputRoots.mockReturnValue(["/home/user"]);
      mockConfig.getFeatures.mockReturnValue(["skills"]);

      await generate({ logger, config: mockConfig as never });

      expect(ensureCopilotcliPluginManifests).toHaveBeenCalledWith(
        expect.objectContaining({ outputRoots: [] }),
      );
    });
  });

  describe("Command Code plugin manifest", () => {
    it("ensures a manifest in every commandcode-plugin output root in project mode", async () => {
      mockConfig.getTargets.mockReturnValue(["commandcode-plugin"]);
      mockConfig.getOutputRoots.mockReturnValue(["/plugins/a", "/plugins/b"]);
      mockConfig.getFeatures.mockReturnValue(["skills"]);
      vi.mocked(ensureCommandcodePluginManifests).mockResolvedValueOnce({
        count: 1,
        paths: ["plugin.json"],
        hasDiff: true,
        sourceLoadFailed: false,
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(ensureCommandcodePluginManifests).toHaveBeenCalledWith(
        expect.objectContaining({ outputRoots: ["/plugins/a", "/plugins/b"] }),
      );
      expect(ensureCopilotcliPluginManifests).toHaveBeenCalledWith(
        expect.objectContaining({ outputRoots: [] }),
      );
      expect(result.pluginManifestCount).toBe(1);
      expect(result.pluginManifestPaths).toEqual(["plugin.json"]);
      expect(result.hasDiff).toBe(true);
    });

    it("ensures no manifest in global mode", async () => {
      mockConfig.getGlobal.mockReturnValue(true);
      mockConfig.getTargets.mockReturnValue(["commandcode-plugin"]);
      mockConfig.getOutputRoots.mockReturnValue(["/home/user"]);
      mockConfig.getFeatures.mockReturnValue(["skills"]);

      await generate({ logger, config: mockConfig as never });

      expect(ensureCommandcodePluginManifests).toHaveBeenCalledWith(
        expect.objectContaining({ outputRoots: [] }),
      );
    });
  });

  describe("Codex CLI plugin manifest", () => {
    it("ensures a manifest in every codexcli-plugin output root in project mode", async () => {
      mockConfig.getTargets.mockReturnValue(["codexcli-plugin"]);
      mockConfig.getOutputRoots.mockReturnValue(["/plugins/a", "/plugins/b"]);
      mockConfig.getFeatures.mockReturnValue(["skills"]);
      vi.mocked(ensureCodexcliPluginManifests).mockResolvedValueOnce({
        count: 1,
        paths: ["plugin.json"],
        hasDiff: true,
        sourceLoadFailed: false,
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(ensureCodexcliPluginManifests).toHaveBeenCalledWith(
        expect.objectContaining({ outputRoots: ["/plugins/a", "/plugins/b"] }),
      );
      expect(ensureCommandcodePluginManifests).toHaveBeenCalledWith(
        expect.objectContaining({ outputRoots: [] }),
      );
      expect(result.pluginManifestCount).toBe(1);
      expect(result.pluginManifestPaths).toEqual(["plugin.json"]);
      expect(result.hasDiff).toBe(true);
    });

    it("passes the hooks files this run generates when hooks are enabled", async () => {
      mockConfig.getTargets.mockReturnValue(["codexcli-plugin"]);
      mockConfig.getOutputRoots.mockReturnValue(["/plugins/a"]);
      mockConfig.getFeatures.mockReturnValue(["hooks"]);
      vi.mocked(HooksProcessor.getToolTargets).mockReturnValue(["codexcli-plugin"]);

      await generate({ logger, config: mockConfig as never });

      expect(ensureCodexcliPluginManifests).toHaveBeenCalledWith(
        expect.objectContaining({ generatedHooksFilePaths: ["/path/to/file"] }),
      );
    });

    it("passes no generated hooks files when hooks are not enabled", async () => {
      mockConfig.getTargets.mockReturnValue(["codexcli-plugin"]);
      mockConfig.getOutputRoots.mockReturnValue(["/plugins/a"]);
      mockConfig.getFeatures.mockReturnValue(["skills"]);

      await generate({ logger, config: mockConfig as never });

      expect(ensureCodexcliPluginManifests).toHaveBeenCalledWith(
        expect.objectContaining({ generatedHooksFilePaths: undefined }),
      );
    });

    it("passes the run's --delete setting", async () => {
      mockConfig.getTargets.mockReturnValue(["codexcli-plugin"]);
      mockConfig.getOutputRoots.mockReturnValue(["/plugins/a"]);
      mockConfig.getFeatures.mockReturnValue(["hooks"]);
      mockConfig.getDelete.mockReturnValue(true);

      await generate({ logger, config: mockConfig as never });

      expect(ensureCodexcliPluginManifests).toHaveBeenCalledWith(
        expect.objectContaining({ deleteOrphans: true }),
      );
    });

    it("ensures no manifest in global mode", async () => {
      mockConfig.getGlobal.mockReturnValue(true);
      mockConfig.getTargets.mockReturnValue(["codexcli-plugin"]);
      mockConfig.getOutputRoots.mockReturnValue(["/home/user"]);
      mockConfig.getFeatures.mockReturnValue(["skills"]);

      await generate({ logger, config: mockConfig as never });

      expect(ensureCodexcliPluginManifests).toHaveBeenCalledWith(
        expect.objectContaining({ outputRoots: [] }),
      );
    });
  });

  describe("global mode", () => {
    beforeEach(() => {
      mockConfig.getGlobal.mockReturnValue(true);
    });

    it("should pass global flag to processors", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);

      await generate({ logger, config: mockConfig as never });

      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          global: true,
        }),
      );
    });

    it("should use getToolTargets with global: true", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);

      await generate({ logger, config: mockConfig as never });

      expect(RulesProcessor.getToolTargets).toHaveBeenCalledWith({ global: true });
    });

    it.each(PACKAGING_TOOL_TARGETS)(
      "should skip packaging target %s without checking the home directory for symlinks",
      async (target) => {
        mockConfig.getTargets.mockReturnValue(["claudecode", target]);
        mockConfig.getOutputRoots.mockReturnValue(["/home/user"]);
        mockConfig.getFeatures.mockReturnValue(["rules", "skills"]);

        await generate({ logger, config: mockConfig as never });

        expect(assertPluginRootSafe).not.toHaveBeenCalledWith(
          expect.objectContaining({ toolTarget: target }),
        );
        expect(assertPluginRootSafe).toHaveBeenCalledWith({
          toolTarget: "claudecode",
          outputRoot: "/home/user",
        });
        // One target-level warning, not one more per enabled feature.
        const targetWarnings = vi
          .mocked(logger.warn)
          .mock.calls.filter(([message]) => String(message).includes(`'${target}'`));
        expect(targetWarnings).toEqual([
          [
            `Target '${target}' is a plugin packaging target and supports only project scope. Re-run without '--global'. Skipping.`,
          ],
        ]);
        expect(RulesProcessor).toHaveBeenCalledWith(
          expect.objectContaining({ toolTarget: "claudecode", global: true }),
        );
      },
    );
  });

  describe("dry run mode (dry-run/check)", () => {
    it("should pass dryRun: true to RulesProcessor when isPreviewMode returns true", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.isPreviewMode.mockReturnValue(true);

      await generate({ logger, config: mockConfig as never });

      expect(RulesProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          dryRun: true,
        }),
      );
    });

    it("should pass dryRun: true to IgnoreProcessor when isPreviewMode returns true", async () => {
      mockConfig.getFeatures.mockReturnValue(["ignore"]);
      mockConfig.isPreviewMode.mockReturnValue(true);

      await generate({ logger, config: mockConfig as never });

      expect(IgnoreProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          dryRun: true,
        }),
      );
    });

    it("should pass dryRun: true to McpProcessor when isPreviewMode returns true", async () => {
      mockConfig.getFeatures.mockReturnValue(["mcp"]);
      mockConfig.isPreviewMode.mockReturnValue(true);

      await generate({ logger, config: mockConfig as never });

      expect(McpProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          dryRun: true,
        }),
      );
    });

    it("should pass dryRun: true to CommandsProcessor when isPreviewMode returns true", async () => {
      mockConfig.getFeatures.mockReturnValue(["commands"]);
      mockConfig.isPreviewMode.mockReturnValue(true);

      await generate({ logger, config: mockConfig as never });

      expect(CommandsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          dryRun: true,
        }),
      );
    });

    it("should pass dryRun: true to SubagentsProcessor when isPreviewMode returns true", async () => {
      mockConfig.getFeatures.mockReturnValue(["subagents"]);
      mockConfig.isPreviewMode.mockReturnValue(true);

      await generate({ logger, config: mockConfig as never });

      expect(SubagentsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          dryRun: true,
        }),
      );
    });

    it("should pass dryRun: true to SkillsProcessor when isPreviewMode returns true", async () => {
      mockConfig.getFeatures.mockReturnValue(["skills"]);
      mockConfig.isPreviewMode.mockReturnValue(true);

      await generate({ logger, config: mockConfig as never });

      expect(SkillsProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          dryRun: true,
        }),
      );
    });

    it("should pass dryRun: true to HooksProcessor when isPreviewMode returns true", async () => {
      mockConfig.getFeatures.mockReturnValue(["hooks"]);
      mockConfig.isPreviewMode.mockReturnValue(true);

      await generate({ logger, config: mockConfig as never });

      expect(HooksProcessor).toHaveBeenCalledWith(
        expect.objectContaining({
          dryRun: true,
        }),
      );
    });

    it("should return hasDiff: false when no features are enabled", async () => {
      mockConfig.getFeatures.mockReturnValue([]);
      mockConfig.isPreviewMode.mockReturnValue(true);

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.hasDiff).toBe(false);
    });

    it("should return hasDiff: false when no changes detected in dry run mode", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.isPreviewMode.mockReturnValue(true);

      // Mock processor to return 0 changed files (no diff)
      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        removeOrphanAiFiles: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncFiles: vi.fn().mockResolvedValue([{ file: "test" }]),
        convertRulesyncFilesToToolFiles: vi
          .fn()
          .mockResolvedValue([createMockAiFile("/path/to/file", "content")]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }), // No changes
      };
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return mockProcessor as unknown as RulesProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.hasDiff).toBe(false);
      expect(result.rulesCount).toBe(0);
    });

    it("should return hasDiff: true when changes detected in dry run mode", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.isPreviewMode.mockReturnValue(true);

      // Mock processor to return 1 changed file (has diff)
      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        removeOrphanAiFiles: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncFiles: vi.fn().mockResolvedValue([{ file: "test" }]),
        convertRulesyncFilesToToolFiles: vi
          .fn()
          .mockResolvedValue([createMockAiFile("/path/to/file", "content")]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }), // Has changes
      };
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return mockProcessor as unknown as RulesProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.hasDiff).toBe(true);
      expect(result.rulesCount).toBe(1);
    });

    it("should return hasDiff: true when generated content differs from existing file", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.isPreviewMode.mockReturnValue(true);

      // Mock processor to return 1 changed file (content differs)
      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        removeOrphanAiFiles: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncFiles: vi.fn().mockResolvedValue([{ file: "test" }]),
        convertRulesyncFilesToToolFiles: vi
          .fn()
          .mockResolvedValue([createMockAiFile("/path/to/file", "new content")]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }), // Has changes (content differs)
      };
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return mockProcessor as unknown as RulesProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.hasDiff).toBe(true);
    });

    it("should return hasDiff: false when generated content matches existing file", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.isPreviewMode.mockReturnValue(true);

      // Mock processor to return 0 changed files (content matches)
      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        removeOrphanAiFiles: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncFiles: vi.fn().mockResolvedValue([{ file: "test" }]),
        convertRulesyncFilesToToolFiles: vi
          .fn()
          .mockResolvedValue([createMockAiFile("/path/to/file", "content")]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }), // No changes (content matches)
      };
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return mockProcessor as unknown as RulesProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.hasDiff).toBe(false);
    });

    it("should return hasDiff: true when file does not exist yet", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.isPreviewMode.mockReturnValue(true);

      // Mock processor to return 1 changed file (file doesn't exist)
      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue([]),
        removeOrphanAiFiles: vi.fn().mockResolvedValue(0),
        ...mockProcessorBase(),
        loadRulesyncFiles: vi.fn().mockResolvedValue([{ file: "test" }]),
        convertRulesyncFilesToToolFiles: vi
          .fn()
          .mockResolvedValue([createMockAiFile("/path/to/file", "content")]),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 1, paths: [] }), // Has changes (file doesn't exist)
      };
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return mockProcessor as unknown as RulesProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.hasDiff).toBe(true);
    });

    it("should return hasDiff: true when orphan files would be deleted in dry run mode", async () => {
      mockConfig.getFeatures.mockReturnValue(["rules"]);
      mockConfig.getDelete.mockReturnValue(true);
      mockConfig.isPreviewMode.mockReturnValue(true);

      const existingFiles = [createMockAiFile("/path/to/orphan", "orphan content")];
      const generatedFiles = [createMockAiFile("/path/to/kept", "content")];
      const mockProcessor = {
        loadToolFiles: vi.fn().mockResolvedValue(existingFiles),
        removeOrphanAiFiles: vi.fn().mockResolvedValue(1),
        ...mockProcessorBase(),
        loadRulesyncFiles: vi.fn().mockResolvedValue([{ file: "test" }]),
        convertRulesyncFilesToToolFiles: vi.fn().mockResolvedValue(generatedFiles),
        writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
      };
      vi.mocked(RulesProcessor).mockImplementation(function () {
        return mockProcessor as unknown as RulesProcessor;
      });

      const result = await generate({ logger, config: mockConfig as never });

      expect(result.hasDiff).toBe(true);
    });
  });

  describe("unsupported target-feature warning", () => {
    it("should warn when a target does not support an enabled feature", async () => {
      mockConfig.getTargets.mockReturnValue(["codexcli"]);
      // getFeatures(target) is called per-target; return "mcp" for codexcli
      mockConfig.getFeatures.mockImplementation((target?: string) => {
        if (target === "codexcli") return ["mcp"];
        return [];
      });
      vi.mocked(McpProcessor.getToolTargets).mockReturnValue(["claudecode"]);

      const mockLogger = createMockLogger();
      await generate({ logger: mockLogger, config: mockConfig as never });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        "Target 'codexcli' does not support the feature 'mcp'. Skipping.",
      );
    });

    it("should not warn when the target supports the feature", async () => {
      mockConfig.getTargets.mockReturnValue(["claudecode"]);
      mockConfig.getFeatures.mockImplementation((target?: string) => {
        if (target === "claudecode") return ["rules"];
        return [];
      });
      vi.mocked(RulesProcessor.getToolTargets).mockReturnValue(["claudecode"]);

      const mockLogger = createMockLogger();
      await generate({ logger: mockLogger, config: mockConfig as never });

      expect(mockLogger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("does not support the feature"),
      );
    });

    it("should not warn when the feature is not enabled for the unsupported target", async () => {
      mockConfig.getTargets.mockReturnValue(["codexcli"]);
      // codexcli has no features enabled, so no warning even though it doesn't support mcp
      mockConfig.getFeatures.mockImplementation(() => []);
      vi.mocked(McpProcessor.getToolTargets).mockReturnValue(["claudecode"]);

      const mockLogger = createMockLogger();
      await generate({ logger: mockLogger, config: mockConfig as never });

      expect(mockLogger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("does not support the feature"),
      );
    });

    it("should warn for each unsupported target-feature combination", async () => {
      mockConfig.getTargets.mockReturnValue(["codexcli", "cursor"]);
      // Both unsupported targets have mcp enabled
      mockConfig.getFeatures.mockImplementation((target?: string) => {
        if (target === "codexcli" || target === "cursor") return ["mcp"];
        return [];
      });
      vi.mocked(McpProcessor.getToolTargets).mockReturnValue(["claudecode"]);

      const mockLogger = createMockLogger();
      await generate({ logger: mockLogger, config: mockConfig as never });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        "Target 'codexcli' does not support the feature 'mcp'. Skipping.",
      );
      expect(mockLogger.warn).toHaveBeenCalledWith(
        "Target 'cursor' does not support the feature 'mcp'. Skipping.",
      );
    });

    it("should suggest --global for a global-only feature", async () => {
      mockConfig.getTargets.mockReturnValue(["hermesagent"]);
      mockConfig.getFeatures.mockImplementation((target?: string) =>
        target === "hermesagent" ? ["commands"] : [],
      );
      vi.mocked(CommandsProcessor.getToolTargets).mockImplementation(({ global = false } = {}) =>
        global ? ["hermesagent"] : [],
      );

      const mockLogger = createMockLogger();
      await generate({ logger: mockLogger, config: mockConfig as never });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        "Target 'hermesagent' supports the feature 'commands' only in global scope. Re-run with '--global'. Skipping.",
      );
    });

    it("should suggest project scope for a project-only feature", async () => {
      mockConfig.getTargets.mockReturnValue(["hermesagent"]);
      mockConfig.getGlobal.mockReturnValue(true);
      mockConfig.getFeatures.mockImplementation((target?: string) =>
        target === "hermesagent" ? ["ignore"] : [],
      );
      vi.mocked(IgnoreProcessor.getToolTargets).mockImplementation(({ global = false } = {}) =>
        global ? [] : ["hermesagent"],
      );

      const mockLogger = createMockLogger();
      await generate({ logger: mockLogger, config: mockConfig as never });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        "Target 'hermesagent' supports the feature 'ignore' only in project scope. Re-run without '--global'. Skipping.",
      );
    });
  });

  describe("skill/subagent output collision warning", () => {
    const sharedDir = join(".reasonix", "skills");

    const setupCollisionScenario = (params: {
      subagentName: string;
      skillName: string;
      skillsDirPath?: string;
    }) => {
      mockConfig.getTargets.mockReturnValue(["reasonix"]);
      mockConfig.getFeatures.mockReturnValue(["skills", "subagents"]);
      vi.mocked(SubagentsProcessor.getToolTargets).mockReturnValue(["reasonix"]);
      vi.mocked(SkillsProcessor.getToolTargets).mockReturnValue(["reasonix"]);

      vi.mocked(SubagentsProcessor.getFactory).mockReturnValue({
        class: {
          getSettablePaths: () => ({ relativeDirPath: sharedDir }),
          isTargetedByRulesyncSubagent: () => true,
        },
      } as unknown as ReturnType<typeof SubagentsProcessor.getFactory>);
      vi.mocked(SkillsProcessor.getFactory).mockReturnValue({
        class: {
          getSettablePaths: () => ({ relativeDirPath: params.skillsDirPath ?? sharedDir }),
          isTargetedByRulesyncSkill: () => true,
        },
      } as unknown as ReturnType<typeof SkillsProcessor.getFactory>);

      vi.mocked(SubagentsProcessor).mockImplementation(function () {
        return {
          loadToolFiles: vi.fn().mockResolvedValue([]),
          removeOrphanAiFiles: vi.fn().mockResolvedValue(0),
          ...mockProcessorBase(),
          loadRulesyncFiles: vi.fn().mockResolvedValue([makeRulesyncSubagent(params.subagentName)]),
          convertRulesyncFilesToToolFiles: vi.fn().mockResolvedValue([]),
          writeAiFiles: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
        } as unknown as SubagentsProcessor;
      });
      vi.mocked(SkillsProcessor).mockImplementation(function () {
        return {
          loadToolDirsToDelete: vi.fn().mockResolvedValue([]),
          loadToolFlatFilesToDelete: vi.fn().mockResolvedValue([]),
          removeOrphanFlatFiles: vi.fn().mockResolvedValue(0),
          listUnreadableSourceDirs: vi.fn().mockResolvedValue([]),
          removeOrphanFilesInAiDirs: vi.fn().mockResolvedValue(0),
          ...mockProcessorBase(),
          loadRulesyncDirs: vi.fn().mockResolvedValue([makeRulesyncSkill(params.skillName)]),
          convertRulesyncDirsToToolDirs: vi.fn().mockResolvedValue([]),
          writeAiDirs: vi.fn().mockResolvedValue({ count: 0, paths: [] }),
        } as unknown as SkillsProcessor;
      });
    };

    it("should warn when a skill and a subagent share a name for a shared-directory target", async () => {
      setupCollisionScenario({ subagentName: "reviewer", skillName: "reviewer" });

      const mockLogger = createMockLogger();
      await generate({ logger: mockLogger, config: mockConfig as never });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Skill "reviewer" and subagent "reviewer"'),
      );
    });

    it("should not warn when names do not collide", async () => {
      setupCollisionScenario({ subagentName: "reviewer", skillName: "other-skill" });

      const mockLogger = createMockLogger();
      await generate({ logger: mockLogger, config: mockConfig as never });

      expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining("and subagent"));
    });

    it("should not warn when the tool does not share its skills directory", async () => {
      setupCollisionScenario({
        subagentName: "reviewer",
        skillName: "reviewer",
        skillsDirPath: join(".other", "skills"),
      });

      const mockLogger = createMockLogger();
      await generate({ logger: mockLogger, config: mockConfig as never });

      expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining("and subagent"));
    });

    it("should not consult getSettablePaths for a target a feature does not support in the scope", async () => {
      // agentsmd-like case: the target enables both features but is not in the
      // feature's global target list, and its getSettablePaths throws for the
      // unsupported scope. The collision check must skip it instead of crashing.
      setupCollisionScenario({ subagentName: "reviewer", skillName: "reviewer" });
      mockConfig.getGlobal.mockReturnValue(true);
      vi.mocked(SkillsProcessor.getToolTargets).mockReturnValue([]);
      vi.mocked(SkillsProcessor.getFactory).mockReturnValue({
        class: {
          getSettablePaths: () => {
            throw new Error("does not support global mode");
          },
          isTargetedByRulesyncSkill: () => true,
        },
      } as unknown as ReturnType<typeof SkillsProcessor.getFactory>);

      const mockLogger = createMockLogger();
      await expect(
        generate({ logger: mockLogger, config: mockConfig as never }),
      ).resolves.toBeDefined();
      expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining("and subagent"));
    });
  });
});

const stubRun = async () => ({ count: 0, paths: [], hasDiff: false });

const executionStep = (
  id: string,
  opts: { writesSharedFile?: string[]; dependsOn?: string[] } = {},
) =>
  ({
    id,
    ...opts,
    run: stubRun,
  }) as never;

describe("resolveExecutionOrder", () => {
  const step = executionStep;

  it("orders a dependent step after its dependency regardless of array order", () => {
    const ordered = resolveExecutionOrder([
      step("rules", { writesSharedFile: ["f"], dependsOn: ["mcp"] }),
      step("mcp", { writesSharedFile: ["f"] }),
    ]);
    expect(ordered.map((s) => s.id)).toEqual(["mcp", "rules"]);
  });

  it("orders a value-only dependency (no shared file) before its dependent", () => {
    const ordered = resolveExecutionOrder([
      step("rules", { dependsOn: ["skills"] }),
      step("skills"),
    ]);
    expect(ordered.map((s) => s.id)).toEqual(["skills", "rules"]);
  });

  it("throws when two steps write the same shared file without a declared order", () => {
    expect(() =>
      resolveExecutionOrder([
        step("ignore", { writesSharedFile: ["claude-settings"] }),
        step("permissions", { writesSharedFile: ["claude-settings"] }),
      ]),
    ).toThrow(/both write the shared file 'claude-settings'/);
  });

  it("does not throw when shared-file writers are ordered by dependsOn", () => {
    expect(() =>
      resolveExecutionOrder([
        step("ignore", { writesSharedFile: ["claude-settings"] }),
        step("permissions", {
          writesSharedFile: ["claude-settings"],
          dependsOn: ["ignore"],
        }),
      ]),
    ).not.toThrow();
  });

  it("throws when one of three writers is not ordered against the others", () => {
    expect(() =>
      resolveExecutionOrder([
        step("ignore", { writesSharedFile: ["claude-settings"] }),
        step("hooks", { writesSharedFile: ["claude-settings"], dependsOn: ["ignore"] }),
        step("permissions", { writesSharedFile: ["claude-settings"], dependsOn: ["ignore"] }),
      ]),
    ).toThrow(/both write the shared file 'claude-settings'/);
  });

  it("does not throw when all three writers are totally ordered", () => {
    expect(() =>
      resolveExecutionOrder([
        step("ignore", { writesSharedFile: ["claude-settings"] }),
        step("hooks", { writesSharedFile: ["claude-settings"], dependsOn: ["ignore"] }),
        step("permissions", {
          writesSharedFile: ["claude-settings"],
          dependsOn: ["ignore", "hooks"],
        }),
      ]),
    ).not.toThrow();
  });

  it("throws on an unknown dependency", () => {
    expect(() => resolveExecutionOrder([step("rules", { dependsOn: ["mcp"] })])).toThrow(
      /unknown step 'mcp'/,
    );
  });

  it("throws on a cyclic dependency", () => {
    expect(() =>
      resolveExecutionOrder([step("a", { dependsOn: ["b"] }), step("b", { dependsOn: ["a"] })]),
    ).toThrow(/cyclic/);
  });
});

const asRunnableSteps = () =>
  GENERATION_STEP_GRAPH.map((meta) => ({ ...meta, run: stubRun }) as never);

describe("GENERATION_STEP_GRAPH", () => {
  it("is well-formed: every shared-file writer pair is ordered by dependsOn", () => {
    expect(() => resolveExecutionOrder(asRunnableSteps())).not.toThrow();
  });

  it("declares every dependsOn edge for a reason: an overlapping writesSharedFile token, or a known value dependency", () => {
    const byId = new Map(GENERATION_STEP_GRAPH.map((meta) => [meta.id, meta]));
    // `checks->skills` is a path dependency the derived tokens cannot express:
    // Factory Droid's checks output is a file inside the skills tree, whose own
    // settable path is the directory around it.
    const knownValueDependencies = new Set(["rules->skills", "checks->skills"]);

    for (const step of GENERATION_STEP_GRAPH) {
      for (const dep of step.dependsOn ?? []) {
        const edgeKey = `${step.id}->${dep}`;
        const depFiles = new Set(byId.get(dep)?.writesSharedFile ?? []);
        const sharesFile = (step.writesSharedFile ?? []).some((file) => depFiles.has(file));

        expect(
          sharesFile || knownValueDependencies.has(edgeKey),
          `dependsOn edge '${edgeKey}' has no overlapping writesSharedFile token and is not a ` +
            `documented value dependency; either it's stale or the known-value-dependency list ` +
            `needs updating`,
        ).toBe(true);
      }
    }
  });

  it("pins the full execution order of the real generation step graph", () => {
    expect(resolveExecutionOrder(asRunnableSteps()).map((s) => s.id)).toEqual([
      "ignore",
      "commands",
      "skills",
      // Workflows write no shared file, so they run as soon as nothing blocks them.
      "workflows",
      "subagents",
      "mcp",
      "models",
      // Checks moved out of the unordered tail once Takt started writing
      // `workflow_overrides` into the config.yaml that MCP and permissions
      // share. Checks and hooks share no file, so their relative order is
      // only the resolver's tie-break (it moved when models started writing
      // Hermes' and Goose's config.yaml).
      "checks",
      "hooks",
      "permissions",
      "rules",
    ]);
  });
});

describe("mergeSweepWrittenPaths", () => {
  const result = (paths: string[], hasDiff = false) => ({
    count: paths.length,
    paths,
    hasDiff,
    sourceLoadFailed: false,
  });

  it("should count and list each sweep write under its feature once", () => {
    const map: Parameters<typeof mergeSweepWrittenPaths>[0]["resultsById"] = new Map([
      ["commands", result(["a.md"])],
      ["skills", result(["s/SKILL.md"])],
      ["rules", result(["AGENTS.md"])],
    ]);

    mergeSweepWrittenPaths({
      resultsById: map,
      sweepWrittenPathsByFeature: new Map([
        ["commands", ["config.yaml", "a.md", "config.yaml"]],
        ["skills", ["s/SKILL.md"]],
        ["unknown", ["other.json"]],
      ]),
    });

    expect(map.get("commands")).toEqual({
      count: 2,
      paths: ["a.md", "config.yaml"],
      hasDiff: true,
      sourceLoadFailed: false,
    });
    // A path the step already wrote changes nothing.
    expect(map.get("skills")).toEqual(result(["s/SKILL.md"]));
    expect(map.get("rules")).toEqual(result(["AGENTS.md"]));
    expect(map.has("unknown" as never)).toBe(false);
  });
});

describe("formatStrictFailure", () => {
  it("should return undefined when no target was skipped", () => {
    expect(formatStrictFailure({ skippedTargets: [], unknownFeatures: [] })).toBeUndefined();
  });

  it("should name unknown features", () => {
    const message = formatStrictFailure({ skippedTargets: [], unknownFeatures: ["rule"] });

    expect(message).toBe(
      "Strict mode: unknown feature(s) 'rule', for which nothing was generated.",
    );
  });

  it("should name a target that was skipped as a whole", () => {
    const message = formatStrictFailure({
      skippedTargets: [{ target: "agentsmd", reason: "has no output root." }],
      unknownFeatures: [],
    });

    expect(message).toContain("- target 'agentsmd': has no output root.");
  });

  it("should name every skipped target and feature", () => {
    const message = formatStrictFailure({
      unknownFeatures: [],
      skippedTargets: [
        { target: "agentsmd", feature: "commands", reason: "only supports simulated 'commands'." },
        { target: "cursor", feature: "hooks", reason: "does not support the feature 'hooks'." },
      ],
    });

    expect(message).toContain("2 target(s) or target/feature pair(s) you named");
    expect(message).toContain("target 'agentsmd', feature 'commands'");
    expect(message).toContain("target 'cursor', feature 'hooks'");
  });
});
