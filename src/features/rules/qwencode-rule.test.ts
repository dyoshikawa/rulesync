import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_OVERVIEW_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { fallbackLogger } from "../../utils/logger.js";
import { QwencodeRule } from "./qwencode-rule.js";
import { RulesyncRule } from "./rulesync-rule.js";

describe("QwencodeRule", () => {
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
    it("should create a non-root instance from frontmatter and body", () => {
      const qwencodeRule = new QwencodeRule({
        relativeDirPath: ".qwen/rules",
        relativeFilePath: "test-rule.md",
        frontmatter: {},
        body: "# Test Rule\n\nThis is a test rule.",
      });

      expect(qwencodeRule).toBeInstanceOf(QwencodeRule);
      expect(qwencodeRule.getRelativeDirPath()).toBe(".qwen/rules");
      expect(qwencodeRule.getRelativeFilePath()).toBe("test-rule.md");
      expect(qwencodeRule.getBody()).toBe("# Test Rule\n\nThis is a test rule.");
      expect(qwencodeRule.isRoot()).toBe(false);
    });

    it("should emit baseline (no frontmatter) rules as plain Markdown", () => {
      const qwencodeRule = new QwencodeRule({
        relativeDirPath: ".qwen/rules",
        relativeFilePath: "baseline.md",
        frontmatter: {},
        body: "# Baseline",
      });

      // No `paths`/`description` => no frontmatter block.
      expect(qwencodeRule.getFileContent()).toBe("# Baseline");
    });

    it("should emit conditional rules with paths frontmatter", () => {
      const qwencodeRule = new QwencodeRule({
        relativeDirPath: ".qwen/rules",
        relativeFilePath: "conditional.md",
        frontmatter: { paths: ["src/**/*.ts"], description: "TS rule" },
        body: "# Conditional",
      });

      const { frontmatter, body } = parseFrontmatter(qwencodeRule.getFileContent());
      expect(frontmatter.paths).toEqual(["src/**/*.ts"]);
      expect(frontmatter.description).toBe("TS rule");
      expect(body.trim()).toBe("# Conditional");
    });

    it("should create a root instance with fileContent", () => {
      const qwencodeRule = new QwencodeRule({
        relativeDirPath: ".",
        relativeFilePath: "QWEN.md",
        fileContent: "# Root Rule",
        root: true,
      });

      expect(qwencodeRule.isRoot()).toBe(true);
      expect(qwencodeRule.getFileContent()).toBe("# Root Rule");
    });

    it("should skip validation when requested", () => {
      expect(() => {
        const _instance = new QwencodeRule({
          relativeDirPath: ".qwen/rules",
          relativeFilePath: "test-rule.md",
          frontmatter: {},
          body: "",
          validate: false,
        });
      }).not.toThrow();
    });
  });

  describe("fromFile", () => {
    it("should create instance from existing non-root file with frontmatter", async () => {
      const rulesDir = join(testDir, ".qwen/rules");
      await ensureDir(rulesDir);
      const testContent = "---\npaths:\n  - src/**/*.ts\ndescription: TS rule\n---\n\n# Rule body";
      await writeFileContent(join(rulesDir, "test.md"), testContent);

      const qwencodeRule = await QwencodeRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "test.md",
      });

      expect(qwencodeRule.getRelativeDirPath()).toBe(".qwen/rules");
      expect(qwencodeRule.getRelativeFilePath()).toBe("test.md");
      expect(qwencodeRule.getFrontmatter()?.paths).toEqual(["src/**/*.ts"]);
      expect(qwencodeRule.getFrontmatter()?.description).toBe("TS rule");
      expect(qwencodeRule.getBody()).toBe("# Rule body");
      expect(qwencodeRule.isRoot()).toBe(false);
    });

    it("should create instance from baseline non-root file without frontmatter", async () => {
      const rulesDir = join(testDir, ".qwen/rules");
      await ensureDir(rulesDir);
      const testContent = "# Baseline rule body";
      await writeFileContent(join(rulesDir, "baseline.md"), testContent);

      const qwencodeRule = await QwencodeRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "baseline.md",
      });

      expect(qwencodeRule.getRelativeDirPath()).toBe(".qwen/rules");
      expect(qwencodeRule.getBody()).toBe("# Baseline rule body");
      expect(qwencodeRule.getFrontmatter()?.paths).toBeUndefined();
      expect(qwencodeRule.isRoot()).toBe(false);
    });

    it("should create instance from existing root file (QWEN.md)", async () => {
      const testContent = "# Root Rule from File\n\nThis is the root QWEN.md file.";
      await writeFileContent(join(testDir, "QWEN.md"), testContent);

      const qwencodeRule = await QwencodeRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "QWEN.md",
      });

      expect(qwencodeRule.getRelativeDirPath()).toBe(".");
      expect(qwencodeRule.getRelativeFilePath()).toBe("QWEN.md");
      expect(qwencodeRule.getFileContent()).toBe(testContent);
      expect(qwencodeRule.getFilePath()).toBe(join(testDir, "QWEN.md"));
      expect(qwencodeRule.isRoot()).toBe(true);
    });

    it("should read non-root rules from ~/.qwen/rules in global mode", async () => {
      const globalRulesDir = join(testDir, ".qwen/rules");
      await ensureDir(globalRulesDir);
      const testContent = "# Global rule";
      await writeFileContent(join(globalRulesDir, "global.md"), testContent);

      const qwencodeRule = await QwencodeRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "global.md",
        global: true,
      });

      expect(qwencodeRule.getRelativeDirPath()).toBe(".qwen/rules");
      expect(qwencodeRule.getBody()).toBe("# Global rule");
      expect(qwencodeRule.isRoot()).toBe(false);
    });

    it("should throw error when file does not exist", async () => {
      await expect(
        QwencodeRule.fromFile({
          outputRoot: testDir,
          relativeFilePath: "nonexistent.md",
        }),
      ).rejects.toThrow();
    });

    it("should throw error when root file does not exist", async () => {
      await expect(
        QwencodeRule.fromFile({
          outputRoot: testDir,
          relativeFilePath: "QWEN.md",
        }),
      ).rejects.toThrow();
    });
  });

  describe("fromRulesyncRule", () => {
    it("should create a conditional rule from non-root RulesyncRule with globs", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "test-rule.md",
        frontmatter: {
          root: false,
          targets: ["*"],
          description: "Test rule",
          globs: ["src/**/*.ts", "lib/**/*.ts"],
        },
        body: "# Test RulesyncRule\n\nContent from rulesync.",
      });

      const qwencodeRule = QwencodeRule.fromRulesyncRule({ rulesyncRule });

      expect(qwencodeRule.getRelativeDirPath()).toBe(".qwen/rules");
      expect(qwencodeRule.getRelativeFilePath()).toBe("test-rule.md");
      expect(qwencodeRule.getFrontmatter()?.paths).toEqual(["src/**/*.ts", "lib/**/*.ts"]);
      expect(qwencodeRule.getFrontmatter()?.description).toBe("Test rule");
      expect(qwencodeRule.getBody()).toBe("# Test RulesyncRule\n\nContent from rulesync.");
      expect(qwencodeRule.isRoot()).toBe(false);
    });

    it("should create a baseline rule (no paths) when globs are empty", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "baseline.md",
        frontmatter: {
          root: false,
          targets: ["*"],
          description: "Baseline",
          globs: [],
        },
        body: "# Baseline body",
      });

      const qwencodeRule = QwencodeRule.fromRulesyncRule({ rulesyncRule });

      expect(qwencodeRule.getRelativeDirPath()).toBe(".qwen/rules");
      expect(qwencodeRule.getFrontmatter()?.paths).toBeUndefined();
      expect(qwencodeRule.getFrontmatter()?.description).toBe("Baseline");
    });

    it("should treat universal globs (**/*) as baseline (no paths)", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "universal.md",
        frontmatter: {
          root: false,
          targets: ["*"],
          description: "",
          globs: ["**/*"],
        },
        body: "# Universal body",
      });

      const qwencodeRule = QwencodeRule.fromRulesyncRule({ rulesyncRule });

      expect(qwencodeRule.getFrontmatter()?.paths).toBeUndefined();
    });

    it("should create instance from root RulesyncRule", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "root-rule.md",
        frontmatter: {
          root: true,
          targets: ["*"],
          description: "Root rule",
          globs: ["**/*"],
        },
        body: "# Root RulesyncRule\n\nContent from root rulesync.",
      });

      const qwencodeRule = QwencodeRule.fromRulesyncRule({ rulesyncRule });

      expect(qwencodeRule.getRelativeDirPath()).toBe(".");
      expect(qwencodeRule.getRelativeFilePath()).toBe("QWEN.md");
      expect(qwencodeRule.getFileContent()).toBe(
        "# Root RulesyncRule\n\nContent from root rulesync.",
      );
      expect(qwencodeRule.isRoot()).toBe(true);
    });

    it("should emit non-root rules to ~/.qwen/rules in global mode", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "global-rule.md",
        frontmatter: {
          root: false,
          targets: ["*"],
          description: "Global rule",
          globs: ["docs/**/*.md"],
        },
        body: "# Global rule",
      });

      const qwencodeRule = QwencodeRule.fromRulesyncRule({ rulesyncRule, global: true });

      expect(qwencodeRule.getRelativeDirPath()).toBe(".qwen/rules");
      expect(qwencodeRule.getFrontmatter()?.paths).toEqual(["docs/**/*.md"]);
      expect(qwencodeRule.isRoot()).toBe(false);
    });

    it("should use custom outputRoot", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "custom-base.md",
        frontmatter: {
          root: false,
          targets: ["*"],
          description: "",
          globs: [],
        },
        body: "# Custom Base Directory",
      });

      const qwencodeRule = QwencodeRule.fromRulesyncRule({
        outputRoot: "/custom/base",
        rulesyncRule,
      });

      expect(qwencodeRule.getFilePath()).toBe("/custom/base/.qwen/rules/custom-base.md");
      expect(qwencodeRule.isRoot()).toBe(false);
    });

    it("should handle undefined root frontmatter as false", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "no-root-frontmatter.md",
        frontmatter: {
          targets: ["*"],
          description: "",
          globs: [],
        } as any,
        body: "# No Root Frontmatter",
      });

      const qwencodeRule = QwencodeRule.fromRulesyncRule({ rulesyncRule });

      expect(qwencodeRule.isRoot()).toBe(false);
      expect(qwencodeRule.getRelativeDirPath()).toBe(".qwen/rules");
    });
  });

  describe("toRulesyncRule", () => {
    it("should convert conditional QwencodeRule to RulesyncRule with globs", () => {
      const qwencodeRule = new QwencodeRule({
        outputRoot: testDir,
        relativeDirPath: ".qwen/rules",
        relativeFilePath: "convert-test.md",
        frontmatter: { paths: ["src/**/*.ts"], description: "TS rule" },
        body: "# Convert Test",
      });

      const rulesyncRule = qwencodeRule.toRulesyncRule();

      expect(rulesyncRule).toBeInstanceOf(RulesyncRule);
      expect(rulesyncRule.getRelativeDirPath()).toBe(RULESYNC_RULES_RELATIVE_DIR_PATH);
      expect(rulesyncRule.getRelativeFilePath()).toBe("convert-test.md");
      expect(rulesyncRule.getBody()).toBe("# Convert Test");

      const frontmatter = rulesyncRule.getFrontmatter();
      expect(frontmatter.root).toBe(false);
      expect(frontmatter.targets).toEqual(["*"]);
      expect(frontmatter.description).toBe("TS rule");
      expect(frontmatter.globs).toEqual(["src/**/*.ts"]);
    });

    it("should convert baseline QwencodeRule to RulesyncRule with empty globs", () => {
      const qwencodeRule = new QwencodeRule({
        outputRoot: testDir,
        relativeDirPath: ".qwen/rules",
        relativeFilePath: "baseline.md",
        frontmatter: {},
        body: "# Baseline",
      });

      const rulesyncRule = qwencodeRule.toRulesyncRule();

      const frontmatter = rulesyncRule.getFrontmatter();
      expect(frontmatter.globs).toEqual([]);
      expect(frontmatter.description).toBeUndefined();
    });

    it("should convert root QwencodeRule to RulesyncRule", () => {
      const qwencodeRule = new QwencodeRule({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "QWEN.md",
        fileContent: "# Root Convert Test\n\nThis root will be converted.",
        root: true,
      });

      const rulesyncRule = qwencodeRule.toRulesyncRule();

      expect(rulesyncRule.getRelativeDirPath()).toBe(RULESYNC_RULES_RELATIVE_DIR_PATH);
      expect(rulesyncRule.getRelativeFilePath()).toBe(RULESYNC_OVERVIEW_FILE_NAME);
      expect(rulesyncRule.getBody()).toBe("# Root Convert Test\n\nThis root will be converted.");

      const frontmatter = rulesyncRule.getFrontmatter();
      expect(frontmatter.root).toBe(true);
      expect(frontmatter.globs).toEqual(["**/*"]);
    });
  });

  describe("validate", () => {
    it("should return success for valid frontmatter", () => {
      const qwencodeRule = new QwencodeRule({
        relativeDirPath: ".qwen/rules",
        relativeFilePath: "validation-test.md",
        frontmatter: { paths: ["**/*.ts"] },
        body: "# Any content is valid",
      });

      const result = qwencodeRule.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should return success for root content", () => {
      const qwencodeRule = new QwencodeRule({
        relativeDirPath: ".",
        relativeFilePath: "QWEN.md",
        fileContent: "# Root Content\n\nThis is root content.",
        root: true,
      });

      const result = qwencodeRule.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });
  });

  describe("getSettablePaths", () => {
    it("should return correct paths for root and nonRoot (project scope)", () => {
      const paths = QwencodeRule.getSettablePaths();

      expect(paths.root).toEqual({
        relativeDirPath: ".",
        relativeFilePath: "QWEN.md",
      });

      expect(paths.nonRoot).toEqual({
        relativeDirPath: ".qwen/rules",
      });
    });

    it("should return global paths for root and nonRoot", () => {
      const paths = QwencodeRule.getSettablePaths({ global: true });

      expect(paths.root).toEqual({
        relativeDirPath: ".qwen",
        relativeFilePath: "QWEN.md",
      });

      expect(paths.nonRoot).toEqual({
        relativeDirPath: ".qwen/rules",
      });
    });
  });

  describe("isTargetedByRulesyncRule", () => {
    it("should return true for rules targeting qwencode", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: ".qwen/rules",
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["qwencode"],
        },
        body: "Test content",
      });

      expect(QwencodeRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    });

    it("should return true for rules targeting all tools (*)", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: ".qwen/rules",
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["*"],
        },
        body: "Test content",
      });

      expect(QwencodeRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    });

    it("should return false for rules not targeting qwencode", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: ".qwen/rules",
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["cursor", "copilot"],
        },
        body: "Test content",
      });

      expect(QwencodeRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(false);
    });

    it("should handle undefined targets in frontmatter", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: ".qwen/rules",
        relativeFilePath: "test.md",
        frontmatter: {},
        body: "Test content",
      });

      expect(QwencodeRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    });
  });

  describe("forDeletion", () => {
    it("should create a deletable non-root rule", () => {
      const qwencodeRule = QwencodeRule.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".qwen/rules",
        relativeFilePath: "old-rule.md",
      });

      expect(qwencodeRule.isRoot()).toBe(false);
      expect(qwencodeRule.getRelativeDirPath()).toBe(".qwen/rules");
    });

    it("should create a deletable root rule", () => {
      const qwencodeRule = QwencodeRule.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "QWEN.md",
      });

      expect(qwencodeRule.isRoot()).toBe(true);
    });
  });

  describe("integration tests", () => {
    it("should handle complete workflow from non-root file to rulesync rule", async () => {
      const rulesDir = join(testDir, ".qwen/rules");
      await ensureDir(rulesDir);
      const originalContent =
        "---\npaths:\n  - src/**/*.ts\ndescription: Integration\n---\n\n# Integration Test";
      await writeFileContent(join(rulesDir, "integration.md"), originalContent);

      const qwencodeRule = await QwencodeRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "integration.md",
      });

      const rulesyncRule = qwencodeRule.toRulesyncRule();

      expect(rulesyncRule.getBody()).toBe("# Integration Test");
      expect(rulesyncRule.getRelativeDirPath()).toBe(RULESYNC_RULES_RELATIVE_DIR_PATH);
      expect(rulesyncRule.getRelativeFilePath()).toBe("integration.md");
      expect(rulesyncRule.getFrontmatter().globs).toEqual(["src/**/*.ts"]);
    });

    it("should handle roundtrip conversion rulesync -> qwencode -> rulesync", () => {
      const originalBody = "# Roundtrip Test\n\nContent should remain the same.";

      const originalRulesync = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "roundtrip.md",
        frontmatter: {
          root: false,
          targets: ["*"],
          description: "Roundtrip",
          globs: ["src/**/*.ts"],
        },
        body: originalBody,
      });

      const qwencodeRule = QwencodeRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: originalRulesync,
      });

      const finalRulesync = qwencodeRule.toRulesyncRule();

      expect(finalRulesync.getBody()).toBe(originalBody);
      expect(finalRulesync.getRelativeFilePath()).toBe("roundtrip.md");
      expect(finalRulesync.getFrontmatter().globs).toEqual(["src/**/*.ts"]);
      expect(finalRulesync.getFrontmatter().description).toBe("Roundtrip");
    });

    it("should preserve root status through roundtrip conversion", () => {
      const originalBody = "# Root Roundtrip Test";

      const originalRulesync = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "root-roundtrip.md",
        frontmatter: {
          root: true,
          targets: ["*"],
          description: "",
          globs: ["**/*"],
        },
        body: originalBody,
      });

      const qwencodeRule = QwencodeRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: originalRulesync,
      });

      expect(qwencodeRule.isRoot()).toBe(true);

      const finalRulesync = qwencodeRule.toRulesyncRule();

      expect(finalRulesync.getFrontmatter().root).toBe(true);
      expect(finalRulesync.getFrontmatter().globs).toEqual(["**/*"]);
    });
  });

  describe("output styles", () => {
    const buildOutputStyleRule = ({
      relativeFilePath = "reviewer.md",
      root = false,
      description,
      name,
      keepCodingInstructions,
      body = "Start with actionable findings.",
      targets = ["qwencode"],
    }: {
      relativeFilePath?: string;
      root?: boolean;
      description?: string;
      name?: string;
      keepCodingInstructions?: boolean;
      body?: string;
      targets?: Array<"qwencode" | "*">;
    } = {}): RulesyncRule =>
      new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath,
        frontmatter: {
          root,
          targets,
          ...(description !== undefined && { description }),
          qwencode: {
            channel: "output-style",
            ...(name !== undefined && { name }),
            ...(keepCodingInstructions !== undefined && {
              "keep-coding-instructions": keepCodingInstructions,
            }),
          },
        },
        body,
        validate: true,
      });

    it("should enumerate .qwen/output-styles/*.md for import only", () => {
      expect(QwencodeRule.getExtraFixedFiles()).toEqual([
        {
          relativeDirPath: join(".qwen", "output-styles"),
          relativeFilePath: "*.md",
          importOnly: true,
        },
      ]);
    });

    it.each([false, true])(
      "should write a rule with qwencode.channel: output-style to .qwen/output-styles/<name>.md (global: %s)",
      (global) => {
        const qwencodeRule = QwencodeRule.fromRulesyncRule({
          outputRoot: testDir,
          rulesyncRule: buildOutputStyleRule({
            description: "Put findings before the summary",
            name: "Reviewer",
            keepCodingInstructions: true,
          }),
          validate: true,
          global,
        });

        expect(qwencodeRule.isRoot()).toBe(false);
        expect(qwencodeRule.getRelativeDirPath()).toBe(join(".qwen", "output-styles"));
        expect(qwencodeRule.getRelativeFilePath()).toBe("reviewer.md");
        expect(qwencodeRule.getFileContent()).toBe(
          "---\nname: Reviewer\ndescription: Put findings before the summary\nkeep-coding-instructions: true\n---\nStart with actionable findings.\n",
        );
      },
    );

    it("should write a bare output style without frontmatter when no style field is set", () => {
      const qwencodeRule = QwencodeRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: buildOutputStyleRule(),
        validate: true,
      });

      expect(qwencodeRule.getFileContent()).toBe("Start with actionable findings.");
    });

    it("should keep keep-coding-instructions: false in the emitted frontmatter", () => {
      const qwencodeRule = QwencodeRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: buildOutputStyleRule({ keepCodingInstructions: false }),
        validate: true,
      });

      expect(qwencodeRule.getFileContent()).toBe(
        "---\nkeep-coding-instructions: false\n---\nStart with actionable findings.\n",
      );
    });

    it("should not route a root rule to .qwen/output-styles even with qwencode.channel: output-style", () => {
      const qwencodeRule = QwencodeRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: buildOutputStyleRule({ relativeFilePath: "overview.md", root: true }),
        validate: true,
      });

      expect(qwencodeRule.isRoot()).toBe(true);
      expect(qwencodeRule.getRelativeFilePath()).toBe("QWEN.md");
    });

    it("should refuse an output-style rule nested in a subdirectory", () => {
      expect(() =>
        QwencodeRule.fromRulesyncRule({
          outputRoot: testDir,
          rulesyncRule: buildOutputStyleRule({ relativeFilePath: join("styles", "reviewer.md") }),
          validate: true,
        }),
      ).toThrow(/nested in a subdirectory/);
    });

    it.each([
      { relativeFilePath: "default.md", name: undefined },
      { relativeFilePath: "reviewer.md", name: "DEFAULT" },
    ])(
      "should refuse an output style named after the reserved default style ($relativeFilePath, name: $name)",
      ({ relativeFilePath, name }) => {
        expect(() =>
          QwencodeRule.fromRulesyncRule({
            outputRoot: testDir,
            rulesyncRule: buildOutputStyleRule({ relativeFilePath, name }),
            validate: true,
          }),
        ).toThrow(/reserved/);
      },
    );

    it("should refuse an output style with an empty body", () => {
      expect(() =>
        QwencodeRule.fromRulesyncRule({
          outputRoot: testDir,
          rulesyncRule: buildOutputStyleRule({ body: "   " }),
          validate: true,
        }),
      ).toThrow(/empty body/);
    });

    it("should refuse an output style larger than 25 kB", () => {
      expect(() =>
        QwencodeRule.fromRulesyncRule({
          outputRoot: testDir,
          rulesyncRule: buildOutputStyleRule({ body: "a".repeat(25_001) }),
          validate: true,
        }),
      ).toThrow(/larger than 25000 bytes/);
    });

    it("should refuse a style name longer than 64 characters", () => {
      expect(() => buildOutputStyleRule({ name: "a".repeat(65) })).toThrow();
    });

    it("should refuse a rule file stem longer than 64 characters when no name is set", () => {
      expect(() =>
        QwencodeRule.fromRulesyncRule({
          outputRoot: testDir,
          rulesyncRule: buildOutputStyleRule({ relativeFilePath: `${"a".repeat(65)}.md` }),
          validate: true,
        }),
      ).toThrow(/longer than 64 characters/);
    });

    it.each([
      {
        case: "a name longer than 64 characters",
        fileName: "long.md",
        content: `---\nname: ${"a".repeat(65)}\n---\nBody.\n`,
        reason: /longer than 64 characters/,
      },
      {
        case: "a reserved name",
        fileName: "custom.md",
        content: "---\nname: Default\n---\nBody.\n",
        reason: /reserved/,
      },
      {
        case: "a reserved file stem",
        fileName: "DEFAULT.md",
        content: "Body.\n",
        reason: /reserved/,
      },
      {
        case: "an empty body",
        fileName: "empty.md",
        content: "---\nname: Empty\n---\n\n",
        reason: /empty body/,
      },
      {
        case: "a body that is only an HTML comment",
        fileName: "note.md",
        content: "<!-- just a note -->\n",
        reason: /empty body/,
      },
      {
        case: "a file larger than 25 kB",
        fileName: "big.md",
        content: "a".repeat(25_001),
        reason: /larger than 25000 bytes/,
      },
      {
        case: "a file larger than 25 kB with invalid YAML",
        fileName: "big.md",
        content: `---\nname: [${"a".repeat(25_001)}\n---\nBody.\n`,
        reason: /larger than 25000 bytes/,
      },
    ])("should report a skip reason on import for $case", async ({ fileName, content, reason }) => {
      await writeFileContent(join(testDir, ".qwen", "output-styles", fileName), content);

      const qwencodeRule = await QwencodeRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".qwen", "output-styles"),
        relativeFilePath: fileName,
      });

      expect(qwencodeRule.getImportSkipReason()).toMatch(reason);
    });

    it.each([
      { case: "nested comment openers", content: "<!--<!-- -->-->\n", skipped: false },
      { case: "several comments", content: "<!-- a -->\n<!-- b -->\n", skipped: true },
      { case: "an unclosed comment", content: "<!-- never closed\n", skipped: false },
      { case: "text after a comment", content: "<!-- note -->Be terse.\n", skipped: false },
      { case: "a comment closed only by its own opener", content: "<!-->\n", skipped: false },
    ])("should detect a comment-only body for $case", async ({ content, skipped }) => {
      await writeFileContent(join(testDir, ".qwen", "output-styles", "style.md"), content);

      const qwencodeRule = await QwencodeRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".qwen", "output-styles"),
        relativeFilePath: "style.md",
      });

      if (skipped) {
        expect(qwencodeRule.getImportSkipReason()).toMatch(/empty body/);
      } else {
        expect(qwencodeRule.getImportSkipReason()).toBeUndefined();
      }
    });

    it("should report no skip reason for a loadable style or a context rule", async () => {
      await writeFileContent(
        join(testDir, ".qwen", "output-styles", "reviewer.md"),
        "---\nname: Reviewer\n---\nBody.\n",
      );
      const style = await QwencodeRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".qwen", "output-styles"),
        relativeFilePath: "reviewer.md",
      });
      expect(style.getImportSkipReason()).toBeUndefined();

      const contextRule = new QwencodeRule({
        outputRoot: testDir,
        relativeDirPath: join(".qwen", "rules"),
        relativeFilePath: "default.md",
        frontmatter: {},
        body: "",
        validate: true,
        root: false,
      });
      expect(contextRule.getImportSkipReason()).toBeUndefined();
    });

    it.each([false, true])(
      "should import an output style back to qwencode.channel: output-style (global: %s)",
      async (global) => {
        await writeFileContent(
          join(testDir, ".qwen", "output-styles", "reviewer.md"),
          "---\nname: Reviewer\ndescription: Put findings first\nkeep-coding-instructions: false\n---\nStart with actionable findings.\n",
        );

        const qwencodeRule = await QwencodeRule.fromFile({
          outputRoot: testDir,
          relativeDirPath: join(".qwen", "output-styles"),
          relativeFilePath: "reviewer.md",
          global,
        });
        const rulesyncRule = qwencodeRule.toRulesyncRule();

        expect(rulesyncRule.getRelativeFilePath()).toBe("reviewer.md");
        expect(rulesyncRule.getFrontmatter()).toMatchObject({
          root: false,
          targets: ["qwencode"],
          description: "Put findings first",
          qwencode: {
            channel: "output-style",
            name: "Reviewer",
            "keep-coding-instructions": false,
          },
        });
        expect(rulesyncRule.getBody()).toBe("Start with actionable findings.");

        // Generating again writes the same file back.
        const regenerated = QwencodeRule.fromRulesyncRule({
          outputRoot: testDir,
          rulesyncRule,
          validate: true,
          global,
        });
        expect(regenerated.getRelativeDirPath()).toBe(join(".qwen", "output-styles"));
        expect(regenerated.getFileContent()).toBe(
          "---\nname: Reviewer\ndescription: Put findings first\nkeep-coding-instructions: false\n---\nStart with actionable findings.\n",
        );
      },
    );

    it.each([
      ['"true"', true],
      ['" FALSE "', false],
      ['"no"', false],
      [undefined, undefined],
    ])(
      "should import keep-coding-instructions spelling %s with Qwen Code semantics",
      async (value, expected) => {
        const setting = value === undefined ? "" : `keep-coding-instructions: ${value}\r\n`;
        await writeFileContent(
          join(testDir, ".qwen", "output-styles", "reviewer.md"),
          `\uFEFF--- \r\nname: Concise\r\n${setting}--- \t\r\nReview the diff.\r\n`,
        );

        const style = await QwencodeRule.fromFile({
          outputRoot: testDir,
          relativeDirPath: join(".qwen", "output-styles"),
          relativeFilePath: "reviewer.md",
        });
        expect(style.getImportSkipReason()).toBeUndefined();
        const rule = style.toRulesyncRule();
        expect(rule.getFrontmatter().qwencode).toEqual({
          channel: "output-style",
          name: "Concise",
          ...(expected === undefined ? {} : { "keep-coding-instructions": expected }),
        });
        expect(rule.getBody()).toBe("Review the diff.");
      },
    );

    it.each([
      "---\n# Review notes\n---\nCheck the diff.",
      "---\nname: Review notes\nfocus: Changes only\n---\nCheck the diff.",
      "---\n# Review notes\nCheck the diff.",
    ])("should preserve prose starting with a horizontal rule", async (body) => {
      await writeFileContent(join(testDir, ".qwen", "output-styles", "reviewer.md"), body);

      const style = await QwencodeRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".qwen", "output-styles"),
        relativeFilePath: "reviewer.md",
      });
      expect(style.getImportSkipReason()).toBeUndefined();
      const rule = style.toRulesyncRule();
      expect(rule.getFrontmatter().qwencode).toEqual({ channel: "output-style" });
      expect(rule.getBody()).toBe(body);
      expect(
        QwencodeRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule: rule }).getFileContent(),
      ).toBe(body);
    });

    it.each([
      ['"no"', '"no"'],
      ["1", "1"],
    ])(
      "should warn when keep-coding-instructions %s is neither true nor false",
      async (value, shown) => {
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        await writeFileContent(
          join(testDir, ".qwen", "output-styles", "reviewer.md"),
          `---\nkeep-coding-instructions: ${value}\n---\nReview the diff.\n`,
        );

        const style = await QwencodeRule.fromFile({
          outputRoot: testDir,
          relativeDirPath: join(".qwen", "output-styles"),
          relativeFilePath: "reviewer.md",
        });
        const rule = style.toRulesyncRule();

        expect(rule.getFrontmatter().qwencode?.["keep-coding-instructions"]).toBe(false);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`keep-coding-instructions value ${shown} is not true or false`),
        );
      },
    );

    it.each(["false", '"False"', "true"])(
      "should not warn for keep-coding-instructions: %s",
      async (value) => {
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        await writeFileContent(
          join(testDir, ".qwen", "output-styles", "reviewer.md"),
          `---\nkeep-coding-instructions: ${value}\n---\nReview the diff.\n`,
        );

        const style = await QwencodeRule.fromFile({
          outputRoot: testDir,
          relativeDirPath: join(".qwen", "output-styles"),
          relativeFilePath: "reviewer.md",
        });
        style.toRulesyncRule();

        expect(warnSpy).not.toHaveBeenCalled();
      },
    );

    it("should read an output style with lone CR line endings", async () => {
      await writeFileContent(
        join(testDir, ".qwen", "output-styles", "terse.md"),
        "---\rname: Terse\r---\rBe terse.\r",
      );

      const style = await QwencodeRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".qwen", "output-styles"),
        relativeFilePath: "terse.md",
      });
      const rule = style.toRulesyncRule();

      expect(rule.getFrontmatter().qwencode).toEqual({ channel: "output-style", name: "Terse" });
      expect(rule.getBody()).toBe("Be terse.");
    });

    it("should read frontmatter that is not valid YAML line by line, as Qwen Code does", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      await writeFileContent(
        join(testDir, ".qwen", "output-styles", "reviewer.md"),
        '---\nname: [Reviewer\ndescription: "Findings first"\nkeep-coding-instructions: true\n---\nReview the diff.\n',
      );

      const style = await QwencodeRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".qwen", "output-styles"),
        relativeFilePath: "reviewer.md",
      });
      expect(style.getImportSkipReason()).toBeUndefined();
      const rule = style.toRulesyncRule();

      expect(rule.getFrontmatter()).toMatchObject({
        description: "Findings first",
        qwencode: {
          channel: "output-style",
          name: "[Reviewer",
          "keep-coding-instructions": true,
        },
      });
      expect(rule.getBody()).toBe("Review the diff.");
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("is not valid YAML"));
    });

    it.each([
      {
        case: "an indented key outside a nested value",
        block: "name: [Reviewer\n  keep-coding-instructions: true",
        qwencode: { name: "[Reviewer", "keep-coding-instructions": true },
        description: undefined,
        warns: false,
      },
      {
        case: "a nested keep-coding-instructions value",
        block: "name: [Reviewer\nkeep-coding-instructions:\n  enabled: true",
        qwencode: { name: "[Reviewer", "keep-coding-instructions": false },
        description: undefined,
        warns: true,
      },
      {
        case: "a value with a colon and a single-quoted value",
        block: "name: 'Reviewer'\ndescription: Findings: first\nkeep-coding-instructions: [x",
        qwencode: { name: "'Reviewer'", "keep-coding-instructions": false },
        description: "Findings: first",
        warns: true,
      },
      {
        case: "null and empty values",
        block: "name: [Reviewer\nkeep-coding-instructions: null\ndescription:",
        qwencode: { name: "[Reviewer" },
        description: undefined,
        warns: false,
      },
    ])(
      "should read invalid-YAML frontmatter like Qwen Code's fallback: $case",
      async ({ block, qwencode, description, warns }) => {
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        await writeFileContent(
          join(testDir, ".qwen", "output-styles", "reviewer.md"),
          `---\n${block}\n---\nReview the diff.\n`,
        );

        const style = await QwencodeRule.fromFile({
          outputRoot: testDir,
          relativeDirPath: join(".qwen", "output-styles"),
          relativeFilePath: "reviewer.md",
        });
        const rule = style.toRulesyncRule();

        expect(rule.getFrontmatter().qwencode).toEqual({ channel: "output-style", ...qwencode });
        expect(rule.getFrontmatter().description).toBe(description);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("is not valid YAML"));
        expect(
          warnSpy.mock.calls.some(([message]) => String(message).includes("is not true or false")),
        ).toBe(warns);
      },
    );

    it.each(["---\ndescription: Notes\n---\nCheck the diff.", "---\n---\nCheck the diff."])(
      "should keep a bare body that starts with a frontmatter-like block as prose",
      async (body) => {
        const rulesyncRule = new RulesyncRule({
          outputRoot: testDir,
          relativeDirPath: ".rulesync/rules",
          relativeFilePath: "reviewer.md",
          frontmatter: {
            root: false,
            targets: ["qwencode"],
            qwencode: { channel: "output-style" },
          },
          body,
        });

        const generated = QwencodeRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule });
        expect(generated.getFileContent()).toBe(`---\n---\n${body}`);

        // Importing the file gives the same body back, and generating again
        // writes the same file.
        await writeFileContent(
          join(testDir, ".qwen", "output-styles", "reviewer.md"),
          generated.getFileContent(),
        );
        const style = await QwencodeRule.fromFile({
          outputRoot: testDir,
          relativeDirPath: join(".qwen", "output-styles"),
          relativeFilePath: "reviewer.md",
        });
        const imported = style.toRulesyncRule();
        expect(imported.getFrontmatter().qwencode).toEqual({ channel: "output-style" });
        expect(imported.getBody()).toBe(body);
        expect(
          QwencodeRule.fromRulesyncRule({
            outputRoot: testDir,
            rulesyncRule: imported,
          }).getFileContent(),
        ).toBe(generated.getFileContent());
      },
    );

    it("should import an output style without frontmatter", async () => {
      await writeFileContent(join(testDir, ".qwen", "output-styles", "terse.md"), "Be terse.\n");

      const qwencodeRule = await QwencodeRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".qwen", "output-styles"),
        relativeFilePath: "terse.md",
      });
      const rulesyncRule = qwencodeRule.toRulesyncRule();

      expect(rulesyncRule.getFrontmatter().qwencode).toEqual({ channel: "output-style" });
      expect(rulesyncRule.getFrontmatter().description).toBeUndefined();
      expect(rulesyncRule.getBody()).toBe("Be terse.");
    });

    it("should mark an output style as a non-root deletion target", () => {
      const qwencodeRule = QwencodeRule.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".qwen", "output-styles"),
        relativeFilePath: "reviewer.md",
      });

      expect(qwencodeRule.isRoot()).toBe(false);
      expect(qwencodeRule.getRelativeDirPath()).toBe(join(".qwen", "output-styles"));
    });

    it("should warn about output-style options that have no effect", () => {
      const sharedRule = buildOutputStyleRule({ targets: ["*"] });
      const ignoredOptions = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "plain.md",
        frontmatter: {
          targets: ["qwencode"],
          qwencode: { name: "Plain", "keep-coding-instructions": true },
        },
        body: "Plain rule.",
        validate: true,
      });

      const warnings = QwencodeRule.getRuleOptionWarnings([sharedRule, ignoredOptions]);

      expect(warnings).toEqual([
        expect.stringContaining(
          "reviewer.md sets qwencode.channel: output-style but also targets other tools",
        ),
        expect.stringContaining("plain.md sets qwencode.name"),
        expect.stringContaining("plain.md sets qwencode.keep-coding-instructions"),
      ]);
    });
  });
});
