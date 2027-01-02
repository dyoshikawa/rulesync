// cspell:ignore gitdir -- the pointer written by a worktree's .git file

import { existsSync } from "node:fs";
import { chmod, mkdir, symlink } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { CLINE_COMMANDS_DIR_PATH, CLINERULES_DIR } from "../../constants/cline-paths.js";
import {
  RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { expectMarkdownLinesWithin } from "../../test-utils/markdown-lines.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { buildLanguageInstruction } from "../../types/language.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import {
  addTrailingNewline,
  ensureDir,
  fileExists,
  findFilesByGlobs,
  readFileContent,
  toPosixPath,
  writeFileContent,
} from "../../utils/file.js";
import { recordPreviewWrite, withPreviewWriteOverlay } from "../../utils/preview-write-overlay.js";
import {
  describeMalformedCodexReviewSection,
  removeCodexReviewSection,
} from "../shared/codex-review-section.js";
import { RulesyncSkill } from "../skills/rulesync-skill.js";
import { AgentsMdRule } from "./agentsmd-rule.js";
import { AugmentcodeLegacyRule } from "./augmentcode-legacy-rule.js";
import { ClaudecodeLanguageSettings } from "./claudecode-language-settings.js";
import { ClaudecodeLegacyRule } from "./claudecode-legacy-rule.js";
import { ClaudecodeRule } from "./claudecode-rule.js";
import { CopilotRule } from "./copilot-rule.js";
import { CopilotcliRule } from "./copilotcli-rule.js";
import { CursorRule } from "./cursor-rule.js";
import { JunieRule } from "./junie-rule.js";
import { OpenCodeRule } from "./opencode-rule.js";
import { PiRule } from "./pi-rule.js";
import { QoderRule } from "./qoder-rule.js";
import { RovodevRule } from "./rovodev-rule.js";
import {
  describeRuleManagedBlockGuess,
  describeUnclosedRuleManagedBlock,
  spliceRuleManagedBlock,
} from "./rule-managed-block.js";
import { RulesProcessor } from "./rules-processor.js";
import { RulesyncRule, type RulesyncRuleFrontmatter } from "./rulesync-rule.js";
import { TaktAssistantInitFiles } from "./takt-assistant-init-files.js";
import { type RulesProcessorToolTarget } from "./tool-rule-factories.js";
import { ToolRule } from "./tool-rule.js";
import { WarpRule } from "./warp-rule.js";

const logger = createMockLogger();

const findLocalRule = (rulesyncFiles: { getRelativeFilePath(): string }[], fileName: string) =>
  rulesyncFiles.find((file) => file.getRelativeFilePath() === fileName);

/** The block `language` appends to a generated root rule file, separator included. */
const languageBlock = (language: "ja" | "en" | "fr") =>
  `\n\n---\n\n${buildLanguageInstruction(language)}`;

const globalFoldTargets = RulesProcessor.getToolTargets({ global: true }).filter(
  (target) => RulesProcessor.getFactory(target)?.meta.collisionPolicy === "fold",
);

describe("RulesProcessor", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  describe("convertRulesyncFilesToToolFiles", () => {
    it("should filter out rules not targeted for the specific tool", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "copilot" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "copilot-rule.md",
          frontmatter: {
            targets: ["copilot"],
          },
          body: "Copilot specific rule",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "cursor-rule.md",
          frontmatter: {
            targets: ["cursor"],
          },
          body: "Cursor specific rule",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "all-tools-rule.md",
          frontmatter: {
            targets: ["*"],
          },
          body: "Rule for all tools",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // Should include copilot-specific rule and all-tools rule, but not cursor-specific rule
      expect(result).toHaveLength(2);
      expect(result[0]).toBeInstanceOf(CopilotRule);
      expect(result[1]).toBeInstanceOf(CopilotRule);
    });

    it("should warn that generating Junie's root file deactivates existing .junie/rules/*.md", async () => {
      // Junie reads `.junie/AGENTS.md` exclusively once it exists, so the
      // multi-file branch (`.junie/rules/*.md`) becomes unreachable the
      // moment `generate` writes the root file. Unlike `loadToolFiles`
      // (import), `convertRulesyncFilesToToolFiles` never scanned for this
      // before, so a repo that only ever runs `generate` saw no warning.
      await writeFileContent(join(testDir, ".junie", "rules", "style.md"), "# Style");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "junie" });
      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { targets: ["*"], root: true },
          body: "Shared team instructions",
        }),
      ];

      await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      const warning = logger.warn.mock.calls
        .map(([message]) => String(message))
        .find((message) => message.includes("will no longer be read"));
      expect(warning).toBeDefined();
      expect(warning).toContain(join(".junie", "AGENTS.md"));
      expect(warning).toContain(join(".junie", "rules", "style.md"));
      expect(warning).toContain("rulesync import --targets junie");
    });

    it("should not warn about deactivated import-only roots when none exist on disk", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "junie" });
      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { targets: ["*"], root: true },
          body: "Shared team instructions",
        }),
      ];

      await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("will no longer be read"),
      );
    });

    it("should not warn about deactivated import-only roots in Junie's global mode, since global settable paths have none", async () => {
      // Junie's global scope writes a single `~/.junie/AGENTS.md` root file
      // and has no multi-file `importOnlyRoots` branch at all (see
      // `JunieRule.getSettablePaths({ global: true })`), so this generate run
      // must never warn here even though the exact same on-disk files that
      // trigger the warning in project mode are present.
      await writeFileContent(join(testDir, ".junie", "rules", "style.md"), "# Style");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "junie",
        global: true,
      });
      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { targets: ["*"], root: true },
          body: "Shared team instructions",
        }),
      ];

      await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("will no longer be read"),
      );
    });

    describe("augmentcode-plugin rules under Auggie 1.x", () => {
      const findWarning = () =>
        logger.warn.mock.calls
          .map(([message]) => String(message))
          .find((message) => message.includes("Auggie 1.x no longer reads rules/ from plugins"));

      it("should warn that plugin rules load on Auggie 0.x only, and still write them", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "augmentcode-plugin",
        });

        const toolFiles = await processor.convertRulesyncFilesToToolFiles([
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "style.md",
            frontmatter: { targets: ["*"] },
            body: "Style guide",
          }),
        ]);

        // Auggie 0.x (still installable from npm's v0-release tag) loads plugin
        // rules, so the output is unchanged.
        expect(toolFiles.map((file) => file.getRelativePathFromCwd())).toEqual([
          join("rules", "style.md"),
        ]);
        expect(findWarning()).toContain("reach only users pinned to Auggie 0.x");
      });

      it("should not warn for the augmentcode target", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "augmentcode",
        });

        await processor.convertRulesyncFilesToToolFiles([
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "style.md",
            frontmatter: { targets: ["*"] },
            body: "Style guide",
          }),
        ]);

        expect(findWarning()).toBeUndefined();
      });
    });

    describe("Warp legacy WARP.md", () => {
      const warpRules = () => [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "style.md",
          frontmatter: { targets: ["*"] },
          body: "Style guide",
        }),
      ];
      const findWarning = () =>
        logger.warn.mock.calls
          .map(([message]) => String(message))
          .find((message) => message.includes("Warp reads WARP.md instead of AGENTS.md"));

      it("should warn that an existing WARP.md shadows the generated AGENTS.md", async () => {
        // Warp gives `WARP.md` priority over `AGENTS.md` in the same directory,
        // so the generated file would be silently ignored.
        await writeFileContent(join(testDir, "WARP.md"), "# Legacy");
        const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "warp" });

        await processor.convertRulesyncFilesToToolFiles(warpRules());

        const warning = findWarning();
        expect(warning).toBeDefined();
        expect(warning).toContain("WARP.md exists next to AGENTS.md");
        expect(warning).toContain(RULESYNC_RULES_RELATIVE_DIR_PATH);
        expect(await readFileContent(join(testDir, "WARP.md"))).toBe("# Legacy");
      });

      it("should warn that a WARP.md shadows a generated nested AGENTS.md", async () => {
        // The precedence is per directory, so it applies to each nested
        // `<subprojectPath>/AGENTS.md` as much as to the root file.
        await writeFileContent(join(testDir, "packages", "api", "WARP.md"), "# Legacy");
        const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "warp" });

        await processor.convertRulesyncFilesToToolFiles([
          ...warpRules(),
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "api.md",
            frontmatter: { targets: ["*"], agentsmd: { subprojectPath: "packages/api" } },
            body: "API rules",
          }),
        ]);

        const warning = findWarning();
        expect(warning).toBeDefined();
        expect(warning).toContain(
          `${join("packages", "api", "WARP.md")} exists next to ${join("packages", "api", "AGENTS.md")}`,
        );
        expect(
          logger.warn.mock.calls.filter(([message]) =>
            String(message).includes("Warp reads WARP.md"),
          ),
        ).toHaveLength(1);
      });

      it("should not warn when no WARP.md exists", async () => {
        const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "warp" });

        await processor.convertRulesyncFilesToToolFiles(warpRules());

        expect(findWarning()).toBeUndefined();
      });

      it("should not warn when no rule targets warp", async () => {
        await writeFileContent(join(testDir, "WARP.md"), "# Legacy");
        const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "warp" });

        await processor.convertRulesyncFilesToToolFiles([
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "cursor-rule.md",
            frontmatter: { targets: ["cursor"] },
            body: "Cursor specific rule",
          }),
        ]);

        expect(findWarning()).toBeUndefined();
      });

      it("should not warn in global mode", async () => {
        await writeFileContent(join(testDir, ".agents", "WARP.md"), "# Legacy");
        await writeFileContent(join(testDir, "WARP.md"), "# Legacy");
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "warp",
          global: true,
        });

        await processor.convertRulesyncFilesToToolFiles(warpRules());

        expect(findWarning()).toBeUndefined();
      });

      it("should not warn for other targets", async () => {
        await writeFileContent(join(testDir, "WARP.md"), "# Legacy");
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "agentsmd",
        });

        await processor.convertRulesyncFilesToToolFiles(warpRules());

        expect(findWarning()).toBeUndefined();
      });
    });

    it("should emit a Warp directory-scoped rule as a nested AGENTS.md without a reference list in the root", async () => {
      // Warp loads the subdirectory's AGENTS.md itself, and folds topic rules
      // into the root file. https://docs.warp.dev/agents/capabilities/rules/
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "warp" });

      const result = await processor.convertRulesyncFilesToToolFiles([
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { targets: ["*"], root: true },
          body: "Project rules",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "style.md",
          frontmatter: { targets: ["*"] },
          body: "Style guide",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "api.md",
          frontmatter: { targets: ["*"], agentsmd: { subprojectPath: "packages/api" } },
          body: "API rules",
        }),
      ]);

      const paths = result.map((file) =>
        join(file.getRelativeDirPath(), file.getRelativeFilePath()),
      );
      expect(paths).toEqual(["AGENTS.md", join("packages", "api", "AGENTS.md")]);
      expect(result[0]?.getFileContent()).toContain("Style guide");
      expect(result[0]?.getFileContent()).not.toContain("TOON format");
      expect(result[1]?.getFileContent()).toBe("API rules");
    });

    it("should emit a localRoot rule to .qwen/QWEN.local.md for qwencode", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "qwencode" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { targets: ["*"], root: true },
          body: "Shared team instructions",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: { targets: ["*"], localRoot: true },
          body: "Personal overrides",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      const localRule = result.find((rule) => rule.getRelativeFilePath() === "QWEN.local.md");
      expect(localRule).toBeDefined();
      expect(localRule?.getRelativeDirPath()).toBe(".qwen");
      expect(localRule?.getFileContent()).toBe("Personal overrides");
    });

    it("should emit a localRoot rule to CRUSH.local.md for crush", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "crush" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { targets: ["*"], root: true },
          body: "Shared team instructions",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: { targets: ["*"], localRoot: true },
          body: "Personal overrides",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      const localRule = result.find((rule) => rule.getRelativeFilePath() === "CRUSH.local.md");
      expect(localRule).toBeDefined();
      // Crush reads the `.local` context file from the working directory root,
      // next to `CRUSH.md`; it has no tool directory to put it in.
      expect(localRule?.getRelativeDirPath()).toBe(".");
      expect(localRule?.getFileContent()).toBe("Personal overrides");
      // The personal body must not also be folded into the shared root file,
      // which is the committed one.
      const rootRule = result.find((rule) => rule.getRelativeFilePath() === "CRUSH.md");
      expect(rootRule?.getFileContent()).not.toContain("Personal overrides");
    });

    describe("getAppendedLocalRootBody", () => {
      const rules = ({ withLocalRoot }: { withLocalRoot: boolean }) => [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { targets: ["*"], root: true },
          body: "Shared team instructions",
        }),
        ...(withLocalRoot
          ? [
              new RulesyncRule({
                outputRoot: testDir,
                relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
                relativeFilePath: "local.md",
                frontmatter: { targets: ["*"], localRoot: true },
                body: "Personal overrides",
              }),
            ]
          : []),
      ];

      it("should return the localRoot body appended to the root file", async () => {
        const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "pi" });
        await processor.convertRulesyncFilesToToolFiles(rules({ withLocalRoot: true }));
        expect(processor.getAppendedLocalRootBody()).toBe("Personal overrides");

        // Reset on the next conversion.
        await processor.convertRulesyncFilesToToolFiles(rules({ withLocalRoot: false }));
        expect(processor.getAppendedLocalRootBody()).toBeUndefined();
      });

      it("should return undefined when the localRoot body goes to its own local file", async () => {
        const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "crush" });
        await processor.convertRulesyncFilesToToolFiles(rules({ withLocalRoot: true }));
        expect(processor.getAppendedLocalRootBody()).toBeUndefined();
      });
    });

    it("should emit a localRoot rule to REASONIX.local.md for reasonix", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "reasonix" });

      const result = await processor.convertRulesyncFilesToToolFiles([
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { targets: ["*"], root: true },
          body: "Shared team instructions",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: { targets: ["*"], localRoot: true },
          body: "Personal overrides",
        }),
      ]);

      const localRule = result.find((rule) => rule.getRelativeFilePath() === "REASONIX.local.md");
      expect(localRule?.getRelativeDirPath()).toBe(".");
      expect(localRule?.getFileContent()).toBe("Personal overrides");
      // The personal body must not also be folded into the committed root file.
      const rootRule = result.find((rule) => rule.getRelativeFilePath() === "REASONIX.md");
      expect(rootRule?.getFileContent()).not.toContain("Personal overrides");
    });

    // `buildLocalRootFile` delegates to the rule class's static
    // `buildLocalRootFile` hook and returns `null` for a class without one, which
    // drops the file silently. That is how `zoocode` and later `codebuddy` ended up
    // declaring `separate-local-file` while emitting nothing. Declaring the mode
    // is the visible half; this asserts the invisible half actually happens.
    it.each(
      [...RulesProcessor.getToolTargets({ global: false })]
        .map((target) => ({ target, meta: RulesProcessor.getFactory(target)?.meta }))
        .filter(({ meta }) => meta?.localRootMode === "separate-local-file")
        .map(({ target, meta }) => ({ target, fileName: meta?.localRootFileName ?? "" })),
    )(
      "should emit $fileName for $target, which declares separate-local-file",
      async ({ target, fileName }) => {
        const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: target });

        const result = await processor.convertRulesyncFilesToToolFiles([
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "root.md",
            frontmatter: { targets: ["*"], root: true },
            body: "Shared team instructions",
          }),
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "local.md",
            frontmatter: { targets: ["*"], localRoot: true },
            body: "Personal overrides",
          }),
        ]);

        expect(fileName).not.toBe("");
        const localRule = result.find((rule) => rule.getRelativeFilePath() === fileName);
        expect(localRule).toBeDefined();
        expect(localRule?.getFileContent()).toContain("Personal overrides");
      },
    );

    it("should return empty array when no rules match the tool target", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "warp" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "copilot-rule.md",
          frontmatter: {
            targets: ["copilot"],
          },
          body: "Copilot specific rule",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "cursor-rule.md",
          frontmatter: {
            targets: ["cursor"],
          },
          body: "Cursor specific rule",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      expect(result).toHaveLength(0);
    });

    it("should handle mixed targets correctly", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "claudecode" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "mixed-rule.md",
          frontmatter: {
            targets: ["cursor", "claudecode", "copilot"],
          },
          body: "Mixed targets rule",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "other-rule.md",
          frontmatter: {
            targets: ["warp", "augmentcode"],
          },
          body: "Other tools rule",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      expect(result).toHaveLength(1);
      expect(result[0]).toBeInstanceOf(ClaudecodeRule);
    });

    it("should handle undefined targets in frontmatter", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "augmentcode-legacy" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "no-targets.md",
          frontmatter: {},
          body: "Rule without targets",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // Should include the rule since undefined targets means it applies to all
      expect(result).toHaveLength(1);
      expect(result[0]).toBeInstanceOf(AugmentcodeLegacyRule);
    });

    it("should handle empty targets array", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "warp" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "empty-targets.md",
          frontmatter: {
            targets: [],
          },
          body: "Rule with empty targets",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // Should not include the rule since empty targets means it doesn't apply to any tool
      expect(result).toHaveLength(0);
    });

    it("should throw error for unsupported tool target", () => {
      expect(() => {
        new RulesProcessor({ logger, toolTarget: "unsupported-tool" as any });
      }).toThrow();
    });

    it("should correctly validate and filter rules for each supported tool", async () => {
      const testCases = [
        { toolTarget: "copilot" as const, ruleClass: CopilotRule },
        { toolTarget: "copilotcli" as const, ruleClass: CopilotcliRule },
        { toolTarget: "cursor" as const, ruleClass: CursorRule },
        { toolTarget: "claudecode" as const, ruleClass: ClaudecodeRule },
        { toolTarget: "warp" as const, ruleClass: WarpRule },
        {
          toolTarget: "augmentcode-legacy" as const,
          ruleClass: AugmentcodeLegacyRule,
        },
      ];

      for (const { toolTarget, ruleClass } of testCases) {
        const processor = new RulesProcessor({ logger, toolTarget: toolTarget });

        const rulesyncRules = [
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "targeted-rule.md",
            frontmatter: {
              targets: [toolTarget],
            },
            body: `${toolTarget} specific rule`,
          }),
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "non-targeted-rule.md",
            frontmatter: {
              targets: ["devin"],
            },
            body: "Other tool rule",
          }),
        ];

        const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

        expect(result).toHaveLength(1);
        expect(result[0]).toBeInstanceOf(ruleClass);
      }
    });

    it("should fold pi rules into AGENTS.md and APPEND_SYSTEM.md groups by output path", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "pi" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["pi"] },
          body: "# Root body",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "detail.md",
          frontmatter: { root: false, targets: ["pi"] },
          body: "# Detail body",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "style.md",
          frontmatter: { targets: ["pi"], pi: { systemPrompt: "append" } },
          body: "# Append one",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "tone.md",
          frontmatter: { targets: ["pi"], pi: { systemPrompt: "append" } },
          body: "# Append two",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // Two surviving files: the root AGENTS.md and the append system-prompt file.
      expect(result).toHaveLength(2);

      const rootRule = result.find(
        (rule) => rule instanceof PiRule && rule.getRelativeFilePath() === "AGENTS.md",
      );
      expect(rootRule?.getFileContent()).toBe("# Root body\n\n# Detail body");

      const appendRule = result.find(
        (rule) => rule instanceof PiRule && rule.getRelativeFilePath() === "APPEND_SYSTEM.md",
      );
      // Two opted-in rules concatenate in source order.
      expect(appendRule?.getFileContent()).toBe("# Append one\n\n# Append two");
      expect(appendRule?.getRelativeDirPath()).toBe(".pi");
    });

    it("should fold every pi rule into AGENTS.override.md when the root opts in", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "pi" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["pi"], pi: { contextFile: "override" } },
          body: "# Root body",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "detail.md",
          frontmatter: { root: false, targets: ["pi"] },
          body: "# Detail body",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      expect(result).toHaveLength(1);
      expect(result[0]?.getRelativeFilePath()).toBe("AGENTS.override.md");
      expect(result[0]?.getFileContent()).toBe("# Root body\n\n# Detail body");
    });

    it("should route every root rule to AGENTS.override.md when any of them opts in", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "pi" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["pi"], pi: { contextFile: "override" } },
          body: "# Root body",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "second-root.md",
          frontmatter: { root: true, targets: ["pi"] },
          body: "# Second root body",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // Nothing may be left in AGENTS.md, which Pi stops reading.
      expect(result).toHaveLength(1);
      expect(result[0]?.getRelativeFilePath()).toBe("AGENTS.override.md");
      expect(result[0]?.getFileContent()).toBe("# Root body\n\n# Second root body");
    });

    it("should not align pi.contextFile from a rule targeting another tool", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "pi" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["claudecode"] },
          body: "# Someone else's root",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "pi-root.md",
          frontmatter: { root: true, targets: ["pi"], pi: { contextFile: "override" } },
          body: "# Pi root",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      expect(result).toHaveLength(1);
      expect(result[0]?.getRelativeFilePath()).toBe("AGENTS.override.md");
    });

    it("should ignore pi.contextFile set only on a non-root rule", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "pi" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["pi"] },
          body: "# Root body",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "detail.md",
          frontmatter: { root: false, targets: ["pi"], pi: { contextFile: "override" } },
          body: "# Detail body",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // Everything stays in the single AGENTS.md Pi actually reads.
      expect(result).toHaveLength(1);
      expect(result[0]?.getRelativeFilePath()).toBe("AGENTS.md");
      expect(result[0]?.getFileContent()).toBe("# Root body\n\n# Detail body");
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("pi.contextFile"));
    });

    it("should trim singleton pi output groups", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "pi" });
      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["pi"] },
          body: "# RootA\n\n\n",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "append.md",
          frontmatter: { targets: ["pi"], pi: { systemPrompt: "append" } },
          body: "# Appended\n\n\n",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);
      const rootRule = result.find(
        (rule) => rule instanceof PiRule && rule.getRelativeFilePath() === "AGENTS.md",
      );
      const appendRule = result.find(
        (rule) => rule instanceof PiRule && rule.getRelativeFilePath() === "APPEND_SYSTEM.md",
      );

      expect(rootRule?.getFileContent()).toBe("# RootA");
      expect(appendRule?.getFileContent()).toBe("# Appended");
    });

    it("should not list APPEND_SYSTEM.md in the pi references section in explicit discovery mode", async () => {
      const processor = new RulesProcessor({
        logger,
        toolTarget: "pi",
        featureOptions: { ruleDiscoveryMode: "explicit" },
      });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["pi"] },
          body: "# Root body",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "style.md",
          frontmatter: { targets: ["pi"], pi: { systemPrompt: "append" } },
          body: "# Append body",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);
      const rootRule = result.find(
        (rule) => rule instanceof PiRule && rule.getRelativeFilePath() === "AGENTS.md",
      );

      // Pi appends APPEND_SYSTEM.md to the system prompt itself, so referencing
      // it from AGENTS.md would double-load the content.
      const content = rootRule?.getFileContent();
      expect(content).not.toContain("APPEND_SYSTEM.md");
      expect(content).toContain("# Root body");
    });

    it("should keep a root rule on AGENTS.md even when it opts into systemPrompt append", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "pi" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["pi"], pi: { systemPrompt: "append" } },
          body: "# Root body",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // The opt-in is ignored on the root rule: routing it away would leave the
      // context file without a merge/localRoot target.
      expect(result).toHaveLength(1);
      const rootRule = result[0];
      expect(rootRule).toBeInstanceOf(PiRule);
      expect(rootRule?.getRelativeFilePath()).toBe("AGENTS.md");
      expect(rootRule instanceof PiRule && rootRule.isRoot()).toBe(true);
    });
  });

  describe("generateReferencesSection", () => {
    it("should generate references section with description and globs for claudecode-legacy", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "claudecode-legacy" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root-rule.md",
          frontmatter: {
            root: true,
            targets: ["*"],
            description: "Root rule description",
            globs: ["**/*"],
          },
          body: "# Root rule content",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "feature-rule.md",
          frontmatter: {
            root: false,
            targets: ["claudecode-legacy"],
            description: "Feature specific rule",
            globs: ["src/**/*.ts", "tests/**/*.test.ts"],
          },
          body: "# Feature rule content",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "minimal-rule.md",
          frontmatter: {
            root: false,
            targets: ["*"],
          },
          body: "# Minimal rule content",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // Find the root rule
      const rootRule = result.find((rule) => rule instanceof ClaudecodeLegacyRule && rule.isRoot());
      expect(rootRule).toBeDefined();

      // Check that the root rule contains the references section
      const content = rootRule?.getFileContent();
      expect(content).toContain("Please also reference the following rules as needed:");
      expect(content).toContain(
        '@.claude/memories/feature-rule.md description: "Feature specific rule" applyTo: "src/**/*.ts,tests/**/*.test.ts"',
      );
      expect(content).toContain(
        '@.claude/memories/minimal-rule.md description: "undefined" applyTo: "undefined"',
      );
      expect(content).toContain("# Root rule content");
    });

    it("should handle rules with undefined description and globs", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "claudecode-legacy" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: {
            root: true,
            targets: ["*"],
          },
          body: "# Root",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "no-metadata.md",
          frontmatter: {
            root: false,
            targets: ["*"],
          },
          body: "# No metadata",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);
      const rootRule = result.find((rule) => rule instanceof ClaudecodeLegacyRule && rule.isRoot());
      const content = rootRule?.getFileContent();

      expect(content).toContain(
        '@.claude/memories/no-metadata.md description: "undefined" applyTo: "undefined"',
      );
    });

    it("should escape double quotes in description", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "claudecode-legacy" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: {
            root: true,
            targets: ["*"],
          },
          body: "# Root",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "quoted.md",
          frontmatter: {
            root: false,
            targets: ["*"],
            description: 'Rule with "quotes" in description',
            globs: ["**/*.ts"],
          },
          body: "# Quoted",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);
      const rootRule = result.find((rule) => rule instanceof ClaudecodeLegacyRule && rule.isRoot());
      const content = rootRule?.getFileContent();

      expect(content).toContain(
        '@.claude/memories/quoted.md description: "Rule with \\"quotes\\" in description" applyTo: "**/*.ts"',
      );
    });

    it("should not generate references section when only root rule exists for claudecode-legacy", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "claudecode-legacy" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: {
            root: true,
            targets: ["*"],
            description: "Only root rule",
            globs: ["**/*"],
          },
          body: "# Root only content",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);
      const rootRule = result.find((rule) => rule instanceof ClaudecodeLegacyRule && rule.isRoot());
      const content = rootRule?.getFileContent();

      expect(content).toBe("# Root only content");
      expect(content).not.toContain("Please also reference the following documents");
    });

    it("should not generate references section for claudecode (modular rules)", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "claudecode" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: {
            root: true,
            targets: ["*"],
            description: "Root rule",
            globs: ["**/*"],
          },
          body: "# Root content",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "feature.md",
          frontmatter: {
            root: false,
            targets: ["*"],
            description: "Feature rule",
            globs: ["src/**/*.ts"],
          },
          body: "# Feature content",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);
      const rootRule = result.find((rule) => rule instanceof ClaudecodeRule && rule.isRoot());
      const content = rootRule?.getFileContent();

      // Modular rules should NOT include references section (files are auto-loaded)
      expect(content).toBe("# Root content");
      expect(content).not.toContain("Please also reference");
      expect(content).not.toContain("@.claude/");
    });

    it("should generate TOON references section for claudecode when ruleDiscoveryMode is overridden to explicit", async () => {
      const processor = new RulesProcessor({
        logger,
        toolTarget: "claudecode",
        featureOptions: { ruleDiscoveryMode: "explicit" },
      });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: {
            root: true,
            targets: ["*"],
          },
          body: "# Root content",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "feature.md",
          frontmatter: {
            root: false,
            targets: ["*"],
            description: "Feature rule",
            globs: ["src/**/*.ts"],
          },
          body: "# Feature content",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);
      const rootRule = result.find((rule) => rule instanceof ClaudecodeRule && rule.isRoot());
      const content = rootRule?.getFileContent();

      expect(content).toContain("Please also reference the following rules as needed.");
      expect(content).toContain("rules[1]:");
      expect(content).toContain("- path: @.claude/rules/feature.md");
      expect(content).toContain("applyTo[1]: src/**/*.ts");
      expect(content).toContain("# Root content");
    });

    it("should throw for invalid rules feature options", async () => {
      const processor = new RulesProcessor({
        logger,
        toolTarget: "claudecode",
        featureOptions: { ruleDiscoveryMode: "invalid" },
      });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: {
            root: true,
            targets: ["*"],
          },
          body: "# Root content",
        }),
      ];

      await expect(processor.convertRulesyncFilesToToolFiles(rulesyncRules)).rejects.toThrow(
        '`ruleDiscoveryMode` must be either "none" or "explicit"',
      );
    });

    it("should handle multiple globs correctly for claudecode-legacy", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "claudecode-legacy" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: {
            root: true,
            targets: ["*"],
          },
          body: "# Root",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "multi-glob.md",
          frontmatter: {
            root: false,
            targets: ["*"],
            description: "Multiple glob patterns",
            globs: ["src/**/*.ts", "tests/**/*.test.ts", "**/*.config.js"],
          },
          body: "# Multi glob",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);
      const rootRule = result.find((rule) => rule instanceof ClaudecodeLegacyRule && rule.isRoot());
      const content = rootRule?.getFileContent();

      expect(content).toContain(
        '@.claude/memories/multi-glob.md description: "Multiple glob patterns" applyTo: "src/**/*.ts,tests/**/*.test.ts,**/*.config.js"',
      );
    });
  });

  describe("additional conventions section", () => {
    const heading = "# Additional Conventions Beyond the Built-in Functions";
    const rootBody = "# Root rule content";

    const generateAgentsMd = async (simulate: boolean): Promise<string> => {
      const processor = new RulesProcessor({
        logger,
        toolTarget: "agentsmd",
        simulateCommands: simulate,
        simulateSubagents: simulate,
        simulateSkills: simulate,
        skills: [
          new RulesyncSkill({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
            dirName: "pdf",
            frontmatter: { name: "pdf", description: "Extract text from PDFs", targets: ["*"] },
            body: "Follow the PDF extraction steps.",
          }),
        ],
      });
      const result = await processor.convertRulesyncFilesToToolFiles([
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["*"] },
          body: rootBody,
        }),
      ]);
      const rootRule = result.find((rule) => rule instanceof AgentsMdRule && rule.isRoot());
      return rootRule?.getFileContent() ?? "";
    };

    /** The generated section's lines: from its heading up to the root rule body. */
    const sectionLines = (content: string): string[] => {
      const start = content.indexOf(heading);
      const end = content.indexOf(rootBody, start);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      return content.slice(start, end).trimEnd().split("\n");
    };

    it("wraps the preamble at 80 columns without changing its wording", async () => {
      const content = await generateAgentsMd(false);
      expect(content).toContain(heading);

      const lines = sectionLines(content);
      const preamble = lines.slice(2);
      expect(preamble.length).toBeGreaterThan(1);
      expectMarkdownLinesWithin({ text: preamble.join("\n"), width: 80 });
      expect(preamble.join(" ")).toBe(
        "As this project's AI coding tool, you must follow the additional conventions below, in addition to the built-in functions.",
      );
    });

    it("keeps every line of the section within 80 columns when commands, subagents and skills are simulated", async () => {
      const content = await generateAgentsMd(true);
      const lines = sectionLines(content);

      expect(lines[0]).toBe(heading);
      expect(lines.filter((line) => line.startsWith("## "))).toEqual([
        "## Simulated Custom Slash Commands",
        "## Simulated Subagents",
        "## Simulated Skills",
      ]);
      expectMarkdownLinesWithin({ text: lines.join("\n"), width: 80 });
      // The skill path in the TOON list uses forward slashes on every platform.
      expect(lines.join("\n")).toContain("@.agents/skills/pdf/SKILL.md");
    });
  });

  describe("loadToolFiles", () => {
    it.each([false, true])(
      "excludes Cline non-rule directories (forDeletion: %s)",
      async (forDeletion) => {
        const rulesDirPath = join(testDir, CLINERULES_DIR);
        await writeFileContent(join(rulesDirPath, "workflows", "run.md"), "# Workflow");
        await writeFileContent(join(rulesDirPath, "workflows", "nested", "run.md"), "# Workflow");
        await writeFileContent(join(rulesDirPath, "skills", "s", "SKILL.md"), "# Skill");
        await writeFileContent(join(rulesDirPath, "hooks", "notes.md"), "# Hook");
        await writeFileContent(join(rulesDirPath, "nested", "rule.md"), "# Rule");

        // `process.cwd()` is a mock here, so a relative root cannot be read from.
        for (const outputRoot of forDeletion ? [testDir, "."] : [testDir]) {
          const processor = new RulesProcessor({ logger, outputRoot, toolTarget: "cline" });
          const files = await processor.loadToolFiles({ forDeletion });
          expect(files.map((file) => file.getRelativeFilePath())).toEqual([
            join("nested", "rule.md"),
          ]);
        }
      },
    );

    it.each(["hooks", "Hooks"])("imports a Cline rule also linked from %s/", async (directory) => {
      const shared = join(testDir, "shared", "note.md");
      await writeFileContent(shared, "# Note");
      for (const name of [directory, "team"]) {
        await ensureDir(join(testDir, CLINERULES_DIR, name));
        await symlink(shared, join(testDir, CLINERULES_DIR, name, "note.md"));
      }
      // Elsewhere, `Hooks/` is an ordinary rules directory and comes first.
      const isHooksDir = await fileExists(join(testDir, CLINERULES_DIR, "hooks", "note.md"));
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "cline" });

      const files = await processor.loadToolFiles();

      expect(files.map((file) => file.getRelativeFilePath())).toEqual([
        join(isHooksDir ? "team" : directory, "note.md"),
      ]);
    });

    it("leaves a link to Cline's workflows/ to the commands import", async () => {
      await writeFileContent(join(testDir, CLINERULES_DIR, "workflows", "run.md"), "# Workflow");
      await writeFileContent(join(testDir, CLINERULES_DIR, "shared", "note.md"), "# Note");
      await symlink(
        join(testDir, CLINERULES_DIR, "workflows"),
        join(testDir, CLINERULES_DIR, "team"),
        "dir",
      );
      const processor = new RulesProcessor({
        outputRoot: testDir,
        toolTarget: "cline",
        logger: createMockLogger(),
      });

      const files = await processor.loadToolFiles();

      expect(files.map((file) => toPosixPath(file.getRelativeFilePath()))).toEqual([
        "shared/note.md",
      ]);
    });

    it("excludes a Cline Workflows/ only where it is the same directory", async () => {
      await writeFileContent(join(testDir, CLINERULES_DIR, "Workflows", "run.md"), "# Workflow");
      const isSameDir = await fileExists(join(testDir, CLINE_COMMANDS_DIR_PATH, "run.md"));
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "cline" });

      const files = await processor.loadToolFiles({ forDeletion: true });

      expect(files).toHaveLength(isSameDir ? 0 : 1);
    });

    it("should load nested non-root tool rules for cursor and claudecode", async () => {
      await ensureDir(join(testDir, ".cursor", "rules", "frontend"));
      await writeFileContent(
        join(testDir, ".cursor", "rules", "frontend", "react-rule.mdc"),
        "# Frontend Rule",
      );
      await ensureDir(join(testDir, ".claude", "rules", "backend"));
      await writeFileContent(
        join(testDir, ".claude", "rules", "backend", "api-rule.md"),
        "# Backend Rule",
      );

      const cursorProcessor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "cursor",
      });
      const claudecodeProcessor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const cursorFiles = await cursorProcessor.loadToolFiles();
      const claudecodeFiles = await claudecodeProcessor.loadToolFiles();

      const cursorPaths = cursorFiles.map((file) => file.getRelativeFilePath());
      const claudecodePaths = claudecodeFiles.map((file) => file.getRelativeFilePath());

      expect(cursorPaths).toContain(join("frontend", "react-rule.mdc"));
      expect(claudecodePaths).toContain(join("backend", "api-rule.md"));
    });

    it.each(["antigravity-cli", "antigravity-ide"] as const)(
      "should not import a stale nested %s project rule whose flattened file exists",
      async (toolTarget) => {
        const rulesDir = join(testDir, ".agents", "rules");
        await writeFileContent(
          join(rulesDir, "frontend-react.md"),
          "---\ntrigger: always_on\n---\n\n# Current",
        );
        await writeFileContent(
          join(rulesDir, "frontend", "react.md"),
          "---\ntrigger: always_on\n---\n\n# Stale",
        );
        await writeFileContent(
          join(rulesDir, "backend", "api.md"),
          "---\ntrigger: always_on\n---\n\n# Nested only",
        );
        const warnSpy = vi.spyOn(logger, "warn");

        const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget });
        const paths = (await processor.loadToolFiles()).map((file) => file.getRelativeFilePath());

        // The nested file whose flattened name exists is a leftover and is not
        // imported; one without a flattened twin still is.
        expect(paths.toSorted()).toEqual([join("backend", "api.md"), "frontend-react.md"]);
        expect(warnSpy).toHaveBeenCalledWith(
          "Not importing .agents/rules/frontend/react.md: .agents/rules/frontend-react.md exists, which is where rulesync writes this rule and which Antigravity loads, so it is imported instead. Antigravity ignores .agents/rules/frontend/react.md unless .agents/rules.json registers it: merge any content only it has into .agents/rules/frontend-react.md and delete it.",
        );
        warnSpy.mockRestore();
      },
    );

    it.each(["antigravity-cli", "antigravity-ide"] as const)(
      "should skip unreadable and nested files in the shared %s global rules directory",
      async (toolTarget) => {
        const rulesDir = join(testDir, ".gemini", "config", "rules");
        await writeFileContent(join(rulesDir, "ok.md"), "---\ntrigger: always_on\n---\n\n# OK");
        await writeFileContent(join(rulesDir, "broken.md"), "---\ntrigger: 1\n---\n\n# Broken");
        await writeFileContent(
          join(rulesDir, "sub", "nested.md"),
          "---\ntrigger: always_on\n---\n\n# Nested",
        );

        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget,
          global: true,
        });

        const files = await processor.loadToolFiles();
        const paths = files.map((file) => file.getRelativeFilePath());

        expect(paths).toContain("ok.md");
        expect(paths).not.toContain("broken.md");
        expect(paths).not.toContain(join("sub", "nested.md"));
        expect(paths).not.toContain("nested.md");
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("broken.md"));
      },
    );

    it("should import trae global rules down to three subfolder levels and skip unreadable ones", async () => {
      const rulesDir = join(testDir, ".trae", "user_rules");
      await writeFileContent(join(rulesDir, "rule-1.md"), "---\nalwaysApply: true\n---\n\n# One");
      await writeFileContent(
        join(rulesDir, "a", "b", "c", "deep.md"),
        "---\nalwaysApply: true\n---\n\n# Deep",
      );
      await writeFileContent(
        join(rulesDir, "a", "b", "c", "d", "too-deep.md"),
        "---\nalwaysApply: true\n---\n\n# Too deep",
      );
      await writeFileContent(
        join(rulesDir, "broken.md"),
        "---\nalwaysApply: yes please\n---\n\n# Broken",
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "trae",
        global: true,
      });

      const paths = (await processor.loadToolFiles()).map((file) => file.getRelativeFilePath());
      expect(paths.toSorted()).toEqual([join("a", "b", "c", "deep.md"), "rule-1.md"]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("broken.md"));

      // The directory also holds rules created in Trae's settings UI, so none is swept.
      expect(await processor.loadToolFiles({ forDeletion: true })).toEqual([]);
    });

    it.each(["antigravity-cli", "antigravity-ide"] as const)(
      "should omit the rule reference section from the %s global root",
      async (toolTarget) => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget,
          global: true,
        });
        const rules = [
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: join(".rulesync", "rules"),
            relativeFilePath: "overview.md",
            frontmatter: { root: true, targets: ["*"] },
            body: "# Overview",
          }),
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: join(".rulesync", "rules"),
            relativeFilePath: "style.md",
            frontmatter: { root: false, targets: ["*"] },
            body: "# Style",
          }),
        ];

        const toolFiles = await processor.convertRulesyncFilesToToolFiles(rules);
        const root = toolFiles.find((file) => file.getRelativeFilePath() === "GEMINI.md");
        const nonRoot = toolFiles.find((file) => file.getRelativeFilePath() === "style.md");

        expect(root?.getFileContent()).not.toContain("style.md");
        expect(nonRoot?.getRelativeDirPath()).toBe(join(".gemini", "config", "rules"));
      },
    );

    it("should write the same project AGENTS.md and rule files for antigravity-cli and antigravity-ide", async () => {
      const rules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: join(".rulesync", "rules"),
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["*"] },
          body: "# Overview",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: join(".rulesync", "rules"),
          relativeFilePath: "style.md",
          frontmatter: { root: false, targets: ["*"], globs: ["src/**/*.ts"] },
          body: "# Style",
        }),
      ];
      const render = async (toolTarget: "antigravity-cli" | "antigravity-ide") => {
        const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget });
        const toolFiles = await processor.convertRulesyncFilesToToolFiles(rules);
        return toolFiles
          .map((file) => [file.getRelativePathFromCwd(), file.getFileContent()])
          .toSorted(([a], [b]) => String(a).localeCompare(String(b)));
      };

      const cliFiles = await render("antigravity-cli");

      expect(cliFiles).toEqual(await render("antigravity-ide"));
      const root = cliFiles.find(([path]) => path === "AGENTS.md");
      // Antigravity loads `.agents/rules/*.md` by itself, so the root carries
      // no reference block for them.
      expect(root?.[1]).not.toContain("style.md");
    });

    it("should import only top-level .md and .mdc oh-my-pi rules but delete nested .md ones", async () => {
      await writeFileContent(
        join(testDir, ".omp", "rules", "style.md"),
        "---\nalwaysApply: true\n---\n# Style",
      );
      await writeFileContent(
        join(testDir, ".omp", "rules", "legacy.mdc"),
        "---\nalwaysApply: true\n---\n# Legacy",
      );
      await writeFileContent(join(testDir, ".omp", "rules", "frontend", "nested.md"), "# Nested");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "omp" });

      // oh-my-pi reads `.omp/rules/` non-recursively, as `*.md` and `*.mdc`.
      const imported = await processor.loadToolFiles();
      expect(imported.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
        "legacy.mdc",
        "style.md",
      ]);
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(imported);
      expect(rulesyncFiles.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
        "legacy.md",
        "style.md",
      ]);

      // Rulesync never writes `.mdc`, but earlier generations wrote nested files.
      const forDeletion = await processor.loadToolFiles({ forDeletion: true });
      expect(forDeletion.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
        join("frontend", "nested.md"),
        "style.md",
      ]);
    });

    it("should import AugmentCode .mdc rules as .md but never delete them", async () => {
      await writeFileContent(
        join(testDir, ".augment", "rules", "style.md"),
        "---\ntype: always_apply\n---\n# Style",
      );
      await writeFileContent(
        join(testDir, ".augment", "rules", "frontend", "legacy.mdc"),
        "---\ntype: agent_requested\ndescription: Legacy\n---\n# Legacy",
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "augmentcode",
      });

      // Auggie loads `.augment/rules/**/*.{md,mdc}`.
      const imported = await processor.loadToolFiles();
      expect(imported.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
        join("frontend", "legacy.mdc"),
        "style.md",
      ]);
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(imported);
      expect(rulesyncFiles.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
        join("frontend", "legacy.md"),
        "style.md",
      ]);
      const legacy = rulesyncFiles.find((file) => file.getRelativeFilePath().endsWith("legacy.md"));
      expect((legacy as RulesyncRule).getFrontmatter().augmentcode).toEqual({
        type: "agent_requested",
        description: "Legacy",
      });
      // The original stays on disk after generate, so the user is told.
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("legacy.mdc"));

      // Rulesync never writes `.mdc`, so `--delete` must not remove one.
      const forDeletion = await processor.loadToolFiles({ forDeletion: true });
      expect(forDeletion.map((file) => file.getRelativeFilePath())).toEqual(["style.md"]);
    });

    it("should import AugmentCode .mdc rules in global mode", async () => {
      await writeFileContent(join(testDir, ".augment", "rules", "global.mdc"), "# Global");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "augmentcode",
        global: true,
      });

      const imported = await processor.loadToolFiles();
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(imported);
      expect(rulesyncFiles.map((file) => file.getRelativeFilePath())).toEqual(["global.md"]);
      const forDeletion = await processor.loadToolFiles({ forDeletion: true });
      expect(forDeletion).toEqual([]);
    });

    it("should keep the AugmentCode .md rule and skip a same-named .mdc one", async () => {
      await writeFileContent(
        join(testDir, ".augment", "rules", "foo.md"),
        "---\ntype: always_apply\n---\n# Md",
      );
      await writeFileContent(
        join(testDir, ".augment", "rules", "foo.mdc"),
        "---\ntype: always_apply\n---\n# Mdc",
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "augmentcode",
      });
      const imported = await processor.loadToolFiles();

      expect(imported.map((file) => file.getRelativeFilePath())).toEqual(["foo.md"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Not importing ${join(".augment", "rules", "foo.mdc")}`),
      );
    });

    it("should skip an AugmentCode .mdc rule whose .md twin differs only in case", async () => {
      // `Foo.md` and `foo.mdc` import to one rulesync file on macOS and Windows.
      await writeFileContent(join(testDir, ".augment", "rules", "Foo.md"), "# Md");
      await writeFileContent(join(testDir, ".augment", "rules", "foo.mdc"), "# Mdc");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "augmentcode",
      });
      const imported = await processor.loadToolFiles();

      expect(imported.map((file) => file.getRelativeFilePath())).toEqual(["Foo.md"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Not importing ${join(".augment", "rules", "foo.mdc")}`),
      );
    });

    it("should keep the oh-my-pi .md rule and skip a same-named .mdc one", async () => {
      await writeFileContent(
        join(testDir, ".omp", "rules", "foo.md"),
        "---\nalwaysApply: true\n---\n# Md",
      );
      await writeFileContent(
        join(testDir, ".omp", "rules", "foo.mdc"),
        "---\nalwaysApply: true\n---\n# Mdc",
      );

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "omp" });
      const imported = await processor.loadToolFiles();

      // Both import to `foo.md`; the `.md` one wins deterministically.
      expect(imported.map((file) => file.getRelativeFilePath())).toEqual(["foo.md"]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Not importing ${join(".omp", "rules", "foo.mdc")}`),
      );
    });

    it("should warn when flattening a nested oh-my-pi rule collides with a top-level one", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "omp" });
      const buildOmpRule = (relativeFilePath: string) =>
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath,
          frontmatter: { root: false, targets: ["omp"], globs: ["**/*"] },
          body: `# ${relativeFilePath}`,
        });

      const result = await processor.convertRulesyncFilesToToolFiles([
        buildOmpRule(join("frontend", "style.md")),
        buildOmpRule("frontend-style.md"),
      ]);

      expect(result.map((file) => file.getRelativeFilePath())).toEqual([
        "frontend-style.md",
        "frontend-style.md",
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("; the last one wins wherever they collide."),
      );
    });

    it("should discover nested AGENTS.md files on import but never for deletion", async () => {
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "packages", "api", "AGENTS.md"), "# API");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });

      const imported = await processor.loadToolFiles();
      expect(
        imported.map((file) => join(file.getRelativeDirPath(), file.getRelativeFilePath())),
      ).toContain(join("packages", "api", "AGENTS.md"));

      // A nested file rulesync did not write must never become a deletion
      // candidate — it is the user's own file, anywhere in the tree.
      const forDeletion = await processor.loadToolFiles({ forDeletion: true });
      expect(
        forDeletion.map((file) => join(file.getRelativeDirPath(), file.getRelativeFilePath())),
      ).not.toContain(join("packages", "api", "AGENTS.md"));
    });

    it.each([false, true])(
      "should import qwencode output styles but never enumerate them for deletion (global: %s)",
      async (global) => {
        const rulesDir = join(".qwen", "rules");
        await writeFileContent(join(testDir, rulesDir, "plain.md"), "Plain rule.");
        await writeFileContent(
          join(testDir, ".qwen", "output-styles", "reviewer.md"),
          "Start with findings.",
        );
        await writeFileContent(
          join(testDir, ".qwen", "output-styles", "nested", "deep.md"),
          "# Nested",
        );
        await writeFileContent(join(testDir, ".qwen", "output-styles", "notes.txt"), "text");

        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "qwencode",
          global,
        });

        // Qwen Code loads only the `*.md` files directly in `output-styles/`.
        const imported = await processor.loadToolFiles();
        const importedPaths = imported.map((file) =>
          join(file.getRelativeDirPath(), file.getRelativeFilePath()),
        );
        expect(importedPaths).toContain(join(".qwen", "output-styles", "reviewer.md"));
        expect(importedPaths).not.toContain(join(".qwen", "output-styles", "nested", "deep.md"));
        expect(importedPaths).not.toContain(join(".qwen", "output-styles", "notes.txt"));
        const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(imported);
        const style = rulesyncFiles.find((file) => file.getRelativeFilePath() === "reviewer.md");
        expect((style as RulesyncRule).getFrontmatter().qwencode).toEqual({
          channel: "output-style",
        });

        // The directory also holds hand-written styles, so `--delete` never
        // sweeps it, while `.qwen/rules/` stays a deletion target.
        const forDeletion = await processor.loadToolFiles({ forDeletion: true });
        const deletionPaths = forDeletion.map((file) =>
          join(file.getRelativeDirPath(), file.getRelativeFilePath()),
        );
        expect(deletionPaths).not.toContain(join(".qwen", "output-styles", "reviewer.md"));
        expect(deletionPaths).toContain(join(rulesDir, "plain.md"));
      },
    );

    it("should skip a hand-written qwencode output style Qwen Code would skip instead of failing the import", async () => {
      await writeFileContent(
        join(testDir, ".qwen", "output-styles", "reviewer.md"),
        "Start with findings.",
      );
      await writeFileContent(
        join(testDir, ".qwen", "output-styles", "long.md"),
        `---\nname: ${"a".repeat(65)}\n---\nBody.\n`,
      );
      await writeFileContent(join(testDir, ".qwen", "output-styles", "default.md"), "Body.");
      const warnSpy = vi.spyOn(logger, "warn");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "qwencode" });
      const imported = await processor.loadToolFiles();
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(imported);

      expect(rulesyncFiles.map((file) => file.getRelativeFilePath())).toEqual(["reviewer.md"]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(
          /Skipping \.qwen\/output-styles\/long\.md on import: .*longer than 64/,
        ),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(/Skipping \.qwen\/output-styles\/default\.md on import: .*reserved/),
      );

      // The imported style generates back without error.
      const toolFiles = await processor.convertRulesyncFilesToToolFiles(rulesyncFiles);
      expect(
        toolFiles.map((file) => join(file.getRelativeDirPath(), file.getRelativeFilePath())),
      ).toContain(join(".qwen", "output-styles", "reviewer.md"));
    });

    it.each([false, true])(
      "should generate qwencode output-style rules into .qwen/output-styles instead of .qwen/rules (global: %s)",
      async (global) => {
        await writeFileContent(
          join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
          `---
root: true
targets: ["qwencode"]
---
# Root`,
        );
        await writeFileContent(
          join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "reviewer.md"),
          `---
targets: ["qwencode"]
description: Put findings first
qwencode:
  channel: output-style
  keep-coding-instructions: true
---
Start with findings.`,
        );

        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "qwencode",
          global,
        });

        const rulesyncFiles = await processor.loadRulesyncFiles();
        const toolFiles = await processor.convertRulesyncFilesToToolFiles(rulesyncFiles);
        const paths = toolFiles.map((file) =>
          join(file.getRelativeDirPath(), file.getRelativeFilePath()),
        );
        expect(paths).toContain(join(".qwen", "output-styles", "reviewer.md"));
        expect(paths).not.toContain(join(".qwen", "rules", "reviewer.md"));
        const style = toolFiles.find((file) => file.getRelativeFilePath() === "reviewer.md");
        expect(style?.getFileContent()).toBe(
          "---\ndescription: Put findings first\nkeep-coding-instructions: true\n---\nStart with findings.\n",
        );
      },
    );

    it.each([false, true])(
      "should import factorydroid output styles but never enumerate them for deletion (global: %s)",
      async (global) => {
        await writeFileContent(join(testDir, "DESIGN.md"), "# Design");
        await writeFileContent(
          join(testDir, ".factory", "output-styles", "review-notes.md"),
          "Start with findings.",
        );
        await writeFileContent(
          join(testDir, ".factory", "output-styles", "nested", "deep.md"),
          "# Nested",
        );
        await writeFileContent(join(testDir, ".factory", "output-styles", "notes.txt"), "text");

        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "factorydroid",
          global,
        });

        // Droid loads only direct `.md` children of `output-styles/`.
        const imported = await processor.loadToolFiles();
        const importedPaths = imported.map((file) =>
          join(file.getRelativeDirPath(), file.getRelativeFilePath()),
        );
        expect(importedPaths).toContain(join(".factory", "output-styles", "review-notes.md"));
        expect(importedPaths).not.toContain(join(".factory", "output-styles", "nested", "deep.md"));
        expect(importedPaths).not.toContain(join(".factory", "output-styles", "notes.txt"));

        // The directory also holds hand-written styles, so `--delete` never
        // sweeps it — while the fixed project channels stay deletion targets.
        const forDeletion = await processor.loadToolFiles({ forDeletion: true });
        const deletionPaths = forDeletion.map((file) =>
          join(file.getRelativeDirPath(), file.getRelativeFilePath()),
        );
        expect(deletionPaths).not.toContain(join(".factory", "output-styles", "review-notes.md"));
        if (!global) {
          expect(deletionPaths).toContain("DESIGN.md");
        }
      },
    );

    it.skipIf(process.platform === "win32")(
      "should skip symbolic links when importing factorydroid output styles",
      async () => {
        await writeFileContent(join(testDir, "outside", "secret.md"), "Outside the project.");
        await writeFileContent(
          join(testDir, ".factory", "output-styles", "review-notes.md"),
          "Start with findings.",
        );
        await symlink(
          join(testDir, "outside", "secret.md"),
          join(testDir, ".factory", "output-styles", "linked.md"),
        );

        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "factorydroid",
        });

        const imported = await processor.loadToolFiles();
        const importedPaths = imported.map((file) =>
          join(file.getRelativeDirPath(), file.getRelativeFilePath()),
        );
        expect(importedPaths).toContain(join(".factory", "output-styles", "review-notes.md"));
        expect(importedPaths).not.toContain(join(".factory", "output-styles", "linked.md"));
        expect(imported.map((file) => file.getFileContent())).not.toContain("Outside the project.");
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `Skipping symbolic link ${join(".factory", "output-styles", "linked.md")}`,
          ),
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should skip factorydroid output styles reached through a linked directory",
      async () => {
        await writeFileContent(join(testDir, "outside", "secret.md"), "Outside the project.");
        await ensureDir(join(testDir, ".factory"));
        await symlink(join(testDir, "outside"), join(testDir, ".factory", "output-styles"), "dir");

        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "factorydroid",
        });

        const imported = await processor.loadToolFiles();
        expect(imported.map((file) => file.getFileContent())).not.toContain("Outside the project.");
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("Skipping symbolic link .factory/output-styles/secret.md"),
        );
      },
    );

    it("should import Junie's .junie/rules and playbook but never delete them", async () => {
      // Junie combines a project-root `AGENTS.md` with `.junie/playbook.md`
      // and `.junie/rules/*.md` — the layout a repo is in before it has a
      // `.junie/AGENTS.md`. Those are import-only read roots: rulesync folds
      // their content into the generated root file and must not treat the
      // hand-authored originals as orphans.
      await writeFileContent(join(testDir, ".junie", "playbook.md"), "# Playbook");
      await writeFileContent(join(testDir, ".junie", "rules", "style.md"), "# Style");
      await writeFileContent(join(testDir, ".junie", "rules", "testing.md"), "# Testing");
      await writeFileContent(join(testDir, ".junie", "rules", "sub", "deep.md"), "# Deep");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "junie" });

      const imported = await processor.loadToolFiles();
      const importedPaths = imported.map((file) =>
        join(file.getRelativeDirPath(), file.getRelativeFilePath()),
      );
      expect(importedPaths).toContain(join(".junie", "playbook.md"));
      expect(importedPaths).toContain(join(".junie", "rules", "style.md"));
      expect(importedPaths).toContain(join(".junie", "rules", "testing.md"));
      // Junie documents `.junie/rules/*.md`, not a tree below it.
      expect(importedPaths).not.toContain(join(".junie", "rules", "sub", "deep.md"));

      // Only files rulesync generates are deletion candidates.
      const forDeletion = await processor.loadToolFiles({ forDeletion: true });
      const deletionPaths = forDeletion.map((file) =>
        join(file.getRelativeDirPath(), file.getRelativeFilePath()),
      );
      expect(deletionPaths).not.toContain(join(".junie", "playbook.md"));
      expect(deletionPaths).not.toContain(join(".junie", "rules", "style.md"));
    });

    it("should import a legacy root WARP.md for warp when AGENTS.md is absent", async () => {
      // Warp still reads a root `WARP.md`, and a repository that has not moved
      // to `AGENTS.md` yet carries only that file.
      await writeFileContent(join(testDir, "WARP.md"), "# Legacy Warp rules");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "warp" });
      const imported = await processor.loadToolFiles();

      expect(imported).toHaveLength(1);
      const legacyRoot = imported[0] as WarpRule;
      expect(legacyRoot.isRoot()).toBe(true);
      expect(legacyRoot.getFileContent()).toBe("# Legacy Warp rules");
      const rulesyncRule = legacyRoot.toRulesyncRule();
      expect(rulesyncRule.getFrontmatter().root).toBe(true);

      // Rulesync never writes or deletes `WARP.md`.
      const forDeletion = await processor.loadToolFiles({ forDeletion: true });
      expect(forDeletion.map((file) => file.getRelativeFilePath())).not.toContain("WARP.md");
    });

    it("should import AGENTS.md and warn that Warp reads WARP.md when both exist", async () => {
      await writeFileContent(join(testDir, "AGENTS.md"), "# Generated");
      await writeFileContent(join(testDir, "WARP.md"), "# Legacy");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "warp" });
      const importedPaths = (await processor.loadToolFiles()).map((file) =>
        file.getRelativeFilePath(),
      );

      expect(importedPaths).toEqual(["AGENTS.md"]);
      const warning = logger.warn.mock.calls
        .map(([message]) => String(message))
        .find((message) => message.includes("Not importing WARP.md"));
      expect(warning).toContain("warp reads that file in place of AGENTS.md");
      expect(warning).not.toContain("reads that file exclusively");
    });

    it("should not say generating AGENTS.md stops Warp reading WARP.md", async () => {
      await writeFileContent(join(testDir, "WARP.md"), "# Legacy");
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "warp" });

      await processor.convertRulesyncFilesToToolFiles([
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { targets: ["*"], root: true },
          body: "Shared team instructions",
        }),
      ]);

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("will no longer be read"),
      );
    });

    it("should stop importing Junie's read-only roots once .junie/AGENTS.md exists", async () => {
      // The previous generate folded these into `.junie/AGENTS.md`, which Junie
      // then reads exclusively. Importing them again would hand the same content
      // back as separate rules, and the next generate would fold it in a second
      // time — once more per import/generate cycle.
      await writeFileContent(join(testDir, ".junie", "AGENTS.md"), "# Root\n\n# Style");
      await writeFileContent(join(testDir, ".junie", "playbook.md"), "# Playbook");
      await writeFileContent(join(testDir, ".junie", "rules", "style.md"), "# Style");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "junie" });
      const importedPaths = (await processor.loadToolFiles()).map((file) =>
        join(file.getRelativeDirPath(), file.getRelativeFilePath()),
      );

      expect(importedPaths).toEqual([join(".junie", "AGENTS.md")]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("and the tool reads that file exclusively"),
      );
    });

    it("should cap the skipped read-only roots it names and count the rest", async () => {
      // A large `.junie/rules/` directory must not turn one warning into a wall
      // of text, so the list stops at ten names and folds the remainder into a
      // count. Twelve files exercise the branch the docs describe.
      await writeFileContent(join(testDir, ".junie", "AGENTS.md"), "# Root");
      for (let index = 0; index < 12; index++) {
        await writeFileContent(join(testDir, ".junie", "rules", `rule-${index}.md`), `# ${index}`);
      }

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "junie" });
      await processor.loadToolFiles();

      const warning = logger.warn.mock.calls
        .map(([message]) => String(message))
        .find((message) => message.includes("and the tool reads that file exclusively"));
      expect(warning).toBeDefined();
      expect(warning).toContain("and 2 more");
      // Sorted discovery order puts `rule-10.md` and `rule-11.md` right after
      // `rule-1.md`, so the two names that drop off the end are the last ones.
      expect(warning).toContain(join(".junie", "rules", "rule-1.md"));
      expect(warning).not.toContain(join(".junie", "rules", "rule-8.md"));
    });

    it("should keep importing Junie's read-only roots when only the legacy guidelines file exists", async () => {
      // `.junie/guidelines.md` is the *lowest* branch of Junie's resolution
      // order, so with `.junie/rules/*.md` present Junie is reading the
      // multi-file branch, not the legacy file. Rulesync never writes
      // `guidelines.md` either, so nothing was ever folded into it — gating the
      // read-only roots on it would drop exactly the files the tool reads.
      await writeFileContent(join(testDir, ".junie", "guidelines.md"), "# Legacy");
      await writeFileContent(join(testDir, ".junie", "playbook.md"), "# Playbook");
      await writeFileContent(join(testDir, ".junie", "rules", "style.md"), "# Style");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "junie" });
      const importedPaths = (await processor.loadToolFiles()).map((file) =>
        join(file.getRelativeDirPath(), file.getRelativeFilePath()),
      );

      expect(importedPaths).toContain(join(".junie", "guidelines.md"));
      expect(importedPaths).toContain(join(".junie", "playbook.md"));
      expect(importedPaths).toContain(join(".junie", "rules", "style.md"));
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("and the tool reads that file exclusively"),
      );
    });

    it("should let the root rule outrank a read-only root that skips the root-absent gate", async () => {
      // Every read-only root declared today is gated on the root file being
      // absent, so the two can never collide in practice. The ordering that
      // makes the root file win regardless is what keeps that a precedence
      // rule instead of an accident of the current declarations, so it is
      // pinned here with a factory whose read-only roots skip that gate.
      const junieFactory = RulesProcessor.getFactory("junie")!;
      class AlwaysScannedJunieRule extends JunieRule {
        static override getSettablePaths(options: { global?: boolean } = {}) {
          const paths = JunieRule.getSettablePaths(options);
          if (!("importOnlyRoots" in paths) || !paths.importOnlyRoots) {
            return paths;
          }
          return {
            ...paths,
            importOnlyRoots: paths.importOnlyRoots.map((importOnlyRoot) => ({
              relativeDirPath: importOnlyRoot.relativeDirPath,
              relativeFilePath: importOnlyRoot.relativeFilePath,
            })),
          };
        }
      }

      await writeFileContent(join(testDir, ".junie", "AGENTS.md"), "# Root content");
      await writeFileContent(join(testDir, ".junie", "rules", "overview.md"), "# From rules dir");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "junie",
        getFactory: () => ({ ...junieFactory, class: AlwaysScannedJunieRule }),
      });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      // Both claim `overview.md`; the writer overwrites in array order, so the
      // last claimant is the one that survives on disk.
      const overviews = rulesyncFiles.filter(
        (file) => file.getRelativeFilePath() === "overview.md",
      );
      expect(overviews).toHaveLength(2);
      const winner = overviews.at(-1)!;
      expect(winner.getFileContent()).toContain("# Root content");
      expect(winner.getFileContent()).toContain("root: true");
      // The losing file is named in a warning rather than dropped silently.
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Both ${join(".junie", "rules", "overview.md")}`),
      );
    });

    it("should keep .junie/rules/overview.md from taking the root rule's rulesync path", async () => {
      // `overview.md` is the rulesync root rule's own file name, so a Junie repo
      // that happens to name a rule that way must not end up with the root rule
      // replaced by a non-root one — which would leave the project with no root
      // rule at all. The read-only roots stand down while the root file exists.
      await writeFileContent(join(testDir, ".junie", "AGENTS.md"), "# Root content");
      await writeFileContent(join(testDir, ".junie", "rules", "overview.md"), "# From rules dir");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "junie" });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      expect(rulesyncFiles).toHaveLength(1);
      const overview = rulesyncFiles[0]!;
      expect(overview.getRelativeFilePath()).toBe("overview.md");
      expect(overview.getFileContent()).toContain("# Root content");
      expect(overview.getFileContent()).toContain("root: true");
    });

    it("should report, not silently drop, a read-only root that collides with the legacy root", async () => {
      // With only the legacy `.junie/guidelines.md` present the gate stays open,
      // so `.junie/rules/overview.md` and the legacy root both resolve to
      // `.rulesync/rules/overview.md`. The root file wins, and the file that
      // loses is named in a warning so its content is not lost unnoticed.
      await writeFileContent(join(testDir, ".junie", "guidelines.md"), "# Legacy root");
      await writeFileContent(join(testDir, ".junie", "rules", "overview.md"), "# From rules dir");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "junie" });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      expect(rulesyncFiles.at(-1)!.getFileContent()).toContain("# Legacy root");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `Both ${join(".junie", "rules", "overview.md")} and ${join(".junie", "guidelines.md")} import to`,
        ),
      );
    });

    it("should skip nested AGENTS.md files the project gitignores", async () => {
      // A vendored dependency's rule file is third-party content the user
      // deliberately kept untracked; importing it would copy it into
      // version-controlled `.rulesync/rules/`.
      await writeFileContent(join(testDir, ".gitignore"), "services/api/vendor/\n");
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "packages", "api", "AGENTS.md"), "# API");
      await writeFileContent(
        join(testDir, "services", "api", "vendor", "dep", "AGENTS.md"),
        "# Vendored",
      );

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });
      const files = await processor.loadToolFiles();
      const paths = files.map((file) =>
        join(file.getRelativeDirPath(), file.getRelativeFilePath()),
      );

      expect(paths).toContain(join("packages", "api", "AGENTS.md"));
      expect(paths).not.toContain(join("services", "api", "vendor", "dep", "AGENTS.md"));
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "should warn through its logger about an unreadable .gitignore above a nested file",
      async () => {
        // The nested scan skips unreadable files, so the rules in this one were
        // not applied; the user is told instead of left to guess.
        const gitignorePath = join(testDir, "services", "api", ".gitignore");
        await writeFileContent(gitignorePath, "/vendor/\n");
        await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
        await writeFileContent(
          join(testDir, "services", "api", "vendor", "dep", "AGENTS.md"),
          "# Vendored",
        );
        await chmod(gitignorePath, 0o000);
        const nestedLogger = createMockLogger();
        try {
          const processor = new RulesProcessor({
            logger: nestedLogger,
            outputRoot: testDir,
            toolTarget: "agentsmd",
          });
          await processor.loadToolFiles();
        } finally {
          await chmod(gitignorePath, 0o644);
        }

        expect(nestedLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining('Could not read "services/api/.gitignore"'),
        );
      },
    );

    it("should skip nested AGENTS.md files inside other git repositories", async () => {
      // A workspace folder can hold separate clones and worktrees, each with
      // its own AGENTS.md. They are not subprojects of the current project.
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(
        join(testDir, "clones", "app", ".git", "HEAD"),
        "ref: refs/heads/main\n",
      );
      await writeFileContent(join(testDir, "clones", "app", "AGENTS.md"), "# Other repo");
      await writeFileContent(
        join(testDir, "clones", "worktree", ".git"),
        "gitdir: ../app/.git/worktrees/wt\n",
      );
      await writeFileContent(join(testDir, "clones", "worktree", "AGENTS.md"), "# Worktree");
      await writeFileContent(join(testDir, "packages", "api", "AGENTS.md"), "# API");

      logger.info.mockClear();
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });
      const paths = (await processor.loadToolFiles()).map((file) =>
        join(file.getRelativeDirPath(), file.getRelativeFilePath()),
      );

      expect(paths).toContain(join("packages", "api", "AGENTS.md"));
      expect(paths).not.toContain(join("clones", "app", "AGENTS.md"));
      expect(paths).not.toContain(join("clones", "worktree", "AGENTS.md"));
      expect(logger.info.mock.calls.map(([message]) => message)).toEqual([
        "Not scanning 2 directories for rules on import, because each holds its own .git: clones/app, clones/worktree.",
      ]);
    });

    it("should name at most ten skipped repositories in the one line", async () => {
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      for (let index = 0; index < 13; index++) {
        const name = `repo-${String(index).padStart(2, "0")}`;
        await writeFileContent(join(testDir, "clones", name, ".git", "HEAD"), "ref: x\n");
      }

      logger.info.mockClear();
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });
      await processor.loadToolFiles();

      expect(logger.info.mock.calls.map(([message]) => message)).toEqual([
        "Not scanning 13 directories for rules on import, because each holds its own .git: " +
          "clones/repo-00, clones/repo-01, clones/repo-02, clones/repo-03, clones/repo-04, " +
          "clones/repo-05, clones/repo-06, clones/repo-07, clones/repo-08, clones/repo-09 and 3 more.",
      ]);
    });

    describe.each(["antigravity-cli", "qoder", "trae"] as const)(
      "repositories in hidden directories (%s)",
      (toolTarget) => {
        // These targets keep their rules in a hidden directory, so their scan
        // walks hidden directories, and ignores a rules directory below any
        // hidden directory but its own.
        const rulesDirPath = {
          "antigravity-cli": join(".agents", "rules"),
          qoder: join(".qoder", "rules"),
          trae: join(".trae", "rules"),
        }[toolTarget];
        const gitInfoLines = (): string[] =>
          logger.info.mock.calls
            .map(([message]) => message)
            .filter((message) => message.includes("its own .git"));

        it("should say nothing about checkouts a build tool keeps in a hidden directory", async () => {
          await writeFileContent(join(testDir, ".git", "HEAD"), "ref: refs/heads/main\n");
          await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
          for (let index = 0; index < 30; index++) {
            await writeFileContent(
              join(testDir, ".build", "checkouts", `swift-dependency-${index}`, ".git", "HEAD"),
              "ref: x\n",
            );
          }
          await writeFileContent(
            join(testDir, ".claude", "worktrees", "feature-a", ".git"),
            "gitdir: x\n",
          );
          await writeFileContent(
            join(testDir, ".terraform", "modules", "vpc", ".git", "HEAD"),
            "ref: x\n",
          );
          // Not importable either: its rules directory is below `.build`.
          await writeFileContent(
            join(testDir, ".build", "checkouts", "swift-dependency-0", rulesDirPath, "a.md"),
            "# Dependency rule",
          );

          logger.info.mockClear();
          const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget });
          const paths = (await processor.loadToolFiles()).map((file) =>
            toPosixPath(join(file.getRelativeDirPath(), file.getRelativeFilePath())),
          );

          expect(paths.filter((path) => path.includes("swift-dependency"))).toEqual([]);
          expect(gitInfoLines()).toEqual([]);
        });

        it("should still name a repository whose rules directory the scan would have read", async () => {
          // The tool's own rules directory below an ordinary directory is the
          // one hidden place a match can lie in.
          await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
          await writeFileContent(join(testDir, "clones", "app", ".git", "HEAD"), "ref: x\n");
          await writeFileContent(
            join(testDir, "clones", "app", rulesDirPath, "a.md"),
            "# Other repo",
          );
          const ownedRoot = join("packages", "api", dirname(rulesDirPath));
          await writeFileContent(join(testDir, ownedRoot, ".git", "HEAD"), "ref: x\n");
          await writeFileContent(
            join(testDir, "packages", "api", rulesDirPath, "b.md"),
            "# Rule in a rules directory that is a repository",
          );

          logger.info.mockClear();
          const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget });
          const paths = (await processor.loadToolFiles()).map((file) =>
            toPosixPath(join(file.getRelativeDirPath(), file.getRelativeFilePath())),
          );

          expect(paths.filter((path) => path.endsWith("a.md") || path.endsWith("b.md"))).toEqual(
            [],
          );
          expect(gitInfoLines()).toEqual([
            `Not scanning 2 directories for rules on import, because each holds its own .git: clones/app, ${toPosixPath(ownedRoot)}.`,
          ]);
        });

        it("should name a repository inside a rules subdirectory only when the scan reads subdirectories", async () => {
          // Antigravity reads only the direct children of a rules directory,
          // so a repository in a subfolder of one holds nothing its scan
          // could match; Qoder's and Trae's scans read the whole tree.
          await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
          const repository = join("packages", "api", rulesDirPath, "vendor");
          await writeFileContent(join(testDir, repository, ".git", "HEAD"), "ref: x\n");
          await writeFileContent(join(testDir, repository, "c.md"), "# Vendored rule");

          logger.info.mockClear();
          const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget });
          const paths = (await processor.loadToolFiles()).map((file) =>
            toPosixPath(join(file.getRelativeDirPath(), file.getRelativeFilePath())),
          );

          expect(paths.filter((path) => path.endsWith("c.md"))).toEqual([]);
          expect(gitInfoLines()).toEqual(
            toolTarget === "antigravity-cli"
              ? []
              : [
                  `Not scanning ${toPosixPath(repository)} for rules on import, because it holds its own .git.`,
                ],
          );
        });
      },
    );

    it("should name a single skipped repository on its own", async () => {
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(
        join(testDir, "clones", "app", ".git", "HEAD"),
        "ref: refs/heads/main\n",
      );
      await writeFileContent(join(testDir, "clones", "app", "AGENTS.md"), "# Other repo");

      logger.info.mockClear();
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });
      await processor.loadToolFiles();

      expect(logger.info.mock.calls.map(([message]) => message)).toEqual([
        "Not scanning clones/app for rules on import, because it holds its own .git.",
      ]);
    });

    it("should not read another repository to find out whether it holds rules", async () => {
      // The directory is cut out of the walk, so it is reported even when it
      // holds no rule file: nothing below it is read to find out.
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(
        join(testDir, "clones", "empty", ".git", "HEAD"),
        "ref: refs/heads/main\n",
      );
      await writeFileContent(join(testDir, "clones", "empty", "src", "index.ts"), "");
      await writeFileContent(join(testDir, "packages", "api", "AGENTS.md"), "# API");

      logger.info.mockClear();
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });
      const paths = (await processor.loadToolFiles()).map((file) =>
        join(file.getRelativeDirPath(), file.getRelativeFilePath()),
      );

      expect(paths).toContain(join("packages", "api", "AGENTS.md"));
      expect(logger.info.mock.calls.map(([message]) => message)).toEqual([
        "Not scanning clones/empty for rules on import, because it holds its own .git.",
      ]);
    });

    describe.each([
      { rootGit: "no .git", writeRootGit: async (_root: string) => {} },
      {
        rootGit: "a .git directory",
        writeRootGit: async (root: string) => {
          await writeFileContent(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
        },
      },
      {
        rootGit: "a .git file",
        writeRootGit: async (root: string) => {
          await writeFileContent(join(root, ".git"), "gitdir: ../main/.git/worktrees/wt\n");
        },
      },
    ])("nested repositories with $rootGit at the project root", ({ writeRootGit }) => {
      it("should import exactly the files the exclusion after the walk would keep", async () => {
        // Cutting another repository out of the walk must not change what is
        // imported, only how much is read. The reference below is the rule as
        // it was applied before: walk everything, then drop each match that
        // has a directory holding `.git` above it and below the project root.
        const files = [
          "AGENTS.md",
          "packages/api/AGENTS.md",
          "packages/api/src/AGENTS.md",
          // A clone, and a package nested inside it.
          "clones/app/AGENTS.md",
          "clones/app/packages/web/AGENTS.md",
          // A worktree or submodule: `.git` is a file.
          "clones/worktree/AGENTS.md",
          "clones/worktree/docs/AGENTS.md",
          // A repository inside a repository.
          "clones/app/vendored/lib/AGENTS.md",
          // A repository deep below an ordinary package, and one beside it.
          "packages/api/third/party/AGENTS.md",
          "packages/api/third/sibling/AGENTS.md",
          // A repository that holds no rule file at all.
          "clones/empty/README.md",
        ];
        for (const file of files) {
          await writeFileContent(join(testDir, file), `# ${file}`);
        }
        await writeRootGit(testDir);
        for (const repository of [
          "clones/app",
          "clones/app/vendored/lib",
          "packages/api/third/party",
          "clones/empty",
        ]) {
          await writeFileContent(join(testDir, repository, ".git", "HEAD"), "ref: x\n");
        }
        await writeFileContent(join(testDir, "clones", "worktree", ".git"), "gitdir: x\n");

        const patterns = AgentsMdRule.getNestedFilePatterns();
        const everyMatch = await findFilesByGlobs(patterns.include, {
          cwd: testDir,
          type: "file",
          followSymbolicLinks: false,
          ignore: patterns.ignore,
        });
        const expected = everyMatch
          .map((filePath) => toPosixPath(relative(testDir, filePath)))
          .filter((filePath) => {
            const segments = filePath.split("/").slice(0, -1);
            return !segments.some((_, index) =>
              existsSync(join(testDir, ...segments.slice(0, index + 1), ".git")),
            );
          });
        // The reference itself is pinned, so a mistake in it cannot pass as
        // agreement.
        expect(expected).toEqual([
          "packages/api/AGENTS.md",
          "packages/api/src/AGENTS.md",
          "packages/api/third/sibling/AGENTS.md",
        ]);

        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "agentsmd",
        });
        const nestedPaths = (await processor.loadToolFiles())
          .map((file) => toPosixPath(join(file.getRelativeDirPath(), file.getRelativeFilePath())))
          .filter((filePath) => filePath !== "AGENTS.md")
          .toSorted();

        expect(nestedPaths).toEqual(expected);
      });
    });

    it("should still drop a match below another repository the walk never read", async () => {
      // A pattern with a literal prefix starts reading below the project root,
      // so the directory holding `.git` above that prefix is never offered to
      // the walk; the check on each match is what excludes it.
      const agentsmdFactory = RulesProcessor.getFactory("agentsmd")!;
      class PrefixedNestedRule extends AgentsMdRule {
        static override getNestedFilePatterns() {
          return {
            include: ["clones/app/packages/**/AGENTS.md", "packages/**/AGENTS.md"],
            ignore: [],
          };
        }
      }
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "clones", "app", ".git", "HEAD"), "ref: x\n");
      await writeFileContent(
        join(testDir, "clones", "app", "packages", "web", "AGENTS.md"),
        "# Other repo",
      );
      await writeFileContent(join(testDir, "packages", "api", "AGENTS.md"), "# API");

      logger.info.mockClear();
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsmd",
        getFactory: () => ({ ...agentsmdFactory, class: PrefixedNestedRule }),
      });
      const paths = (await processor.loadToolFiles()).map((file) =>
        toPosixPath(join(file.getRelativeDirPath(), file.getRelativeFilePath())),
      );

      expect(paths).toContain("packages/api/AGENTS.md");
      expect(paths).not.toContain("clones/app/packages/web/AGENTS.md");
      expect(logger.info.mock.calls.map(([message]) => message)).toEqual([
        "Not scanning clones/app for rules on import, because it holds its own .git.",
      ]);
    });

    it("should import nested AGENTS.md when the project root has .git", async () => {
      await writeFileContent(join(testDir, ".git", "HEAD"), "ref: refs/heads/main\n");
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "packages", "api", "AGENTS.md"), "# API");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });
      const paths = (await processor.loadToolFiles()).map((file) =>
        join(file.getRelativeDirPath(), file.getRelativeFilePath()),
      );

      expect(paths).toContain(join("packages", "api", "AGENTS.md"));
    });

    it("should import nested AGENTS.md when outputRoot is inside a larger repository", async () => {
      const outputRoot = join(testDir, "workspace", "project");
      await writeFileContent(join(testDir, "workspace", ".git", "HEAD"), "ref: refs/heads/main\n");
      await writeFileContent(join(outputRoot, "AGENTS.md"), "# Root");
      await writeFileContent(join(outputRoot, "packages", "api", "AGENTS.md"), "# API");

      const processor = new RulesProcessor({ logger, outputRoot, toolTarget: "agentsmd" });
      const paths = (await processor.loadToolFiles()).map((file) =>
        join(file.getRelativeDirPath(), file.getRelativeFilePath()),
      );

      expect(paths).toContain(join("packages", "api", "AGENTS.md"));
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "should import nested AGENTS.md when a directory in the project cannot be read",
      async () => {
        // A Docker volume owned by root is the usual case: the walk has to
        // step over it instead of failing the whole import with EACCES.
        await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
        await writeFileContent(join(testDir, "packages", "api", "AGENTS.md"), "# API");
        const lockedDir = join(testDir, "volumes", "postgres");
        await mkdir(lockedDir, { recursive: true });
        await chmod(lockedDir, 0o000);
        try {
          const processor = new RulesProcessor({
            logger,
            outputRoot: testDir,
            toolTarget: "agentsmd",
          });
          const paths = (await processor.loadToolFiles()).map((file) =>
            join(file.getRelativeDirPath(), file.getRelativeFilePath()),
          );

          expect(paths).toContain(join("packages", "api", "AGENTS.md"));
        } finally {
          await chmod(lockedDir, 0o755);
        }
      },
    );

    it("should import nested AGENTS.md when the project holds a symbolic link loop", async () => {
      // Collecting the `.gitignore` files must not follow `a -> ..`-style links,
      // or a pair of them keeps the search running forever.
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "packages", "api", "AGENTS.md"), "# API");
      await mkdir(join(testDir, "sub"), { recursive: true });
      await symlink(testDir, join(testDir, "sub", "a"));
      await symlink(testDir, join(testDir, "sub", "b"));

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });
      const paths = (await processor.loadToolFiles()).map((file) =>
        join(file.getRelativeDirPath(), file.getRelativeFilePath()),
      );

      expect(paths).toContain(join("packages", "api", "AGENTS.md"));
    }, 10_000);

    it.skipIf(process.platform === "win32").each([
      { toolTarget: "agentsmd", segments: ["AGENTS.md"] },
      { toolTarget: "reasonix", segments: ["REASONIX.md"] },
      { toolTarget: "trae", segments: [".trae", "rules", "scoped.md"] },
    ] as const)(
      "should refuse a nested $toolTarget file below a name holding a backslash",
      async ({ toolTarget, segments }) => {
        // The scan reports `back\\slash` under its own name, but Rulesync reads
        // a backslash as a separator when it derives the subproject path, so the
        // file would be imported as the subproject `back/slash` and written back
        // there by the next generate.
        const nestedLogger = createMockLogger();
        await writeFileContent(join(testDir, "packages", "api", ...segments), "# API");
        await writeFileContent(join(testDir, "back\\slash", ...segments), "# Backslash");

        const processor = new RulesProcessor({
          logger: nestedLogger,
          outputRoot: testDir,
          toolTarget,
        });
        const paths = (await processor.loadToolFiles()).map((file) =>
          join(file.getRelativeDirPath(), file.getRelativeFilePath()),
        );

        expect(paths).toContain(join("packages", "api", ...segments));
        expect(paths.some((path) => path.includes("slash"))).toBe(false);
        expect(nestedLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining("contains a backslash, which Rulesync reads as a path separator"),
        );
      },
    );

    it("should still find nested files when .gitignore excludes the generated file name", async () => {
      // `rulesync gitignore` writes `**/AGENTS.md` for its own output, so a
      // file-level ignore test would silently disable the whole scan.
      await writeFileContent(join(testDir, ".gitignore"), "services/api/vendor/\n**/AGENTS.md\n");
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "packages", "api", "AGENTS.md"), "# API");
      await writeFileContent(
        join(testDir, "services", "api", "vendor", "dep", "AGENTS.md"),
        "# Vendored",
      );

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });
      const paths = (await processor.loadToolFiles()).map((file) =>
        join(file.getRelativeDirPath(), file.getRelativeFilePath()),
      );

      expect(paths).toContain(join("packages", "api", "AGENTS.md"));
      expect(paths).not.toContain(join("services", "api", "vendor", "dep", "AGENTS.md"));
    });

    it("should warn when two rule files import to the same rulesync file name", async () => {
      await writeFileContent(join(testDir, "packages", "api", "AGENTS.md"), "# API");
      await writeFileContent(join(testDir, "packages-api", "AGENTS.md"), "# Also API");

      logger.warn.mockClear();
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });
      await processor.convertToolFilesToRulesyncFiles(await processor.loadToolFiles());

      expect(
        logger.warn.mock.calls.some(([message]) =>
          String(message).includes(join(RULESYNC_RULES_RELATIVE_DIR_PATH, "packages-api.md")),
        ),
      ).toBe(true);
    });

    it("should not warn when every rule file maps to a distinct rulesync name", async () => {
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "packages", "api", "AGENTS.md"), "# API");
      await writeFileContent(join(testDir, "packages", "web", "AGENTS.md"), "# Web");
      await writeFileContent(join(testDir, ".agents", "memories", "extra.md"), "# Extra");

      logger.warn.mockClear();
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });
      await processor.convertToolFilesToRulesyncFiles(await processor.loadToolFiles());

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should keep an `Overview` subproject away from the reserved root-rule name", async () => {
      // Case-insensitive filesystems would otherwise resolve `Overview.md` and
      // the root rule's `overview.md` to the same file.
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "Overview", "AGENTS.md"), "# Overview subproject");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      expect(rulesyncFiles.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
        "Overview-agents.md",
        "overview.md",
      ]);
    });

    it("should load CLAUDE.md from .claude/ directory when only .claude/CLAUDE.md exists", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "CLAUDE.md"), "# Project from .claude dir");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const files = await processor.loadToolFiles();
      const rootFiles = files.filter((f) => f.getRelativeFilePath() === "CLAUDE.md");

      expect(rootFiles.length).toBe(1);
      expect(rootFiles[0]?.getRelativeDirPath()).toBe(".claude");
      expect(rootFiles[0]?.getFilePath()).toBe(join(testDir, ".claude", "CLAUDE.md"));
    });

    it("should prefer ./CLAUDE.md over .claude/CLAUDE.md when both exist", async () => {
      await writeFileContent(join(testDir, "CLAUDE.md"), "# Root CLAUDE.md");
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "CLAUDE.md"), "# .claude/CLAUDE.md");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const files = await processor.loadToolFiles();
      const rootFiles = files.filter((f) => f.getRelativeFilePath() === "CLAUDE.md");

      expect(rootFiles.length).toBe(1);
      expect(rootFiles[0]?.getRelativeDirPath()).toBe(".");
    });

    it("should load CLAUDE.md from .claude/ directory for claudecode-legacy", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "CLAUDE.md"), "# Legacy from .claude dir");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode-legacy",
      });

      const files = await processor.loadToolFiles();
      const rootFiles = files.filter((f) => f.getRelativeFilePath() === "CLAUDE.md");

      expect(rootFiles.length).toBe(1);
      expect(rootFiles[0]?.getRelativeDirPath()).toBe(".claude");
    });

    it("should return empty when neither ./CLAUDE.md nor .claude/CLAUDE.md exist", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const files = await processor.loadToolFiles();
      const rootFiles = files.filter((f) => f.getRelativeFilePath() === "CLAUDE.md");

      expect(rootFiles.length).toBe(0);
    });

    it("should load Rovodev modular rules but skip reserved memory names with warning", async () => {
      const modularDir = join(testDir, ".rovodev", ".rulesync", "modular-rules");
      await ensureDir(modularDir);
      await writeFileContent(join(modularDir, "ok.md"), "# OK");
      await writeFileContent(join(modularDir, "AGENTS.md"), "# misplaced");
      await writeFileContent(join(modularDir, "AGENTS.local.md"), "# misplaced local");

      const warnSpy = vi.spyOn(logger, "warn");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "rovodev" });
      const files = await processor.loadToolFiles();
      const nonRoot = files.filter(
        (f): f is RovodevRule => f instanceof RovodevRule && !f.isRoot(),
      );

      expect(nonRoot.map((f) => f.getRelativeFilePath())).toEqual(["ok.md"]);
      expect(warnSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      warnSpy.mockRestore();
    });

    it("should never warn about fold duplication on its own — only the explicit warnForFoldImportDuplicationRisk() call does", async () => {
      // `loadToolFiles` is also the entry point `rulesync convert` and
      // `rulesync fetch` share (neither writes to `.rulesync/rules/` and so
      // carries none of this duplication risk), so the warning must not fire
      // just from loading tool files — only the real `rulesync import` call
      // site invokes warnForFoldImportDuplicationRisk() explicitly, and only
      // once it has confirmed there is something to import.
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
        `---\nroot: true\ntargets: ["codexcli"]\n---\n# Overview\n`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "style.md"),
        `---\nroot: false\ntargets: ["codexcli"]\n---\nstyle body\n`,
      );

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
      await processor.loadToolFiles();

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("will re-add content already folded from"),
      );
    });
  });

  describe("warnForFoldImportDuplicationRisk with nested AGENTS.md", () => {
    const writeRule = async (name: string, frontmatter: string) => {
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, name),
        `---\n${frontmatter}\n---\nbody\n`,
      );
    };
    const warnings = () => logger.warn.mock.calls.map(([message]) => String(message));

    it("should not list a directory-scoped rule as folded into the root file", async () => {
      await writeRule("root.md", 'root: true\ntargets: ["codexcli"]');
      await writeRule(
        "svc1.md",
        'root: false\ntargets: ["codexcli"]\nagentsmd:\n  subprojectPath: services/svc1',
      );

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
      await processor.warnForFoldImportDuplicationRisk();

      expect(warnings().some((message) => message.includes("already folded from"))).toBe(false);
    });

    it("should warn when a nested file will be imported under a different name than its source rule", async () => {
      await writeRule("root.md", 'root: true\ntargets: ["codexcli"]');
      await writeRule(
        "svc1.md",
        'root: false\ntargets: ["codexcli"]\nagentsmd:\n  subprojectPath: services/svc1',
      );
      await writeFileContent(join(testDir, "services", "svc1", "AGENTS.md"), "body\n");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
      await processor.warnForFoldImportDuplicationRisk();

      const warning = warnings().find((message) => message.includes("files outside the root file"));
      expect(warning).toBeDefined();
      expect(warning).toContain("svc1.md");
    });

    it("should not warn when the nested file imports back onto its source rule", async () => {
      await writeRule("root.md", 'root: true\ntargets: ["codexcli"]');
      await writeRule(
        "services-svc1.md",
        'root: false\ntargets: ["*"]\nagentsmd:\n  subprojectPath: services/svc1',
      );
      await writeFileContent(join(testDir, "services", "svc1", "AGENTS.md"), "body\n");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
      await processor.warnForFoldImportDuplicationRisk();

      expect(warnings().some((message) => message.includes("files outside the root file"))).toBe(
        false,
      );
    });

    it("should warn about Pi's APPEND_SYSTEM.md instead of listing its rule as folded", async () => {
      await writeRule("root.md", 'root: true\ntargets: ["pi"]');
      await writeRule("append.md", 'root: false\ntargets: ["pi"]\npi:\n  systemPrompt: append');
      await writeFileContent(join(testDir, ".pi", "APPEND_SYSTEM.md"), "body\n");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "pi" });
      await processor.warnForFoldImportDuplicationRisk();

      expect(warnings().some((message) => message.includes("already folded from"))).toBe(false);
      const warning = warnings().find((message) => message.includes("files outside the root file"));
      expect(warning).toContain("APPEND_SYSTEM.md files");
      expect(warning).toContain("append.md");
    });

    it("should list rules folded into Pi's AGENTS.override.md as folded", async () => {
      await writeRule("root.md", 'root: true\ntargets: ["pi"]\npi:\n  contextFile: override');
      await writeRule("style.md", 'root: false\ntargets: ["pi"]\npi:\n  contextFile: override');

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "pi" });
      await processor.warnForFoldImportDuplicationRisk();

      const warning = warnings().find((message) => message.includes("already folded from"));
      expect(warning).toContain("style.md");
    });

    it("should list a non-root rule whose Pi contextFile the root rule overrides as folded", async () => {
      await writeRule("root.md", 'root: true\ntargets: ["pi"]');
      await writeRule("style.md", 'root: false\ntargets: ["pi"]\npi:\n  contextFile: override');

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "pi" });
      await processor.warnForFoldImportDuplicationRisk();

      const warning = warnings().find((message) => message.includes("already folded from"));
      expect(warning).toContain("style.md");
      expect(warnings().some((message) => message.includes("pi.contextFile is set"))).toBe(false);
    });

    it("should list a localRoot rule appended to the root file as folded despite its subprojectPath", async () => {
      await writeRule("root.md", 'root: true\ntargets: ["codexcli"]');
      await writeRule(
        "local.md",
        'root: false\nlocalRoot: true\ntargets: ["codexcli"]\nagentsmd:\n  subprojectPath: services/svc1',
      );

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
      await processor.warnForFoldImportDuplicationRisk();

      const warning = warnings().find((message) => message.includes("already folded from"));
      expect(warning).toContain("local.md");
    });

    it("should list only one localRoot rule as folded, since generate rejects several", async () => {
      await writeRule("root.md", 'root: true\ntargets: ["codexcli"]');
      await writeRule("local-a.md", 'root: false\nlocalRoot: true\ntargets: ["codexcli"]');
      await writeRule("local-b.md", 'root: false\nlocalRoot: true\ntargets: ["codexcli"]');

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
      await processor.warnForFoldImportDuplicationRisk();

      const warning = warnings().find((message) => message.includes("already folded from"));
      expect(warning).toContain("local-a.md");
      expect(warning).not.toContain("local-b.md");
    });

    it("should not list a localRoot rule as folded when includeLocalRoot is false", async () => {
      await writeRule("root.md", 'root: true\ntargets: ["codexcli"]');
      await writeRule("local.md", 'root: false\nlocalRoot: true\ntargets: ["codexcli"]');

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codexcli",
        featureOptions: { includeLocalRoot: false },
      });
      await processor.warnForFoldImportDuplicationRisk();

      expect(warnings().some((message) => message.includes("already folded from"))).toBe(false);
    });

    it("should not list a rule the include option leaves out as folded", async () => {
      await writeRule("root.md", 'root: true\ntargets: ["codexcli"]');
      await writeRule("kept.md", 'root: false\ntargets: ["codexcli"]');
      await writeRule("dropped.md", 'root: false\ntargets: ["codexcli"]');

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codexcli",
        featureOptions: { include: ["root", "kept"] },
      });
      await processor.warnForFoldImportDuplicationRisk();

      const warning = warnings().find((message) => message.includes("already folded from"));
      expect(warning).toContain("kept.md");
      expect(warning).not.toContain("dropped.md");
    });

    it("should not fail on an unknown include name and fall back to every rule", async () => {
      await writeRule("root.md", 'root: true\ntargets: ["codexcli"]');
      await writeRule("style.md", 'root: false\ntargets: ["codexcli"]');

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codexcli",
        featureOptions: { include: ["renamed-rule"] },
      });
      await processor.warnForFoldImportDuplicationRisk();

      const warning = warnings().find((message) => message.includes("already folded from"));
      expect(warning).toContain("style.md");
    });

    it("should treat subprojectPath './' as the root file", async () => {
      await writeRule("root.md", 'root: true\ntargets: ["codexcli"]');
      await writeRule(
        "here.md",
        'root: false\ntargets: ["codexcli"]\nagentsmd:\n  subprojectPath: ./',
      );
      await writeFileContent(join(testDir, "AGENTS.md"), "body\n");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
      await processor.warnForFoldImportDuplicationRisk();

      const warning = warnings().find((message) => message.includes("already folded from"));
      expect(warning).toContain("here.md");
      expect(warnings().some((message) => message.includes("files outside the root file"))).toBe(
        false,
      );
    });

    it("should list a directory-scoped rule as folded in global mode", async () => {
      await writeRule("root.md", 'root: true\ntargets: ["codexcli"]');
      await writeRule(
        "svc1.md",
        'root: false\ntargets: ["codexcli"]\nagentsmd:\n  subprojectPath: services/svc1',
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codexcli",
        global: true,
      });
      await processor.warnForFoldImportDuplicationRisk();

      const warning = warnings().find((message) => message.includes("already folded from"));
      expect(warning).toContain("svc1.md");
    });

    it("should not list a localRoot rule written to a separate local file as folded", async () => {
      await writeRule("root.md", 'root: true\ntargets: ["crush"]');
      await writeRule("local.md", 'root: false\nlocalRoot: true\ntargets: ["crush"]');

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "crush" });
      await processor.warnForFoldImportDuplicationRisk();

      expect(warnings().some((message) => message.includes("already folded from"))).toBe(false);
    });

    it("should not warn when the nested file does not exist yet", async () => {
      await writeRule("root.md", 'root: true\ntargets: ["codexcli"]');
      await writeRule(
        "svc1.md",
        'root: false\ntargets: ["codexcli"]\nagentsmd:\n  subprojectPath: services/svc1',
      );

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
      await processor.warnForFoldImportDuplicationRisk();

      expect(warnings().some((message) => message.includes("files outside the root file"))).toBe(
        false,
      );
    });
  });

  describe("warnForFoldImportDuplicationRisk", () => {
    it("should warn that importing a fold target duplicates its already-folded non-root rules", async () => {
      // codexcli concatenates every non-root rule into its single AGENTS.md
      // root output (`collisionPolicy: "fold"`). Importing that root file
      // back re-adds the folded content as one new rulesync rule while
      // style.md stays untouched, so the next generate folds both together.
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
        `---\nroot: true\ntargets: ["codexcli"]\n---\n# Overview\n`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "style.md"),
        `---\nroot: false\ntargets: ["codexcli"]\n---\nstyle body\n`,
      );

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
      await processor.warnForFoldImportDuplicationRisk();

      const warning = logger.warn.mock.calls
        .map(([message]) => String(message))
        .find((message) => message.includes("will re-add content already folded from"));
      expect(warning).toBeDefined();
      expect(warning).toContain("style.md");
      expect(warning).toContain("rulesync generate --targets codexcli");
    });

    it("should not warn about fold duplication when no non-root rules exist", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
        `---\nroot: true\ntargets: ["codexcli"]\n---\n# Overview\n`,
      );

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
      await processor.warnForFoldImportDuplicationRisk();

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("will re-add content already folded from"),
      );
    });

    it("should not warn about fold duplication for a non-fold target", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
        `---\nroot: true\ntargets: ["cursor"]\n---\n# Overview\n`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "style.md"),
        `---\nroot: false\ntargets: ["cursor"]\n---\nstyle body\n`,
      );

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      await processor.warnForFoldImportDuplicationRisk();

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("will re-add content already folded from"),
      );
    });

    it("should not emit loadRulesyncFiles's 'no root rule found' warning, since this runs before the imported root file is written", async () => {
      // `rulesync import` calls this before writing the imported root file to
      // `.rulesync/rules/`, so at this point no rule targets codexcli yet —
      // that's expected and not something to warn about here. A rule for an
      // unrelated tool is present so `loadRulesyncFiles`'s "no root rule
      // found" check (which fires whenever `.rulesync/rules/` is non-empty
      // but has no root targeting this tool) would otherwise trip.
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "other-tool-root.md"),
        `---\nroot: true\ntargets: ["cursor"]\n---\n# Overview\n`,
      );

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
      await processor.warnForFoldImportDuplicationRisk();

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("No root rulesync rule file found"),
      );
    });

    it("should not throw on a pre-existing localRoot misconfiguration targeting this tool", async () => {
      // `loadRulesyncFiles` throws when a `localRoot: true` rule exists for
      // this target without an accompanying `root: true` rule. That
      // validation is for `generate`-time correctness; a fold-duplication
      // check during `import` must not fail the whole import over it.
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "orphaned-local-root.md"),
        `---\nroot: false\nlocalRoot: true\ntargets: ["codexcli"]\n---\nlocal body\n`,
      );

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      await expect(processor.warnForFoldImportDuplicationRisk()).resolves.toBeUndefined();
    });

    it("should not warn about fold duplication for a localRoot rule in global mode, since generate ignores localRoot there", async () => {
      // `loadRulesyncFiles`'s global-mode branch excludes `localRoot: true`
      // rules from `nonRootRules` because `generate` ignores `localRoot`
      // entirely in global mode, so such a rule is never actually folded
      // into the global root output. This check must mirror that exclusion.
      expect(globalFoldTargets).toContain("codexcli");

      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "orphaned-local-root.md"),
        `---\nroot: false\nlocalRoot: true\ntargets: ["codexcli"]\n---\nlocal body\n`,
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codexcli",
        global: true,
      });
      await processor.warnForFoldImportDuplicationRisk();

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("will re-add content already folded from"),
      );
    });
  });

  describe("loadToolFiles with forDeletion: true", () => {
    it.skipIf(process.platform === "win32").each([false, true])(
      "should not follow linked non-root rule directories for deletion (global: %s)",
      async (global) => {
        const { testDir: outputRoot, cleanup: cleanupOutputRoot } = await setupTestDirectory({
          home: global,
        });
        try {
          const rulesDir = join(outputRoot, ".claude", "rules");
          const sharedDir = join(outputRoot, "shared", "rules");
          await writeFileContent(join(sharedDir, "shared.md"), "# Shared Rule");
          await writeFileContent(join(rulesDir, "nested", "local.md"), "# Local Rule");
          await symlink(sharedDir, join(rulesDir, "linked"), "dir");

          const processor = new RulesProcessor({
            logger,
            outputRoot,
            toolTarget: "claudecode",
            global,
          });

          const imported = await processor.loadToolFiles();
          expect(imported.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
            join("linked", "shared.md"),
            join("nested", "local.md"),
          ]);

          const filesToDelete = await processor.loadToolFiles({ forDeletion: true });
          expect(filesToDelete.map((file) => file.getRelativeFilePath())).toEqual([
            join("nested", "local.md"),
          ]);
        } finally {
          await cleanupOutputRoot();
        }
      },
    );

    it("should return nested non-root files for deletion", async () => {
      await ensureDir(join(testDir, ".cursor", "rules", "frontend"));
      await writeFileContent(
        join(testDir, ".cursor", "rules", "frontend", "react-rule.mdc"),
        "# Frontend Rule",
      );

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });

      const filesToDelete = await processor.loadToolFiles({
        forDeletion: true,
      });
      const filePaths = filesToDelete.map((file) => file.getRelativeFilePath());

      expect(filePaths).toContain(join("frontend", "react-rule.mdc"));
    });

    it("should return files with correct paths for deletion for claudecode-legacy", async () => {
      await writeFileContent(
        join(testDir, "CLAUDE.md"),
        "# Root\n\n@.claude/memories/memory1.md\n@.claude/memories/memory2.md",
      );
      await ensureDir(join(testDir, ".claude", "memories"));
      await writeFileContent(join(testDir, ".claude", "memories", "memory1.md"), "# Memory 1");
      await writeFileContent(join(testDir, ".claude", "memories", "memory2.md"), "# Memory 2");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode-legacy",
      });

      const filesToDelete = await processor.loadToolFiles({
        forDeletion: true,
      });

      expect(filesToDelete.length).toBeGreaterThan(0);
      const filePaths = filesToDelete.map((f) => f.getRelativeFilePath());
      expect(filePaths).toContain("CLAUDE.md");
      expect(filePaths).toContain("memory1.md");
      expect(filePaths).toContain("memory2.md");
    });

    it("should work for all supported tool targets", async () => {
      const targets: RulesProcessorToolTarget[] = [
        "agentsmd",
        "augmentcode",
        "augmentcode-legacy",
        "bob",
        "claudecode",
        "claudecode-legacy",
        "cline",
        "copilot",
        "cursor",
        "codexcli",
        "commandcode",
        "junie",
        "kiro",
        "opencode",
        "opencodev1",
        "qwencode",
        "roo",
        "zoocode",
        "takt",
        "trae",
        "warp",
        "xum",
        "devin",
      ];

      for (const target of targets) {
        const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: target });

        const filesToDelete = await processor.loadToolFiles({
          forDeletion: true,
        });

        // Should return empty array since no files exist
        expect(filesToDelete).toEqual([]);
      }
    });

    it("should handle errors gracefully", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const filesToDelete = await processor.loadToolFiles({
        forDeletion: true,
      });

      // Should return empty array when no files exist
      expect(filesToDelete).toEqual([]);
    });

    it("should succeed even when file has broken frontmatter", async () => {
      // File with broken YAML frontmatter (unclosed bracket, invalid syntax)
      const brokenFrontmatter = `---
root: [true
globs: This frontmatter is invalid YAML
  - unclosed bracket
  invalid: : syntax
---
Content that would fail parsing`;

      await writeFileContent(join(testDir, "CLAUDE.md"), brokenFrontmatter);

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode-legacy",
      });

      // forDeletion should succeed without parsing file content
      const filesToDelete = await processor.loadToolFiles({
        forDeletion: true,
      });

      expect(filesToDelete.length).toBeGreaterThan(0);
      const filePaths = filesToDelete.map((f) => f.getRelativeFilePath());
      expect(filePaths).toContain("CLAUDE.md");
    });

    it("should include CLAUDE.local.md for deletion for claudecode", async () => {
      await writeFileContent(join(testDir, "CLAUDE.md"), "# Root");
      await writeFileContent(join(testDir, "CLAUDE.local.md"), "# Local");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const filesToDelete = await processor.loadToolFiles({
        forDeletion: true,
      });

      const filePaths = filesToDelete.map((f) => f.getRelativeFilePath());
      expect(filePaths).toContain("CLAUDE.md");
      expect(filePaths).toContain("CLAUDE.local.md");
    });

    it("should include .qwen/QWEN.local.md for deletion for qwencode", async () => {
      await writeFileContent(join(testDir, "QWEN.md"), "# Root");
      await writeFileContent(join(testDir, ".qwen", "QWEN.local.md"), "# Local");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "qwencode",
      });

      const filesToDelete = await processor.loadToolFiles({
        forDeletion: true,
      });

      const filePaths = filesToDelete.map((f) =>
        join(f.getRelativeDirPath(), f.getRelativeFilePath()),
      );
      expect(filePaths).toContain(join(".", "QWEN.md"));
      expect(filePaths).toContain(join(".qwen", "QWEN.local.md"));
    });

    it("should include CLAUDE.local.md for deletion for claudecode-legacy", async () => {
      await writeFileContent(join(testDir, "CLAUDE.md"), "# Root");
      await writeFileContent(join(testDir, "CLAUDE.local.md"), "# Local");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode-legacy",
      });

      const filesToDelete = await processor.loadToolFiles({
        forDeletion: true,
      });

      const filePaths = filesToDelete.map((f) => f.getRelativeFilePath());
      expect(filePaths).toContain("CLAUDE.md");
      expect(filePaths).toContain("CLAUDE.local.md");
    });

    it("should NOT include CLAUDE.local.md for deletion for claudecode in global mode", async () => {
      // Local-root files (CLAUDE.local.md) are a project-scope concept; rulesync
      // never generates them in global mode, so the clean path must skip them in
      // global scope rather than searching for and deleting a user's hand-placed
      // global file.
      await writeFileContent(join(testDir, "CLAUDE.local.md"), "# Local");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });

      const filesToDelete = await processor.loadToolFiles({
        forDeletion: true,
      });

      const filePaths = filesToDelete.map((f) => f.getRelativeFilePath());
      expect(filePaths).not.toContain("CLAUDE.local.md");
    });

    it("should not double-import the kiro global root steering file (product.md)", async () => {
      // In global scope the kiro root (product.md) lives in the same dir as the
      // non-root steering files, so the non-root glob would otherwise re-import it.
      const steeringDir = join(testDir, ".kiro", "steering");
      await ensureDir(steeringDir);
      await writeFileContent(join(steeringDir, "product.md"), "Root overview");
      await writeFileContent(
        join(steeringDir, "tech.md"),
        "---\ninclusion: fileMatch\nfileMatchPattern: '**/*.ts'\n---\nTS steering",
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "kiro",
        global: true,
      });

      const files = await processor.loadToolFiles();
      const filePaths = files.map((f) => f.getRelativeFilePath());

      expect(filePaths.filter((p) => p === "product.md")).toHaveLength(1);
      expect(filePaths).toContain("tech.md");
      expect(filePaths).toHaveLength(2);
    });

    it("should include AGENTS.local.md for deletion for rovodev", async () => {
      await ensureDir(join(testDir, ".rovodev"));
      await writeFileContent(join(testDir, ".rovodev", "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "AGENTS.local.md"), "# Local");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "rovodev" });

      const filesToDelete = await processor.loadToolFiles({
        forDeletion: true,
      });

      const filePaths = filesToDelete.map((f) => f.getRelativeFilePath());
      expect(filePaths).toContain("AGENTS.local.md");
    });

    it("should include REASONIX.local.md for deletion for reasonix", async () => {
      await writeFileContent(join(testDir, "REASONIX.md"), "# Root");
      await writeFileContent(join(testDir, "REASONIX.local.md"), "# Local");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "reasonix" });

      const filesToDelete = await processor.loadToolFiles({
        forDeletion: true,
      });

      const filePaths = filesToDelete.map((f) => f.getRelativeFilePath());
      expect(filePaths).toContain("REASONIX.local.md");
    });

    it("should include AGENTS.local.md for deletion for roo (issue #2409)", async () => {
      await ensureDir(join(testDir, ".roo", "rules"));
      await writeFileContent(join(testDir, "AGENTS.local.md"), "# Local");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "roo" });

      const filesToDelete = await processor.loadToolFiles({
        forDeletion: true,
      });

      const filePaths = filesToDelete.map((f) => f.getRelativeFilePath());
      expect(filePaths).toContain("AGENTS.local.md");
    });

    it("should include project-root AGENTS.md for deletion when .rovodev/AGENTS.md exists (mirror)", async () => {
      await ensureDir(join(testDir, ".rovodev"));
      await writeFileContent(join(testDir, ".rovodev", "AGENTS.md"), "# Primary");
      await writeFileContent(join(testDir, "AGENTS.md"), "# Mirror");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "rovodev" });

      const filesToDelete = await processor.loadToolFiles({
        forDeletion: true,
      });

      const rootAgents = filesToDelete.filter((f) => f.getRelativeFilePath() === "AGENTS.md");
      expect(rootAgents.length).toBeGreaterThanOrEqual(1);
      expect(rootAgents.some((f) => f.getRelativeDirPath() === ".")).toBe(true);
    });

    it("should include .claude/CLAUDE.local.md for deletion when only in .claude/ directory", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "CLAUDE.md"), "# Root from .claude");
      await writeFileContent(join(testDir, ".claude", "CLAUDE.local.md"), "# Local from .claude");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const filesToDelete = await processor.loadToolFiles({
        forDeletion: true,
      });

      const filePaths = filesToDelete.map((f) => f.getRelativeFilePath());
      expect(filePaths).toContain("CLAUDE.md");
      expect(filePaths).toContain("CLAUDE.local.md");

      const localFile = filesToDelete.find((f) => f.getRelativeFilePath() === "CLAUDE.local.md");
      expect(localFile?.getRelativeDirPath()).toBe(".claude");
    });

    it("should prefer primary root CLAUDE.md over alternative when both exist", async () => {
      await writeFileContent(join(testDir, "CLAUDE.md"), "# Primary Root");
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "CLAUDE.md"), "# Alternative Root");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]?.getRelativeFilePath()).toBe("CLAUDE.md");
      expect(toolFiles[0]?.getRelativeDirPath()).toBe(".");
    });
  });

  describe("getToolTargets with global: true", () => {
    it("should return global-capable rule targets in map order", () => {
      const globalTargets = RulesProcessor.getToolTargets({ global: true });

      expect(globalTargets).toEqual([
        "aiderdesk",
        "amp",
        "antigravity-cli",
        "antigravity-ide",
        "augmentcode",
        "bob",
        "claudecode",
        "claudecode-legacy",
        "cline",
        "codebuddy",
        "codebuff",
        "codewhale",
        "codexcli",
        "commandcode",
        "continue",
        "copilot",
        "copilotcli",
        "crush",
        "deepagents",
        "factorydroid",
        "freehand",
        "fx",
        "jcode",
        "goose",
        "gitlabduo",
        "grokbuild",
        "junie",
        "kilo",
        "kimchi",
        "kimi-code",
        "kiro",
        "kiro-cli",
        "kiro-ide",
        "maki",
        "mimocode",
        "gajaecode",
        "omp",
        "opencode",
        "opencodev1",
        "openclaw",
        "pi",
        "pool",
        "qoder",
        "qodercn",
        "qwencode",
        "reasonix",
        "roo",
        "rovo",
        "rovodev",
        "zoocode",
        "takt",
        "trae",
        "traecn",
        "vibe",
        "warp",
        "xum",
        "devin",
        "zcode",
        "zero",
        "zed",
        "dsh",
        "bb",
        "deepcode",
      ]);
    });

    it("should return a subset of regular tool targets, except global-only ones", () => {
      const globalTargets = RulesProcessor.getToolTargets({ global: true });
      const regularTargets = RulesProcessor.getToolTargets();

      // All global targets but the global-only ones should be in regular targets
      const globalOnlyTargets = ["codebuff", "freehand", "fx", "rovo"];
      for (const target of globalTargets) {
        if (globalOnlyTargets.includes(target)) {
          expect(regularTargets).not.toContain(target);
        } else {
          expect(regularTargets).toContain(target);
        }
      }

      // Global targets should be fewer than regular targets
      expect(globalTargets.length).toBeLessThan(regularTargets.length);
    });

    it("should only include targets that support global mode", () => {
      const globalTargets = RulesProcessor.getToolTargets({ global: true });

      // These are the targets that support global mode
      expect(globalTargets).toContain("amp");
      expect(globalTargets).toContain("antigravity-cli");
      expect(globalTargets).toContain("antigravity-ide");
      expect(globalTargets).toContain("augmentcode");
      expect(globalTargets).toContain("bob");
      expect(globalTargets).toContain("claudecode");
      expect(globalTargets).toContain("claudecode-legacy");
      expect(globalTargets).toContain("cline");
      expect(globalTargets).toContain("codebuddy");
      expect(globalTargets).toContain("codexcli");
      expect(globalTargets).toContain("copilot");
      expect(globalTargets).toContain("copilotcli");
      expect(globalTargets).toContain("crush");
      expect(globalTargets).toContain("deepagents");
      expect(globalTargets).toContain("factorydroid");
      expect(globalTargets).toContain("freehand");
      expect(globalTargets).toContain("fx");
      expect(globalTargets).toContain("junie");
      expect(globalTargets).toContain("kilo");
      expect(globalTargets).toContain("kimi-code");
      expect(globalTargets).toContain("goose");
      expect(globalTargets).toContain("grokbuild");
      expect(globalTargets).toContain("gitlabduo");
      expect(globalTargets).toContain("mimocode");
      expect(globalTargets).toContain("opencode");
      expect(globalTargets).toContain("opencodev1");
      expect(globalTargets).toContain("pi");
      expect(globalTargets).toContain("roo");
      expect(globalTargets).toContain("rovodev");
      expect(globalTargets).toContain("takt");
      expect(globalTargets).toContain("vibe");
      expect(globalTargets).toContain("devin");
      expect(globalTargets).toContain("zed");
      expect(globalTargets).toContain("kiro");
      expect(globalTargets).toContain("kiro-cli");
      expect(globalTargets).toContain("kiro-ide");
      expect(globalTargets).toContain("reasonix");
      expect(globalTargets).toContain("warp");
      expect(globalTargets).toContain("pool");
      expect(globalTargets).toContain("dsh");
      expect(globalTargets).toContain("bb");
      expect(globalTargets).toContain("continue");
      expect(globalTargets).toContain("commandcode");
      expect(globalTargets).toContain("openclaw");
      expect(globalTargets).toContain("qoder");
      expect(globalTargets).toContain("xum");
      expect(globalTargets).toContain("jcode");
      expect(globalTargets).toContain("gajaecode");
      expect(globalTargets).toContain("deepcode");
      expect(globalTargets).toContain("maki");
      expect(globalTargets).toContain("trae");
      expect(globalTargets).toContain("aiderdesk");
      expect(globalTargets).toContain("rovo");
      expect(globalTargets).toContain("traecn");
      expect(globalTargets).toContain("kimchi");
      expect(globalTargets.length).toBe(63);

      // These targets should NOT be in global mode
      expect(globalTargets).not.toContain("cursor");
      expect(globalTargets).not.toContain("hermesagent");
    });
  });

  describe("RulesProcessor with global flag", () => {
    describe("constructor", () => {
      it("should accept global parameter", () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          global: true,
        });

        expect(processor).toBeInstanceOf(RulesProcessor);
      });

      it("should default global to false when not specified", () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
        });

        expect(processor).toBeInstanceOf(RulesProcessor);
      });
    });

    describe("loadRulesyncFiles in global mode", () => {
      it("should accept global parameter in constructor", () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          global: true,
        });

        expect(processor).toBeInstanceOf(RulesProcessor);
      });
    });

    describe("convertRulesyncFilesToToolFiles in global mode", () => {
      it("should convert using global paths when global=true for claudecode", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          global: true,
        });

        const rulesyncRules = [
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "root.md",
            frontmatter: {
              root: true,
              targets: ["*"],
            },
            body: "# Global Root Rule",
          }),
        ];

        const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

        expect(result).toHaveLength(1);
        expect(result[0]).toBeInstanceOf(ClaudecodeRule);
        expect(result[0]?.getRelativeDirPath()).toBe(".claude");
        expect(result[0]?.getRelativeFilePath()).toBe("CLAUDE.md");
      });

      it("should merge multiple global root rules that resolve to the same path", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          global: true,
        });

        const rulesyncRules = [
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "10-overview.md",
            frontmatter: {
              root: true,
              targets: ["*"],
            },
            body: "# Global Overview",
          }),
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "20-personal-assistant.md",
            frontmatter: {
              root: true,
              targets: ["claudecode"],
            },
            body: "# Personal Assistant",
          }),
        ];

        const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

        expect(result).toHaveLength(1);
        expect(result[0]).toBeInstanceOf(ClaudecodeRule);
        expect(result[0]?.getRelativeDirPath()).toBe(".claude");
        expect(result[0]?.getRelativeFilePath()).toBe("CLAUDE.md");
        expect(result[0]?.getFileContent()).toBe("# Global Overview\n\n# Personal Assistant");
      });

      it.each([false, true])(
        "should preserve multiple root fragments across every target with global=%s",
        async (global) => {
          for (const toolTarget of RulesProcessor.getToolTargets({ global })) {
            const processor = new RulesProcessor({
              logger,
              outputRoot: testDir,
              toolTarget: toolTarget as RulesProcessorToolTarget,
              global,
            });
            const rulesyncRules = [
              new RulesyncRule({
                outputRoot: testDir,
                relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
                relativeFilePath: "10-first-root.md",
                frontmatter: {
                  root: true,
                  targets: ["*"],
                  description: "First root",
                  globs: ["**/*"],
                },
                body: "# First Root Fragment",
              }),
              new RulesyncRule({
                outputRoot: testDir,
                relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
                relativeFilePath: "20-second-root.md",
                frontmatter: {
                  root: true,
                  targets: ["*"],
                  description: "Second root",
                  globs: ["**/*"],
                },
                body: "# Second Root Fragment",
              }),
            ];

            const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);
            const outputPaths = result.map((rule) =>
              join(rule.getRelativeDirPath(), rule.getRelativeFilePath()),
            );
            const generatedContent = result.map((rule) => rule.getFileContent()).join("\n");

            expect(new Set(outputPaths).size, toolTarget).toBe(outputPaths.length);
            expect(generatedContent, toolTarget).toContain("# First Root Fragment");
            expect(generatedContent, toolTarget).toContain("# Second Root Fragment");
            expect(
              result.every(
                (rule) => rule.getFileContent().split("# First Root Fragment").length <= 2,
              ),
              toolTarget,
            ).toBe(true);
            expect(
              result.every(
                (rule) => rule.getFileContent().split("# Second Root Fragment").length <= 2,
              ),
              toolTarget,
            ).toBe(true);
          }
        },
      );
    });
  });

  describe("convertRulesyncFilesToToolFiles collision handling", () => {
    it("should compose antigravity-plugin root fragments under one trigger block", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "antigravity-plugin",
      });
      const rulesyncRules = ["10-first-root.md", "20-second-root.md"].map(
        (relativeFilePath, index) =>
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath,
            frontmatter: { root: true, targets: ["*"] },
            body: `# Root Fragment ${index + 1}`,
          }),
      );

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      expect(result).toHaveLength(1);
      expect(result[0]?.getRelativeDirPath()).toBe("rules");
      expect(result[0]?.getRelativeFilePath()).toBe("AGENTS.md");
      expect(result[0]?.getFileContent()).toBe(
        "---\ntrigger: always_on\n---\n# Root Fragment 1\n\n# Root Fragment 2\n",
      );
    });

    it.each(["devin", "antigravity-ide"] as const)(
      "should warn for metadata-bearing project rules normalized to the same %s path",
      async (toolTarget) => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget,
        });
        const rulesyncRules = [
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "CodingGuidelines.md",
            frontmatter: {
              root: false,
              targets: [toolTarget],
              description: "First normalized rule",
              globs: ["**/*"],
            },
            body: "# First Normalized Rule",
          }),
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "coding_guidelines.md",
            frontmatter: {
              root: false,
              targets: [toolTarget],
              description: "Second normalized rule",
              globs: ["src/**/*"],
            },
            body: "# Second Normalized Rule",
          }),
        ];

        const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

        expect(result).toHaveLength(2);
        // Both sources normalize to the exact same path, so the warning names
        // that path once, without the case-insensitivity clause.
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("; the last one wins wherever they collide."),
        );
        expect(logger.warn).not.toHaveBeenCalledWith(
          expect.stringContaining("compared case-insensitively"),
        );
      },
    );

    it("should reject root collisions with metadata-bearing modular rules", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "kiro",
        global: true,
      });
      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["kiro"] },
          body: "# Root Body",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "product.md",
          frontmatter: {
            root: false,
            targets: ["kiro"],
            globs: ["src/**/*.ts"],
          },
          body: "# Non Root Body",
        }),
      ];

      await expect(processor.convertRulesyncFilesToToolFiles(rulesyncRules)).rejects.toThrow(
        `Multiple generated rules resolve to output path '${join(".kiro", "steering", "product.md")}' for target 'kiro', but this target cannot safely compose a collision involving a root rule. Source rules: ${join(RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md")}, ${join(RULESYNC_RULES_RELATIVE_DIR_PATH, "product.md")}`,
      );
    });

    it.each(["agentsmd", "amp", "factorydroid", "kilo", "opencode"] as const)(
      "should compose plain Markdown %s modular rules with the same output path",
      async (toolTarget) => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget,
        });
        const rulesyncRules = [
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "first.md",
            frontmatter: {
              root: false,
              targets: [toolTarget],
              agentsmd: { subprojectPath: "packages/app" },
            },
            body: "# First Subproject Rule",
          }),
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "second.md",
            frontmatter: {
              root: false,
              targets: [toolTarget],
              agentsmd: { subprojectPath: "packages/app" },
            },
            body: "# Second Subproject Rule",
          }),
        ];

        const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);
        const composedRules = result.filter(
          (file) => file.getRelativeDirPath() === join("packages", "app"),
        );

        expect(composedRules).toHaveLength(1);
        expect(composedRules[0]?.getFileContent()).toBe(
          "# First Subproject Rule\n\n# Second Subproject Rule",
        );
      },
    );

    it("should compose a derived subprojectPath with an explicit one exactly like two explicit ones", async () => {
      // The path is resolved on the rulesync rule before any target sees it, so
      // a rule that derived `packages/app` from its globs collides with a rule
      // that spelled it out the same way two explicit rules do: composed in
      // source order for `agentsmd`.
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsmd",
      });
      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "first.md",
          frontmatter: {
            root: false,
            targets: ["agentsmd"],
            agentsmd: { subprojectPath: "packages/app" },
          },
          body: "# First Subproject Rule",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "second.md",
          frontmatter: {
            root: false,
            targets: ["agentsmd"],
            globs: ["packages/app/**/*"],
            agentsmd: { subprojectPath: "auto" },
          },
          body: "# Second Subproject Rule",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);
      const composedRules = result.filter(
        (file) => file.getRelativeDirPath() === join("packages", "app"),
      );

      expect(composedRules).toHaveLength(1);
      expect(composedRules[0]?.getRelativeFilePath()).toBe("AGENTS.md");
      expect(composedRules[0]?.getFileContent()).toBe(
        "# First Subproject Rule\n\n# Second Subproject Rule",
      );
    });

    it("should derive subprojectPath from globs for loaded rules when deriveSubprojectPathFromGlobs is on", async () => {
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "api.md"),
        `---
root: false
targets: ["agentsmd"]
globs: ["packages/api/**/*"]
---
# API scoped`,
      );

      const deriving = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsmd",
        deriveSubprojectPathFromGlobs: true,
      });
      const derived = await deriving.convertRulesyncFilesToToolFiles(
        await deriving.loadRulesyncFiles(),
      );
      expect(
        derived.map((file) => join(file.getRelativeDirPath(), file.getRelativeFilePath())),
      ).toEqual([join("packages", "api", "AGENTS.md")]);

      // Off by default: the same rule stays in the modular directory.
      const plain = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });
      const kept = await plain.convertRulesyncFilesToToolFiles(await plain.loadRulesyncFiles());
      expect(
        kept.map((file) => join(file.getRelativeDirPath(), file.getRelativeFilePath())),
      ).toEqual([join(".agents", "memories", "api.md")]);
    });

    it("should not compose amp fragments that carry a globs frontmatter gate", async () => {
      // Amp gates non-root files on a leading `globs:` frontmatter block
      // (issue #2410). Concatenating two gated fragments would bury the second
      // block mid-body where Amp never reads it, so the group falls back to
      // preserve-and-warn instead of composing.
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "amp",
      });
      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "first.md",
          frontmatter: {
            root: false,
            targets: ["amp"],
            globs: ["packages/app/**/*.ts"],
            agentsmd: { subprojectPath: "packages/app" },
          },
          body: "# First Gated Rule",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "second.md",
          frontmatter: {
            root: false,
            targets: ["amp"],
            globs: ["packages/app/**/*.tsx"],
            agentsmd: { subprojectPath: "packages/app" },
          },
          body: "# Second Gated Rule",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);
      const gatedRules = result.filter(
        (file) => file.getRelativeDirPath() === join("packages", "app"),
      );

      expect(gatedRules).toHaveLength(2);
      for (const rule of gatedRules) {
        // Each file keeps exactly one frontmatter block, at the top.
        expect(rule.getFileContent().startsWith("---\n")).toBe(true);
        expect(rule.getFileContent()).not.toMatch(/\n---\nglobs:/);
      }
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("; the last one wins wherever they collide."),
      );
    });

    describe("sharesProjectRulePaths", () => {
      it.each([
        // AGENTS.md and .agents/memories/
        { otherTarget: "agentsmd", expected: true },
        // AGENTS.md (folds non-root rules into it)
        { otherTarget: "codexcli", expected: true },
        // mirrors its root rule to AGENTS.md
        { otherTarget: "rovodev", expected: true },
        // global-only, so it writes no project files even though it reuses Rovo Dev's paths
        { otherTarget: "rovo", expected: false },
        { otherTarget: "claudecode", expected: false },
        { otherTarget: "cursor", expected: false },
      ] as const)("should be $expected for amp and $otherTarget", ({ otherTarget, expected }) => {
        expect(RulesProcessor.sharesProjectRulePaths({ toolTarget: "amp", otherTarget })).toBe(
          expected,
        );
      });
    });

    describe("agentsmd with amp writing the same files", () => {
      const convert = async (toolTarget: "agentsmd" | "amp", sharesOutputRootWithAmp: boolean) => {
        const rule = (relativeFilePath: string, frontmatter: RulesyncRuleFrontmatter) =>
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath,
            frontmatter,
            body: `# ${relativeFilePath}`,
          });
        const files = await new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget,
          sharesOutputRootWithAmp,
        }).convertRulesyncFilesToToolFiles([
          rule("overview.md", { root: true, targets: ["*"] }),
          rule("ts.md", { root: false, targets: ["*"], globs: ["**/*.ts"] }),
          rule("always.md", { root: false, targets: ["*"] }),
          rule("api.md", {
            root: false,
            targets: ["*"],
            globs: ["api/**"],
            agentsmd: { subprojectPath: "api" },
          }),
          rule("not-amp.md", { root: false, targets: ["agentsmd"], globs: ["**/*.go"] }),
        ]);
        return Object.fromEntries(
          files.map((file) => [toPosixPath(file.getRelativePathFromCwd()), file.getFileContent()]),
        );
      };

      it("should give a file both write the content amp gives it", async () => {
        const { "AGENTS.md": _root, ...amp } = await convert("amp", false);
        const agentsmd = await convert("agentsmd", true);

        expect(Object.keys(amp).toSorted()).toEqual([
          ".agents/memories/always.md",
          ".agents/memories/ts.md",
          "api/AGENTS.md",
        ]);
        expect(agentsmd).toMatchObject(amp);
        expect(agentsmd[".agents/memories/ts.md"]).toContain("globs:");
        expect(agentsmd[".agents/memories/not-amp.md"]).toBe("# not-amp.md");
      });

      it.each(["agentsmd", "codexcli", "opencode", "warp"] as const)(
        "should still compose the rules %s writes to one subproject file",
        async (toolTarget) => {
          const rule = (relativeFilePath: string, frontmatter: RulesyncRuleFrontmatter) =>
            new RulesyncRule({
              outputRoot: testDir,
              relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
              relativeFilePath,
              frontmatter,
              body: `# ${relativeFilePath}`,
            });
          const api = { root: false, targets: ["*"], agentsmd: { subprojectPath: "api" } } as const;
          const files = await new RulesProcessor({
            logger,
            outputRoot: testDir,
            toolTarget,
            sharesOutputRootWithAmp: true,
          }).convertRulesyncFilesToToolFiles([
            rule("overview.md", { root: true, targets: ["*"] }),
            rule("one.md", { ...api, targets: ["*"], globs: ["api/one/**"] }),
            rule("two.md", { ...api, targets: ["*"], globs: ["api/two/**"] }),
          ]);

          const nested = files.filter(
            (file) => toPosixPath(file.getRelativePathFromCwd()) === "api/AGENTS.md",
          );
          expect(nested).toHaveLength(1);
          expect(nested[0]?.getFileContent()).toContain("# one.md");
          expect(nested[0]?.getFileContent()).toContain("# two.md");
          expect(nested[0]?.getFileContent()).not.toContain("globs:");
        },
      );

      it.each(["agentsmd", "codexcli"] as const)(
        "should read amp's gate back into globs when %s imports the file",
        async (toolTarget) => {
          await writeFileContent(join(testDir, "AGENTS.md"), "# Root\n");
          await writeFileContent(
            join(testDir, "api", "AGENTS.md"),
            '---\nglobs:\n  - "api/**/*.ts"\n---\n# API\n',
          );
          await writeFileContent(
            join(testDir, ".agents", "memories", "ts.md"),
            '---\nglobs:\n  - "**/*.ts"\n---\n# TS\n',
          );
          const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget });
          const imported = await processor.convertToolFilesToRulesyncFiles(
            await processor.loadToolFiles(),
          );
          const gates = Object.fromEntries(
            imported
              .filter((file): file is RulesyncRule => file instanceof RulesyncRule)
              .map((file) => [
                file.getRelativeFilePath(),
                { globs: file.getFrontmatter().globs, body: file.getBody().trim() },
              ]),
          );

          expect(gates["api.md"]).toEqual({ globs: ["api/**/*.ts"], body: "# API" });
          if (toolTarget === "agentsmd") {
            expect(gates["ts.md"]).toEqual({ globs: ["**/*.ts"], body: "# TS" });
          }
        },
      );

      it.each([
        ["a glob outside the folder", 'globs:\n  - "**/*.ts"'],
        ["a glob that leaves the folder", 'globs:\n  - "api/../**/*.ts"'],
        ["another key", 'globs:\n  - "api/**/*.ts"\nowner: team-a'],
        ["no glob", "globs: []"],
      ])("should import hand-written frontmatter with %s as content", async (_, frontmatter) => {
        const content = `---\n${frontmatter}\n---\n# API\n`;
        await writeFileContent(join(testDir, "AGENTS.md"), "# Root\n");
        await writeFileContent(join(testDir, "api", "AGENTS.md"), content);
        await writeFileContent(join(testDir, ".agents", "memories", "ts.md"), content);
        const isOwnGate = frontmatter.startsWith("globs:\n") && !frontmatter.includes("owner");

        for (const toolTarget of ["agentsmd", "codexcli"] as const) {
          const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget });
          const imported = (
            await processor.convertToolFilesToRulesyncFiles(await processor.loadToolFiles())
          ).filter((file): file is RulesyncRule => file instanceof RulesyncRule);
          const rule = (name: string) =>
            imported.find((file) => file.getRelativeFilePath() === name);

          expect(rule("api.md")?.getFrontmatter().globs).toEqual(["api/**/*"]);
          expect(rule("api.md")?.getBody().trim()).toBe(content.trim());
          if (toolTarget === "agentsmd" && !isOwnGate) {
            expect(rule("ts.md")?.getFrontmatter().globs).toEqual([]);
            expect(rule("ts.md")?.getBody().trim()).toBe(content.trim());
          }
        }
      });

      it("should keep the plain content without amp", async () => {
        const agentsmd = await convert("agentsmd", false);

        expect(agentsmd[".agents/memories/ts.md"]).toBe("# ts.md");
      });
    });

    describe("amp with claudecode writing .claude/rules/ into the same output root", () => {
      // Amp also reads `.claude/rules/` at the workspace root, so a rule the
      // claudecode target writes there must not be referenced a second time.
      // https://ampcode.com/docs/customize/agents-md
      const buildRule = (
        relativeFilePath: string,
        frontmatter: RulesyncRuleFrontmatter,
        body = `# ${relativeFilePath}`,
      ) =>
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath,
          frontmatter,
          body,
        });
      const buildRules = () => [
        buildRule("overview.md", { root: true, targets: ["*"] }, "# Root"),
        buildRule("ts.md", { root: false, targets: ["*"], globs: ["**/*.ts"] }),
        buildRule("always.md", { root: false, targets: ["amp", "claudecode"] }),
        buildRule("amp-only.md", { root: false, targets: ["amp"] }),
        buildRule("loop.md", { root: false, targets: ["*"], claudecode: { channel: "loop" } }),
        buildRule(join("sub", "nested.md"), { root: false, targets: ["*"] }),
      ];
      const outputPaths = (
        files: { getRelativeDirPath(): string; getRelativeFilePath(): string }[],
      ) => files.map((file) => join(file.getRelativeDirPath(), file.getRelativeFilePath()));
      const rootContent = (files: { isRoot?(): boolean; getFileContent(): string }[]) =>
        files.find((file) => file instanceof ToolRule && file.isRoot())?.getFileContent() ?? "";

      it("should leave the rules claudecode writes to .claude/rules/ out of .agents/memories/ and AGENTS.md", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "amp",
          claudecodeRulesCoTarget: {},
        });

        const result = await processor.convertRulesyncFilesToToolFiles(buildRules());

        // Claude Code-only surfaces (a loop rule), rules claudecode does not
        // target, and rules in a subdirectory keep Amp's own copy.
        expect(outputPaths(result).toSorted()).toEqual(
          [
            "AGENTS.md",
            join(".agents", "memories", "amp-only.md"),
            join(".agents", "memories", "loop.md"),
            join(".agents", "memories", "sub", "nested.md"),
          ].toSorted(),
        );
        const root = rootContent(result);
        expect(root).not.toContain("ts.md");
        expect(root).not.toContain("always.md");
        expect(root).toContain("@.agents/memories/amp-only.md");
        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining(
            "amp also reads the claudecode target's .claude/rules/, so 2 non-root rule(s)",
          ),
        );
      });

      it("should go by the files on disk when claudecode is not part of the run", async () => {
        const claudecodeFiles = await new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
        }).convertRulesyncFilesToToolFiles(buildRules());
        const ts = claudecodeFiles.find((file) => file.getRelativeFilePath() === "ts.md");
        await writeFileContent(ts!.getFilePath(), addTrailingNewline(ts!.getFileContent()));
        // Another content than claudecode would write now, so Amp cannot rely on it.
        await writeFileContent(join(testDir, ".claude", "rules", "always.md"), "# Old\n");

        const result = await new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "amp",
          claudecodeRulesCoTarget: { onlyFilesOnDisk: true },
        }).convertRulesyncFilesToToolFiles(buildRules());

        expect(outputPaths(result)).not.toContain(join(".agents", "memories", "ts.md"));
        expect(outputPaths(result)).toContain(join(".agents", "memories", "always.md"));
        expect(rootContent(result)).toContain("@.agents/memories/always.md");
      });

      it("should keep a rule claudecode's include option leaves out", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "amp",
          claudecodeRulesCoTarget: { featureOptions: { include: ["overview", "always"] } },
        });

        const result = await processor.convertRulesyncFilesToToolFiles(buildRules());

        expect(outputPaths(result)).toContain(join(".agents", "memories", "ts.md"));
        expect(outputPaths(result)).not.toContain(join(".agents", "memories", "always.md"));
      });

      it("should keep every rule when claudecode does not write rules into the output root", async () => {
        const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "amp" });

        const result = await processor.convertRulesyncFilesToToolFiles(buildRules());

        expect(outputPaths(result)).toContain(join(".agents", "memories", "ts.md"));
        expect(outputPaths(result)).toContain(join(".agents", "memories", "always.md"));
        expect(logger.info).not.toHaveBeenCalledWith(
          expect.stringContaining("also reads the claudecode target's .claude/rules/"),
        );
      });

      it("should keep a rule whose claudecode.paths gates claudecode's file differently", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "amp",
          claudecodeRulesCoTarget: {},
        });

        const result = await processor.convertRulesyncFilesToToolFiles([
          buildRule("overview.md", { root: true, targets: ["*"] }, "# Root"),
          buildRule("ts.md", {
            root: false,
            targets: ["*"],
            globs: ["**/*.ts"],
            claudecode: { paths: ["src/**/*.ts"] },
          }),
        ]);

        expect(outputPaths(result)).toContain(join(".agents", "memories", "ts.md"));
      });

      it("should not change a target whose tool does not read .claude/rules/", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "agentsmd",
          claudecodeRulesCoTarget: {},
        });

        const result = await processor.convertRulesyncFilesToToolFiles(buildRules());

        expect(outputPaths(result)).toContain(join(".agents", "memories", "ts.md"));
      });
    });

    it("should register Takt policy facets in assistant.init_files of the project config", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "takt",
      });
      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "style.md",
          frontmatter: { targets: ["takt"] },
          body: "# Style",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "report.md",
          frontmatter: { targets: ["takt"], takt: { facet: "output-contracts" } },
          body: "# Report",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      const config = result.find((file) => file instanceof TaktAssistantInitFiles);
      expect(config?.getFileContent()).toBe(
        "assistant:\n  init_files:\n    - .takt/facets/policies/style.md\n",
      );
    });

    it("should reject Takt rules with the same overridden output name", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "takt",
      });
      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "first.md",
          frontmatter: {
            root: true,
            targets: ["takt"],
            takt: { name: "same", extends: "base-one" },
          },
          body: "# First Takt Rule",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "second.md",
          frontmatter: {
            root: true,
            targets: ["takt"],
            takt: { name: "same", extends: "base-two" },
          },
          body: "# Second Takt Rule",
        }),
      ];

      await expect(processor.convertRulesyncFilesToToolFiles(rulesyncRules)).rejects.toThrow(
        `Multiple generated rules resolve to output path '${join(".takt", "facets", "policies", "same.md")}' for target 'takt', but this target cannot safely compose a collision involving a root rule. Source rules: ${join(RULESYNC_RULES_RELATIVE_DIR_PATH, "first.md")}, ${join(RULESYNC_RULES_RELATIVE_DIR_PATH, "second.md")}`,
      );
    });

    it.each([
      {
        toolTarget: "cursor",
        expectedPaths: [
          join(".cursor", "rules", "overview.mdc"),
          join(".cursor", "rules", "API.mdc"),
          join(".cursor", "rules", "api.mdc"),
        ],
      },
      {
        toolTarget: "claudecode",
        expectedPaths: [
          "CLAUDE.md",
          join(".claude", "rules", "API.md"),
          join(".claude", "rules", "api.md"),
        ],
      },
    ] as const)(
      "should preserve unrelated $toolTarget output paths that differ only by case",
      async ({ toolTarget, expectedPaths }) => {
        const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget });
        const rulesyncRules = [
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "overview.md",
            frontmatter: { root: true, targets: [toolTarget] },
            body: "# Overview",
          }),
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "API.md",
            frontmatter: {
              root: false,
              targets: [toolTarget],
              description: "Uppercase API rule",
              globs: ["**/*"],
            },
            body: "# Uppercase API",
          }),
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "api.md",
            frontmatter: {
              root: false,
              targets: [toolTarget],
              description: "Lowercase API rule",
              globs: ["src/**/*"],
            },
            body: "# Lowercase API",
          }),
        ];

        const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);
        const outputPaths = result.map((rule) =>
          join(rule.getRelativeDirPath(), rule.getRelativeFilePath()),
        );

        expect(outputPaths).toEqual(expectedPaths);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            "(compared case-insensitively, as on macOS and Windows); the last one wins wherever they collide.",
          ),
        );
      },
    );
  });

  describe("RulesProcessor with global flag", () => {
    describe("convertRulesyncFilesToToolFiles in global mode", () => {
      it("should convert using global paths when global=true for codexcli", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "codexcli",
          global: true,
        });

        const rulesyncRules = [
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "root.md",
            frontmatter: {
              root: true,
              targets: ["*"],
            },
            body: "# Global Root Rule",
          }),
        ];

        const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

        expect(result).toHaveLength(1);
        const codexcliRule = result[0];
        expect(codexcliRule?.getRelativeDirPath()).toBe(".codex");
        expect(codexcliRule?.getRelativeFilePath()).toBe("AGENTS.md");
      });

      it("should use regular paths when global=false", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          global: false,
        });

        const rulesyncRules = [
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "root.md",
            frontmatter: {
              root: true,
              targets: ["*"],
            },
            body: "# Regular Root Rule",
          }),
        ];

        const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

        expect(result).toHaveLength(1);
        expect(result[0]).toBeInstanceOf(ClaudecodeRule);
        // Modular rules use project root directory for root file
        expect(result[0]?.getRelativeDirPath()).toBe(".");
        expect(result[0]?.getRelativeFilePath()).toBe("CLAUDE.md");
      });
    });
  });

  describe("codexcli project instruction budget", () => {
    const budgetWarnings = () =>
      logger.warn.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes("project_doc_max_bytes"));

    const rule = ({
      name,
      body,
      root = false,
      subprojectPath,
    }: {
      name: string;
      body: string;
      root?: boolean;
      subprojectPath?: string;
    }) =>
      new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: name,
        frontmatter: {
          root,
          targets: ["*"],
          ...(subprojectPath ? { agentsmd: { subprojectPath } } : {}),
        },
        body,
      });

    it("should warn when the folded root AGENTS.md exceeds 32 KiB", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(20000), root: true }),
        rule({ name: "svc1.md", body: "b".repeat(20000) }),
      ]);

      const warnings = budgetWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("root instruction file (AGENTS.md) is 40003 bytes");
      expect(warnings[0]).toContain("32768");
    });

    it("should not warn when the written root AGENTS.md is exactly 32 KiB", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      // The writer appends a trailing newline, so this writes 32,768 bytes.
      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(32767), root: true }),
      ]);

      expect(budgetWarnings()).toHaveLength(0);
    });

    it("should warn at one byte over 32 KiB", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(32768), root: true }),
      ]);

      expect(budgetWarnings()).toHaveLength(1);
    });

    it("should measure the budget in UTF-8 bytes, not characters", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      // 11,000 characters, but 33,000 bytes (plus the trailing newline): each
      // character is 3 bytes in UTF-8.
      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "\u3042".repeat(11000), root: true }),
      ]);

      const warnings = budgetWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("33001 bytes");
    });

    it("should not warn in global mode, where the personal AGENTS.md is outside the project budget", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codexcli",
        global: true,
      });

      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(40000), root: true }),
      ]);

      expect(budgetWarnings()).toHaveLength(0);
    });

    it("should emit a directory-scoped rule as a nested AGENTS.md instead of folding it", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      const result = await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(20000), root: true }),
        rule({ name: "svc1.md", body: "b".repeat(20000), subprojectPath: "services/svc1" }),
      ]);

      const paths = result.map((file) =>
        join(file.getRelativeDirPath(), file.getRelativeFilePath()),
      );
      expect(paths).toEqual(["AGENTS.md", join("services", "svc1", "AGENTS.md")]);
      expect(result[0]?.getFileContent()).toBe("a".repeat(20000));
    });

    it("should warn about a nested chain whose files together exceed 32 KiB", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(20000), root: true }),
        rule({ name: "svc1.md", body: "b".repeat(20000), subprojectPath: "services/svc1" }),
        rule({ name: "svc2.md", body: "c".repeat(1000), subprojectPath: "services/svc2" }),
      ]);

      const warnings = budgetWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("'services/svc1'");
      expect(warnings[0]).toContain("AGENTS.md, services/svc1/AGENTS.md");
      expect(warnings[0]).toContain("40002 bytes");
    });

    it("should treat a trailing slash in subprojectPath as the same directory", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(20000), root: true }),
        rule({ name: "svc1.md", body: "b".repeat(20000), subprojectPath: "services/svc1/" }),
      ]);

      const warnings = budgetWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("'services/svc1'");
      expect(warnings[0]).toContain("40002 bytes");
    });

    it("should name the output root when it is not the current directory", async () => {
      const outputRoot = join(testDir, "packages", "app");
      const processor = new RulesProcessor({ logger, outputRoot, toolTarget: "codexcli" });

      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(40000), root: true }),
      ]);

      const warnings = budgetWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`under '${outputRoot}'`);
    });

    it("should report a nested chain once, at its shallowest over-budget directory", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(20000), root: true }),
        rule({ name: "svc1.md", body: "b".repeat(20000), subprojectPath: "services/svc1" }),
        rule({ name: "svc1-api.md", body: "c".repeat(100), subprojectPath: "services/svc1/api" }),
      ]);

      const warnings = budgetWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("'services/svc1'");
    });

    it("should sum every file on a grandchild chain", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(12000), root: true }),
        rule({ name: "svc1.md", body: "b".repeat(12000), subprojectPath: "services/svc1" }),
        rule({ name: "svc1-api.md", body: "c".repeat(12000), subprojectPath: "services/svc1/api" }),
      ]);

      const warnings = budgetWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("'services/svc1/api'");
      expect(warnings[0]).toContain(
        "AGENTS.md, services/svc1/AGENTS.md, services/svc1/api/AGENTS.md",
      );
      expect(warnings[0]).toContain("36003 bytes");
    });

    it("should count the language block appended to the root file", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codexcli",
        language: "ja",
      });

      // Fits on its own; the appended language block pushes it over.
      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(32767), root: true }),
      ]);

      expect(budgetWarnings()).toHaveLength(1);
    });

    it("should name the default limit when .codex/config.toml does not raise it", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(40000), root: true }),
      ]);

      const warnings = budgetWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("over the 32768-byte default limit");
      expect(warnings[0]).toContain("only if the project is trusted");
      expect(warnings[0]).toContain(
        "ignore this warning if you already raised `project_doc_max_bytes` there",
      );
    });

    it("should use project_doc_max_bytes from .codex/config.toml as the budget", async () => {
      await writeFileContent(
        join(testDir, ".codex", "config.toml"),
        'model = "gpt-5"\nproject_doc_max_bytes = 131072\n',
      );
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(40000), root: true }),
        rule({ name: "svc1.md", body: "b".repeat(40000), subprojectPath: "services/svc1" }),
      ]);

      expect(budgetWarnings()).toHaveLength(0);
    });

    it("should warn against the configured budget and name where it came from", async () => {
      await writeFileContent(
        join(testDir, ".codex", "config.toml"),
        "project_doc_max_bytes = 50000\n",
      );
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(60000), root: true }),
      ]);

      const warnings = budgetWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(
        "over the 50000-byte limit set by `project_doc_max_bytes` in `.codex/config.toml` (honored only if the project is trusted)",
      );
      expect(warnings[0]).not.toContain("~/.codex/config.toml");
    });

    it("should say project docs are disabled when project_doc_max_bytes is 0", async () => {
      await writeFileContent(join(testDir, ".codex", "config.toml"), "project_doc_max_bytes = 0\n");
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "small", root: true }),
        rule({ name: "svc1.md", body: "b".repeat(40000), subprojectPath: "services/svc1" }),
      ]);

      const warnings = budgetWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(
        "`project_doc_max_bytes` in `.codex/config.toml` (honored only if the project is trusted) is set to 0",
      );
      expect(warnings[0]).toContain("disables codexcli's project instruction files");
      expect(warnings[0]).toContain("AGENTS.md, services/svc1/AGENTS.md will not be loaded");
      expect(warnings[0]).not.toContain("byte default limit");
    });

    it("should not warn when project_doc_max_bytes is 0 and no rule is generated", async () => {
      await writeFileContent(join(testDir, ".codex", "config.toml"), "project_doc_max_bytes = 0\n");
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      await processor.convertRulesyncFilesToToolFiles([]);

      expect(budgetWarnings()).toHaveLength(0);
    });

    it("should read the configured budget from the output root's .codex/config.toml", async () => {
      const outputRoot = join(testDir, "packages", "app");
      await writeFileContent(
        join(outputRoot, ".codex", "config.toml"),
        "project_doc_max_bytes = 131072\n",
      );
      const processor = new RulesProcessor({ logger, outputRoot, toolTarget: "codexcli" });

      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(40000), root: true }),
      ]);

      expect(budgetWarnings()).toHaveLength(0);
    });

    it("should not warn for targets without an instruction budget", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "pool" });

      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(40000), root: true }),
      ]);

      expect(budgetWarnings()).toHaveLength(0);
    });
  });

  describe("kimi-code-plugin SYSTEM.md size limit", () => {
    const sizeWarnings = () =>
      logger.warn.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes("systemPromptPath"));

    const rule = ({ name, body, root = false }: { name: string; body: string; root?: boolean }) =>
      new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: name,
        frontmatter: { root, targets: ["*"] },
        body,
      });

    it("should warn when the folded SYSTEM.md exceeds 32 KiB", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "kimi-code-plugin",
      });

      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(20000), root: true }),
        rule({ name: "style.md", body: "b".repeat(20000) }),
      ]);

      const warnings = sizeWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("root instruction file (SYSTEM.md)");
      expect(warnings[0]).toContain("32768");
    });

    it("should not warn when the written SYSTEM.md is exactly 32 KiB", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "kimi-code-plugin",
      });

      // The writer appends a trailing newline, so this writes 32,768 bytes.
      await processor.convertRulesyncFilesToToolFiles([
        rule({ name: "overview.md", body: "a".repeat(32767), root: true }),
      ]);

      expect(sizeWarnings()).toHaveLength(0);
    });
  });

  describe("reasonix nested instruction files", () => {
    it("should import nested REASONIX.md files alongside the root", async () => {
      await writeFileContent(join(testDir, "REASONIX.md"), "# Root");
      await writeFileContent(join(testDir, "packages", "api", "REASONIX.md"), "# API");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "reasonix" });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      const names = rulesyncFiles.map((file) => file.getRelativeFilePath());
      expect(names).toContain("packages-api-reasonix.md");
    });

    it("should emit a subprojectPath rule as a nested file instead of folding it", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
        `---\nroot: true\ntargets: ["reasonix"]\nglobs: ["**/*"]\n---\n# Root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "api.md"),
        `---\nroot: false\ntargets: ["reasonix"]\nglobs: ["packages/api/**/*"]\nagentsmd:\n  subprojectPath: "packages/api"\n---\n# API scoped`,
      );

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "reasonix" });
      const toolFiles = await processor.convertRulesyncFilesToToolFiles(
        await processor.loadRulesyncFiles(),
      );

      const paths = toolFiles.map((file) =>
        join(file.getRelativeDirPath(), file.getRelativeFilePath()),
      );
      expect(paths).toContain(join("packages", "api", "REASONIX.md"));
      const root = toolFiles.find(
        (file) => file.getRelativeDirPath() === "." && file.getRelativeFilePath() === "REASONIX.md",
      );
      expect(root?.getFileContent()).not.toContain("# API scoped");
    });
  });

  describe("localRoot import round-trip", () => {
    it("should import CLAUDE.local.md as a localRoot rulesync rule for claudecode", async () => {
      await writeFileContent(join(testDir, "CLAUDE.md"), "# Root");
      await writeFileContent(join(testDir, "CLAUDE.local.md"), "# Personal local rules");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      const localRule = findLocalRule(rulesyncFiles, "CLAUDE.local.md");
      expect(localRule).toBeInstanceOf(RulesyncRule);
      const frontmatter = (localRule as RulesyncRule).getFrontmatter();
      expect(frontmatter.localRoot).toBe(true);
      expect(frontmatter.root).toBe(false);
      // Scoped to the importing tool: a wildcard would spread the personal
      // content into other tools' committed root files on the next generate.
      expect(frontmatter.targets).toEqual(["claudecode"]);
      expect((localRule as RulesyncRule).getBody().trim()).toBe("# Personal local rules");
    });

    it("should import CLAUDE.local.md scoped to claudecode-legacy for claudecode-legacy", async () => {
      await writeFileContent(join(testDir, "CLAUDE.md"), "# Root");
      await writeFileContent(join(testDir, "CLAUDE.local.md"), "# Personal local rules");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode-legacy",
      });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      const localRule = findLocalRule(rulesyncFiles, "CLAUDE.local.md");
      expect(localRule).toBeInstanceOf(RulesyncRule);
      const frontmatter = (localRule as RulesyncRule).getFrontmatter();
      expect(frontmatter.localRoot).toBe(true);
      expect(frontmatter.targets).toEqual(["claudecode-legacy"]);
    });

    it("should keep generate working after importing local files from multiple tools", async () => {
      // Import from claudecode and qwencode into the same .rulesync/rules/
      // directory, then run the per-target validation that generate performs.
      // With per-tool targets each target sees exactly one localRoot rule; a
      // wildcard would make every generate throw "Multiple localRoot rules".
      await writeFileContent(join(testDir, "CLAUDE.md"), "# Root");
      await writeFileContent(join(testDir, "CLAUDE.local.md"), "# Claude personal");
      await writeFileContent(join(testDir, "QWEN.md"), "# Root");
      await ensureDir(join(testDir, ".qwen"));
      await writeFileContent(join(testDir, ".qwen", "QWEN.local.md"), "# Qwen personal");

      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      for (const toolTarget of ["claudecode", "qwencode"] as const) {
        const importProcessor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget });
        const rulesyncFiles = await importProcessor.convertToolFilesToRulesyncFiles(
          await importProcessor.loadToolFiles(),
        );
        for (const rulesyncFile of rulesyncFiles) {
          await writeFileContent(
            join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, rulesyncFile.getRelativeFilePath()),
            rulesyncFile.getFileContent(),
          );
        }
      }

      for (const toolTarget of ["claudecode", "qwencode"] as const) {
        const generateProcessor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget });
        const loaded = await generateProcessor.loadRulesyncFiles();
        expect(loaded.length).toBeGreaterThan(0);
      }
    });

    it("should import .qwen/QWEN.local.md as a localRoot rulesync rule for qwencode", async () => {
      await writeFileContent(join(testDir, "QWEN.md"), "# Root");
      await ensureDir(join(testDir, ".qwen"));
      await writeFileContent(join(testDir, ".qwen", "QWEN.local.md"), "# Personal qwen rules");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "qwencode",
      });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      const localRule = findLocalRule(rulesyncFiles, "QWEN.local.md");
      expect(localRule).toBeInstanceOf(RulesyncRule);
      const frontmatter = (localRule as RulesyncRule).getFrontmatter();
      expect(frontmatter.localRoot).toBe(true);
      expect(frontmatter.root).toBe(false);
      expect((localRule as RulesyncRule).getBody().trim()).toBe("# Personal qwen rules");
    });

    it("should import AGENTS.local.md as a localRoot rulesync rule for rovodev", async () => {
      await ensureDir(join(testDir, ".rovodev"));
      await writeFileContent(join(testDir, ".rovodev", "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "AGENTS.local.md"), "# Personal rovodev rules");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "rovodev" });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      const localRule = findLocalRule(rulesyncFiles, "AGENTS.local.md");
      expect(localRule).toBeInstanceOf(RulesyncRule);
      const frontmatter = (localRule as RulesyncRule).getFrontmatter();
      expect(frontmatter.localRoot).toBe(true);
      expect(frontmatter.root).toBe(false);
      expect((localRule as RulesyncRule).getBody().trim()).toBe("# Personal rovodev rules");
    });

    it("should import AGENTS.local.md as a localRoot rulesync rule for roo", async () => {
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "AGENTS.local.md"), "# Personal roo rules");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "roo" });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      const localRule = findLocalRule(rulesyncFiles, "AGENTS.local.md");
      expect(localRule).toBeInstanceOf(RulesyncRule);
      expect((localRule as RulesyncRule).getFrontmatter().localRoot).toBe(true);
    });

    it("should import AGENTS.local.md as a localRoot rulesync rule for zoocode (issue #2596)", async () => {
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "AGENTS.local.md"), "# Personal zoocode rules");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "zoocode" });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      const localRule = findLocalRule(rulesyncFiles, "AGENTS.local.md");
      expect(localRule).toBeInstanceOf(RulesyncRule);
      expect((localRule as RulesyncRule).getFrontmatter().localRoot).toBe(true);
    });

    it("should import AGENTS.local.md as a localRoot rulesync rule for devin (issue #2688)", async () => {
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "AGENTS.local.md"), "# Personal devin rules");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "devin" });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      const localRule = findLocalRule(rulesyncFiles, "AGENTS.local.md");
      expect(localRule).toBeInstanceOf(RulesyncRule);
      expect((localRule as RulesyncRule).getFrontmatter().localRoot).toBe(true);
    });

    it("should import AGENTS.local.md as a localRoot rulesync rule for dsh (issue #3526)", async () => {
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "AGENTS.local.md"), "# Personal dsh rules");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "dsh" });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      const localRule = findLocalRule(rulesyncFiles, "AGENTS.local.md");
      expect(localRule).toBeInstanceOf(RulesyncRule);
      expect((localRule as RulesyncRule).getFrontmatter().localRoot).toBe(true);
      expect((localRule as RulesyncRule).getFrontmatter().targets).toEqual(["dsh"]);
      expect((localRule as RulesyncRule).getBody()).toBe("# Personal dsh rules");
    });

    it("should round-trip the dsh AGENTS.local.md through import and generate (issue #3526)", async () => {
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "AGENTS.local.md"), "# Personal dsh rules");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "dsh" });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );
      const regenerated = await processor.convertRulesyncFilesToToolFiles(rulesyncFiles);

      const localFile = regenerated.find((r) => r.getRelativeFilePath() === "AGENTS.local.md");
      expect(localFile?.getRelativeDirPath()).toBe(".");
      expect(localFile?.getFileContent().trim()).toBe("# Personal dsh rules");
      const rootFile = regenerated.find((r) => r.getRelativeFilePath() === "AGENTS.md");
      expect(rootFile?.getFileContent()).toContain("# Root");
      expect(rootFile?.getFileContent()).not.toContain("# Personal dsh rules");
    });

    it("should list the dsh AGENTS.local.md as a deletion candidate (issue #3526)", async () => {
      await writeFileContent(join(testDir, "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "AGENTS.local.md"), "# Personal dsh rules");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "dsh" });
      const forDeletion = await processor.loadToolFiles({ forDeletion: true });
      const deletionPaths = forDeletion.map((file) =>
        join(file.getRelativeDirPath(), file.getRelativeFilePath()),
      );
      expect(deletionPaths).toContain("AGENTS.local.md");
    });

    it("should import REASONIX.local.md as a localRoot rulesync rule for reasonix", async () => {
      await writeFileContent(join(testDir, "REASONIX.md"), "# Root");
      await writeFileContent(join(testDir, "REASONIX.local.md"), "# Personal reasonix rules");

      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "reasonix" });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      const localRule = findLocalRule(rulesyncFiles, "REASONIX.local.md");
      expect(localRule).toBeInstanceOf(RulesyncRule);
      expect((localRule as RulesyncRule).getFrontmatter().localRoot).toBe(true);
      expect((localRule as RulesyncRule).getFrontmatter().targets).toEqual(["reasonix"]);
    });

    it("should import .claude/CLAUDE.local.md from the alternative root directory", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "CLAUDE.md"), "# Root");
      await writeFileContent(join(testDir, ".claude", "CLAUDE.local.md"), "# Local from .claude");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      const localRule = findLocalRule(rulesyncFiles, "CLAUDE.local.md");
      expect(localRule).toBeInstanceOf(RulesyncRule);
      expect((localRule as RulesyncRule).getBody().trim()).toBe("# Local from .claude");
    });

    it("should drop the source tool's local file when converting to another tool", async () => {
      // convert (tool → tool) shares this import path. The imported localRoot
      // rule targets the source tool only, so the destination tool must not
      // fold the personal content into its own (possibly committed) files.
      await writeFileContent(join(testDir, "CLAUDE.md"), "# Root");
      await writeFileContent(join(testDir, "CLAUDE.local.md"), "# Claude personal");

      const sourceProcessor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });
      const rulesyncFiles = await sourceProcessor.convertToolFilesToRulesyncFiles(
        await sourceProcessor.loadToolFiles(),
      );
      expect(findLocalRule(rulesyncFiles, "CLAUDE.local.md")).toBeInstanceOf(RulesyncRule);

      const destProcessor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "qwencode",
      });
      const toolFiles = await destProcessor.convertRulesyncFilesToToolFiles(rulesyncFiles);

      const fileContents = toolFiles.map((file) => file.getFileContent()).join("\n");
      expect(toolFiles.some((file) => file.getRelativeFilePath() === "QWEN.local.md")).toBe(false);
      expect(fileContents).not.toContain("# Claude personal");
    });

    it("should NOT import CLAUDE.local.md in global mode", async () => {
      await ensureDir(join(testDir, ".claude"));
      await writeFileContent(join(testDir, ".claude", "CLAUDE.md"), "# Root");
      await writeFileContent(join(testDir, "CLAUDE.local.md"), "# Local");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });
      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      expect(findLocalRule(rulesyncFiles, "CLAUDE.local.md")).toBeUndefined();
    });
  });

  describe("localRoot validation", () => {
    it("should throw error when multiple localRoot rules exist", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
        `---
root: true
targets: ["*"]
---
# Root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "local1.md"),
        `---
localRoot: true
targets: ["*"]
---
# Local 1`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "local2.md"),
        `---
localRoot: true
targets: ["*"]
---
# Local 2`,
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      await expect(processor.loadRulesyncFiles()).rejects.toThrow("Multiple localRoot rules found");
    });

    it("should throw error when localRoot exists without root rule", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "local.md"),
        `---
localRoot: true
targets: ["*"]
---
# Local without root`,
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      await expect(processor.loadRulesyncFiles()).rejects.toThrow(
        "localRoot: true requires a root: true rule to exist",
      );
    });

    it("should warn and ignore localRoot in global mode", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
        `---
root: true
targets: ["*"]
---
# Root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "local.md"),
        `---
localRoot: true
targets: ["*"]
---
# Local`,
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });

      const result = await processor.loadRulesyncFiles();

      // Should only return root rule, ignoring localRoot
      expect(result).toHaveLength(1);
      const rulesyncRule = result[0] as RulesyncRule;
      expect(rulesyncRule.getFrontmatter().root).toBe(true);
    });

    it("should load rulesync files from cwd even when outputRoot is different (global mode)", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
        `---
root: true
targets: ["*"]
---
# Root rule`,
      );

      // Use a different outputRoot to simulate global mode (outputRoot = homeDir)
      const differentOutputRoot = join(testDir, "fake-home");
      await ensureDir(differentOutputRoot);

      const processor = new RulesProcessor({
        logger,
        outputRoot: differentOutputRoot,
        toolTarget: "claudecode",
        global: true,
      });

      const result = await processor.loadRulesyncFiles();
      expect(result).toHaveLength(1);
      const rulesyncRule = result[0] as RulesyncRule;
      expect(rulesyncRule.getFrontmatter().root).toBe(true);
    });
  });

  describe("localRoot content generation", () => {
    it("should generate CLAUDE.local.md for claudecode", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: {
            root: true,
            targets: ["*"],
          },
          body: "# Root content",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: {
            localRoot: true,
            targets: ["*"],
          },
          body: "# Local content",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // Should generate both root and local rules
      expect(result).toHaveLength(2);

      const rootRule = result.find(
        (r) => r instanceof ClaudecodeRule && r.getRelativeFilePath() === "CLAUDE.md",
      );
      const localRule = result.find(
        (r) => r instanceof ClaudecodeRule && r.getRelativeFilePath() === "CLAUDE.local.md",
      );

      expect(rootRule).toBeDefined();
      expect(localRule).toBeDefined();
      expect(localRule?.getRelativeDirPath()).toBe(".");
      expect(localRule?.getFileContent()).toBe("# Local content");
    });

    it("should generate CLAUDE.local.md for claudecode-legacy", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode-legacy",
      });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: {
            root: true,
            targets: ["*"],
          },
          body: "# Root content",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: {
            localRoot: true,
            targets: ["*"],
          },
          body: "# Local content",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // Should generate both root and local rules
      expect(result).toHaveLength(2);

      const rootRule = result.find(
        (r) => r instanceof ClaudecodeLegacyRule && r.getRelativeFilePath() === "CLAUDE.md",
      );
      const localRule = result.find(
        (r) => r instanceof ClaudecodeLegacyRule && r.getRelativeFilePath() === "CLAUDE.local.md",
      );

      expect(rootRule).toBeDefined();
      expect(localRule).toBeDefined();
      expect(localRule?.getRelativeDirPath()).toBe(".");
      expect(localRule?.getFileContent()).toBe("# Local content");
    });

    it("should write .rovodev/AGENTS.md and mirror ./AGENTS.md for rovodev project mode", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "rovodev" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: {
            root: true,
            targets: ["rovodev"],
          },
          body: "# Rovodev root",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      const primary = result.find(
        (r) =>
          r instanceof RovodevRule &&
          r.getRelativeDirPath() === ".rovodev" &&
          r.getRelativeFilePath() === "AGENTS.md",
      );
      const mirror = result.find(
        (r) =>
          r instanceof RovodevRule &&
          r.getRelativeDirPath() === "." &&
          r.getRelativeFilePath() === "AGENTS.md",
      );

      expect(primary).toBeDefined();
      expect(mirror).toBeDefined();
      expect(mirror?.getFileContent()).toBe(primary?.getFileContent());
      expect(mirror?.getFileContent()).toContain("# Rovodev root");
    });

    it("should generate AGENTS.local.md for rovodev localRoot rule", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "rovodev" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: {
            root: true,
            targets: ["rovodev"],
          },
          body: "# Root",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: {
            localRoot: true,
            targets: ["rovodev"],
          },
          body: "# Local memory",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      const localRule = result.find(
        (r) => r instanceof RovodevRule && r.getRelativeFilePath() === "AGENTS.local.md",
      );
      expect(localRule).toBeDefined();
      expect(localRule?.getFileContent()).toBe("# Local memory");
      expect(localRule?.getRelativeDirPath()).toBe(".");
    });

    it("should generate AGENTS.local.md for roo localRoot rule (issue #2409)", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "roo" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { root: true, targets: ["roo"] },
          body: "# Root",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: { localRoot: true, targets: ["roo"] },
          body: "# Local overrides",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // Roo loads AGENTS.local.md for personal, gitignored overrides — the
      // localRoot rule must get its own file, not be folded into AGENTS.md.
      const localRule = result.find((r) => r.getRelativeFilePath() === "AGENTS.local.md");
      expect(localRule).toBeDefined();
      expect(localRule?.getFileContent()).toBe("# Local overrides");
      const rootRule = result.find((r) => r.getRelativeFilePath() === "AGENTS.md");
      expect(rootRule?.getFileContent()).not.toContain("# Local overrides");
    });

    it.each(["roo", "zoocode"] as const)(
      "should generate the same AGENTS.local.md for %s (issue #2596)",
      async (toolTarget) => {
        const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget });

        const rulesyncRules = [
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "root.md",
            frontmatter: { root: true, targets: ["*"] },
            body: "# Root",
          }),
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "local.md",
            frontmatter: { localRoot: true, targets: ["*"] },
            body: "# Local overrides",
          }),
        ];

        const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

        // `ZoocodeRule extends RooRule`, so the local-root dispatch must be
        // subclass-aware; a strict class-identity check silently produced no
        // AGENTS.local.md for zoocode while the target declared support for it.
        const localRule = result.find((r) => r.getRelativeFilePath() === "AGENTS.local.md");
        expect(localRule).toBeDefined();
        expect(localRule?.getFileContent()).toBe("# Local overrides");
        expect(
          result.find((r) => r.getRelativeFilePath() === "AGENTS.md")?.getFileContent(),
        ).not.toContain("# Local overrides");
      },
    );

    it("should generate AGENTS.local.md for devin instead of folding it into AGENTS.md (issue #2688)", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "devin" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { root: true, targets: ["devin"] },
          body: "# Root",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: { localRoot: true, targets: ["devin"] },
          body: "# Personal overrides",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      const localRule = result.find((r) => r.getRelativeFilePath() === "AGENTS.local.md");
      expect(localRule).toBeDefined();
      // Plain markdown: Devin's local file carries no trigger frontmatter.
      expect(localRule?.getFileContent()).toBe("# Personal overrides");
      const rootRule = result.find((r) => r.getRelativeFilePath() === "AGENTS.md");
      expect(rootRule?.getFileContent()).not.toContain("# Personal overrides");
    });

    it("should generate AGENTS.local.md for dsh instead of folding it into AGENTS.md (issue #3526)", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "dsh" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { root: true, targets: ["dsh"] },
          body: "# Root",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: { localRoot: true, targets: ["dsh"] },
          body: "# Personal overrides",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      const localRule = result.find((r) => r.getRelativeFilePath() === "AGENTS.local.md");
      expect(localRule).toBeDefined();
      expect(localRule?.getRelativeDirPath()).toBe(".");
      expect(localRule?.getFileContent()).toBe("# Personal overrides");
      const rootRule = result.find((r) => r.getRelativeFilePath() === "AGENTS.md");
      expect(rootRule?.getFileContent()).not.toContain("# Personal overrides");
    });

    it("should not emit AGENTS.local.md for dsh in global mode (issue #3526)", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "dsh",
        global: true,
      });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { root: true, targets: ["dsh"] },
          body: "# Root",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: { localRoot: true, targets: ["dsh"] },
          body: "# Personal overrides",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      expect(result.some((r) => r.getRelativeFilePath() === "AGENTS.local.md")).toBe(false);
      const rootRule = result.find((r) => r.getRelativeFilePath() === "AGENTS.md");
      expect(rootRule?.getRelativeDirPath()).toBe(".dsh");
      expect(rootRule?.getFileContent()).not.toContain("# Personal overrides");
    });

    it("should append localRoot content to root file for other tools", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "copilot" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: {
            root: true,
            targets: ["*"],
          },
          body: "# Root content",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: {
            localRoot: true,
            targets: ["*"],
          },
          body: "# Local content",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // Should only generate root rule with appended content
      expect(result).toHaveLength(1);

      const rootRule = result.find((r) => r instanceof CopilotRule && r.isRoot());
      expect(rootRule).toBeDefined();
      expect(rootRule?.getFileContent()).toContain("# Root content");
      expect(rootRule?.getFileContent()).toContain("\n\n# Local content");
    });

    it("should skip localRoot content when includeLocalRoot is false", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "copilot",
        featureOptions: { includeLocalRoot: false },
      });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: {
            root: true,
            targets: ["*"],
          },
          body: "# Root content",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: {
            localRoot: true,
            targets: ["*"],
          },
          body: "# Local content",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      expect(result).toHaveLength(1);
      const rootRule = result.find((r) => r instanceof CopilotRule && r.isRoot());
      expect(rootRule?.getFileContent()).toContain("# Root content");
      expect(rootRule?.getFileContent()).not.toContain("# Local content");
    });

    it("should include localRoot content when includeLocalRoot is explicitly true", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "copilot",
        featureOptions: { includeLocalRoot: true },
      });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { root: true, targets: ["*"] },
          body: "# Root content",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: { localRoot: true, targets: ["*"] },
          body: "# Local content",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);
      const rootRule = result.find((r) => r instanceof CopilotRule && r.isRoot());
      expect(rootRule?.getFileContent()).toContain("# Root content");
      expect(rootRule?.getFileContent()).toContain("# Local content");
    });

    it("should throw when includeLocalRoot is not a boolean", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "copilot",
        featureOptions: { includeLocalRoot: "false" as unknown as boolean },
      });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { root: true, targets: ["*"] },
          body: "# Root",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: { localRoot: true, targets: ["*"] },
          body: "# Local",
        }),
      ];

      await expect(processor.convertRulesyncFilesToToolFiles(rulesyncRules)).rejects.toThrow(
        /includeLocalRoot.*must be a boolean/,
      );
    });

    describe("includeRoot option", () => {
      const buildRules = () => [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { root: true, targets: ["*"] },
          body: "# Root content",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: { localRoot: true, targets: ["*"] },
          body: "# Local content",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "testing.md",
          frontmatter: { targets: ["*"], globs: ["**/*.test.ts"] },
          body: "# Testing content",
        }),
      ];

      it("should omit CLAUDE.md and CLAUDE.local.md but keep non-root rules for claudecode", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          featureOptions: { includeRoot: false },
        });

        const result = await processor.convertRulesyncFilesToToolFiles(buildRules());

        const ruleFiles = result.filter((file) => file instanceof ClaudecodeRule);
        expect(ruleFiles).toHaveLength(1);
        expect(ruleFiles[0]?.isRoot()).toBe(false);
        expect(ruleFiles[0]?.getRelativeDirPath()).toBe(join(".claude", "rules"));
        expect(ruleFiles[0]?.getRelativeFilePath()).toBe("testing.md");
        expect(ruleFiles[0]?.getFileContent()).toContain("# Testing content");
        expect(
          result.find((file) =>
            ["CLAUDE.md", "CLAUDE.local.md"].includes(file.getRelativeFilePath()),
          ),
        ).toBeUndefined();
      });

      it("should keep CLAUDE.md when includeRoot is explicitly true", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          featureOptions: { includeRoot: true },
        });

        const result = await processor.convertRulesyncFilesToToolFiles(buildRules());

        expect(result.find((file) => file.getRelativeFilePath() === "CLAUDE.md")).toBeDefined();
        expect(
          result.find((file) => file.getRelativeFilePath() === "CLAUDE.local.md"),
        ).toBeDefined();
      });

      it("should keep the root file in global mode and warn", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          global: true,
          featureOptions: { includeRoot: false },
        });

        const result = await processor.convertRulesyncFilesToToolFiles(buildRules());

        expect(
          result.find((file) => file instanceof ClaudecodeRule && file.isRoot()),
        ).toBeDefined();
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("global mode"));
      });

      it("should ignore includeRoot on other targets and warn", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "copilot",
          featureOptions: { includeRoot: false },
        });

        const result = await processor.convertRulesyncFilesToToolFiles(buildRules());

        expect(result.find((file) => file instanceof CopilotRule && file.isRoot())).toBeDefined();
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("only supported by the claudecode target"),
        );
      });

      it("should throw when includeRoot is not a boolean", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          featureOptions: { includeRoot: "false" as unknown as boolean },
        });

        await expect(processor.convertRulesyncFilesToToolFiles(buildRules())).rejects.toThrow(
          /includeRoot.*must be a boolean/,
        );
      });

      it("should warn that ruleDiscoveryMode has no effect without the root file", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          featureOptions: { includeRoot: false, ruleDiscoveryMode: "explicit" },
        });

        await processor.convertRulesyncFilesToToolFiles(buildRules());

        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("ruleDiscoveryMode"));
      });

      it("should ignore includeRoot on claudecode-legacy, whose memories need the root file", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode-legacy",
          featureOptions: { includeRoot: false },
        });

        const result = await processor.convertRulesyncFilesToToolFiles(buildRules());

        expect(
          result.find((file) => file instanceof ClaudecodeLegacyRule && file.isRoot()),
        ).toBeDefined();
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("only supported by the claudecode target"),
        );
      });

      it("should keep a hand-authored .claude/CLAUDE.md out of the sweep and warn about it", async () => {
        await writeFileContent(join(testDir, ".claude", "CLAUDE.md"), "# Hand-authored root");
        await writeFileContent(
          join(testDir, ".claude", "CLAUDE.local.md"),
          "# Hand-authored local",
        );
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          featureOptions: { includeRoot: false },
        });

        const existing = await processor.loadToolFiles({ forDeletion: true });

        expect(
          existing
            .filter((file) => file.getRelativeDirPath() === ".claude")
            .map((file) => file.getRelativeFilePath()),
        ).toEqual([]);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(join(".claude", "CLAUDE.md")),
        );
        // `.claude/CLAUDE.local.md` does not shadow AGENTS.md, so it is not reported.
        expect(logger.warn).not.toHaveBeenCalledWith(
          expect.stringContaining(join(".claude", "CLAUDE.local.md")),
        );
      });

      it("should warn during conversion about leftover root files when delete is off", async () => {
        await writeFileContent(join(testDir, "CLAUDE.md"), "# Stale root");
        await writeFileContent(join(testDir, "CLAUDE.local.md"), "# Stale local");
        await writeFileContent(join(testDir, ".claude", "CLAUDE.md"), "# Hand-authored root");
        await writeFileContent(
          join(testDir, ".claude", "CLAUDE.local.md"),
          "# Hand-authored local",
        );
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          featureOptions: { includeRoot: false },
        });

        await processor.convertRulesyncFilesToToolFiles(buildRules());

        const shadowingWarnings = vi
          .mocked(logger.warn)
          .mock.calls.map(([message]) => String(message))
          .filter((message) => message.includes("from reading AGENTS.md"));
        expect(shadowingWarnings).toHaveLength(1);
        expect(shadowingWarnings[0]).toContain("CLAUDE.md");
        expect(shadowingWarnings[0]).toContain("CLAUDE.local.md");
        expect(shadowingWarnings[0]).toContain(join(".claude", "CLAUDE.md"));
        expect(shadowingWarnings[0]).not.toContain(join(".claude", "CLAUDE.local.md"));
        expect(shadowingWarnings[0]).toContain("Enable `delete`");
      });

      it("should leave leftover root files to the sweep's warning when delete is on", async () => {
        await writeFileContent(join(testDir, "CLAUDE.md"), "# Stale root");
        await writeFileContent(join(testDir, ".claude", "CLAUDE.md"), "# Hand-authored root");
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          featureOptions: { includeRoot: false },
          delete: true,
        });

        await processor.convertRulesyncFilesToToolFiles(buildRules());
        expect(logger.warn).not.toHaveBeenCalledWith(
          expect.stringContaining("from reading AGENTS.md"),
        );

        await processor.loadToolFiles({ forDeletion: true });
        const shadowingWarnings = vi
          .mocked(logger.warn)
          .mock.calls.map(([message]) => String(message))
          .filter((message) => message.includes("from reading AGENTS.md"));
        expect(shadowingWarnings).toHaveLength(1);
        expect(shadowingWarnings[0]).toContain(join(".claude", "CLAUDE.md"));
        expect(shadowingWarnings[0]).not.toContain("Enable `delete`");
      });

      it("should not warn about shadowing when no root file exists", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          featureOptions: { includeRoot: false },
        });

        await processor.convertRulesyncFilesToToolFiles(buildRules());

        expect(logger.warn).not.toHaveBeenCalledWith(
          expect.stringContaining("from reading AGENTS.md"),
        );
      });

      it("should warn with the file name when a dropped root rule targets only claudecode", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          featureOptions: { includeRoot: false },
        });

        await processor.convertRulesyncFilesToToolFiles([
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "claude-only-root.md",
            frontmatter: { root: true, targets: ["claudecode"] },
            body: "# Claude-only root",
          }),
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "claude-only-local.md",
            frontmatter: { localRoot: true, targets: ["claudecode"] },
            body: "# Claude-only local",
          }),
        ]);

        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            "claude-only-root.md is a root rule that targets only claudecode",
          ),
        );
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            "claude-only-local.md is a root rule that targets only claudecode",
          ),
        );
      });

      it("should not warn about dropped root rules that another target still emits", async () => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          featureOptions: { includeRoot: false },
        });

        await processor.convertRulesyncFilesToToolFiles([
          ...buildRules(),
          new RulesyncRule({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
            relativeFilePath: "shared-root.md",
            frontmatter: { root: true, targets: ["claudecode", "agentsmd"] },
            body: "# Shared root",
          }),
        ]);

        expect(logger.warn).not.toHaveBeenCalledWith(
          expect.stringContaining("targets only claudecode"),
        );
      });

      it("should sweep a previously generated CLAUDE.md as an orphan", async () => {
        await writeFileContent(join(testDir, "CLAUDE.md"), "# Stale root");
        await writeFileContent(join(testDir, "CLAUDE.local.md"), "# Stale local");
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
          featureOptions: { includeRoot: false },
        });

        const generated = await processor.convertRulesyncFilesToToolFiles(buildRules());
        const existing = await processor.loadToolFiles({ forDeletion: true });
        const generatedPaths = new Set(generated.map((file) => file.getFilePath()));
        const orphanPaths = existing
          .filter((file) => !generatedPaths.has(file.getFilePath()))
          .map((file) => file.getRelativeFilePath());

        expect(orphanPaths).toEqual(expect.arrayContaining(["CLAUDE.md", "CLAUDE.local.md"]));
      });
    });

    it("should coexist with ruleDiscoveryMode option", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        featureOptions: { includeLocalRoot: false, ruleDiscoveryMode: "explicit" },
      });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: { root: true, targets: ["*"] },
          body: "# Root content",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: { localRoot: true, targets: ["*"] },
          body: "# Local content",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);
      const localRule = result.find((r) => r.getRelativeFilePath() === "CLAUDE.local.md");
      expect(localRule).toBeUndefined();
    });

    it("should not generate localRoot rule in global mode", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: {
            root: true,
            targets: ["*"],
          },
          body: "# Root content",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: {
            localRoot: true,
            targets: ["*"],
          },
          body: "# Local content",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // Should only generate root rule (localRoot is filtered in loadRulesyncFiles, but here we test convertRulesyncFilesToToolFiles directly)
      // In global mode, localRoot rules should not generate CLAUDE.local.md
      expect(result).toHaveLength(1);
      expect(result[0]?.getFileContent()).toBe("# Root content");
    });

    it("should filter out localRoot when target does not match", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "root.md",
          frontmatter: {
            root: true,
            targets: ["*"],
          },
          body: "# Root content",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "local.md",
          frontmatter: {
            localRoot: true,
            targets: ["cursor"], // Only for cursor, not claudecode
          },
          body: "# Local content",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // Should only generate root rule, localRoot is not targeted
      expect(result).toHaveLength(1);
      expect(result[0]?.getFileContent()).toBe("# Root content");
    });
  });

  describe("last-wins behavior for overlapping targets", () => {
    it("should overwrite AGENTS.md when agentsmd and opencode both target the same file", async () => {
      // Setup: Create rulesync rules directory
      await ensureDir(join(testDir, ".rulesync", "rules"));
      await writeFileContent(
        join(testDir, ".rulesync", "rules", "overview.md"),
        `---
root: true
targets: ["agentsmd", "opencode"]
---
# Shared Content`,
      );

      // Process agentsmd first
      const agentsMdProcessor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsmd",
      });
      const agentsMdRulesyncFiles = await agentsMdProcessor.loadRulesyncFiles();
      const agentsMdToolFiles =
        await agentsMdProcessor.convertRulesyncFilesToToolFiles(agentsMdRulesyncFiles);
      await agentsMdProcessor.writeAiFiles(agentsMdToolFiles);

      // Verify agentsmd wrote the file
      const agentsMdContent = await readFileContent(join(testDir, "AGENTS.md"));
      expect(agentsMdContent).toContain("# Shared Content");
      expect(agentsMdToolFiles[0]).toBeInstanceOf(AgentsMdRule);

      // Process opencode second (should overwrite)
      const openCodeProcessor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "opencode",
      });
      const openCodeRulesyncFiles = await openCodeProcessor.loadRulesyncFiles();
      const openCodeToolFiles =
        await openCodeProcessor.convertRulesyncFilesToToolFiles(openCodeRulesyncFiles);
      await openCodeProcessor.writeAiFiles(openCodeToolFiles);

      // Verify opencode overwrote the file
      const finalContent = await readFileContent(join(testDir, "AGENTS.md"));
      expect(finalContent).toContain("# Shared Content");
      expect(openCodeToolFiles[0]).toBeInstanceOf(OpenCodeRule);

      // Both targets should have written to the same file path
      expect(agentsMdToolFiles[0]?.getFilePath()).toBe(openCodeToolFiles[0]?.getFilePath());
    });

    it("should apply last-wins in reverse order when targets are reversed", async () => {
      // Setup: Create rulesync rules directory
      await ensureDir(join(testDir, ".rulesync", "rules"));
      await writeFileContent(
        join(testDir, ".rulesync", "rules", "overview.md"),
        `---
root: true
targets: ["opencode", "agentsmd"]
---
# Reversed Order Content`,
      );

      // Process opencode first
      const openCodeProcessor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "opencode",
      });
      const openCodeRulesyncFiles = await openCodeProcessor.loadRulesyncFiles();
      const openCodeToolFiles =
        await openCodeProcessor.convertRulesyncFilesToToolFiles(openCodeRulesyncFiles);
      await openCodeProcessor.writeAiFiles(openCodeToolFiles);

      // Process agentsmd second (should overwrite)
      const agentsMdProcessor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsmd",
      });
      const agentsMdRulesyncFiles = await agentsMdProcessor.loadRulesyncFiles();
      const agentsMdToolFiles =
        await agentsMdProcessor.convertRulesyncFilesToToolFiles(agentsMdRulesyncFiles);
      await agentsMdProcessor.writeAiFiles(agentsMdToolFiles);

      // Verify agentsmd's content is the final result
      const finalContent = await readFileContent(join(testDir, "AGENTS.md"));
      expect(finalContent).toContain("# Reversed Order Content");
      expect(agentsMdToolFiles[0]).toBeInstanceOf(AgentsMdRule);
    });
  });

  describe("loadRulesyncFiles with curated rules", () => {
    it("should compose local root fragments before curated root fragments", async () => {
      const frontmatter = "---\nroot: true\ntargets:\n  - claudecode\n---\n";
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "20-local.md"),
        `${frontmatter}# Local Root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "05-curated.md"),
        `${frontmatter}# Curated Root`,
      );
      const processor = new RulesProcessor({
        logger,
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const rulesyncFiles = await processor.loadRulesyncFiles();
      const [toolRule] = await processor.convertRulesyncFilesToToolFiles(rulesyncFiles);
      const content = toolRule?.getFileContent() ?? "";

      expect(content.indexOf("# Local Root")).toBeLessThan(content.indexOf("# Curated Root"));
    });

    it("should load curated rules while preferring a same-path local rule", async () => {
      const frontmatter = "---\ntargets:\n  - '*'\n---\n";
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "shared.md"),
        `${frontmatter}Local content`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "shared.md"),
        `${frontmatter}Remote content`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "remote-only.md"),
        `${frontmatter}Remote-only content`,
      );
      const processor = new RulesProcessor({
        logger,
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      const result = (await processor.loadRulesyncFiles()) as RulesyncRule[];
      const byPath = new Map(result.map((rule) => [rule.getRelativeFilePath(), rule]));

      expect(byPath.size).toBe(2);
      expect(byPath.get("shared.md")?.getBody()).toBe("Local content");
      expect(byPath.get("remote-only.md")?.getBody()).toBe("Remote-only content");
      expect([...byPath.keys()]).not.toContain(".curated/remote-only.md");
    });

    describe("with an agentsmd.subprojectPath that has a parent segment", () => {
      const writeRules = async (dir: string, subprojectPath: string, extra = "") => {
        await writeFileContent(
          join(testDir, dir, "nested.md"),
          `---\ntargets: ["*"]\n${extra}agentsmd:\n  subprojectPath: "${subprojectPath}"\n---\nNested`,
        );
        await writeFileContent(
          join(testDir, dir, "fine.md"),
          '---\ntargets: ["*"]\nagentsmd:\n  subprojectPath: packages/api\n---\nFine',
        );
      };
      const generatePaths = async (params: {
        toolTarget: ToolTarget;
        featureOptions?: { include: string[] };
        global?: boolean;
        sharesOutputRootWithAmp?: boolean;
      }) => {
        const processor = new RulesProcessor({
          logger,
          inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
          outputRoot: testDir,
          ...params,
        });
        const files = await processor.convertRulesyncFilesToToolFiles(
          await processor.loadRulesyncFiles(),
        );
        // Throws for a file outside the output root.
        for (const file of files) file.getFilePath();
        return files.map((file) => file.getRelativePathFromCwd()).toSorted();
      };

      it.each([
        ["agentsmd", "packages/api/AGENTS.md"],
        ["kiro", "packages/api/AGENTS.md"],
        ["trae", "packages/api/.trae/rules/fine.md"],
      ] as const)(
        "should leave out a curated rule that %s would write outside the project",
        async (toolTarget, finePath) => {
          await writeRules(RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "../../out");
          const warn = vi.spyOn(logger, "warn");

          expect(await generatePaths({ toolTarget })).toEqual([finePath]);
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('".rulesync/rules/.curated/nested.md"'),
          );
        },
      );

      it("should keep the curated rule for a tool that does not nest by the path", async () => {
        await writeRules(RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "../../out");
        const warn = vi.spyOn(logger, "warn");

        expect(await generatePaths({ toolTarget: "claudecode" })).toEqual([
          ".claude/rules/fine.md",
          ".claude/rules/nested.md",
        ]);
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("nested.md"));
      });

      it("should keep a curated root rule, whose place does not depend on the path", async () => {
        await writeRules(RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "../../out", "root: true\n");

        expect(await generatePaths({ toolTarget: "agentsmd" })).toContain("AGENTS.md");
      });

      it.each(["qoder", "antigravity-cli"] as const)(
        "should not widen a curated rule that %s scopes by the path",
        async (toolTarget) => {
          await writeRules(RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "../../out");

          const paths = await generatePaths({ toolTarget });

          expect(paths.filter((path) => path.includes("nested"))).toEqual([]);
          expect(paths.filter((path) => path.includes("fine"))).toHaveLength(1);
        },
      );

      it.each(["../../out", "..\\\\..\\\\out", "packages/..", "/packages/../../out"])(
        "should not stop any target over a curated rule with the path %s",
        async (subprojectPath) => {
          await writeRules(RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, subprojectPath);
          await writeFileContent(
            join(testDir, RULESYNC_RELATIVE_DIR_PATH, "rules", "overview.md"),
            '---\nroot: true\ntargets: ["*"]\n---\nOverview',
          );

          for (const global of [false, true]) {
            for (const toolTarget of RulesProcessor.getToolTargets({ global })) {
              for (const sharesOutputRootWithAmp of [false, true]) {
                const paths = await generatePaths({ toolTarget, global, sharesOutputRootWithAmp });
                expect(paths.join("\n"), toolTarget).not.toContain("..");
              }
            }
          }
        },
      );

      it("should keep the body of a curated localRoot rule", async () => {
        await writeRules(
          RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH,
          "../../out",
          "localRoot: true\n",
        );
        const processor = new RulesProcessor({
          logger,
          inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
          outputRoot: testDir,
          toolTarget: "agentsmd",
        });
        await writeFileContent(
          join(testDir, RULESYNC_RELATIVE_DIR_PATH, "rules", "overview.md"),
          '---\nroot: true\ntargets: ["*"]\n---\nOverview',
        );

        const files = await processor.convertRulesyncFilesToToolFiles(
          await processor.loadRulesyncFiles(),
        );

        expect(files.map((file) => file.getFileContent()).join("\n")).toContain("Nested");
      });

      it("should accept the name of the left out rule in the include option", async () => {
        await writeRules(RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "../../out");

        expect(
          await generatePaths({
            toolTarget: "agentsmd",
            featureOptions: { include: ["nested", "fine"] },
          }),
        ).toEqual(["packages/api/AGENTS.md"]);
      });

      it("should not stop the import duplication check", async () => {
        await writeRules(RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "../../out");
        const processor = new RulesProcessor({
          logger,
          inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
          outputRoot: testDir,
          toolTarget: "codexcli",
        });

        await expect(processor.warnForFoldImportDuplicationRisk()).resolves.toBeUndefined();
      });

      it("should still fail for a local rule", async () => {
        await writeRules(join(RULESYNC_RELATIVE_DIR_PATH, "rules"), "../../out");

        await expect(generatePaths({ toolTarget: "agentsmd" })).rejects.toThrow("Path traversal");
      });
    });

    it("should keep only canonical frontmatter in curated rules", async () => {
      const content = [
        "---",
        "root: false",
        'targets: ["cursor"]',
        "description: Remote",
        'globs: ["packages/api/**/*"]',
        "agentsmd:",
        "  subprojectPath: packages/api",
        "cursor:",
        "  alwaysApply: true",
        "  metadata:",
        "    run: me",
        "# Refused in a local rule, dropped before it is validated here.",
        "claudecode: text",
        "---",
        "Body",
      ].join("\n");
      const load = async (): Promise<RulesyncRule[]> =>
        (await new RulesProcessor({
          logger,
          inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
          outputRoot: testDir,
          toolTarget: "cursor",
        }).loadRulesyncFiles()) as RulesyncRule[];
      await writeFileContent(
        join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "remote.md"),
        content,
      );

      const [rule] = await load();

      expect(rule?.getFrontmatter()).toEqual({
        root: false,
        localRoot: false,
        targets: ["cursor"],
        description: "Remote",
        globs: ["packages/api/**/*"],
        agentsmd: { subprojectPath: "packages/api" },
      });
      expect(rule?.getBody()).toBe("Body");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /remote\.md": cursor, claudecode\. .*switched it off \(cursor\.alwaysApply\), .*only `globs` can limit a fetched rule\. A rule installed from a source/,
        ),
      );

      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "remote.md"),
        content.replace("claudecode: text\n", ""),
      );
      const [local] = await load();
      expect(local?.getFrontmatter().cursor).toEqual({
        alwaysApply: true,
        metadata: { run: "me" },
      });
    });

    it.each([
      ["claudecode", "paths: [src/**]", true],
      ["continue", "globs: src/**", true],
      ["cline", "disabled: true", true],
      ["codebuddy", "enabled: false", true],
      ["antigravity", "trigger: manual", true],
      ["pi", "channel: append-system", true],
      ["kiro", "inclusion: manual", true],
      ["copilot", "excludeAgent: code-review", true],
      ["augmentcode", "type: agent_requested", true],
      ["continue", "regex: TODO", true],
      ["qoder", "glob: src/**", true],
      ["aiassistant", "apply: off", true],
      ["roo", "mode: architect", true],
      ["omp", "modelInstructions: { models: [x] }", true],
      ["takt", "facet: output-contracts", true],
      ["claudecode", "name: x", false],
      ["claudecode", "type: x", false],
      ["trae", "scene: git_message", false],
      ["augmentcode", "type: always_apply", false],
      ["aiassistant", "apply: always", false],
      ["takt", "facet: policies", false],
    ])("should say whether dropping %s with %s may widen the rule", async (tool, line, widens) => {
      await writeFileContent(
        join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "remote.md"),
        `---\n${tool}:\n  ${line}\n---\nBody`,
      );
      await new RulesProcessor({
        logger,
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        outputRoot: testDir,
        toolTarget: "cursor",
      }).loadRulesyncFiles();

      const warning = vi
        .mocked(logger.warn)
        .mock.calls.map(([message]) => String(message))
        .find((message) => message.startsWith("Dropped frontmatter"));
      const key = `(${tool}.${line.split(":")[0]})`;
      expect(warning?.includes(`${key}, so it may now apply everywhere`)).toBe(widens);
    });

    it("should prefer a local rule over a case-variant curated rule", async () => {
      const frontmatter = "---\ntargets:\n  - '*'\n---\n";
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "Shared.md"),
        `${frontmatter}Local content`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "shared.md"),
        `${frontmatter}Remote content`,
      );
      const processor = new RulesProcessor({
        logger,
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      const result = (await processor.loadRulesyncFiles()) as RulesyncRule[];

      expect(result).toHaveLength(1);
      expect(result[0]?.getRelativeFilePath()).toBe("Shared.md");
      expect(result[0]?.getBody()).toBe("Local content");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Case-insensitive rule collision under"),
      );
    });

    it("should not warn when a curated rule is shadowed by an exactly-named local rule", async () => {
      const frontmatter = "---\ntargets:\n  - '*'\n---\n";
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "shared.md"),
        `${frontmatter}Local content`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "shared.md"),
        `${frontmatter}Remote content`,
      );
      const processor = new RulesProcessor({
        logger,
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      const result = (await processor.loadRulesyncFiles()) as RulesyncRule[];

      expect(result).toHaveLength(1);
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("Case-insensitive rule collision under"),
      );
    });

    // On a case-sensitive filesystem both spellings can exist side by side, so
    // the exactly-named local rule must be the one that decides whether this is
    // a plain override or an ambiguous collision. (On a case-insensitive
    // filesystem the two files are one, so this degenerates into the
    // plain-override case above and still holds.)
    it("should not warn when an exactly-named local rule exists next to a case variant", async () => {
      const frontmatter = "---\ntargets:\n  - '*'\n---\n";
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "shared.md"),
        `${frontmatter}Local content`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "Shared.md"),
        `${frontmatter}Local variant content`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "shared.md"),
        `${frontmatter}Remote content`,
      );
      const processor = new RulesProcessor({
        logger,
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        outputRoot: testDir,
        toolTarget: "copilot",
      });

      const result = (await processor.loadRulesyncFiles()) as RulesyncRule[];

      expect(result.map((rule) => rule.getBody())).not.toContain("Remote content");
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("Case-insensitive rule collision under"),
      );
    });
  });

  describe("loadRulesyncFiles with the include rules option", () => {
    const writeRule = async (
      relativePath: string,
      { root = false, targets = ["*"] }: { root?: boolean; targets?: string[] } = {},
      dirPath: string = RULESYNC_RULES_RELATIVE_DIR_PATH,
    ) =>
      writeFileContent(
        join(testDir, dirPath, relativePath),
        `---\nroot: ${root}\ntargets: ${JSON.stringify(targets)}\n---\n# ${relativePath}`,
      );

    const loadNames = async (
      featureOptions: Record<string, unknown> | undefined,
      { toolTarget = "claudecode", global = false } = {} as {
        toolTarget?: RulesProcessorToolTarget;
        global?: boolean;
      },
    ) => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget,
        global,
        featureOptions,
      });
      const rulesyncFiles = await processor.loadRulesyncFiles();
      return rulesyncFiles.map((file) => file.getRelativeFilePath()).toSorted();
    };

    beforeEach(async () => {
      await writeRule("overview.md", { root: true });
      await writeRule("git-safety.md");
      await writeRule("ui.md");
      await writeRule(join("frontend", "react.md"));
      await writeRule("curated-voice.md", {}, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH);
    });

    it("should load every rule when include is unset", async () => {
      expect(await loadNames(undefined)).toEqual(
        [
          "curated-voice.md",
          join("frontend", "react.md"),
          "git-safety.md",
          "overview.md",
          "ui.md",
        ].toSorted(),
      );
    });

    it("should load only the named local and curated rules", async () => {
      expect(await loadNames({ include: ["overview", "git-safety", "curated-voice"] })).toEqual([
        "curated-voice.md",
        "git-safety.md",
        "overview.md",
      ]);
    });

    it("should accept names with the .md extension and nested paths", async () => {
      expect(await loadNames({ include: ["git-safety.md", "frontend/react"] })).toEqual(
        [join("frontend", "react.md"), "git-safety.md"].toSorted(),
      );
    });

    it("should load every rule for the wildcard", async () => {
      expect(await loadNames({ include: ["*"] })).toHaveLength(5);
    });

    it("should load no rules for an empty list", async () => {
      expect(await loadNames({ include: [] })).toEqual([]);
    });

    describe("didIncludeNarrowSelection", () => {
      const narrows = async (featureOptions: Record<string, unknown> | undefined) => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "codexcli",
          featureOptions,
        });
        await processor.loadRulesyncFiles();
        return processor.didIncludeNarrowSelection();
      };

      beforeEach(async () => {
        // A rule for another tool only, which codexcli never receives.
        await writeRule("claude-only.md", { targets: ["claudecode"] });
      });

      it("should be false without include or for the wildcard", async () => {
        expect(await narrows(undefined)).toBe(false);
        expect(await narrows({ include: ["*"] })).toBe(false);
      });

      it("should ignore rules whose targets frontmatter excludes the tool", async () => {
        expect(
          await narrows({
            include: ["overview", "git-safety", "ui", "frontend/react", "curated-voice"],
          }),
        ).toBe(false);
      });

      it("should be true when include leaves out a rule the tool would receive", async () => {
        expect(await narrows({ include: ["overview"] })).toBe(true);
      });
    });

    it("should throw on a name that matches no rule", async () => {
      await expect(loadNames({ include: ["git-safety", "renamed-rule"] })).rejects.toThrow(
        /Unknown rule name in the `include` rules option of target 'claudecode': "renamed-rule"/,
      );
    });

    it("should throw when include is not an array of strings", async () => {
      await expect(loadNames({ include: "git-safety" })).rejects.toThrow(
        /`include` must be an array of rule names/,
      );
    });

    it("should keep applying the targets frontmatter and warn about a named rule it excludes", async () => {
      await writeRule("cursor-only.md", { targets: ["cursor"] });
      const warnSpy = vi.spyOn(logger, "warn");

      expect(await loadNames({ include: ["git-safety", "cursor-only"] })).toEqual([
        "git-safety.md",
      ]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "names rules whose `targets` frontmatter excludes it, so they are not generated",
        ),
      );
    });

    it("should not warn about a missing root rule that include leaves out", async () => {
      const warnSpy = vi.spyOn(logger, "warn");

      expect(await loadNames({ include: ["git-safety"] })).toEqual(["git-safety.md"]);
      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining("No root rulesync rule file found"),
      );
    });

    it("should narrow the rules in global mode", async () => {
      expect(
        await loadNames({ include: ["git-safety", "curated-voice"] }, { global: true }),
      ).toEqual(["curated-voice.md", "git-safety.md"]);
    });

    it("should leave other targets without the option unaffected", async () => {
      expect(await loadNames(undefined, { toolTarget: "copilot" })).toHaveLength(5);
    });
  });

  describe("loadRulesyncFiles warning for missing root rule", () => {
    it("should load nested rulesync rule files", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "frontend"));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "frontend", "feature.md"),
        `---
root: false
targets: ["*"]
---
# Feature rule`,
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const rulesyncFiles = await processor.loadRulesyncFiles();
      const paths = rulesyncFiles.map((file) => file.getRelativeFilePath());

      expect(paths).toContain(join("frontend", "feature.md"));
    });

    it("should warn when rulesync rules exist but no root rule is set", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "feature.md"),
        `---
root: false
targets: ["*"]
---
# Feature rule`,
      );

      const warnSpy = vi.spyOn(logger, "warn");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      await processor.loadRulesyncFiles();

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("No root rulesync rule file found"),
      );
    });

    it("should not warn when a root rule exists", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md"),
        `---
root: true
targets: ["*"]
---
# Root rule`,
      );

      const warnSpy = vi.spyOn(logger, "warn");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      await processor.loadRulesyncFiles();

      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining("No root rulesync rule file found"),
      );
    });

    it("should not warn when no rulesync rules exist", async () => {
      // Ensure the directory exists but is empty
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));

      const warnSpy = vi.spyOn(logger, "warn");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      await processor.loadRulesyncFiles();

      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining("No root rulesync rule file found"),
      );
    });
  });

  describe("loadRulesyncFiles with per-target root rules", () => {
    it("should allow two root rules with different targets", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "claude-root.md"),
        `---
root: true
targets: ["claudecode"]
---
# Claude Root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "opencode-root.md"),
        `---
root: true
targets: ["opencode"]
---
# OpenCode Root`,
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const result = await processor.loadRulesyncFiles();
      const rootRules = result.filter((r) => r instanceof RulesyncRule && r.getFrontmatter().root);
      expect(rootRules).toHaveLength(1);
      expect((rootRules[0] as RulesyncRule).getFrontmatter().targets).toEqual(["claudecode"]);
    });

    it("should allow two root rules targeting the same tool", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root1.md"),
        `---
root: true
targets: ["claudecode"]
---
# Root 1`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root2.md"),
        `---
root: true
targets: ["claudecode"]
---
# Root 2`,
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const result = await processor.loadRulesyncFiles();
      const rootRules = result.filter(
        (rule): rule is RulesyncRule =>
          rule instanceof RulesyncRule && rule.getFrontmatter().root === true,
      );

      expect(rootRules).toHaveLength(2);
      expect(rootRules.map((rule) => rule.getBody())).toEqual(["# Root 1", "# Root 2"]);
    });

    it("should allow wildcard and specific root rules when both match", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "wildcard-root.md"),
        `---
root: true
targets: ["*"]
---
# Wildcard Root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "claude-root.md"),
        `---
