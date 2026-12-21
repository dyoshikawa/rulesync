import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_RELATIVE_DIR_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { ClaudecodeRule } from "./claudecode-rule.js";
import { RulesyncRule } from "./rulesync-rule.js";

describe("ClaudecodeRule (Modular Rules)", () => {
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

  describe("constructor", () => {
    it("should create instance with default parameters", () => {
      const claudecodeRule = new ClaudecodeRule({
        relativeDirPath: ".claude/rules",
        relativeFilePath: "test-rule.md",
        frontmatter: {},
        body: "# Test Rule\n\nThis is a test rule.",
      });

      expect(claudecodeRule).toBeInstanceOf(ClaudecodeRule);
      expect(claudecodeRule.getRelativeDirPath()).toBe(".claude/rules");
      expect(claudecodeRule.getRelativeFilePath()).toBe("test-rule.md");
      expect(claudecodeRule.getBody()).toBe("# Test Rule\n\nThis is a test rule.");
    });

    it("should create instance with paths frontmatter", () => {
      const claudecodeRule = new ClaudecodeRule({
        relativeDirPath: ".claude/rules",
        relativeFilePath: "typescript-rules.md",
        frontmatter: { paths: ["src/**/*.ts"] },
        body: "# TypeScript Rules\n\nRules for TypeScript files.",
      });

      expect(claudecodeRule.getFrontmatter().paths).toEqual(["src/**/*.ts"]);
      expect(claudecodeRule.getFileContent()).toContain("paths:");
      expect(claudecodeRule.getFileContent()).toContain("- src/**/*.ts");
    });

    it("should create instance for root CLAUDE.md file", () => {
      const claudecodeRule = new ClaudecodeRule({
        relativeDirPath: ".",
        relativeFilePath: "CLAUDE.md",
        frontmatter: {},
        body: "# Project Overview\n\nThis is the main Claude Code memory.",
        root: true,
      });

      expect(claudecodeRule.getRelativeDirPath()).toBe(".");
      expect(claudecodeRule.getRelativeFilePath()).toBe("CLAUDE.md");
      expect(claudecodeRule.getFileContent()).toBe(
        "# Project Overview\n\nThis is the main Claude Code memory.",
      );
      expect(claudecodeRule.isRoot()).toBe(true);
    });

    it("should not include frontmatter for root file", () => {
      const claudecodeRule = new ClaudecodeRule({
        relativeDirPath: ".",
        relativeFilePath: "CLAUDE.md",
        frontmatter: { paths: ["**/*"] }, // This should be ignored for root
        body: "# Root Content",
        root: true,
      });

      // Root file should not have frontmatter in content
      expect(claudecodeRule.getFileContent()).toBe("# Root Content");
      expect(claudecodeRule.getFileContent()).not.toContain("---");
    });

    it("should not include frontmatter when paths is undefined", () => {
      const claudecodeRule = new ClaudecodeRule({
        relativeDirPath: ".claude/rules",
        relativeFilePath: "general.md",
        frontmatter: {},
        body: "# General Rules",
        root: false,
      });

      // Non-root without paths should not have frontmatter
      expect(claudecodeRule.getFileContent()).toBe("# General Rules");
      expect(claudecodeRule.getFileContent()).not.toContain("---");
    });
  });

  describe("getSettablePaths", () => {
    it("should return modular rules paths for project mode", () => {
      const paths = ClaudecodeRule.getSettablePaths();

      expect(paths.root).toEqual({
        relativeDirPath: ".",
        relativeFilePath: "CLAUDE.md",
      });
      expect(paths.nonRoot).toEqual({
        relativeDirPath: ".claude/rules",
      });
    });

    it("should return alternativeRoots for project mode", () => {
      const paths = ClaudecodeRule.getSettablePaths();

      expect(paths.alternativeRoots).toEqual([
        {
          relativeDirPath: ".claude",
          relativeFilePath: "CLAUDE.md",
        },
      ]);
    });

    it("should return global paths for global mode", () => {
      const paths = ClaudecodeRule.getSettablePaths({ global: true });

      expect(paths.root).toEqual({
        relativeDirPath: ".claude",
        relativeFilePath: "CLAUDE.md",
      });
      // Global non-root rules go to ~/.claude/rules/*.md (Claude Code user-level rules).
      expect(paths.nonRoot).toEqual({
        relativeDirPath: ".claude/rules",
      });
    });

    it("should not return alternativeRoots for global mode", () => {
      const paths = ClaudecodeRule.getSettablePaths({ global: true });

      expect(paths).not.toHaveProperty("alternativeRoots");
    });
  });

  describe("fromFile", () => {
    it("should create instance from root CLAUDE.md in .claude/ directory with relativeDirPath override", async () => {
      const claudeDir = join(testDir, ".claude");
      await ensureDir(claudeDir);
      const testContent = "# Claude Code Project from .claude dir";
      await writeFileContent(join(claudeDir, "CLAUDE.md"), testContent);

      const claudecodeRule = await ClaudecodeRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "CLAUDE.md",
        relativeDirPath: ".claude",
      });

      expect(claudecodeRule.getRelativeDirPath()).toBe(".claude");
      expect(claudecodeRule.getRelativeFilePath()).toBe("CLAUDE.md");
      expect(claudecodeRule.getBody()).toBe(testContent);
      expect(claudecodeRule.getFilePath()).toBe(join(testDir, ".claude/CLAUDE.md"));
      expect(claudecodeRule.isRoot()).toBe(true);
    });

    it("should create instance from root CLAUDE.md file", async () => {
      const testContent = "# Claude Code Project\n\nProject overview and instructions.";
      await writeFileContent(join(testDir, "CLAUDE.md"), testContent);

      const claudecodeRule = await ClaudecodeRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "CLAUDE.md",
      });

      expect(claudecodeRule.getRelativeDirPath()).toBe(".");
      expect(claudecodeRule.getRelativeFilePath()).toBe("CLAUDE.md");
      expect(claudecodeRule.getBody()).toBe(testContent);
      expect(claudecodeRule.getFilePath()).toBe(join(testDir, "CLAUDE.md"));
      expect(claudecodeRule.isRoot()).toBe(true);
    });

    it("should create instance from rules file with paths frontmatter", async () => {
      const rulesDir = join(testDir, ".claude/rules");
      await ensureDir(rulesDir);
      const testContent = `---
paths:
  - src/**/*.ts
---

# TypeScript Rules

Rules for TypeScript files.`;
      await writeFileContent(join(rulesDir, "typescript.md"), testContent);

      const claudecodeRule = await ClaudecodeRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "typescript.md",
      });

      expect(claudecodeRule.getRelativeDirPath()).toBe(".claude/rules");
      expect(claudecodeRule.getRelativeFilePath()).toBe("typescript.md");
      expect(claudecodeRule.getFrontmatter().paths).toEqual(["src/**/*.ts"]);
      expect(claudecodeRule.getBody()).toBe("# TypeScript Rules\n\nRules for TypeScript files.");
      expect(claudecodeRule.isRoot()).toBe(false);
    });

    it("should create instance from rules file without frontmatter", async () => {
      const rulesDir = join(testDir, ".claude/rules");
      await ensureDir(rulesDir);
      const testContent = "# General Rules\n\nApplies to all files.";
      await writeFileContent(join(rulesDir, "general.md"), testContent);

      const claudecodeRule = await ClaudecodeRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "general.md",
      });

      expect(claudecodeRule.getFrontmatter().paths).toBeUndefined();
      expect(claudecodeRule.getBody()).toBe(testContent);
    });

    it("should throw error when file does not exist", async () => {
      await expect(
        ClaudecodeRule.fromFile({
          outputRoot: testDir,
          relativeFilePath: "nonexistent.md",
        }),
      ).rejects.toThrow();
    });
  });

  describe("fromRulesyncRule", () => {
    it("should create instance from RulesyncRule for root rule", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "overview.md",
        frontmatter: {
          root: true,
          targets: ["*"],
          description: "Test root rule",
          globs: ["**/*"],
        },
        body: "# Test RulesyncRule\n\nContent from rulesync.",
      });

      const claudecodeRule = ClaudecodeRule.fromRulesyncRule({
        rulesyncRule,
      });

      expect(claudecodeRule).toBeInstanceOf(ClaudecodeRule);
      expect(claudecodeRule.getRelativeDirPath()).toBe(".");
      expect(claudecodeRule.getRelativeFilePath()).toBe("CLAUDE.md");
      expect(claudecodeRule.getBody()).toBe("# Test RulesyncRule\n\nContent from rulesync.");
      expect(claudecodeRule.isRoot()).toBe(true);
    });

    it("should create instance from RulesyncRule for non-root rule with globs", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "typescript-rules.md",
        frontmatter: {
          root: false,
          targets: ["*"],
          description: "TypeScript rules",
          globs: ["src/**/*.ts", "tests/**/*.ts"],
        },
        body: "# TypeScript Rules\n\nContent for TS files.",
      });

      const claudecodeRule = ClaudecodeRule.fromRulesyncRule({
        rulesyncRule,
      });

      expect(claudecodeRule).toBeInstanceOf(ClaudecodeRule);
      expect(claudecodeRule.getRelativeDirPath()).toBe(".claude/rules");
      expect(claudecodeRule.getRelativeFilePath()).toBe("typescript-rules.md");
      expect(claudecodeRule.getFrontmatter().paths).toEqual(["src/**/*.ts", "tests/**/*.ts"]);
      expect(claudecodeRule.isRoot()).toBe(false);
    });

    it("should use claudecode.paths over globs when both are specified", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "custom-paths.md",
        frontmatter: {
          root: false,
          targets: ["*"],
          globs: ["src/**/*.ts"],
          claudecode: { paths: ["custom/**/*.{ts,tsx}"] },
        },
        body: "# Custom Paths Rule",
      });

      const claudecodeRule = ClaudecodeRule.fromRulesyncRule({
        rulesyncRule,
      });

      expect(claudecodeRule.getFrontmatter().paths).toEqual(["custom/**/*.{ts,tsx}"]);
    });

    it("should not set paths for root rule", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "root.md",
        frontmatter: {
          root: true,
          targets: ["*"],
          globs: ["**/*"],
        },
        body: "# Root Rule",
      });

      const claudecodeRule = ClaudecodeRule.fromRulesyncRule({
        rulesyncRule,
      });

      expect(claudecodeRule.getFrontmatter().paths).toBeUndefined();
    });
  });

  describe("toRulesyncRule", () => {
    it("should convert ClaudecodeRule to RulesyncRule for root rule", () => {
      const claudecodeRule = new ClaudecodeRule({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "CLAUDE.md",
        frontmatter: {},
        body: "# Convert Test\n\nThis will be converted.",
        root: true,
      });

      const rulesyncRule = claudecodeRule.toRulesyncRule();

      expect(rulesyncRule).toBeInstanceOf(RulesyncRule);
      expect(rulesyncRule.getRelativeDirPath()).toBe(RULESYNC_RULES_RELATIVE_DIR_PATH);
      expect(rulesyncRule.getRelativeFilePath()).toBe("CLAUDE.md");
      expect(rulesyncRule.getBody()).toBe("# Convert Test\n\nThis will be converted.");
      expect(rulesyncRule.getFrontmatter().root).toBe(true);
      expect(rulesyncRule.getFrontmatter().globs).toEqual(["**/*"]);
    });

    it("should convert ClaudecodeRule to RulesyncRule for non-root rule with paths", () => {
      const claudecodeRule = new ClaudecodeRule({
        outputRoot: testDir,
        relativeDirPath: ".claude/rules",
        relativeFilePath: "typescript.md",
        frontmatter: { paths: ["src/**/*.ts", "tests/**/*.ts"] },
        body: "# TypeScript Convert Test",
        root: false,
      });

      const rulesyncRule = claudecodeRule.toRulesyncRule();

      expect(rulesyncRule).toBeInstanceOf(RulesyncRule);
      expect(rulesyncRule.getRelativeDirPath()).toBe(RULESYNC_RULES_RELATIVE_DIR_PATH);
      expect(rulesyncRule.getRelativeFilePath()).toBe("typescript.md");
      expect(rulesyncRule.getFrontmatter().root).toBe(false);
      expect(rulesyncRule.getFrontmatter().globs).toEqual(["src/**/*.ts", "tests/**/*.ts"]);
      expect(rulesyncRule.getFrontmatter().claudecode?.paths).toEqual([
        "src/**/*.ts",
        "tests/**/*.ts",
      ]);
    });
  });

  describe("validate", () => {
    it("should always return success for valid frontmatter", () => {
      const claudecodeRule = new ClaudecodeRule({
        relativeDirPath: ".",
        relativeFilePath: "CLAUDE.md",
        frontmatter: {},
        body: "# Any content is valid",
      });

      const result = claudecodeRule.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should return success for valid paths frontmatter", () => {
      const claudecodeRule = new ClaudecodeRule({
        relativeDirPath: ".claude/rules",
        relativeFilePath: "test.md",
        frontmatter: { paths: ["src/**/*.ts"] },
        body: "# Test content",
      });

      const result = claudecodeRule.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });
  });

  describe("isTargetedByRulesyncRule", () => {
    it("should return true for rules targeting claudecode", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["claudecode"],
        },
        body: "Test content",
      });

      expect(ClaudecodeRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    });

    it("should return true for rules targeting all tools (*)", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["*"],
        },
        body: "Test content",
      });

      expect(ClaudecodeRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    });

    it("should return false for rules not targeting claudecode", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["cursor", "copilot"],
        },
        body: "Test content",
      });

      expect(ClaudecodeRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(false);
    });

    it("should return false for rules targeting only claudecode-legacy (not modular)", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["claudecode-legacy"],
        },
        body: "Test content",
      });

      expect(ClaudecodeRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(false);
    });
  });

  describe("writesModularRuleGatedByGlobs", () => {
    const buildRule = (frontmatter: ConstructorParameters<typeof RulesyncRule>[0]["frontmatter"]) =>
      new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter,
        body: "Test content",
      });

    it("should be true for a targeted non-root rule written to .claude/rules/", () => {
      expect(
        ClaudecodeRule.writesModularRuleGatedByGlobs(
          buildRule({ root: false, targets: ["*"], globs: ["**/*.ts"] }),
        ),
      ).toBe(true);
      expect(
        ClaudecodeRule.writesModularRuleGatedByGlobs(buildRule({ targets: ["claudecode"] })),
      ).toBe(true);
    });

    it("should be false for a root, localRoot or channel rule, or one not targeting claudecode", () => {
      expect(
        ClaudecodeRule.writesModularRuleGatedByGlobs(buildRule({ root: true, targets: ["*"] })),
      ).toBe(false);
      expect(
        ClaudecodeRule.writesModularRuleGatedByGlobs(
          buildRule({ localRoot: true, targets: ["*"] }),
        ),
      ).toBe(false);
      expect(ClaudecodeRule.writesModularRuleGatedByGlobs(buildRule({ targets: ["amp"] }))).toBe(
        false,
      );
      expect(
        ClaudecodeRule.writesModularRuleGatedByGlobs(
          buildRule({ targets: ["*"], claudecode: { channel: "loop" } }),
        ),
      ).toBe(false);
      expect(
        ClaudecodeRule.writesModularRuleGatedByGlobs(
          buildRule({ targets: ["*"], claudecode: { channel: "output-style" } }),
        ),
      ).toBe(false);
    });

    it("should be true only when claudecode.paths is unset or the same set as globs", () => {
      const withPaths = (paths: string[], globs?: string[]) =>
        ClaudecodeRule.writesModularRuleGatedByGlobs(
          buildRule({ targets: ["*"], globs, claudecode: { paths } }),
        );
      expect(withPaths(["src/**/*.ts", "**/*.tsx"], ["**/*.tsx", "src/**/*.ts"])).toBe(true);
      expect(withPaths(["src/**/*.ts"], ["**/*.ts"])).toBe(false);
      expect(withPaths(["src/**/*.ts"])).toBe(false);
      expect(withPaths(["src/**/*.ts"], ["src/**/*.ts", "**/*.md"])).toBe(false);
      expect(withPaths([], [])).toBe(false);
    });
  });

  describe("fromFile with global flag", () => {
    it("should load root file from .claude/CLAUDE.md when global=true", async () => {
      const globalDir = join(testDir, ".claude");
      await ensureDir(globalDir);
      const testContent = "# Global Claude Code\n\nGlobal user configuration.";
      await writeFileContent(join(globalDir, "CLAUDE.md"), testContent);

      const claudecodeRule = await ClaudecodeRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "CLAUDE.md",
        global: true,
      });

      expect(claudecodeRule.getRelativeDirPath()).toBe(".claude");
      expect(claudecodeRule.getRelativeFilePath()).toBe("CLAUDE.md");
      expect(claudecodeRule.getBody()).toBe(testContent);
      expect(claudecodeRule.getFilePath()).toBe(join(testDir, ".claude/CLAUDE.md"));
      expect(claudecodeRule.isRoot()).toBe(true);
    });
  });

  describe("fromRulesyncRule with global flag", () => {
    it("should use global paths when global=true for root rule", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test-rule.md",
        frontmatter: {
          root: true,
          targets: ["*"],
          description: "Test root rule",
          globs: [],
        },
        body: "# Global Test RulesyncRule\n\nContent from rulesync.",
      });

      const claudecodeRule = ClaudecodeRule.fromRulesyncRule({
        rulesyncRule,
        global: true,
      });

      expect(claudecodeRule.getRelativeDirPath()).toBe(".claude");
      expect(claudecodeRule.getRelativeFilePath()).toBe("CLAUDE.md");
      expect(claudecodeRule.isRoot()).toBe(true);
    });

    it("should write a non-root rule to ~/.claude/rules when global=true", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "coding-style.md",
        frontmatter: {
          root: false,
          targets: ["*"],
          description: "Global non-root rule",
          globs: [],
        },
        body: "# Coding style\n\nApplies to every project.",
      });

      const claudecodeRule = ClaudecodeRule.fromRulesyncRule({
        rulesyncRule,
        global: true,
      });

      expect(claudecodeRule.getRelativeDirPath()).toBe(".claude/rules");
      expect(claudecodeRule.getRelativeFilePath()).toBe("coding-style.md");
      expect(claudecodeRule.isRoot()).toBe(false);
    });
  });

  describe("integration tests", () => {
    it("should handle complete workflow from rulesync -> claudecode -> rulesync", () => {
      const originalBody = "# Roundtrip Test\n\nContent should remain the same.";

      const originalRulesync = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "roundtrip.md",
        frontmatter: {
          root: true,
          targets: ["*"],
          description: "Roundtrip test",
          globs: ["**/*"],
        },
        body: originalBody,
      });

      const claudecodeRule = ClaudecodeRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: originalRulesync,
      });

      // After the change, root files are created in "." instead of ".claude"
      expect(claudecodeRule.getRelativeDirPath()).toBe(".");

      const finalRulesync = claudecodeRule.toRulesyncRule();

      expect(finalRulesync.getBody()).toBe(originalBody);
    });

    it("should preserve paths through roundtrip conversion", () => {
      const originalBody = "# TypeScript Rules";
      const originalPaths = ["src/**/*.ts", "tests/**/*.ts"];

      const originalRulesync = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "typescript.md",
        frontmatter: {
          root: false,
          targets: ["*"],
          claudecode: { paths: originalPaths },
        },
        body: originalBody,
      });

      const claudecodeRule = ClaudecodeRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: originalRulesync,
      });

      const finalRulesync = claudecodeRule.toRulesyncRule();

      expect(finalRulesync.getBody()).toBe(originalBody);
      expect(finalRulesync.getFrontmatter().claudecode?.paths).toEqual(originalPaths);
    });
  });

  describe("edge cases", () => {
    it("should handle multiple paths as array", () => {
      const claudecodeRule = new ClaudecodeRule({
        relativeDirPath: ".claude/rules",
        relativeFilePath: "multi-path.md",
        frontmatter: { paths: ["src/**/*.ts", "tests/**/*.ts", "scripts/**/*.js"] },
        body: "# Multi-path Rule",
      });

      const rulesyncRule = claudecodeRule.toRulesyncRule();

      expect(rulesyncRule.getFrontmatter().globs).toEqual([
        "src/**/*.ts",
        "tests/**/*.ts",
        "scripts/**/*.js",
      ]);
    });

    it("should handle brace expansion syntax in paths", () => {
      const claudecodeRule = new ClaudecodeRule({
        relativeDirPath: ".claude/rules",
        relativeFilePath: "brace.md",
        frontmatter: { paths: ["src/**/*.{ts,tsx}"] },
        body: "# Brace Expansion Rule",
      });

      // YAML quotes paths containing special characters like braces
      expect(claudecodeRule.getFileContent()).toContain("paths:");
      expect(claudecodeRule.getFileContent()).toContain("src/**/*.{ts,tsx}");
    });
  });

  describe("channels (loop.md and output styles)", () => {
    const makeRule = ({
      relativeFilePath,
      frontmatter,
      body,
    }: {
      relativeFilePath: string;
      frontmatter: ConstructorParameters<typeof RulesyncRule>[0]["frontmatter"];
      body: string;
    }) =>
      new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath,
        frontmatter,
        body,
      });

    it("lists loop.md and the output-styles directory as import-only extra files", () => {
      for (const global of [false, true]) {
        expect(ClaudecodeRule.getExtraFixedFiles({ global })).toEqual([
          { relativeDirPath: ".claude", relativeFilePath: "loop.md", importOnly: true },
          {
            relativeDirPath: join(".claude", "output-styles"),
            relativeFilePath: "*.md",
            importOnly: true,
          },
        ]);
      }
    });

    it.each([false, true])(
      "writes a loop rule body to .claude/loop.md without frontmatter (global: %s)",
      (global) => {
        const rule = ClaudecodeRule.fromRulesyncRule({
          outputRoot: testDir,
          global,
          rulesyncRule: makeRule({
            relativeFilePath: "maintenance.md",
            frontmatter: {
              targets: ["claudecode"],
              globs: ["src/**"],
              claudecode: { channel: "loop" },
            },
            body: "Check CI.",
          }),
        });
        expect(rule.getRelativeDirPath()).toBe(".claude");
        expect(rule.getRelativeFilePath()).toBe("loop.md");
        expect(rule.getFileContent()).toBe("Check CI.");
        expect(rule.isRoot()).toBe(false);
        expect(rule.isExcludedFromRootReferences()).toBe(true);
      },
    );

    it("ignores the channel on a root rule", () => {
      const rule = ClaudecodeRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRule({
          relativeFilePath: "overview.md",
          frontmatter: { root: true, targets: ["*"], claudecode: { channel: "loop" } },
          body: "# Root",
        }),
      });
      expect(rule.getRelativeFilePath()).toBe("CLAUDE.md");
      expect(rule.isExcludedFromRootReferences()).toBe(false);
    });

    it.each([false, true])(
      "writes an output-style rule to .claude/output-styles/ (global: %s)",
      (global) => {
        const rule = ClaudecodeRule.fromRulesyncRule({
          outputRoot: testDir,
          global,
          rulesyncRule: makeRule({
            relativeFilePath: "reviewer.md",
            frontmatter: {
              targets: ["claudecode"],
              description: "Findings first",
              claudecode: {
                channel: "output-style",
                name: "Reviewer",
                "keep-coding-instructions": true,
              },
            },
            body: "Start with findings.",
          }),
        });
        expect(rule.getRelativeDirPath()).toBe(join(".claude", "output-styles"));
        expect(rule.getRelativeFilePath()).toBe("reviewer.md");
        expect(rule.getFileContent()).toBe(
          "---\nname: Reviewer\ndescription: Findings first\nkeep-coding-instructions: true\n---\nStart with findings.\n",
        );
      },
    );

    it("writes an output style without frontmatter when no field is set", () => {
      const rule = ClaudecodeRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRule({
          relativeFilePath: "terse.md",
          frontmatter: { targets: ["claudecode"], claudecode: { channel: "output-style" } },
          body: "Be terse.",
        }),
      });
      expect(rule.getFileContent()).toBe("Be terse.");
    });

    it("refuses an output-style rule nested in a subdirectory", () => {
      expect(() =>
        ClaudecodeRule.fromRulesyncRule({
          outputRoot: testDir,
          rulesyncRule: makeRule({
            relativeFilePath: join("styles", "terse.md"),
            frontmatter: { targets: ["claudecode"], claudecode: { channel: "output-style" } },
            body: "Be terse.",
          }),
        }),
      ).toThrow(/nested in a subdirectory/);
    });

    it("imports .claude/loop.md as a loop rule", async () => {
      await writeFileContent(join(testDir, ".claude", "loop.md"), "Check CI.\n");
      const rule = await ClaudecodeRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "loop.md",
      });
      const rulesyncRule = rule.toRulesyncRule();
      expect(rulesyncRule.getRelativeFilePath()).toBe("loop.md");
      expect(rulesyncRule.getFrontmatter()).toMatchObject({
        root: false,
        targets: ["claudecode"],
        claudecode: { channel: "loop" },
      });
      expect(rulesyncRule.getBody()).toBe("Check CI.");
    });

    it("imports an output style with its frontmatter", async () => {
      await writeFileContent(
        join(testDir, ".claude", "output-styles", "reviewer.md"),
        "---\nname: Reviewer\ndescription: Findings first\nkeep-coding-instructions: false\n---\nStart with findings.\n",
      );
      const rule = await ClaudecodeRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".claude", "output-styles"),
        relativeFilePath: "reviewer.md",
      });
      expect(rule.getImportSkipReason()).toBeUndefined();
      const rulesyncRule = rule.toRulesyncRule();
      expect(rulesyncRule.getFrontmatter()).toMatchObject({
        root: false,
        targets: ["claudecode"],
        description: "Findings first",
        claudecode: {
          channel: "output-style",
          name: "Reviewer",
          "keep-coding-instructions": false,
        },
      });
      expect(rulesyncRule.getBody()).toBe("Start with findings.");
    });

    it("skips an output style whose frontmatter does not parse on import", async () => {
      await writeFileContent(
        join(testDir, ".claude", "output-styles", "broken.md"),
        "---\nname: [broken\n---\nBody\n",
      );
      const rule = await ClaudecodeRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".claude", "output-styles"),
        relativeFilePath: "broken.md",
      });
      expect(rule.getImportSkipReason()).toMatch(/does not parse/);
    });

    it("warns about channel options that do not take effect", () => {
      const warnings = ClaudecodeRule.getRuleOptionWarnings([
        makeRule({
          relativeFilePath: "shared-loop.md",
          frontmatter: { targets: ["*"], claudecode: { channel: "loop" } },
          body: "Loop",
        }),
        makeRule({
          relativeFilePath: "plain.md",
          frontmatter: {
            targets: ["claudecode"],
            claudecode: { name: "Plain", "keep-coding-instructions": true },
          },
          body: "Plain",
        }),
        makeRule({
          relativeFilePath: "shared-style.md",
          frontmatter: { targets: ["*"], claudecode: { channel: "output-style" } },
          body: "Style",
        }),
      ]);
      expect(warnings).toEqual([
        expect.stringContaining("plain.md sets claudecode.name"),
        expect.stringContaining("shared-style.md sets claudecode.channel: output-style"),
        expect.stringContaining("plain.md sets claudecode.keep-coding-instructions"),
        expect.stringContaining("shared-loop.md sets claudecode.channel: loop"),
      ]);
    });

    it("warns when the generated loop.md exceeds the size limit, naming its real path", async () => {
      const loopRule = (global: boolean) =>
        ClaudecodeRule.fromRulesyncRule({
          outputRoot: testDir,
          global,
          rulesyncRule: makeRule({
            relativeFilePath: "a.md",
            frontmatter: { targets: ["claudecode"], claudecode: { channel: "loop" } },
            body: "a".repeat(25_001),
          }),
        });
      expect(
        await ClaudecodeRule.getGenerationWarnings({
          toolRules: [loopRule(false)],
          outputRoot: testDir,
          global: false,
        }),
      ).toEqual([expect.stringMatching(/^\.claude\/loop\.md is 25001 bytes/)]);
      expect(
        await ClaudecodeRule.getGenerationWarnings({
          toolRules: [loopRule(true)],
          outputRoot: testDir,
          global: true,
        }),
      ).toEqual([expect.stringMatching(/^~\/\.claude\/loop\.md is 25001 bytes/)]);
    });

    it("does not warn for a loop.md within the size limit", async () => {
      const rule = ClaudecodeRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRule({
          relativeFilePath: "a.md",
          frontmatter: { targets: ["claudecode"], claudecode: { channel: "loop" } },
          body: "a".repeat(25_000),
        }),
      });
      expect(
        await ClaudecodeRule.getGenerationWarnings({
          toolRules: [rule],
          outputRoot: testDir,
          global: false,
        }),
      ).toEqual([]);
    });

    it("composes a loop rule whose body starts with a horizontal rule", () => {
      const rule = ClaudecodeRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRule({
          relativeFilePath: "a.md",
          frontmatter: { targets: ["claudecode"], claudecode: { channel: "loop" } },
          body: "---\nAfter a rule.",
        }),
      });
      expect(rule.composesAsPlainMarkdown()).toBe(true);
    });

    it("skips importing loop.md when source loop rules exist under other names", async () => {
      await writeFileContent(join(testDir, ".claude", "loop.md"), "Check CI.\n");
      const toolRule = await ClaudecodeRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "loop.md",
      });
      const loopCi = makeRule({
        relativeFilePath: "loop-ci.md",
        frontmatter: { targets: ["claudecode"], claudecode: { channel: "loop" } },
        body: "Check CI.",
      });
      expect(
        ClaudecodeRule.getImportSkipReasonForSourceRules({ toolRule, sourceRules: [loopCi] }),
      ).toMatch(/loop-ci\.md/);
      const sameName = makeRule({
        relativeFilePath: "loop.md",
        frontmatter: { targets: ["claudecode"], claudecode: { channel: "loop" } },
        body: "Check CI.",
      });
      expect(
        ClaudecodeRule.getImportSkipReasonForSourceRules({ toolRule, sourceRules: [sameName] }),
      ).toBeUndefined();
      const otherTarget = makeRule({
        relativeFilePath: "loop-x.md",
        frontmatter: { targets: ["qwencode"], claudecode: { channel: "loop" } },
        body: "Other.",
      });
      expect(
        ClaudecodeRule.getImportSkipReasonForSourceRules({ toolRule, sourceRules: [otherTarget] }),
      ).toBeUndefined();
    });

    it("coerces imported output-style values leniently and drops force-for-plugin", async () => {
      await writeFileContent(
        join(testDir, ".claude", "output-styles", "odd.md"),
        '---\nname: 42\ndescription: [a]\nkeep-coding-instructions: "TRUE"\nforce-for-plugin: true\n---\nBody\n',
      );
      const rule = await ClaudecodeRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".claude", "output-styles"),
        relativeFilePath: "odd.md",
      });
      expect(rule.getImportSkipReason()).toBeUndefined();
      const frontmatter = rule.toRulesyncRule().getFrontmatter();
      expect(frontmatter.description).toBeUndefined();
      expect(frontmatter.claudecode).toEqual({
        channel: "output-style",
        name: "42",
        "keep-coding-instructions": true,
      });
      expect(rule.getFileContent()).not.toContain("force-for-plugin");
    });

    it("ignores a keep-coding-instructions value that is not true or false on import", async () => {
      await writeFileContent(
        join(testDir, ".claude", "output-styles", "odd.md"),
        "---\nkeep-coding-instructions: maybe\n---\nBody\n",
      );
      const rule = await ClaudecodeRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".claude", "output-styles"),
        relativeFilePath: "odd.md",
      });
      expect(rule.toRulesyncRule().getFrontmatter().claudecode).toEqual({
        channel: "output-style",
      });
    });
  });
});
