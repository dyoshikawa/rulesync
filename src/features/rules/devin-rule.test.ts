import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import * as v from "../../utils/valibot.js";
import { DevinRule, DevinRuleFrontmatter, DevinRuleFrontmatterSchema } from "./devin-rule.js";
import { RulesyncRule } from "./rulesync-rule.js";

const buildRule = (targets: string[]): RulesyncRule =>
  new RulesyncRule({
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: "test.md",
    frontmatter: {
      root: false,
      targets: targets as any,
      globs: [],
    },
    body: "# Test",
    validate: false,
  });

describe("DevinRule", () => {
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
    it("should create instance with frontmatter and body", () => {
      const devinRule = new DevinRule({
        frontmatter: { trigger: "always_on" },
        relativeDirPath: join(".devin", "rules"),
        relativeFilePath: "test-rule.md",
        body: "# Test Rule\n\nThis is a test rule.",
      });

      expect(devinRule).toBeInstanceOf(DevinRule);
      expect(devinRule.getRelativeDirPath()).toBe(join(".devin", "rules"));
      expect(devinRule.getRelativeFilePath()).toBe("test-rule.md");
      expect(devinRule.getFileContent().trim()).toBe(`---
trigger: always_on
---
# Test Rule

This is a test rule.`);
    });

    it("should emit a plain body without frontmatter for root (global) rules", () => {
      const devinRule = new DevinRule({
        frontmatter: {},
        relativeDirPath: join(".config", "devin"),
        relativeFilePath: "AGENTS.md",
        body: "# Global\n\nPlain body.",
        root: true,
      });

      expect(devinRule.getFileContent().trim()).toBe("# Global\n\nPlain body.");
      expect(devinRule.getFileContent()).not.toContain("trigger:");
    });

    it("should throw for invalid frontmatter types", () => {
      expect(
        () =>
          new DevinRule({
            // Invalid: globs should be a string, pass a number to force schema failure.
            frontmatter: { trigger: "glob", globs: 123 } as any,
            relativeDirPath: join(".devin", "rules"),
            relativeFilePath: "test-rule.md",
            body: "# Test",
          }),
      ).toThrow();
    });

    it("should skip validation when requested", () => {
      expect(
        () =>
          new DevinRule({
            frontmatter: { trigger: "glob", globs: 123 } as any,
            relativeDirPath: join(".devin", "rules"),
            relativeFilePath: "test-rule.md",
            body: "# Test",
            validate: false,
          }),
      ).not.toThrow();
    });
  });

  describe("getSettablePaths", () => {
    it("should return nonRoot path under .devin/rules for project scope", () => {
      const paths = DevinRule.getSettablePaths();

      // The root rule goes to the project-root AGENTS.md Devin CLI/Local
      // reads (issue #2406); Cascade's .devin/rules/ holds non-root rules.
      expect((paths as { root: { relativeFilePath: string } }).root).toEqual({
        relativeDirPath: ".",
        relativeFilePath: "AGENTS.md",
      });
      const nonRoot = (paths as { nonRoot: { relativeDirPath: string } }).nonRoot;
      expect(nonRoot.relativeDirPath).toBe(join(".devin", "rules"));
    });

    it("should return global root path under .config/devin/AGENTS.md", () => {
      const paths = DevinRule.getSettablePaths({ global: true });

      const root = (paths as { root: { relativeDirPath: string; relativeFilePath: string } }).root;
      expect(root.relativeDirPath).toBe(join(".config", "devin"));
      expect(root.relativeFilePath).toBe("AGENTS.md");
    });

    it("should return the home .devin/rules directory for global non-root rules (issue #2688)", () => {
      const paths = DevinRule.getSettablePaths({ global: true });

      // Documented as `~/.devin/rules/*.md` — deliberately NOT under the
      // `~/.config/devin/` tree the global root and every other Devin global
      // surface uses.
      const nonRoot = (paths as { nonRoot?: { relativeDirPath: string } }).nonRoot;
      expect(nonRoot?.relativeDirPath).toBe(join(".devin", "rules"));
    });
  });

  describe("fromFile", () => {
    it("should parse a project rule file with frontmatter", async () => {
      const rulesDir = join(testDir, ".devin", "rules");
      await ensureDir(rulesDir);
      const content = "---\ntrigger: glob\nglobs: '*.ts'\n---\n\n# Glob Rule";
      await writeFileContent(join(rulesDir, "glob.md"), content);

      const devinRule = await DevinRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "glob.md",
      });

      expect(devinRule.getRelativeDirPath()).toBe(join(".devin", "rules"));
      expect(devinRule.getRelativeFilePath()).toBe("glob.md");
      expect(devinRule.getFrontmatter()).toEqual({ trigger: "glob", globs: "*.ts" });
      expect(devinRule.getBody().trim()).toBe("# Glob Rule");
    });

    it("should parse all four supported triggers from files", async () => {
      const rulesDir = join(testDir, ".devin", "rules");
      await ensureDir(rulesDir);

      const testCases = [
        {
          file: "glob.md",
          content: "---\ntrigger: glob\nglobs: '*.ts'\n---\n# Glob",
          expected: { trigger: "glob", globs: "*.ts" },
        },
        {
          file: "manual.md",
          content: "---\ntrigger: manual\n---\n# Manual",
          expected: { trigger: "manual" },
        },
        {
          file: "always-on.md",
          content: "---\ntrigger: always_on\n---\n# Always On",
          expected: { trigger: "always_on" },
        },
        {
          file: "model-decision.md",
          content: "---\ntrigger: model_decision\ndescription: test desc\n---\n# Model Decision",
          expected: { trigger: "model_decision", description: "test desc" },
        },
      ];

      for (const testCase of testCases) {
        await writeFileContent(join(rulesDir, testCase.file), testCase.content);
        const rule = await DevinRule.fromFile({
          outputRoot: testDir,
          relativeFilePath: testCase.file,
        });
        expect(rule.getFrontmatter()).toMatchObject(testCase.expected);
      }
    });

    it("should parse the global plain-markdown file as a root rule", async () => {
      const memoriesDir = join(testDir, ".config", "devin");
      await ensureDir(memoriesDir);
      const content = "# Global Rules\n\nNo frontmatter here.";
      await writeFileContent(join(memoriesDir, "AGENTS.md"), content);

      const devinRule = await DevinRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "AGENTS.md",
        global: true,
      });

      expect(devinRule.isRoot()).toBe(true);
      expect(devinRule.getRelativeDirPath()).toBe(join(".config", "devin"));
      expect(devinRule.getRelativeFilePath()).toBe("AGENTS.md");
      expect(devinRule.getBody().trim()).toBe(content);
      expect(devinRule.getFileContent()).not.toContain("trigger:");
    });

    it("should parse a global non-root rule from ~/.devin/rules (issue #2688)", async () => {
      const rulesDir = join(testDir, ".devin", "rules");
      await ensureDir(rulesDir);
      await writeFileContent(
        join(rulesDir, "typescript.md"),
        "---\ntrigger: glob\nglobs: src/**/*.ts\n---\n# TS\n",
      );

      const devinRule = await DevinRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".devin", "rules"),
        relativeFilePath: "typescript.md",
        global: true,
      });

      // Global non-root rules keep their activation frontmatter; only the
      // always-on root file is plain markdown.
      expect(devinRule.isRoot()).toBe(false);
      expect(devinRule.getRelativeDirPath()).toBe(join(".devin", "rules"));
      expect(devinRule.getFrontmatter()).toMatchObject({
        trigger: "glob",
        globs: "src/**/*.ts",
      });
      expect(devinRule.getBody().trim()).toBe("# TS");
    });

    it("should not misread a rule named AGENTS.md inside the rules directory as the root file", async () => {
      const rulesDir = join(testDir, ".devin", "rules");
      await ensureDir(rulesDir);
      await writeFileContent(
        join(rulesDir, "AGENTS.md"),
        "---\ntrigger: manual\n---\n# Not the root\n",
      );

      const devinRule = await DevinRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".devin", "rules"),
        relativeFilePath: "AGENTS.md",
        global: true,
      });

      // Dispatch is on the directory, not the file name — otherwise this would
      // read `~/.config/devin/AGENTS.md` (and throw, since it does not exist).
      expect(devinRule.isRoot()).toBe(false);
      expect(devinRule.getRelativeDirPath()).toBe(join(".devin", "rules"));
      expect(devinRule.getFrontmatter()).toMatchObject({ trigger: "manual" });
    });

    it("should throw when the file does not exist", async () => {
      await expect(
        DevinRule.fromFile({
          outputRoot: testDir,
          relativeFilePath: "nonexistent.md",
        }),
      ).rejects.toThrow();
    });
  });

  describe("fromRulesyncRule - trigger inference", () => {
    it("should infer glob trigger for specific globs", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "glob-rule.md",
        frontmatter: {
          globs: ["src/**/*.ts"],
        },
        body: "# Glob Rule",
      });

      const devinRule = DevinRule.fromRulesyncRule({ rulesyncRule });

      expect(devinRule.getFrontmatter()).toEqual({
        trigger: "glob",
        globs: "src/**/*.ts",
      });
      expect(devinRule.getRelativeDirPath()).toBe(join(".devin", "rules"));
    });

    it("should infer always_on trigger for the **/* wildcard glob", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "always-on.md",
        frontmatter: {
          globs: ["**/*"],
        },
        body: "# Always On Rule",
      });

      const devinRule = DevinRule.fromRulesyncRule({ rulesyncRule });

      expect(devinRule.getFrontmatter()).toEqual({ trigger: "always_on" });
    });

    it("should infer always_on trigger when no globs are present", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "no-globs.md",
        frontmatter: {},
        body: "# No Globs",
      });

      const devinRule = DevinRule.fromRulesyncRule({ rulesyncRule });

      expect(devinRule.getFrontmatter()).toEqual({ trigger: "always_on" });
    });

    it("should kebab-case the filename", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "CodingGuidelines.md",
        frontmatter: {},
        body: "# Coding Guidelines",
      });

      const devinRule = DevinRule.fromRulesyncRule({ rulesyncRule });

      expect(devinRule.getRelativeFilePath()).toBe("coding-guidelines.md");
    });

    it("should use a custom outputRoot for project scope", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "custom.md",
        frontmatter: { globs: [] },
        body: "# Custom",
      });

      const devinRule = DevinRule.fromRulesyncRule({
        outputRoot: "/custom/base",
        rulesyncRule,
      });

      expect(devinRule.getFilePath()).toBe(join("/custom/base", ".devin", "rules", "custom.md"));
    });
  });

  describe("fromRulesyncRule - persisted trigger precedence", () => {
    it("should respect a persisted manual trigger regardless of globs", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "persisted.md",
        frontmatter: {
          globs: ["**/*"], // Would normally infer always_on.
          devin: {
            trigger: "manual",
          },
        },
        body: "# Persisted",
      });

      const devinRule = DevinRule.fromRulesyncRule({ rulesyncRule });

      expect(devinRule.getFrontmatter()).toEqual({ trigger: "manual" });
    });

    it("should respect explicit globs in the devin block", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "explicit-globs.md",
        frontmatter: {
          globs: ["**/*"], // Generic glob.
          devin: {
            trigger: "glob",
            globs: ["specific.ts"], // Specific glob overrides generic.
          },
        },
        body: "# Explicit Globs",
      });

      const devinRule = DevinRule.fromRulesyncRule({ rulesyncRule });

      expect(devinRule.getFrontmatter()).toEqual({
        trigger: "glob",
        globs: "specific.ts",
      });
    });

    it("should set model_decision trigger with description from generic frontmatter", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "model-decision.md",
        frontmatter: {
          description: "Apply when reasoning about X",
          devin: {
            trigger: "model_decision",
          },
        },
        body: "# Model Decision",
      });

      const devinRule = DevinRule.fromRulesyncRule({ rulesyncRule });

      expect(devinRule.getFrontmatter()).toEqual({
        trigger: "model_decision",
        description: "Apply when reasoning about X",
      });
    });

    it("should pass through unknown custom triggers (loose schema)", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "unknown-trigger.md",
        frontmatter: {
          devin: {
            trigger: "custom-trigger",
          },
        },
        body: "# Unknown Trigger",
      });

      const devinRule = DevinRule.fromRulesyncRule({ rulesyncRule });

      expect((devinRule.getFrontmatter() as any).trigger).toBe("custom-trigger");
    });
  });

  describe("fromRulesyncRule - global scope", () => {
    it("should produce a plain root AGENTS.md without frontmatter", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "overview.md",
        frontmatter: {
          root: true,
          targets: ["*"],
          globs: ["**/*"],
        },
        body: "# Global Overview\n\nPlain body.",
      });

      const devinRule = DevinRule.fromRulesyncRule({ rulesyncRule, global: true });

      expect(devinRule.getRelativeDirPath()).toBe(join(".config", "devin"));
      expect(devinRule.getRelativeFilePath()).toBe("AGENTS.md");
      expect(devinRule.isRoot()).toBe(true);
      expect(devinRule.getFileContent().trim()).toBe("# Global Overview\n\nPlain body.");
      expect(devinRule.getFileContent()).not.toContain("trigger:");
    });

    it("should emit a non-root rule into ~/.devin/rules with its trigger frontmatter (issue #2688)", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "non-root.md",
        frontmatter: {
          globs: ["src/**/*.ts"],
        },
        body: "# Global Body",
      });

      const devinRule = DevinRule.fromRulesyncRule({ rulesyncRule, global: true });

      // Global non-root rules carry the same activation frontmatter as project
      // ones; only the always-on root file is plain markdown.
      expect(devinRule.getRelativeDirPath()).toBe(join(".devin", "rules"));
      expect(devinRule.getRelativeFilePath()).toBe("non-root.md");
      expect(devinRule.isRoot()).toBe(false);
      expect(devinRule.getFileContent()).toContain("trigger: glob");
      expect(devinRule.getFileContent()).toContain("globs: src/**/*.ts");
      expect(devinRule.getFileContent()).toContain("# Global Body");
    });

    it("should keep the global root rule as plain markdown without frontmatter", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "overview.md",
        frontmatter: {
          root: true,
          targets: ["*"],
          globs: ["src/**/*.ts"],
        },
        body: "# Global Body",
      });

      const devinRule = DevinRule.fromRulesyncRule({ rulesyncRule, global: true });

      expect(devinRule.getRelativeDirPath()).toBe(join(".config", "devin"));
      expect(devinRule.getFileContent().trim()).toBe("# Global Body");
      expect(devinRule.getFileContent()).not.toContain("trigger:");
      expect(devinRule.getFileContent()).not.toContain("globs:");
    });
  });

  describe("toRulesyncRule - round-trip of all four triggers", () => {
    it("should write a devin block for each trigger", () => {
      const testCases: {
        frontmatter: DevinRuleFrontmatter;
        expectedGlobs: string[];
        expectedTrigger: string;
      }[] = [
        {
          frontmatter: { trigger: "glob", globs: "*.ts" },
          expectedGlobs: ["*.ts"],
          expectedTrigger: "glob",
        },
        {
          frontmatter: { trigger: "manual" },
          expectedGlobs: [],
          expectedTrigger: "manual",
        },
        {
          frontmatter: { trigger: "always_on" },
          expectedGlobs: ["**/*"],
          expectedTrigger: "always_on",
        },
        {
          frontmatter: { trigger: "model_decision", description: "desc" },
          expectedGlobs: [],
          expectedTrigger: "model_decision",
        },
      ];

      for (const { frontmatter, expectedGlobs, expectedTrigger } of testCases) {
        const devinRule = new DevinRule({
          frontmatter,
          relativeDirPath: join(".devin", "rules"),
          relativeFilePath: "test.md",
          body: "# Test Rule",
        });

        const rulesyncRule = devinRule.toRulesyncRule();
        expect(rulesyncRule).toBeInstanceOf(RulesyncRule);
        expect(rulesyncRule.getFrontmatter().globs).toEqual(expectedGlobs);
        expect(rulesyncRule.getFrontmatter().devin?.trigger).toBe(expectedTrigger);
        expect(rulesyncRule.getFrontmatter().root).toBe(false);
      }
    });

    it("should round-trip glob globs into the devin block as an array", () => {
      const devinRule = new DevinRule({
        frontmatter: { trigger: "glob", globs: "*.ts" },
        relativeDirPath: join(".devin", "rules"),
        relativeFilePath: "test.md",
        body: "# Test",
      });

      const rulesyncRule = devinRule.toRulesyncRule();
      expect(rulesyncRule.getFrontmatter().devin?.globs).toEqual(["*.ts"]);
    });

    it("should round-trip a global root rule as a default root RulesyncRule", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "overview.md",
        frontmatter: {
          root: true,
          targets: ["*"],
          globs: ["**/*"],
        },
        body: "# Global Root",
      });

      const devinRule = DevinRule.fromRulesyncRule({ rulesyncRule, global: true });
      const result = devinRule.toRulesyncRule();

      expect(result).toBeInstanceOf(RulesyncRule);
      expect(result.getFrontmatter().root).toBe(true);
      // Default conversion for a root rule does not carry the devin key.
      expect(result.getFrontmatter().devin).toBeUndefined();
      expect(result.getBody().trim()).toBe("# Global Root");
    });
  });

  describe("round trip (RulesyncRule -> DevinRule -> RulesyncRule)", () => {
    it("should preserve content and glob trigger through a full round-trip", () => {
      const initialRulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "round-trip.md",
        frontmatter: {
          root: false,
          targets: ["*"],
          description: "Round trip test",
          globs: ["*.ts"],
        },
        body: "# Round Trip\n\nContent",
      });

      const devinRule = DevinRule.fromRulesyncRule({ rulesyncRule: initialRulesyncRule });
      const finalRulesyncRule = devinRule.toRulesyncRule();

      expect(finalRulesyncRule.getRelativeFilePath()).toBe("round-trip.md");
      expect(finalRulesyncRule.getBody().trim()).toBe("# Round Trip\n\nContent");
      expect(finalRulesyncRule.getFrontmatter().globs).toEqual(["*.ts"]);
      expect(finalRulesyncRule.getFrontmatter().devin?.trigger).toBe("glob");
      expect(finalRulesyncRule.getFrontmatter().devin?.globs).toEqual(["*.ts"]);
    });

    it("should preserve globs with a comma inside braces through a full round-trip", () => {
      const globs = ["src/**/*.{ts,tsx}", "docs/**"];
      const initialRulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "braces.md",
        frontmatter: { globs },
        body: "# Braces",
      });

      const devinRule = DevinRule.fromRulesyncRule({ rulesyncRule: initialRulesyncRule });
      const frontmatter = devinRule.toRulesyncRule().getFrontmatter();

      expect(frontmatter.globs).toEqual(globs);
      expect(frontmatter.devin?.globs).toEqual(globs);
    });

    it("should preserve a persisted manual trigger through a full round-trip", () => {
      const initialRulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "manual.md",
        frontmatter: {
          devin: { trigger: "manual" },
        },
        body: "# Manual",
      });

      const devinRule = DevinRule.fromRulesyncRule({ rulesyncRule: initialRulesyncRule });
      const finalRulesyncRule = devinRule.toRulesyncRule();

      expect(finalRulesyncRule.getFrontmatter().devin?.trigger).toBe("manual");
    });
  });

  describe("validate", () => {
    it("should return success for valid frontmatter", () => {
      const devinRule = new DevinRule({
        frontmatter: { trigger: "always_on" },
        relativeDirPath: join(".devin", "rules"),
        relativeFilePath: "test.md",
        body: "# Test",
      });

      const result = devinRule.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should return error for invalid frontmatter types", () => {
      const devinRule = new DevinRule({
        frontmatter: { trigger: "glob", globs: 123 } as any,
        relativeDirPath: join(".devin", "rules"),
        relativeFilePath: "test.md",
        body: "# Test",
        validate: false,
      });

      const result = devinRule.validate();

      expect(result.success).toBe(false);
      expect(result.error).toBeInstanceOf(Error);
    });
  });

  describe("forDeletion", () => {
    it("should create a deletable project instance", () => {
      const devinRule = DevinRule.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".devin", "rules"),
        relativeFilePath: "old.md",
      });

      expect(devinRule).toBeInstanceOf(DevinRule);
      expect(devinRule.isRoot()).toBe(false);
    });

    it("should mark the instance as root for global root deletion", () => {
      const devinRule = DevinRule.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".config", "devin"),
        relativeFilePath: "AGENTS.md",
        global: true,
      });

      expect(devinRule.isRoot()).toBe(true);
    });

    it("should not mark a global non-root deletion as root (issue #2688)", () => {
      const devinRule = DevinRule.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".devin", "rules"),
        relativeFilePath: "old.md",
        global: true,
      });

      // `global` no longer implies the root file now that global scope has a
      // non-root rules directory of its own.
      expect(devinRule.isRoot()).toBe(false);
    });
  });

  describe("isTargetedByRulesyncRule", () => {
    it("should return true for the wildcard target", () => {
      expect(DevinRule.isTargetedByRulesyncRule(buildRule(["*"]))).toBe(true);
    });

    it("should return true for the devin target", () => {
      expect(DevinRule.isTargetedByRulesyncRule(buildRule(["devin"]))).toBe(true);
    });

    it("should return false for other specific targets", () => {
      expect(DevinRule.isTargetedByRulesyncRule(buildRule(["cursor"]))).toBe(false);
    });
  });

  describe("schema", () => {
    it("should parse valid frontmatter for all four triggers", () => {
      const testCases = [
        { trigger: "glob", globs: "*.ts" },
        { trigger: "manual" },
        { trigger: "always_on" },
        { trigger: "model_decision", description: "desc" },
      ];

      for (const input of testCases) {
        const result = v.safeParse(DevinRuleFrontmatterSchema, input);
        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data).toEqual(input);
        }
      }
    });

    it("should allow arbitrary triggers and unknown fields (loose schema)", () => {
      const result = v.safeParse(DevinRuleFrontmatterSchema, {
        trigger: "custom-trigger",
        extraField: "value",
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.trigger).toBe("custom-trigger");
        expect((result.data as any).extraField).toBe("value");
      }
    });
  });

  describe("project-root AGENTS.md (issue #2406)", () => {
    it("should emit the root rule to ./AGENTS.md as plain markdown", () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: ".rulesync/rules",
        relativeFilePath: "overview.md",
        frontmatter: { root: true, targets: ["devin"] },
        body: "# Overview",
      });

      const rule = DevinRule.fromRulesyncRule({ rulesyncRule });
      expect(rule.isRoot()).toBe(true);
      expect(rule.getRelativeDirPath()).toBe(".");
      expect(rule.getRelativeFilePath()).toBe("AGENTS.md");
      // Devin CLI/Local reads plain markdown here - no Cascade frontmatter.
      expect(rule.getFileContent()).toBe("# Overview");
    });

    it("should import the project-root AGENTS.md as the root rule", async () => {
      const { testDir: rootTestDir, cleanup: rootCleanup } = await setupTestDirectory();
      try {
        await writeFileContent(join(rootTestDir, "AGENTS.md"), "# Overview");

        const rule = await DevinRule.fromFile({
          outputRoot: rootTestDir,
          relativeFilePath: "AGENTS.md",
        });
        expect(rule.isRoot()).toBe(true);
        expect(rule.toRulesyncRule().getFrontmatter().root).toBe(true);
      } finally {
        await rootCleanup();
      }
    });
  });
});