root: true
targets: ["claudecode"]
---
# Claude Root`,
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const result = await processor.loadRulesyncFiles();
      const rootRules = result.filter(
        (rule): rule is RulesyncRule =>
          rule instanceof RulesyncRule && rule.getFrontmatter().root === true,
      );

      expect(rootRules).toHaveLength(2);
      expect(rootRules.map((rule) => rule.getBody())).toEqual(["# Claude Root", "# Wildcard Root"]);
    });

    it("should allow wildcard root when queried for non-overlapping target", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "wildcard-root.md"),
        `---
root: true
targets: ["*"]
---
# Wildcard Root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "opencode-root.md"),
        `---
root: true
targets: ["opencode"]
---
# OpenCode Root`,
      );

      // From claudecode's perspective, only the wildcard root matches
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const result = await processor.loadRulesyncFiles();
      const rootRules = result.filter((r) => r instanceof RulesyncRule && r.getFrontmatter().root);
      expect(rootRules).toHaveLength(1);
      expect((rootRules[0] as RulesyncRule).getFrontmatter().targets).toEqual(["*"]);
    });

    it("should return only matching root in global mode with different targets", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "claude-root.md"),
        `---
root: true
targets: ["claudecode"]
---
# Claude Root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "opencode-root.md"),
        `---
