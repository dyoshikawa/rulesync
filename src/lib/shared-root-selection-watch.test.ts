import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../constants/rulesync-paths.js";
import { CodexcliRule } from "../features/rules/codexcli-rule.js";
import { OpenCodeRule } from "../features/rules/opencode-rule.js";
import { RulesyncRule } from "../features/rules/rulesync-rule.js";
import { ToolRule } from "../features/rules/tool-rule.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { createSharedRootSelectionWatch } from "./shared-root-selection-watch.js";

const ROOT_ONLY = "# Root\n";
const FOLDED = "# Root\n\n# Style\n";

describe("createSharedRootSelectionWatch", () => {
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

  function rootRule({
    Rule,
    content,
    outputRoot = testDir,
    relativeDirPath = ".",
  }: {
    Rule: typeof CodexcliRule | typeof OpenCodeRule;
    content: string;
    outputRoot?: string;
    relativeDirPath?: string;
  }): ToolRule {
    return new Rule({
      outputRoot,
      relativeDirPath,
      relativeFilePath: "AGENTS.md",
      fileContent: content,
      root: true,
      validate: false,
    });
  }

  function nonRootRule(): ToolRule {
    return new OpenCodeRule({
      outputRoot: testDir,
      relativeDirPath: ".opencode/memories",
      relativeFilePath: "style.md",
      fileContent: "# Style\n",
      root: false,
      validate: false,
    });
  }

  function rule(relativeFilePath: string): RulesyncRule {
    return new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath,
      frontmatter: { root: relativeFilePath === "overview.md", targets: ["*"] },
      body: `# ${relativeFilePath}`,
      validate: false,
    });
  }

  const narrowed = () => true;
  const notNarrowed = () => false;

  it("should warn once when a narrowed selection changes the shared root file's contents", () => {
    const logger = createMockLogger();
    const watch = createSharedRootSelectionWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      includeNarrowed: notNarrowed,
      rulesyncFiles: [rule("overview.md"), rule("style.md")],
      toolFiles: [rootRule({ Rule: CodexcliRule, content: FOLDED })],
    });
    watch.observe({
      toolTarget: "opencode",
      includeNarrowed: narrowed,
      rulesyncFiles: [rule("overview.md")],
      toolFiles: [rootRule({ Rule: OpenCodeRule, content: ROOT_ONLY })],
    });
    expect(logger.warn).not.toHaveBeenCalled();

    watch.report();

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = String(logger.warn.mock.calls[0]?.[0]);
    expect(message).toContain(
      "Targets 'codexcli', 'opencode' write AGENTS.md with different contents, and the `include` rules option narrows",
    );
    expect(message).toContain("'opencode' wins as the last target in config order");
  });

  it("should tell whether a target resolved any non-root rule for a root file", () => {
    const logger = createMockLogger();
    const watch = createSharedRootSelectionWatch({ logger });
    const path = join(testDir, "AGENTS.md");

    watch.observe({
      toolTarget: "codexcli",
      includeNarrowed: narrowed,
      rulesyncFiles: [rule("overview.md")],
      toolFiles: [rootRule({ Rule: CodexcliRule, content: ROOT_ONLY })],
    });
    watch.observe({
      toolTarget: "opencode",
      includeNarrowed: notNarrowed,
      rulesyncFiles: [rule("overview.md"), rule("style.md")],
      toolFiles: [rootRule({ Rule: OpenCodeRule, content: FOLDED })],
    });

    expect(watch.foldedNothing({ path, target: "codexcli" })).toBe(true);
    expect(watch.foldedNothing({ path, target: "opencode" })).toBe(false);
    // A target that did not write the file is not reported as folding nothing.
    expect(watch.foldedNothing({ path, target: "zoocode" })).toBe(false);
  });

  it("should count an appended localRoot body as folded content only when the last writer drops it", () => {
    const path = join(testDir, "AGENTS.md");
    const localRoot = new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "local.md",
      frontmatter: { localRoot: true, targets: ["*"] },
      body: "# Local",
      validate: false,
    });
    const observeFold = (watch: ReturnType<typeof createSharedRootSelectionWatch>) =>
      watch.observe({
        toolTarget: "codexcli",
        includeNarrowed: notNarrowed,
        rulesyncFiles: [rule("overview.md"), localRoot],
        toolFiles: [rootRule({ Rule: CodexcliRule, content: "# Root\n\n# Local" })],
        appendedLocalRootBody: () => "# Local",
      });

    // The last writer keeps the localRoot body in its own local file.
    const lossy = createSharedRootSelectionWatch({ logger: createMockLogger() });
    observeFold(lossy);
    lossy.observe({
      toolTarget: "opencode",
      includeNarrowed: notNarrowed,
      rulesyncFiles: [rule("overview.md"), localRoot],
      toolFiles: [rootRule({ Rule: OpenCodeRule, content: ROOT_ONLY })],
    });
    expect(lossy.foldedNothing({ path, target: "codexcli" })).toBe(false);

    // The last writer appends the same body, so nothing is lost.
    const kept = createSharedRootSelectionWatch({ logger: createMockLogger() });
    observeFold(kept);
    kept.observe({
      toolTarget: "opencode",
      includeNarrowed: notNarrowed,
      rulesyncFiles: [rule("overview.md"), localRoot],
      toolFiles: [rootRule({ Rule: OpenCodeRule, content: "# Overview\n\n# Root\n\n# Local" })],
      appendedLocalRootBody: () => "# Local",
    });
    expect(kept.foldedNothing({ path, target: "codexcli" })).toBe(true);
  });

  it("should skip a file another warning already names", () => {
    const logger = createMockLogger();
    const watch = createSharedRootSelectionWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      includeNarrowed: notNarrowed,
      rulesyncFiles: [rule("overview.md"), rule("style.md")],
      toolFiles: [rootRule({ Rule: CodexcliRule, content: FOLDED })],
    });
    watch.observe({
      toolTarget: "opencode",
      includeNarrowed: narrowed,
      rulesyncFiles: [rule("overview.md")],
      toolFiles: [rootRule({ Rule: OpenCodeRule, content: ROOT_ONLY })],
    });
    watch.report({ skipPaths: new Set([join(testDir, "AGENTS.md")]) });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should stay quiet when the selections differ only in non-root rules filed elsewhere", () => {
    // Two auto-discovery targets: the root file is the same whoever writes it.
    const logger = createMockLogger();
    const watch = createSharedRootSelectionWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      includeNarrowed: narrowed,
      rulesyncFiles: [rule("overview.md")],
      toolFiles: [rootRule({ Rule: CodexcliRule, content: ROOT_ONLY })],
    });
    watch.observe({
      toolTarget: "opencode",
      includeNarrowed: notNarrowed,
      rulesyncFiles: [rule("overview.md"), rule("style.md")],
      toolFiles: [rootRule({ Rule: OpenCodeRule, content: ROOT_ONLY }), nonRootRule()],
    });

    watch.report();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should stay quiet when no target's include leaves a rule out", () => {
    // e.g. `include: ["*"]`, with a difference that comes from `targets` frontmatter.
    const logger = createMockLogger();
    const watch = createSharedRootSelectionWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      includeNarrowed: notNarrowed,
      rulesyncFiles: [rule("overview.md"), rule("style.md")],
      toolFiles: [rootRule({ Rule: CodexcliRule, content: FOLDED })],
    });
    watch.observe({
      toolTarget: "opencode",
      includeNarrowed: notNarrowed,
      rulesyncFiles: [rule("overview.md")],
      toolFiles: [rootRule({ Rule: OpenCodeRule, content: ROOT_ONLY })],
    });

    watch.report();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should stay quiet when the selections match", () => {
    const logger = createMockLogger();
    const watch = createSharedRootSelectionWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      includeNarrowed: narrowed,
      rulesyncFiles: [rule("style.md"), rule("overview.md")],
      toolFiles: [rootRule({ Rule: CodexcliRule, content: FOLDED })],
    });
    watch.observe({
      toolTarget: "opencode",
      includeNarrowed: narrowed,
      rulesyncFiles: [rule("overview.md"), rule("style.md")],
      toolFiles: [rootRule({ Rule: OpenCodeRule, content: ROOT_ONLY })],
    });

    watch.report();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should stay quiet when only one target writes the file", async () => {
    const other = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const watch = createSharedRootSelectionWatch({ logger });

      watch.observe({
        toolTarget: "codexcli",
        includeNarrowed: narrowed,
        rulesyncFiles: [rule("overview.md")],
        toolFiles: [rootRule({ Rule: CodexcliRule, content: ROOT_ONLY })],
      });
      watch.observe({
        toolTarget: "opencode",
        includeNarrowed: notNarrowed,
        rulesyncFiles: [rule("overview.md"), rule("style.md")],
        toolFiles: [rootRule({ Rule: OpenCodeRule, content: FOLDED, outputRoot: other.testDir })],
      });

      watch.report();
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await other.cleanup();
    }
  });

  it("should name a global-mode root file outside the project by its absolute path", async () => {
    const home = await setupTestDirectory({ home: true });
    try {
      const logger = createMockLogger();
      const watch = createSharedRootSelectionWatch({ logger });

      watch.observe({
        toolTarget: "codexcli",
        includeNarrowed: narrowed,
        rulesyncFiles: [rule("overview.md")],
        toolFiles: [
          rootRule({
            Rule: CodexcliRule,
            content: ROOT_ONLY,
            outputRoot: home.testDir,
            relativeDirPath: ".codex",
          }),
        ],
      });
      watch.observe({
        toolTarget: "opencode",
        includeNarrowed: notNarrowed,
        rulesyncFiles: [rule("overview.md"), rule("style.md")],
        toolFiles: [
          rootRule({
            Rule: OpenCodeRule,
            content: FOLDED,
            outputRoot: home.testDir,
            relativeDirPath: ".codex",
          }),
        ],
      });

      watch.report();

      const globalPath = join(home.testDir, ".codex", "AGENTS.md");
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(String(logger.warn.mock.calls[0]?.[0])).toContain(`write ${globalPath} with`);
    } finally {
      await home.cleanup();
    }
  });
});