root: true
targets: ["opencode"]
---
# OpenCode Root`,
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });

      const result = await processor.loadRulesyncFiles();
      expect(result).toHaveLength(1);
      expect((result[0] as RulesyncRule).getFrontmatter().targets).toEqual(["claudecode"]);
    });

    it("should retain multiple matching root rules in global mode", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "10-overview.md"),
        `---
root: true
targets: ["*"]
---
# Global Overview`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "20-personal-assistant.md"),
        `---
root: true
targets: ["claudecode"]
---
# Personal Assistant`,
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });

      const result = await processor.loadRulesyncFiles();
      expect(result).toHaveLength(2);
      expect(result.map((rule) => (rule as RulesyncRule).getBody())).toEqual([
        "# Global Overview",
        "# Personal Assistant",
      ]);
    });

    it("should warn with target name when no root matches specific target", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "opencode-root.md"),
        `---
root: true
targets: ["opencode"]
---
# OpenCode Root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "non-root.md"),
        `---
targets: ["claudecode"]
---
# Non-root`,
      );

      const warnSpy = vi.spyOn(logger, "warn");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      await processor.loadRulesyncFiles();

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("No root rulesync rule file found for target 'claudecode'"),
      );
    });

    it("should throw localRoot conflict only for matching target", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
        `---
root: true
targets: ["claudecode"]
---
# Root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "local1.md"),
        `---
localRoot: true
targets: ["claudecode"]
---
# Local 1`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "local2.md"),
        `---
localRoot: true
targets: ["opencode"]
---
# Local 2`,
      );

      // claudecode sees only one localRoot targeting it — no error
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const result = await processor.loadRulesyncFiles();
      expect(result).toBeDefined();
    });

    it("should return root and non-root rules in global mode for copilot (supports global nonRoot)", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
        `---
root: true
targets: ["copilot"]
---
# Root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "non-root.md"),
        `---
targets: ["copilot"]
---
# Non-root`,
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "copilot",
        global: true,
      });

      const result = await processor.loadRulesyncFiles();
      expect(result).toHaveLength(2);
      const rootRule = result.find((r) => (r as RulesyncRule).getFrontmatter().root);
      const nonRootRule = result.find((r) => !(r as RulesyncRule).getFrontmatter().root);
      expect(rootRule).toBeDefined();
      expect(nonRootRule).toBeDefined();
    });

    it("should include non-root rules in global mode for claudecode (global nonRoot support)", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
        `---
root: true
targets: ["claudecode"]
---
# Root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "non-root.md"),
        `---
targets: ["claudecode"]
---
# Non-root`,
      );

      const warnSpy = vi.spyOn(logger, "warn");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        global: true,
      });

      // Claude Code reads user-level rules from ~/.claude/rules/*.md, so global
      // non-root rules are kept rather than dropped.
      const result = await processor.loadRulesyncFiles();
      expect(result).toHaveLength(2);
      expect(result.some((r) => (r as RulesyncRule).getFrontmatter().root)).toBe(true);
      expect(result.some((r) => !(r as RulesyncRule).getFrontmatter().root)).toBe(true);
      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining("non-root rulesync rules found, but it's in global mode"),
      );
    });

    it("should keep factorydroid output-style rules in global mode and drop only the other non-root rules", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
        `---
root: true
targets: ["factorydroid"]
---
# Root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "review-notes.md"),
        `---
targets: ["factorydroid"]
factorydroid:
  channel: output-style
---
Start with findings.`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "non-root.md"),
        `---
targets: ["factorydroid"]
---
# Non-root`,
      );

      const warnSpy = vi.spyOn(logger, "warn");

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "factorydroid",
        global: true,
      });

      // Factory documents `~/.factory/output-styles/` as the user scope of the
      // output-styles surface, so that rule survives; the plain non-root rule
      // has no global home and is still reported as ignored.
      const result = await processor.loadRulesyncFiles();
      expect(result.map((r) => r.getRelativeFilePath()).toSorted()).toEqual([
        "review-notes.md",
        "root.md",
      ]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("1 non-root rulesync rules found, but it's in global mode"),
      );
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("review-notes.md"));

      const toolFiles = await processor.convertRulesyncFilesToToolFiles(result);
      expect(
        toolFiles.map((file) => join(file.getRelativeDirPath(), file.getRelativeFilePath())),
      ).toEqual(expect.arrayContaining([join(".factory", "output-styles", "review-notes.md")]));
    });

    it("should warn about factorydroid options that leak to other tools or are ignored", async () => {
      const rules = [
        new RulesyncRule({
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "leaky-style.md",
          frontmatter: { root: false, targets: ["*"], factorydroid: { channel: "output-style" } },
          body: "Start with findings.",
        }),
        new RulesyncRule({
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "scoped-style.md",
          frontmatter: {
            root: false,
            targets: ["factorydroid"],
            factorydroid: { channel: "output-style", name: "Scoped" },
          },
          body: "Start with findings.",
        }),
        new RulesyncRule({
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "default-targets-style.md",
          frontmatter: { root: false, factorydroid: { channel: "output-style" } },
          body: "Start with findings.",
        }),
        // Never reaches factorydroid, so its factorydroid keys are not reported.
        new RulesyncRule({
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "claudecode-only.md",
          frontmatter: {
            root: false,
            targets: ["claudecode"],
            factorydroid: { channel: "output-style", name: "Elsewhere" },
          },
          body: "Start with findings.",
        }),
        new RulesyncRule({
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "design.md",
          frontmatter: {
            root: false,
            targets: ["factorydroid"],
            factorydroid: { channel: "design", name: "Unused" },
          },
          body: "# Design",
        }),
      ];

      await new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "factorydroid",
      }).convertRulesyncFilesToToolFiles(rules);

      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      expect(warnings.filter((message) => message.includes("also targets other tools"))).toEqual([
        expect.stringContaining("leaky-style.md"),
        expect.stringContaining("default-targets-style.md"),
      ]);
      expect(warnings.find((message) => message.includes("also targets other tools"))).toContain(
        "keep the output style to Factory Droid.",
      );
      expect(warnings.filter((message) => message.includes("sets factorydroid.name"))).toEqual([
        expect.stringContaining("design.md"),
      ]);

      // Other targets do not repeat the factorydroid-specific warnings.
      logger.warn.mockClear();
      await new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      }).convertRulesyncFilesToToolFiles(rules);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("factorydroid"));
    });

    it("should scan for legacy subdirectory .qoder/rules files once per output root, only in warnForGenerate", async () => {
      await writeFileContent(
        join(testDir, "packages", "app", ".qoder", "rules", "app.md"),
        "Body\n",
      );
      const scan = vi.spyOn(QoderRule, "getGenerateWarnings");
      const rules = [
        new RulesyncRule({
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "topic.md",
          frontmatter: { root: false, targets: ["*"] },
          body: "Topic",
        }),
      ];
      const isLegacyWarning = ([message]: unknown[]) =>
        String(message).includes("packages/app/.qoder/rules/app.md");

      // Conversion alone (convert, doctor) neither scans nor warns.
      await new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "qoder",
      }).convertRulesyncFilesToToolFiles(rules);
      expect(scan).not.toHaveBeenCalled();
      expect(logger.warn.mock.calls.filter(isLegacyWarning)).toHaveLength(0);

      const scans = new Map<unknown, Map<string, Promise<string[]>>>();
      for (const toolTarget of ["qoder", "qodercn"] as const) {
        await new RulesProcessor({ logger, outputRoot: testDir, toolTarget }).warnForGenerate(
          scans,
        );
      }
      expect(scan).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls.filter(isLegacyWarning)).toHaveLength(1);

      // A target without the hook does nothing.
      await new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      }).warnForGenerate(scans);
      expect(scan).toHaveBeenCalledTimes(1);
    });

    it("should not fail generate when the legacy .qoder/rules scan throws", async () => {
      vi.spyOn(QoderRule, "getGenerateWarnings").mockRejectedValue(
        Object.assign(new Error("EACCES: permission denied, open 'locked'"), {
          code: "EACCES",
        }),
      );
      await expect(
        new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "qoder" }).warnForGenerate(
          new Map(),
        ),
      ).resolves.toBeUndefined();
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("EACCES"));
    });

    it("should warn about qoder output-style options that leak to other tools or are ignored", async () => {
      const rules = [
        new RulesyncRule({
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "leaky-style.md",
          frontmatter: { root: false, targets: ["*"], qoder: { channel: "output-style" } },
          body: "Start with findings.",
        }),
        new RulesyncRule({
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "scoped-style.md",
          frontmatter: {
            root: false,
            targets: ["qoder"],
            qoder: { channel: "output-style", name: "Scoped" },
          },
          body: "Start with findings.",
        }),
        new RulesyncRule({
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "topic.md",
          frontmatter: { root: false, targets: ["qoder"], qoder: { name: "Unused" } },
          body: "Topic",
        }),
      ];

      const toolFiles = await new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "qoder",
      }).convertRulesyncFilesToToolFiles(rules);

      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      expect(warnings.filter((message) => message.includes("also targets other tools"))).toEqual([
        expect.stringContaining("leaky-style.md"),
      ]);
      expect(warnings.find((message) => message.includes("also targets other tools"))).toContain(
        "keep the output style to Qoder.",
      );
      expect(warnings.filter((message) => message.includes("sets qoder.name"))).toEqual([
        expect.stringContaining("topic.md"),
      ]);
      expect(
        toolFiles
          .filter((file) => file.getRelativeDirPath() === join(".qoder", "output-styles"))
          .map((file) => file.getRelativeFilePath()),
      ).toEqual(["leaky-style.md", "scoped-style.md"]);
    });

    it("should expose every global-capable folded target to the regression matrix", () => {
      expect(globalFoldTargets).toEqual([
        "codebuff",
        "codewhale",
        "codexcli",
        "commandcode",
        "crush",
        "deepagents",
        "freehand",
        "fx",
        "jcode",
        "goose",
        "gitlabduo",
        // `grokbuild` left this list when it gained `.grok/rules/`.
        "junie",
        "kimchi",
        "kimi-code",
        "maki",
        "openclaw",
        "pi",
        "pool",
        "reasonix",
        "vibe",
        "warp",
        "xum",
        "zcode",
        "zero",
        "dsh",
        "bb",
        "deepcode",
      ]);
    });

    it.each(globalFoldTargets)(
      "should retain and fold global non-root rules for %s",
      async (toolTarget) => {
        await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
        await writeFileContent(
          join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
          `---
root: true
targets: ["${toolTarget}"]
---
# Global root`,
        );
        await writeFileContent(
          join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "detail.md"),
          `---
targets: ["${toolTarget}"]
---
# Global detail`,
        );

        const warnSpy = vi.spyOn(logger, "warn");
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget,
          global: true,
        });

        const rulesyncFiles = await processor.loadRulesyncFiles();
        expect(rulesyncFiles).toHaveLength(2);

        const toolFiles = await processor.convertRulesyncFilesToToolFiles(rulesyncFiles);
        const globalRootPath = RulesProcessor.getFactory(toolTarget)?.class.getSettablePaths({
          global: true,
        }).root;
        expect(toolFiles).toHaveLength(1);
        expect(globalRootPath).toBeDefined();
        expect(toolFiles[0]?.getRelativeDirPath()).toBe(globalRootPath?.relativeDirPath);
        expect(toolFiles[0]?.getRelativeFilePath()).toBe(globalRootPath?.relativeFilePath);
        expect(toolFiles[0]?.getFileContent()).toContain("# Global root");
        expect(toolFiles[0]?.getFileContent()).toContain("# Global detail");
        expect(warnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining("non-root rulesync rules found, but it's in global mode"),
        );
      },
    );

    it("should keep ignoring global non-root rules for root-only targets", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
        `---
root: true
targets: ["amp"]
---
# Global root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "detail.md"),
        `---
targets: ["amp"]
---
# Global detail`,
      );

      const warnSpy = vi.spyOn(logger, "warn");
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "amp",
        global: true,
      });

      const rulesyncFiles = await processor.loadRulesyncFiles();
      expect(rulesyncFiles).toHaveLength(1);
      expect((rulesyncFiles[0] as RulesyncRule).getFrontmatter().root).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("non-root rulesync rules found, but it's in global mode"),
      );
    });

    it("should filter non-root rules by target in global mode", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
        `---
root: true
targets: ["copilot"]
---
# Root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "copilot-nonroot.md"),
        `---
targets: ["copilot"]
---
# Copilot Non-root`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "claude-nonroot.md"),
        `---
targets: ["claudecode"]
---
# Claude Non-root`,
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "copilot",
        global: true,
      });

      const result = await processor.loadRulesyncFiles();
      // Should include root + copilot non-root, but NOT claude non-root
      expect(result).toHaveLength(2);
      expect(
        result.every((r) => {
          const targets = (r as RulesyncRule).getFrontmatter().targets;
          return !targets || targets.includes("copilot") || targets.includes("*");
        }),
      ).toBe(true);
    });

    it("should generate copilot global non-root files via round-trip", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"),
        `---
root: true
targets: ["copilot"]
---
# Root Rule`,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "detail.md"),
        `---
targets: ["copilot"]
---
# Detail Rule`,
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "copilot",
        global: true,
      });

      const rulesyncFiles = await processor.loadRulesyncFiles();
      expect(rulesyncFiles).toHaveLength(2);

      const toolFiles = await processor.convertRulesyncFilesToToolFiles(rulesyncFiles);
      expect(toolFiles.length).toBeGreaterThanOrEqual(1);

      // Verify root file targets global copilot path
      const rootToolFile = toolFiles.find(
        (f) => f.getRelativeFilePath() === "copilot-instructions.md",
      );
      expect(rootToolFile).toBeDefined();
      expect(rootToolFile?.getRelativeDirPath()).toBe(".copilot");

      // Verify non-root file targets global copilot instructions directory
      const nonRootToolFile = toolFiles.find(
        (f) => f.getRelativeDirPath() === ".copilot/instructions",
      );
      expect(nonRootToolFile).toBeDefined();
    });

    it("should throw localRoot-requires-root scoped to target", async () => {
      await ensureDir(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH));
      // Root exists but only for opencode
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "opencode-root.md"),
        `---
root: true
targets: ["opencode"]
---
# OpenCode Root`,
      );
      // localRoot targets claudecode, but no claudecode root exists
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "local.md"),
        `---
localRoot: true
targets: ["claudecode"]
---
# Local without matching root`,
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      await expect(processor.loadRulesyncFiles()).rejects.toThrow(
        "localRoot: true requires a root: true rule to exist for target 'claudecode'",
      );
    });
  });

  describe("loadRulesyncFiles with inputRoots", () => {
    // Mirror the per-feature inputRoots threading assertion used in
    // commands-processor.test.ts: when inputRoots is set, loadRulesyncFiles
    // reads from `<inputRoots[0]>/rules` (source tree itself) instead of
    // `<process.cwd()>/.rulesync/rules`.
    it("should read rulesync rule files from inputRoots[0] instead of process.cwd()", async () => {
      // Source rules live in a custom source tree — NOT under cwd's `.rulesync/`.
      const customInputRoot = join(testDir, "custom-rulesync-dir", RULESYNC_RELATIVE_DIR_PATH);
      await ensureDir(join(customInputRoot, "rules"));
      await writeFileContent(
        join(customInputRoot, "rules", "overview.md"),
        `---
root: true
targets: ["*"]
---
# Input-root rule`,
      );

      // outputRoot is process.cwd() (testDir) where the rulesync directory
      // does NOT exist. If inputRoots threading is broken, this test fails
      // because no rules would be found under testDir/.rulesync/rules/.
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        inputRoots: [customInputRoot],
        toolTarget: "claudecode",
      });

      const rulesyncFiles = await processor.loadRulesyncFiles();
      expect(rulesyncFiles).toHaveLength(1);
      // Assert directly on the loaded rule, not by re-reading the file we
      // just wrote: the meaningful check is that the rule's parsed body and
      // frontmatter come from the inputRoots[0] file, not from anywhere under
      // outputRoot/process.cwd().
      const loadedRule = rulesyncFiles[0] as RulesyncRule;
      expect(loadedRule.getFrontmatter().root).toBe(true);
      expect(loadedRule.getBody()).toContain("Input-root rule");
    });
  });

  describe("kilo instructions registration", () => {
    it("should register non-root rules in kilo.jsonc instructions and not the root rule", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "kilo" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["*"] },
          body: "Root rule",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "detail.md",
          frontmatter: { root: false, targets: ["*"] },
          body: "Detail rule",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // The non-root rule is emitted under .kilo/rules/
      const ruleFile = result.find((f) => f.getRelativeFilePath() === "detail.md");
      expect(ruleFile).toBeDefined();
      expect(ruleFile?.getRelativeDirPath()).toBe(join(".kilo", "rules"));

      // A kilo.jsonc file is also produced with the non-root rule registered.
      const kiloConfig = result.find((f) => f.getRelativeFilePath() === "kilo.jsonc");
      expect(kiloConfig).toBeDefined();
      const json = JSON.parse(kiloConfig!.getFileContent());
      expect(json.instructions).toEqual([".kilo/rules/detail.md"]);
      // Root AGENTS.md must NOT be registered.
      expect(json.instructions).not.toContain("AGENTS.md");
    });

    it("should preserve a pre-existing mcp block in kilo.jsonc when registering instructions", async () => {
      const existingConfig = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
      };
      await writeFileContent(join(testDir, "kilo.jsonc"), JSON.stringify(existingConfig, null, 2));

      const processor = new RulesProcessor({ logger, toolTarget: "kilo" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "detail.md",
          frontmatter: { root: false, targets: ["*"] },
          body: "Detail rule",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      const kiloConfig = result.find((f) => f.getRelativeFilePath() === "kilo.jsonc");
      expect(kiloConfig).toBeDefined();
      const json = JSON.parse(kiloConfig!.getFileContent());
      expect(json.mcp).toEqual(existingConfig.mcp);
      expect(json.instructions).toEqual([".kilo/rules/detail.md"]);
    });

    it("should not produce a kilo.jsonc when only a root rule exists", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "kilo" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["*"] },
          body: "Root rule",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      expect(result.find((f) => f.getRelativeFilePath() === "kilo.jsonc")).toBeUndefined();
    });
  });

  describe("opencode instructions registration", () => {
    it("should register non-root rules in opencode.jsonc instructions and not the root rule", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "opencode" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["*"] },
          body: "Root rule",
        }),
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "detail.md",
          frontmatter: { root: false, targets: ["*"] },
          body: "Detail rule",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      // The non-root rule is emitted under .opencode/memories/
      const ruleFile = result.find((f) => f.getRelativeFilePath() === "detail.md");
      expect(ruleFile).toBeDefined();
      expect(ruleFile?.getRelativeDirPath()).toBe(join(".opencode", "memories"));

      // An opencode.jsonc file is also produced with the non-root rule registered.
      const opencodeConfig = result.find((f) => f.getRelativeFilePath() === "opencode.jsonc");
      expect(opencodeConfig).toBeDefined();
      const json = JSON.parse(opencodeConfig!.getFileContent());
      expect(json.instructions).toEqual([".opencode/memories/detail.md"]);
      // Root AGENTS.md must NOT be registered (it is auto-loaded).
      expect(json.instructions).not.toContain("AGENTS.md");
    });

    it("should not produce an opencode.jsonc when only a root rule exists", async () => {
      const processor = new RulesProcessor({ logger, toolTarget: "opencode" });

      const rulesyncRules = [
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["*"] },
          body: "Root rule",
        }),
      ];

      const result = await processor.convertRulesyncFilesToToolFiles(rulesyncRules);

      expect(
        result.find(
          (f) =>
            f.getRelativeFilePath() === "opencode.jsonc" ||
            f.getRelativeFilePath() === "opencode.json",
        ),
      ).toBeUndefined();
    });
  });
  describe("output roots that hold glob metacharacters", () => {
    // Every scan below spells the project root into `findFilesByGlobs`'s `cwd`
    // rather than into the pattern. Spelled into the pattern, `project(glob)` is
    // a picomatch group and matches nothing at all -- and an empty scan is not a
    // visible failure: on the input side it reads as "every rule was deleted",
    // so `--delete` removes generated files it can no longer regenerate and the
    // run still reports success.

    it("should load rulesync rules from a root that holds glob metacharacters", async () => {
      const literalRoot = join(testDir, "project(glob)");
      await writeFileContent(
        join(literalRoot, RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md"),
        '---\nroot: true\ntargets: ["*"]\n---\n\nRoot rule',
      );

      const processor = new RulesProcessor({
        logger,
        outputRoot: literalRoot,
        inputRoots: [join(literalRoot, RULESYNC_RELATIVE_DIR_PATH)],
        toolTarget: "claudecode",
      });

      const rulesyncFiles = await processor.loadRulesyncFiles();

      expect(rulesyncFiles.map((file) => file.getRelativeFilePath())).toEqual(["overview.md"]);
    });

    it("should load root and non-root tool files for deletion from such a root", async () => {
      const literalRoot = join(testDir, "project{a,b}");
      await writeFileContent(join(literalRoot, "CLAUDE.md"), "# Root");
      await writeFileContent(join(literalRoot, ".claude", "rules", "detail.md"), "# Detail");

      const processor = new RulesProcessor({
        logger,
        outputRoot: literalRoot,
        toolTarget: "claudecode",
      });

      const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

      expect(filesToDelete.map((file) => file.getRelativeFilePath()).toSorted()).toEqual([
        "CLAUDE.md",
        "detail.md",
      ]);
    });

    it("should find the local root file from such a root", async () => {
      // `getLocalRootFileGlob` overrides where this one is looked for, so it
      // takes a different path through the processor than the root file above.
      const literalRoot = join(testDir, "project(glob)");
      await writeFileContent(join(literalRoot, ".rovodev", "AGENTS.md"), "# Root");
      await writeFileContent(join(literalRoot, "AGENTS.local.md"), "# Local root");

      const processor = new RulesProcessor({
        logger,
        outputRoot: literalRoot,
        toolTarget: "rovodev",
      });

      const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

      expect(filesToDelete.map((file) => file.getRelativeFilePath())).toContain("AGENTS.local.md");
    });

    it("should find nested subproject files from such a root", async () => {
      const literalRoot = join(testDir, "project(glob)");
      await writeFileContent(join(literalRoot, "AGENTS.md"), "# Root");
      await writeFileContent(join(literalRoot, "packages", "api", "AGENTS.md"), "# Nested");

      const processor = new RulesProcessor({
        logger,
        outputRoot: literalRoot,
        toolTarget: "agentsmd",
      });

      const toolFiles = await processor.loadToolFiles();

      expect(toolFiles.map((file) => file.getRelativeDirPath())).toContain(join("packages", "api"));
    });

    // `*` is not a legal filename character on Windows.
    it.skipIf(process.platform === "win32")(
      "should not sweep a sibling project when the root ends in a wildcard",
      async () => {
        // The false-positive side: a root read as a pattern reaches into the
        // sibling `projectOTHERx`. Here the stray path does not survive as far
        // as the deletion list -- `checkPathTraversal` rejects it and the whole
        // scan is discarded -- so the visible damage is that the sweep silently
        // finds nothing, not that it deletes a stranger's file. Either way the
        // root must be a directory, not a pattern.
        const literalRoot = join(testDir, "project*x");
        await writeFileContent(join(literalRoot, "CLAUDE.md"), "# Mine");
        await writeFileContent(
          join(testDir, "projectOTHERx", ".claude", "rules", "theirs.md"),
          "# Theirs",
        );

        const processor = new RulesProcessor({
          logger,
          outputRoot: literalRoot,
          toolTarget: "claudecode",
        });

        const filesToDelete = await processor.loadToolFiles({ forDeletion: true });

        expect(filesToDelete.map((file) => file.getRelativeFilePath())).toEqual(["CLAUDE.md"]);
      },
    );
  });
  describe("language", () => {
    const rootRule = (body = "# Overview\n\nProject rules.") =>
      new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "overview.md",
        frontmatter: { root: true, targets: ["*"] },
        body,
      });
    const nestedRule = () =>
      new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "details.md",
        frontmatter: { root: false, targets: ["*"] },
        body: "# Details\n\nMore rules.",
      });
    it("appends the block to the root file only for a root-marking target", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsmd",
        language: "ja",
      });

      const result = await processor.convertRulesyncFilesToToolFiles([rootRule(), nestedRule()]);

      const root = result.find((file) => file.getRelativeFilePath() === "AGENTS.md");
      const nested = result.find((file) => file.getRelativeFilePath() === "details.md");
      expect(root?.getFileContent().endsWith(languageBlock("ja"))).toBe(true);
      expect(root?.getFileContent().split("---")).toHaveLength(2);
      expect(nested?.getFileContent()).not.toContain("You must always answer in");
    });

    it("appends the block after the reference section so it closes the file", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "copilot",
        language: "fr",
      });

      const result = await processor.convertRulesyncFilesToToolFiles([rootRule(), nestedRule()]);

      const root = result.find((file) => file.getRelativeFilePath() === "copilot-instructions.md");
      const content = root?.getFileContent() ?? "";
      expect(content.indexOf("Project rules.")).toBeLessThan(
        content.indexOf(buildLanguageInstruction("fr")),
      );
      expect(content.endsWith(buildLanguageInstruction("fr"))).toBe(true);
    });

    it("appends the block to the file produced from the root source for Cursor, after its frontmatter", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "cursor",
        language: "ja",
      });

      const result = await processor.convertRulesyncFilesToToolFiles([rootRule(), nestedRule()]);

      const root = result.find((file) => file.getRelativeFilePath() === "overview.mdc");
      const nested = result.find((file) => file.getRelativeFilePath() === "details.mdc");
      expect(root?.getFileContent().startsWith("---\n")).toBe(true);
      expect(root?.getFileContent().endsWith(languageBlock("ja"))).toBe(true);
      expect(nested?.getFileContent()).not.toContain("You must always answer in");
    });

    it.each(
      RulesProcessor.getToolTargets().filter(
        (target) => target !== "claudecode" && target !== "claudecode-legacy",
      ),
    )(
      "closes every file built from the root source, and no other, with one block for %s",
      async (toolTarget) => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget,
          language: "en",
        });

        const result = await processor.convertRulesyncFilesToToolFiles([rootRule(), nestedRule()]);

        // The root body may land in more than one file (Rovo Dev mirrors its
        // root to ./AGENTS.md); each such file ends with exactly one block, and
        // the nested rule's file carries none.
        const rootFiles = result.filter((file) => file.getFileContent().includes("Project rules."));
        expect(rootFiles.length).toBeGreaterThanOrEqual(1);
        for (const file of rootFiles) {
          expect(file.getFileContent().endsWith(buildLanguageInstruction("en"))).toBe(true);
          expect(file.getFileContent().split("You must always answer in")).toHaveLength(2);
        }
        for (const otherFile of result.filter((file) => !rootFiles.includes(file))) {
          expect(otherFile.getFileContent()).not.toContain("You must always answer in");
        }
      },
    );

    it("emits the instruction alone when the root body is empty", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codexcli",
        language: "ja",
      });

      const result = await processor.convertRulesyncFilesToToolFiles([rootRule("")]);

      expect(result[0]?.getFileContent()).toBe(buildLanguageInstruction("ja"));
    });

    it("appends nothing when language is unset", async () => {
      const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });

      const result = await processor.convertRulesyncFilesToToolFiles([rootRule()]);

      expect(result[0]?.getFileContent()).toBe("# Overview\n\nProject rules.");
    });

    it.each(["claudecode", "claudecode-legacy"] as const)(
      "writes Claude Code's native setting instead of a block for %s",
      async (toolTarget) => {
        const processor = new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget,
          language: "ja",
        });

        const result = await processor.convertRulesyncFilesToToolFiles([rootRule(), nestedRule()]);

        const claudeMd = result.find((file) => file.getRelativeFilePath() === "CLAUDE.md");
        expect(claudeMd?.getFileContent()).not.toContain("You must always answer in");
        const settings = result.find((file) => file instanceof ClaudecodeLanguageSettings);
        expect(settings?.getRelativeDirPath()).toBe(".claude");
        expect(settings?.getRelativeFilePath()).toBe("settings.local.json");
        expect(JSON.parse(settings?.getFileContent() ?? "{}").language).toBe("japanese");
      },
    );

    it("writes the global Claude Code setting to ~/.claude/settings.json", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
        language: "ja",
        global: true,
      });

      const result = await processor.convertRulesyncFilesToToolFiles([rootRule()]);

      const settings = result.find((file) => file instanceof ClaudecodeLanguageSettings);
      expect(settings?.getRelativeFilePath()).toBe("settings.json");
    });

    it("does not touch the Claude Code settings file when language is unset", async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const result = await processor.convertRulesyncFilesToToolFiles([rootRule()]);

      expect(result.some((file) => file instanceof ClaudecodeLanguageSettings)).toBe(false);
    });

    it("strips a generated block on import so a regenerate yields exactly one block", async () => {
      const body = "# Overview\n\nProject rules.";
      const generator = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codexcli",
        language: "ja",
      });
      const [generated] = await generator.convertRulesyncFilesToToolFiles([rootRule(body)]);
      await writeFileContent(join(testDir, "AGENTS.md"), generated!.getFileContent());

      const importer = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
      const imported = await importer.convertToolFilesToRulesyncFiles(
        await importer.loadToolFiles(),
      );
      const importedRule = imported.find(
        (file): file is RulesyncRule => file instanceof RulesyncRule,
      );
      expect(importedRule?.getBody()).toBe(body);
      expect(importedRule?.getFrontmatter().root).toBe(true);

      const [regenerated] = await generator.convertRulesyncFilesToToolFiles([importedRule!]);
      expect(regenerated?.getFileContent()).toBe(generated!.getFileContent());
      expect(regenerated?.getFileContent().split("You must always answer in")).toHaveLength(2);
    });

    it("strips a block written for a different language than the current one", async () => {
      await writeFileContent(
        join(testDir, "AGENTS.md"),
        `# Overview\n\nProject rules.${languageBlock("fr")}\n`,
      );

      const importer = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
      const imported = await importer.convertToolFilesToRulesyncFiles(
        await importer.loadToolFiles(),
      );
      const importedRule = imported.find(
        (file): file is RulesyncRule => file instanceof RulesyncRule,
      );
      expect(importedRule?.getBody()).toBe("# Overview\n\nProject rules.");
    });

    it("strips the block from a Cursor import, whose root file imports as a non-root rule", async () => {
      const generator = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "cursor",
        language: "ja",
      });
      const [generated] = await generator.convertRulesyncFilesToToolFiles([rootRule()]);
      await ensureDir(join(testDir, ".cursor", "rules"));
      await writeFileContent(
        join(testDir, ".cursor", "rules", "overview.mdc"),
        generated!.getFileContent(),
      );

      const importer = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "cursor" });
      const imported = await importer.convertToolFilesToRulesyncFiles(
        await importer.loadToolFiles(),
      );
      const importedRule = imported.find(
        (file): file is RulesyncRule => file instanceof RulesyncRule,
      );
      expect(importedRule?.getBody()).toBe("# Overview\n\nProject rules.");
    });

    it.each(
      RulesProcessor.getToolTargets({ global: true }).filter(
        (target) => target !== "claudecode" && target !== "claudecode-legacy",
      ),
    )("closes every global root-content file with one block for %s", async (toolTarget) => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget,
        language: "en",
        global: true,
      });

      // Root only: some global layouts (such as Rovo Dev) have no
      // home for a nested rule and reject one.
      const result = await processor.convertRulesyncFilesToToolFiles([rootRule()]);

      const rootFiles = result.filter((file) => file.getFileContent().includes("Project rules."));
      expect(rootFiles.length).toBeGreaterThanOrEqual(1);
      for (const file of rootFiles) {
        expect(file.getFileContent().endsWith(buildLanguageInstruction("en"))).toBe(true);
        expect(file.getFileContent().split("You must always answer in")).toHaveLength(2);
      }
      for (const otherFile of result.filter((file) => !rootFiles.includes(file))) {
        expect(otherFile.getFileContent()).not.toContain("You must always answer in");
      }
    });

    it("appends the block to the file built from the first root source only when several are root", async () => {
      const secondRoot = () =>
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "second.md",
          frontmatter: { root: true, targets: ["*"] },
          body: "# Second\n\nAlso root.",
        });
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "cursor",
        language: "ja",
      });

      const result = await processor.convertRulesyncFilesToToolFiles([
        rootRule(),
        secondRoot(),
        nestedRule(),
      ]);
      const contentOf = (name: string) =>
        result.find((file) => file.getRelativeFilePath() === name)?.getFileContent() ?? "";
      expect(contentOf("overview.mdc").endsWith(languageBlock("ja"))).toBe(true);
      expect(contentOf("second.mdc")).not.toContain("You must always answer in");
      expect(contentOf("details.mdc")).not.toContain("You must always answer in");

      // Source order decides which root source is first.
      const reordered = await processor.convertRulesyncFilesToToolFiles([secondRoot(), rootRule()]);
      const reorderedContentOf = (name: string) =>
        reordered.find((file) => file.getRelativeFilePath() === name)?.getFileContent() ?? "";
      expect(reorderedContentOf("second.mdc").endsWith(languageBlock("ja"))).toBe(true);
      expect(reorderedContentOf("overview.mdc")).not.toContain("You must always answer in");
    });

    it("neither appends the block to a separate local-root file nor strips one from it on import", async () => {
      const localRootRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "personal.md",
        frontmatter: { localRoot: true, targets: ["rovodev"] },
        body: "# Personal\n\nMy own rules.",
      });
      const generator = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "rovodev",
        language: "ja",
      });

      const generated = await generator.convertRulesyncFilesToToolFiles([
        rootRule(),
        localRootRule,
      ]);
      const localFile = generated.find((file) => file.getRelativeFilePath() === "AGENTS.local.md");
      expect(localFile?.getFileContent()).toBe("# Personal\n\nMy own rules.");
      const rootFiles = generated.filter((file) =>
        file.getFileContent().includes("Project rules."),
      );
      expect(rootFiles.length).toBeGreaterThanOrEqual(1);
      for (const file of rootFiles) {
        expect(file.getFileContent().endsWith(languageBlock("ja"))).toBe(true);
      }

      const authoredLocal = `# Personal\n\nMy own rules.${languageBlock("ja")}\n`;
      await ensureDir(join(testDir, ".rovodev"));
      await writeFileContent(join(testDir, ".rovodev", "AGENTS.md"), "# Root");
      await writeFileContent(join(testDir, "AGENTS.local.md"), authoredLocal);
      const importer = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "rovodev" });
      const imported = await importer.convertToolFilesToRulesyncFiles(
        await importer.loadToolFiles(),
      );
      const localRule = findLocalRule(imported, "AGENTS.local.md") as RulesyncRule | undefined;
      expect(localRule?.getFrontmatter().localRoot).toBe(true);
      expect(localRule?.getBody()).toBe(authoredLocal);
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("Removed the answer-language block"),
      );
    });

    it("warns once per file when a block is stripped on import, and stays quiet otherwise", async () => {
      await writeFileContent(
        join(testDir, "AGENTS.md"),
        `# Overview\n\nProject rules.${languageBlock("ja")}\n`,
      );

      const importer = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
      await importer.convertToolFilesToRulesyncFiles(await importer.loadToolFiles());
      // A second target reading the same file reports nothing more.
      const secondImporter = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsmd",
      });
      await secondImporter.convertToolFilesToRulesyncFiles(await secondImporter.loadToolFiles());

      const stripWarnings = logger.warn.mock.calls.filter(([message]) =>
        String(message).includes("Removed the answer-language block"),
      );
      expect(stripWarnings).toHaveLength(1);
      expect(stripWarnings[0]?.[0]).toContain("AGENTS.md");
      expect(stripWarnings[0]?.[0]).toContain('"language" in rulesync.jsonc');

      logger.warn.mockClear();
      await writeFileContent(join(testDir, "AGENTS.md"), "# Overview\n\nProject rules.\n");
      const plainImporter = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codexcli",
      });
      await plainImporter.convertToolFilesToRulesyncFiles(await plainImporter.loadToolFiles());
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("Removed the answer-language block"),
      );
    });
  });
});

describe("RulesProcessor with preserveUnmanagedContent", () => {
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

  const rules = () => [
    new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "overview.md",
      frontmatter: { root: true, targets: ["*"] },
      body: "# Generated rules",
    }),
    new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "style.md",
      frontmatter: { root: false, targets: ["*"] },
      body: "# Style",
    }),
  ];

  it("fences the root rule file and keeps content outside the fence", async () => {
    const processor = new RulesProcessor({
      logger,
      outputRoot: testDir,
      toolTarget: "claudecode",
      preserveUnmanagedContent: true,
    });
    const toolFiles = await processor.convertRulesyncFilesToToolFiles(rules());
    await processor.writeAiFiles(toolFiles);

    const rootPath = join(testDir, "CLAUDE.md");
    const first = await readFileContent(rootPath);
    expect(first.startsWith("<!-- Generated by Rulesync -->\n")).toBe(true);
    expect(first.endsWith("<!-- End of Rulesync -->\n")).toBe(true);
    // Per-rule files in the rules directory stay wholly rulesync's.
    const nonRoot = await readFileContent(join(testDir, ".claude", "rules", "style.md"));
    expect(nonRoot).not.toContain("Generated by Rulesync");

    await writeFileContent(rootPath, `My top note\n\n${first}\n# My local note\n`);
    const rewritten = await processor.writeAiFiles(
      await processor.convertRulesyncFilesToToolFiles(rules()),
    );
    // Hand-written content outside the fence is not drift.
    expect(rewritten.count).toBe(0);
    expect(await readFileContent(rootPath)).toBe(`My top note\n\n${first}\n# My local note\n`);
  });

  it("reports a stale fenced body as drift under --check without writing", async () => {
    const rootPath = join(testDir, "CLAUDE.md");
    await writeFileContent(
      rootPath,
      "note\n<!-- Generated by Rulesync -->\n# Stale\n<!-- End of Rulesync -->\n",
    );
    const processor = new RulesProcessor({
      logger,
      outputRoot: testDir,
      toolTarget: "claudecode",
      preserveUnmanagedContent: true,
      dryRun: true,
    });
    const result = await processor.writeAiFiles(
      await processor.convertRulesyncFilesToToolFiles(rules()),
    );
    expect(result.paths).toContain("CLAUDE.md");
    // A dry run leaves the file alone.
    expect(await readFileContent(rootPath)).toContain("# Stale");
  });

  it("leaves a file whose fence has lost its end marker as it is, with a warning", async () => {
    const rootPath = join(testDir, "CLAUDE.md");
    const original = "<!-- Generated by Rulesync -->\n# Stale\n\n# My note\n";
    await writeFileContent(rootPath, original);
    const warnings = createMockLogger();
    const processor = new RulesProcessor({
      logger: warnings,
      outputRoot: testDir,
      toolTarget: "claudecode",
      preserveUnmanagedContent: true,
    });

    const result = await processor.writeAiFiles(
      await processor.convertRulesyncFilesToToolFiles(rules()),
    );

    // Reported as refused, so `generate --check` fails instead of passing.
    expect(result.refusedPaths).toEqual(["CLAUDE.md"]);
    expect(warnings.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "Left CLAUDE.md as it is: it has a `<!-- Generated by Rulesync -->` line but no `<!-- End of Rulesync -->` line after it",
      ),
    );
    expect(await readFileContent(rootPath)).toBe(original);
  });

  it("leaves a file whose end marker is only quoted in a code block as it is, on write and removal", async () => {
    const rootPath = join(testDir, "CLAUDE.md");
    // The end marker was deleted by hand; a later note quotes one in code.
    const original =
      "# Top\n<!-- Generated by Rulesync -->\n# Stale\n# My note\n```\n<!-- End of Rulesync -->\n```\n# Tail\n";
    await writeFileContent(rootPath, original);
    const refusal =
      "Left CLAUDE.md as it is: it has a `<!-- Generated by Rulesync -->` line (line 2) but no `<!-- End of Rulesync -->` line after it outside code blocks (the one on line 6 is inside a code block)";

    const processor = new RulesProcessor({
      logger: createMockLogger(),
      outputRoot: testDir,
      toolTarget: "claudecode",
      preserveUnmanagedContent: true,
    });
    const removed = await processor.removeOrphanAiFiles(
      await processor.loadToolFiles({ forDeletion: true }),
      [],
    );
    expect(removed).toBe(0);
    expect(await readFileContent(rootPath)).toBe(original);

    // A preview refuses it like the write does, so `--check` fails.
    // The warning is given once per run, so one logger collects it.
    const warnings = createMockLogger();
    for (const dryRun of [true, false, false]) {
      const writer = new RulesProcessor({
        logger: warnings,
        outputRoot: testDir,
        toolTarget: "claudecode",
        preserveUnmanagedContent: true,
        dryRun,
      });
      const result = await writer.writeAiFiles(
        await writer.convertRulesyncFilesToToolFiles(rules()),
      );
      expect(result.refusedPaths).toEqual(["CLAUDE.md"]);
      expect(result.paths).not.toContain("CLAUDE.md");
      expect(await readFileContent(rootPath)).toBe(original);
    }
    expect(warnings.warn).toHaveBeenCalledTimes(1);
    expect(warnings.warn).toHaveBeenCalledWith(expect.stringContaining(refusal));

    // With the end marker put back, the file is written again and the text
    // after the fence, quoted marker included, is kept.
    const fixed =
      "# Top\n<!-- Generated by Rulesync -->\n# Stale\n<!-- End of Rulesync -->\n# My note\n```\n<!-- End of Rulesync -->\n```\n# Tail\n";
    await writeFileContent(rootPath, fixed);
    const fixedResult = await processor.writeAiFiles(
      await processor.convertRulesyncFilesToToolFiles(rules()),
    );
    expect(fixedResult.refusedPaths).toBeUndefined();
    const written = await readFileContent(rootPath);
    expect(written.startsWith("# Top\n<!-- Generated by Rulesync -->\n")).toBe(true);
    expect(written).not.toContain("# Stale");
    expect(
      written.endsWith(
        "<!-- End of Rulesync -->\n# My note\n```\n<!-- End of Rulesync -->\n```\n# Tail\n",
      ),
    ).toBe(true);
    const again = await processor.writeAiFiles(
      await processor.convertRulesyncFilesToToolFiles(rules()),
    );
    expect(again.count).toBe(0);
    expect(await readFileContent(rootPath)).toBe(written);
  });

  it("names the lines of the file as it stands when the Codex review section sits above the fence", async () => {
    const agentsMd = join(testDir, "AGENTS.md");
    await writeFileContent(
      agentsMd,
      [
        "<!-- Generated by Rulesync checks -->",
        "## Code Review Rules",
        "",
        "<!-- rulesync:check:a -->",
        "### a",
        "x",
        "<!-- End of Rulesync checks -->",
        "",
        "<!-- Generated by Rulesync -->",
        "# Rules",
        "```sh",
        "x",
        "<!-- End of Rulesync -->",
        "hand",
        "",
      ].join("\n"),
    );
    const original = await readFileContent(agentsMd);
    const warnings = createMockLogger();
    const processor = new RulesProcessor({
      logger: warnings,
      outputRoot: testDir,
      toolTarget: "agentsmd",
      preserveUnmanagedContent: true,
    });

    const result = await processor.writeAiFiles(
      await processor.convertRulesyncFilesToToolFiles(rules()),
    );

    expect(result.refusedPaths).toEqual(["AGENTS.md"]);
    expect(warnings.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "Left the rule content of AGENTS.md as it is: it has a `<!-- Generated by Rulesync -->` line (line 9) but no `<!-- End of Rulesync -->` line after it outside code blocks (the one on line 13 is inside a code block)",
      ),
    );
    expect(await readFileContent(agentsMd)).toBe(original);
  });

  it("warns on import when it reads the fence up to an end marker inside a code block", async () => {
    // The end marker was deleted by hand; a quote below holds one in code.
    await writeFileContent(
      join(testDir, "CLAUDE.md"),
      "HAND BEFORE\n<!-- Generated by Rulesync -->\n# Gen\n\nHAND1\n\n```md\n<!-- End of Rulesync -->\n```\n\nHAND2\n",
    );
    const warnings = createMockLogger();
    const processor = new RulesProcessor({
      logger: warnings,
      outputRoot: testDir,
      toolTarget: "claudecode",
      preserveUnmanagedContent: true,
    });

    await processor.convertToolFilesToRulesyncFiles(await processor.loadToolFiles());

    expect(warnings.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "CLAUDE.md: no `<!-- End of Rulesync -->` line outside code blocks follows its `<!-- Generated by Rulesync -->` line (line 2), so line 8, inside a code block, was taken as the end marker",
      ),
    );
  });

  describe("the refusal and the splice read the same content", () => {
    const F = "```";
    const checksSection = [
      "<!-- Generated by Rulesync checks -->",
      "## Code Review Rules",
      "",
      "<!-- rulesync:check:sql -->",
      "x",
      "<!-- End of Rulesync checks -->",
    ];
    const rootRule = (): AgentsMdRule => {
      const rule = new AgentsMdRule({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "AGENTS.md",
        fileContent: "# Root\nbody\n",
        root: true,
      });
      rule.enableUnmanagedContentPreservation();
      return rule;
    };
    const withFrontmatter = "---\ntitle: x\n---\n# Root\nbody\n";

    it("refuses a file whose fence reads as unclosed only once the Codex review section is taken out", () => {
      // With the section gone, the `---` block opens the file and is taken as
      // the frontmatter the generated one replaces, so the code fence inside
      // it no longer hides the start marker and the end marker is in code.
      const existingContent = [
        ...checksSection,
        "---",
        F,
        "---",
        "<!-- Generated by Rulesync -->",
        "old body",
        F,
        "<!-- End of Rulesync -->",
        F,
        "USER TEXT AFTER",
        F,
        "",
      ].join("\n");
      const rule = rootRule();
      expect(rule.mayHoldCodexReviewSection()).toBe(true);

      const refusal = rule.describeWriteRefusal({
        existingContent,
        generatedContent: withFrontmatter,
      });
      // Lines of the file as it stands, section included.
      expect(refusal).toContain(
        "line (line 10) but no `<!-- End of Rulesync -->` line after it outside code blocks (the one on line 13 is inside a code block)",
      );
    });

    it("decides the refusal on the content the splice is given, whatever sits around the fence", () => {
      const sections = [[], checksSection];
      const tops = [[], ["---", F, "---"], ["---", "a: b", "---"], [F, "code", F], [F]];
      const fences = [
        ["<!-- Generated by Rulesync -->", "old body", "<!-- End of Rulesync -->"],
        ["<!-- Generated by Rulesync -->", "old body", F, "<!-- End of Rulesync -->", F],
        ["<!-- Generated by Rulesync -->", "old body", F, "<!-- End of Rulesync -->"],
        ["<!-- Generated by Rulesync -->", "old body"],
      ];
      const tails = [["USER TEXT AFTER"], [F, "USER TEXT AFTER", F], []];
      let refused = 0;
      let written = 0;
      let warned = 0;
      for (const generatedContent of ["# Root\nbody\n", withFrontmatter]) {
        for (const sectionAbove of sections) {
          for (const sectionBelow of sections) {
            if (sectionAbove.length > 0 && sectionBelow.length > 0) continue;
            for (const top of tops) {
              for (const fence of fences) {
                for (const tail of tails) {
                  const existingContent = [
                    ...sectionAbove,
                    ...top,
                    ...fence,
                    ...tail,
                    ...sectionBelow,
                    "",
                  ].join("\n");
                  // Layouts whose section markers are malformed are refused
                  // for that reason, before the fence is looked at.
                  if (describeMalformedCodexReviewSection(existingContent) !== undefined) continue;
                  const spliced = removeCodexReviewSection(existingContent) ?? existingContent;
                  const expected = describeUnclosedRuleManagedBlock({
                    existingContent: spliced,
                    generatedContent,
                  });
                  const rule = rootRule();
                  const refusal = rule.describeWriteRefusal({ existingContent, generatedContent });
                  expect(refusal !== undefined, existingContent).toBe(expected !== undefined);
                  if (refusal === undefined) {
                    written += 1;
                    // The warning about a guessed fence reads it the same way.
                    const expectedGuess = describeRuleManagedBlockGuess({
                      existingContent: spliced,
                      generatedContent,
                      preview: true,
                    });
                    const warning = rule.describeWriteWarning({
                      existingContent,
                      generatedContent,
                      preview: true,
                    });
                    expect(warning !== undefined, existingContent).toBe(
                      expectedGuess !== undefined,
                    );
                    if (warning !== undefined) warned += 1;
                    // What is written is the splice of that same content.
                    const composed = rule.composeWrittenContent({
                      existingContent,
                      generatedContent,
                    });
                    expect(
                      composed.startsWith(
                        spliceRuleManagedBlock({
                          existingContent: spliced,
                          generatedContent,
                        }).trimEnd(),
                      ),
                      existingContent,
                    ).toBe(true);
                  } else {
                    refused += 1;
                  }
                }
              }
            }
          }
        }
      }
      expect(refused).toBeGreaterThan(0);
      expect(written).toBeGreaterThan(0);
      expect(warned).toBeGreaterThan(0);
    });

    it("warns about a start marker hidden in code only once the Codex review section is taken out", () => {
      // With the section gone, the `---` block opens the file and is replaced
      // by the generated frontmatter, so the code block that follows it opens
      // instead of closing one, and hides the start marker: the whole file is
      // rewritten, which the warning has to say.
      const existingContent = [
        ...checksSection,
        "---",
        F,
        "---",
        F,
        "<!-- Generated by Rulesync -->",
        "old body",
        "<!-- End of Rulesync -->",
        "",
      ].join("\n");
      const rule = rootRule();
      expect(
        rule.describeWriteRefusal({ existingContent, generatedContent: withFrontmatter }),
      ).toBe(undefined);
      // Line of the file as it stands, section included.
      expect(
        rule.describeWriteWarning({
          existingContent,
          generatedContent: withFrontmatter,
          preview: true,
        }),
      ).toContain("`<!-- Generated by Rulesync -->` line (line 11) is inside a code block");
    });

    it("does not warn about a fence the splice finds once the Codex review section is taken out", () => {
      // The code fence sits inside the `---` block the generated frontmatter
      // replaces, so it hides nothing from the splice.
      const existingContent = [
        ...checksSection,
        "---",
        F,
        "---",
        "<!-- Generated by Rulesync -->",
        "old body",
        "<!-- End of Rulesync -->",
        "",
      ].join("\n");
      const rule = rootRule();
      expect(
        rule.describeWriteWarning({
          existingContent,
          generatedContent: withFrontmatter,
          preview: true,
        }),
      ).toBeUndefined();
      expect(
        rule.composeWrittenContent({ existingContent, generatedContent: withFrontmatter }),
      ).toContain("<!-- Generated by Rulesync -->\n# Root\nbody\n<!-- End of Rulesync -->");
    });
  });

  it("writes the whole file when the option is off", async () => {
    const rootPath = join(testDir, "CLAUDE.md");
    await writeFileContent(
      rootPath,
      "note\n<!-- Generated by Rulesync -->\n# Stale\n<!-- End of Rulesync -->\n",
    );
    const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });
    await processor.writeAiFiles(await processor.convertRulesyncFilesToToolFiles(rules()));
    const content = await readFileContent(rootPath);
    expect(content).not.toContain("note");
    expect(content).not.toContain("Generated by Rulesync");
  });

  const fencedAgentsMd =
    "My top note\n\n<!-- Generated by Rulesync -->\n# Generated rules\n<!-- End of Rulesync -->\n\n# My local note\n";

  const importRoot = async (preserveUnmanagedContent: boolean) => {
    await writeFileContent(join(testDir, "AGENTS.md"), fencedAgentsMd);
    const processor = new RulesProcessor({
      logger,
      outputRoot: testDir,
      toolTarget: "agentsmd",
      preserveUnmanagedContent,
    });
    const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
      await processor.loadToolFiles(),
    );
    return rulesyncFiles.find(
      (file): file is RulesyncRule =>
        file instanceof RulesyncRule && file.getFrontmatter().root === true,
    );
  };

  it("imports only the fenced part of a root rule file", async () => {
    expect((await importRoot(true))?.getBody()).toBe("# Generated rules");
  });

  it("imports the whole file when the option is off, even if it quotes the markers", async () => {
    const body = (await importRoot(false))?.getBody();
    expect(body).toContain("My top note");
    expect(body).toContain("# My local note");
  });

  it("removes only the fenced block of an orphaned root file in the --delete sweep", async () => {
    await writeFileContent(join(testDir, "AGENTS.md"), fencedAgentsMd);
    const processor = new RulesProcessor({
      logger,
      outputRoot: testDir,
      toolTarget: "agentsmd",
      preserveUnmanagedContent: true,
    });
    const existing = await processor.loadToolFiles({ forDeletion: true });
    const removed = await processor.removeOrphanAiFiles(existing, []);
    expect(removed).toBe(1);
    expect(await readFileContent(join(testDir, "AGENTS.md"))).toBe(
      "My top note\n\n\n# My local note\n",
    );
    expect(processor.getSweepWrites().paths).toEqual(["AGENTS.md"]);
    expect(processor.getRemovedPaths()).toEqual([]);
  });

  it("leaves a root file without a fence in place on repeated --delete sweeps", async () => {
    const agentsMd = join(testDir, "AGENTS.md");
    await writeFileContent(agentsMd, fencedAgentsMd);
    const sweep = async (dryRun: boolean) => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsmd",
        preserveUnmanagedContent: true,
        dryRun,
      });
      return processor.removeOrphanAiFiles(
        await processor.loadToolFiles({ forDeletion: true }),
        [],
      );
    };
    expect(await sweep(false)).toBe(1);
    const rest = await readFileContent(agentsMd);
    expect(await sweep(true)).toBe(0);
    expect(await sweep(false)).toBe(0);
    expect(await readFileContent(agentsMd)).toBe(rest);
  });

  it("keeps a leading frontmatter above the fence stable across generate and --delete runs", async () => {
    // The generated AGENTS.md body has no frontmatter, so a block above the
    // fence cannot be told apart from one written by hand and is kept.
    const agentsMd = join(testDir, "AGENTS.md");
    const frontmatter = "---\ndescription: old\n---\n";
    await writeFileContent(
      agentsMd,
      `${frontmatter}<!-- Generated by Rulesync -->\n# Old\n<!-- End of Rulesync -->\n`,
    );
    const generate = async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsmd",
        preserveUnmanagedContent: true,
      });
      return processor.writeAiFiles(await processor.convertRulesyncFilesToToolFiles(rules()));
    };
    expect((await generate()).paths).toContain("AGENTS.md");
    const generated = await readFileContent(agentsMd);
    expect(generated.startsWith(`${frontmatter}<!-- Generated by Rulesync -->\n`)).toBe(true);
    expect(generated).toContain("# Generated rules");
    expect(generated).not.toContain("# Old");
    expect((await generate()).count).toBe(0);
    expect(await readFileContent(agentsMd)).toBe(generated);

    const sweep = async () => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsmd",
        preserveUnmanagedContent: true,
      });
      const existing = (await processor.loadToolFiles({ forDeletion: true })).filter(
        (file) => file.getFilePath() === agentsMd,
      );
      return processor.removeOrphanAiFiles(existing, []);
    };
    expect(await sweep()).toBe(1);
    expect(await readFileContent(agentsMd)).toBe(frontmatter);
    expect(await sweep()).toBe(0);
    expect(await readFileContent(agentsMd)).toBe(frontmatter);
  });

  it("deletes a per-rule file that contains the markers as a whole", async () => {
    const perRule = join(testDir, ".claude", "rules", "style.md");
    await writeFileContent(
      perRule,
      "note\n<!-- Generated by Rulesync -->\n# Style\n<!-- End of Rulesync -->\n",
    );
    const processor = new RulesProcessor({
      logger,
      outputRoot: testDir,
      toolTarget: "claudecode",
      preserveUnmanagedContent: true,
    });
    const existing = (await processor.loadToolFiles({ forDeletion: true })).filter(
      (file) => file.getFilePath() === perRule,
    );
    expect(existing).toHaveLength(1);
    await processor.removeOrphanAiFiles(existing, []);
    expect(await fileExists(perRule)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "does not rewrite a file outside the project through an orphaned root file's link in the --delete sweep",
    async () => {
      const outside = await setupTestDirectory();
      try {
        const outsideFile = join(outside.testDir, "AGENTS.md");
        await writeFileContent(outsideFile, fencedAgentsMd);
        await symlink(outsideFile, join(testDir, "AGENTS.md"));
        for (const dryRun of [true, false]) {
          const processor = new RulesProcessor({
            logger,
            outputRoot: testDir,
            toolTarget: "codexcli",
            preserveUnmanagedContent: true,
            dryRun,
          });
          const removed = await processor.removeOrphanAiFiles(
            await processor.loadToolFiles({ forDeletion: true }),
            [],
          );
          expect(removed).toBe(0);
          expect(processor.getSweepWrites().paths).toEqual([]);
        }
        expect(await readFileContent(outsideFile)).toBe(fencedAgentsMd);
      } finally {
        await outside.cleanup();
      }
    },
  );

  it("deletes an orphaned root file as a whole when the option is off", async () => {
    await writeFileContent(join(testDir, "AGENTS.md"), fencedAgentsMd);
    const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });
    await processor.removeOrphanAiFiles(await processor.loadToolFiles({ forDeletion: true }), []);
    expect(await fileExists(join(testDir, "AGENTS.md"))).toBe(false);
  });
});

describe("RulesProcessor.dropImportsDuplicatingSourceRules", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  const writeRule = (fileName: string, frontmatter: string) =>
    writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, fileName),
      `---\n${frontmatter}\n---\nBody of ${fileName}\n`,
    );

  const loadClaudecodeLoop = async () => {
    await writeFileContent(join(testDir, ".claude", "loop.md"), "Check CI.\n");
    return ClaudecodeRule.fromFile({
      outputRoot: testDir,
      relativeDirPath: ".claude",
      relativeFilePath: "loop.md",
    });
  };

  const warnings = () => vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));

  it("drops loop.md with a warning when source loop rules exist under other names", async () => {
    await writeRule("loop-ci.md", 'targets: ["claudecode"]\nclaudecode:\n  channel: loop');
    const loop = await loadClaudecodeLoop();
    await writeFileContent(join(testDir, "CLAUDE.md"), "# Root\n");
    const other = await ClaudecodeRule.fromFile({
      outputRoot: testDir,
      relativeDirPath: ".",
      relativeFilePath: "CLAUDE.md",
    });

    const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });
    const kept = await processor.dropImportsDuplicatingSourceRules([loop, other]);

    expect(kept).toEqual([other]);
    const warning = warnings().find((message) => message.includes("Skipping .claude/loop.md"));
    expect(warning).toContain("on import:");
    expect(warning).toContain("loop-ci.md");
  });

  it("keeps loop.md when no other source loop rule exists", async () => {
    await writeRule("loop.md", 'targets: ["claudecode"]\nclaudecode:\n  channel: loop');
    const loop = await loadClaudecodeLoop();

    const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

    expect(await processor.dropImportsDuplicatingSourceRules([loop])).toEqual([loop]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("counts a LOOP.md source rule as another rule file", async () => {
    await writeRule("LOOP.md", 'targets: ["claudecode"]\nclaudecode:\n  channel: loop');
    const loop = await loadClaudecodeLoop();

    const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });

    expect(await processor.dropImportsDuplicatingSourceRules([loop])).toEqual([]);
  });

  it("ignores source loop rules the include option leaves out", async () => {
    await writeRule("overview.md", 'root: true\ntargets: ["claudecode"]');
    await writeRule("loop-ci.md", 'targets: ["claudecode"]\nclaudecode:\n  channel: loop');
    const loop = await loadClaudecodeLoop();

    const processor = new RulesProcessor({
      logger,
      outputRoot: testDir,
      toolTarget: "claudecode",
      featureOptions: { include: ["overview"] },
    });

    expect(await processor.dropImportsDuplicatingSourceRules([loop])).toEqual([loop]);
  });

  it("passes non-rule tool files through", async () => {
    await writeRule("loop-ci.md", 'targets: ["claudecode"]\nclaudecode:\n  channel: loop');
    const notARule = { getRelativeFilePath: () => "settings.json" };

    const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "claudecode" });
    const files = [notARule] as unknown as Parameters<
      typeof processor.dropImportsDuplicatingSourceRules
    >[0];

    expect(await processor.dropImportsDuplicatingSourceRules(files)).toEqual(files);
  });

  it("is a no-op for a target without the hook", async () => {
    const files = [{ getRelativeFilePath: () => "AGENTS.md" }] as unknown as Parameters<
      RulesProcessor["dropImportsDuplicatingSourceRules"]
    >[0];

    const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });

    // The very same array: returned before any source rule is read.
    expect(await processor.dropImportsDuplicatingSourceRules(files)).toBe(files);
  });
});

describe("RulesProcessor and the Codex review section in AGENTS.md", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  const section =
    "<!-- Generated by Rulesync checks -->\n## Code Review Rules\n\n<!-- rulesync:check:sql -->\n### sql\n\nFlag SQL built by string concatenation.\n<!-- End of Rulesync checks -->\n";

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  const rootRule = () =>
    new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "overview.md",
      frontmatter: { root: true, targets: ["*"] },
      body: "# Generated rules",
    });

  const generateRules = async ({
    toolTarget,
    dryRun = false,
    preserveUnmanagedContent = false,
  }: {
    toolTarget: RulesProcessorToolTarget;
    dryRun?: boolean;
    preserveUnmanagedContent?: boolean;
  }) => {
    const processor = new RulesProcessor({
      logger,
      outputRoot: testDir,
      toolTarget,
      dryRun,
      preserveUnmanagedContent,
    });
    return processor.writeAiFiles(await processor.convertRulesyncFilesToToolFiles([rootRule()]));
  };

  it.each(["agentsmd", "codexcli", "opencode"] as const)(
    "keeps the section when %s rewrites the root AGENTS.md, and is then stable",
    async (toolTarget) => {
      const agentsMd = join(testDir, "AGENTS.md");
      await writeFileContent(agentsMd, `# Old rules\n\n${section}`);

      await generateRules({ toolTarget });
      const written = await readFileContent(agentsMd);
      expect(written).not.toContain("# Old rules");
      expect(written).toContain("# Generated rules");
      expect(written.endsWith(`\n\n${section}`)).toBe(true);

      // A second run, and a --check run, see no drift.
      expect((await generateRules({ toolTarget })).count).toBe(0);
      expect((await generateRules({ toolTarget, dryRun: true })).count).toBe(0);
      expect(await readFileContent(agentsMd)).toBe(written);
    },
  );

  it("keeps the section under preserveUnmanagedRuleContent, even before the file has a fence", async () => {
    const agentsMd = join(testDir, "AGENTS.md");
    await writeFileContent(agentsMd, `# Old rules\n\n${section}`);

    await generateRules({ toolTarget: "agentsmd", preserveUnmanagedContent: true });
    const written = await readFileContent(agentsMd);
    expect(written.startsWith("<!-- Generated by Rulesync -->\n")).toBe(true);
    expect(written).not.toContain("# Old rules");
    expect(written.endsWith(`# Generated rules\n<!-- End of Rulesync -->\n\n${section}`)).toBe(
      true,
    );
    expect(
      (await generateRules({ toolTarget: "agentsmd", preserveUnmanagedContent: true })).count,
    ).toBe(0);
  });

  it("does not look for the section outside the project-root AGENTS.md", async () => {
    const claudeMd = join(testDir, "CLAUDE.md");
    await writeFileContent(claudeMd, `# Old rules\n\n${section}`);
    await generateRules({ toolTarget: "claudecode" });
    expect(await readFileContent(claudeMd)).not.toContain("Code Review Rules");
  });

  it("leaves the section behind when the --delete sweep removes the root AGENTS.md", async () => {
    const agentsMd = join(testDir, "AGENTS.md");
    await writeFileContent(agentsMd, `# Generated rules\n\n${section}`);
    const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });
    const removed = await processor.removeOrphanAiFiles(
      await processor.loadToolFiles({ forDeletion: true }),
      [],
    );
    expect(removed).toBe(1);
    expect(await readFileContent(agentsMd)).toBe(section);
    expect(processor.getRemovedPaths()).toEqual([]);
  });

  it("still deletes a root AGENTS.md without the section in the --delete sweep", async () => {
    const agentsMd = join(testDir, "AGENTS.md");
    await writeFileContent(agentsMd, "# Generated rules\n");
    const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "agentsmd" });
    await processor.removeOrphanAiFiles(await processor.loadToolFiles({ forDeletion: true }), []);
    expect(await fileExists(agentsMd)).toBe(false);
  });

  it("does not import the section into the root rule", async () => {
    await writeFileContent(join(testDir, "AGENTS.md"), `# My rules\n\n${section}\n# After\n`);
    const processor = new RulesProcessor({ logger, outputRoot: testDir, toolTarget: "codexcli" });
    const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
      await processor.loadToolFiles(),
    );
    const root = rulesyncFiles.find(
      (file): file is RulesyncRule =>
        file instanceof RulesyncRule && file.getFrontmatter().root === true,
    );
    expect(root?.getBody()).toBe("# My rules\n\n# After");
  });

  it("refuses to write a root rule that holds a section marker line, with a warning", async () => {
    const agentsMd = join(testDir, "AGENTS.md");
    await writeFileContent(agentsMd, `# Old rules\n\n${section}`);
    const warnings = createMockLogger();
    const processor = new RulesProcessor({
      logger: warnings,
      outputRoot: testDir,
      toolTarget: "agentsmd",
    });
    const quoting = new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "overview.md",
      frontmatter: { root: true, targets: ["*"] },
      body: "# Rules\n\n<!-- Generated by Rulesync checks -->\n\nquoted",
    });
    // Still emitted, so the --delete sweep does not take the file for an orphan.
    const toolFiles = await processor.convertRulesyncFilesToToolFiles([quoting]);
    expect(toolFiles.map((file) => file.getRelativePathFromCwd())).toContain("AGENTS.md");
    const result = await processor.writeAiFiles(toolFiles);
    expect(result.refusedPaths).toEqual(["AGENTS.md"]);
    expect(warnings.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "Left the rule content of AGENTS.md as it is: a root rule holds a line",
      ),
    );
    expect(await readFileContent(agentsMd)).toBe(`# Old rules\n\n${section}`);
  });

  it("refuses a root rule that holds a section marker line before AGENTS.md exists", async () => {
    const agentsMd = join(testDir, "AGENTS.md");
    const warnings = createMockLogger();
    const processor = new RulesProcessor({
      logger: warnings,
      outputRoot: testDir,
      toolTarget: "agentsmd",
    });
    const stray = new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "overview.md",
      frontmatter: { root: true, targets: ["*"] },
      body: "# Rules\n\n<!-- Generated by Rulesync checks -->\n\nstray",
    });

    const result = await processor.writeAiFiles(
      await processor.convertRulesyncFilesToToolFiles([stray]),
    );

    // The next run would read the stray line as the section's start marker.
    expect(result.refusedPaths).toEqual(["AGENTS.md"]);
    expect(result.paths).not.toContain("AGENTS.md");
    expect(await fileExists(agentsMd)).toBe(false);
    expect(warnings.warn).toHaveBeenCalledWith(
      expect.stringContaining("Did not write the rule content of AGENTS.md: a root rule holds"),
    );
  });

  it.each([
    { existing: "section", dryRun: false },
    { existing: "section", dryRun: true },
    // A file of blank lines holds no rule content either.
    { existing: "blank lines", dryRun: false },
    { existing: "blank lines", dryRun: true },
  ])(
    "says the rule content of an AGENTS.md holding only $existing was not written (dryRun: $dryRun)",
    async ({ existing, dryRun }) => {
      const content = existing === "section" ? section : "\n\n";
      const agentsMd = join(testDir, "AGENTS.md");
      const warnings = createMockLogger();
      const processor = new RulesProcessor({
        logger: warnings,
        outputRoot: testDir,
        toolTarget: "agentsmd",
        dryRun,
      });
      const stray = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "overview.md",
        frontmatter: { root: true, targets: ["*"] },
        body: "# Rules\n\n<!-- Generated by Rulesync checks -->\n\nstray",
      });

      const result = await withPreviewWriteOverlay(async () => {
        // In a fresh project the checks feature, which runs before the rules,
        // may have just created AGENTS.md with its section alone.
        if (dryRun) {
          recordPreviewWrite({ filePath: agentsMd, content });
        } else {
          await writeFileContent(agentsMd, content);
        }
        return await processor.writeAiFiles(
          await processor.convertRulesyncFilesToToolFiles([stray]),
        );
      });

      expect(result.refusedPaths).toEqual(["AGENTS.md"]);
      expect(warnings.warn).toHaveBeenCalledWith(
        expect.stringContaining("Did not write the rule content of AGENTS.md: a root rule holds"),
      );
      expect(warnings.warn).not.toHaveBeenCalledWith(expect.stringContaining("Left"));
      if (dryRun) {
        expect(await fileExists(agentsMd)).toBe(false);
      } else {
        expect(await readFileContent(agentsMd)).toBe(content);
      }
    },
  );

  it("leaves an AGENTS.md with malformed section markers as it is, with a warning", async () => {
    const agentsMd = join(testDir, "AGENTS.md");
    const original = `# Hand\n\n<!-- Generated by Rulesync checks -->\n\nPRECIOUS\n\n${section}`;
    await writeFileContent(agentsMd, original);
    const warnings = createMockLogger();
    const processor = new RulesProcessor({
      logger: warnings,
      outputRoot: testDir,
      toolTarget: "agentsmd",
    });
    const result = await processor.writeAiFiles(
      await processor.convertRulesyncFilesToToolFiles([rootRule()]),
    );
    expect(result.paths).not.toContain("AGENTS.md");
    // Reported as refused, so `generate --check` fails instead of passing.
    expect(result.refusedPaths).toEqual(["AGENTS.md"]);
    expect(await readFileContent(agentsMd)).toBe(original);
    expect(warnings.warn).toHaveBeenCalledWith(
      expect.stringContaining("Left the rule content of AGENTS.md as it is"),
    );

    const removed = await processor.removeOrphanAiFiles(
      await processor.loadToolFiles({ forDeletion: true }),
      [],
    );
    expect(removed).toBe(0);
    expect(await readFileContent(agentsMd)).toBe(original);
  });

  it("keeps one section when the root rule leaves a code block open", async () => {
    const agentsMd = join(testDir, "AGENTS.md");
    await writeFileContent(agentsMd, section);
    const unclosed = new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "overview.md",
      frontmatter: { root: true, targets: ["*"] },
      body: "# Rules\n\n```sh\necho unclosed",
    });
    const run = async (dryRun = false) => {
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "agentsmd",
        dryRun,
      });
      return processor.writeAiFiles(await processor.convertRulesyncFilesToToolFiles([unclosed]));
    };
    await run();
    const written = await readFileContent(agentsMd);
    expect(written.endsWith(`echo unclosed\n\`\`\`\n\n${section}`)).toBe(true);
    expect((await run()).count).toBe(0);
    expect((await run(true)).count).toBe(0);
  });

  it.each([false, true])(
    "writes a root rule that quotes the markers in a closed code block (with a section: %s)",
    async (withSection) => {
      const agentsMd = join(testDir, "AGENTS.md");
      if (withSection) {
        await writeFileContent(agentsMd, section);
      }
      const quoting = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "overview.md",
        frontmatter: { root: true, targets: ["*"] },
        body: "# Rules\n\n```md\n<!-- Generated by Rulesync checks -->\n## Code Review Rules\n<!-- End of Rulesync checks -->\n```",
      });
      const warnings = createMockLogger();
      const run = async (dryRun = false) => {
        const processor = new RulesProcessor({
          logger: warnings,
          outputRoot: testDir,
          toolTarget: "agentsmd",
          dryRun,
        });
        return processor.writeAiFiles(await processor.convertRulesyncFilesToToolFiles([quoting]));
      };

      const first = await run();
      expect(first.paths).toEqual(["AGENTS.md"]);
      expect(first.refusedPaths).toBeUndefined();
      const written = await readFileContent(agentsMd);
      expect(written).toContain("```md\n<!-- Generated by Rulesync checks -->");
      expect(written.endsWith(withSection ? `\n\n${section}` : "```\n")).toBe(true);
      expect(warnings.warn).not.toHaveBeenCalled();

      expect((await run()).count).toBe(0);
      expect(await run(true)).toEqual({ count: 0, paths: [] });
    },
  );

  it.each([false, true])(
    "keeps import -> generate stable for a root rule that leaves a code block open (preserveUnmanagedContent: %s)",
    async (preserveUnmanagedContent) => {
      const agentsMd = join(testDir, "AGENTS.md");
      await writeFileContent(agentsMd, section);
      const ruleWithBody = (body: string) =>
        new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["*"] },
          body,
        });
      const processor = () =>
        new RulesProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "codexcli",
          preserveUnmanagedContent,
        });
      const generate = async (body: string) => {
        const rules = processor();
        return rules.writeAiFiles(
          await rules.convertRulesyncFilesToToolFiles([ruleWithBody(body)]),
        );
      };
      const importRootBody = async () => {
        const rules = processor();
        const imported = await rules.convertToolFilesToRulesyncFiles(await rules.loadToolFiles());
        const root = imported.find(
          (file): file is RulesyncRule =>
            file instanceof RulesyncRule && file.getFrontmatter().root === true,
        );
        return root?.getBody();
      };

      await generate("# Rules\n\n```sh\necho unclosed");
      const generated = await readFileContent(agentsMd);
      expect(
        generated.endsWith(
          `echo unclosed\n\`\`\`\n${preserveUnmanagedContent ? "<!-- End of Rulesync -->\n" : ""}\n${section}`,
        ),
      ).toBe(true);

      // Import keeps the closing line rulesync added (it is what AGENTS.md
      // shows), and generating the import changes nothing.
      const importedBody = await importRootBody();
      expect(importedBody).toBe("# Rules\n\n```sh\necho unclosed\n```");
      expect((await generate(importedBody ?? "")).count).toBe(0);
      expect(await readFileContent(agentsMd)).toBe(generated);
      expect(await importRootBody()).toBe(importedBody);
    },
  );

  it("leaves no leading blank line when the --delete sweep removes a fenced root rule", async () => {
    const agentsMd = join(testDir, "AGENTS.md");
    await writeFileContent(
      agentsMd,
      `<!-- Generated by Rulesync -->\n# Generated rules\n<!-- End of Rulesync -->\n\n# My note\n\n${section}`,
    );
    const processor = new RulesProcessor({
      logger,
      outputRoot: testDir,
      toolTarget: "agentsmd",
      preserveUnmanagedContent: true,
    });
    await processor.removeOrphanAiFiles(await processor.loadToolFiles({ forDeletion: true }), []);
    expect(await readFileContent(agentsMd)).toBe(`# My note\n\n${section}`);
  });
});
