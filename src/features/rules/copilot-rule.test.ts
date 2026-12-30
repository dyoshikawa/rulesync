import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import * as v from "../../utils/valibot.js";
import { CopilotRule, CopilotRuleFrontmatterSchema } from "./copilot-rule.js";
import { RulesyncRule } from "./rulesync-rule.js";

describe("CopilotRule", () => {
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
    it("should create instance with basic parameters", () => {
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "test.instructions.md",
        frontmatter: {
          description: "Test rule",
          applyTo: "*.js",
        },
        body: "This is a test rule.",
      });

      expect(copilotRule).toBeInstanceOf(CopilotRule);
      expect(copilotRule.getRelativeDirPath()).toBe(".github/instructions");
      expect(copilotRule.getRelativeFilePath()).toBe("test.instructions.md");
      expect(copilotRule.getFrontmatter()).toEqual({
        description: "Test rule",
        applyTo: "*.js",
      });
      expect(copilotRule.getBody()).toBe("This is a test rule.");
    });

    it("should create instance with custom outputRoot", () => {
      const customOutputRoot = "/custom/path";
      const copilotRule = new CopilotRule({
        outputRoot: customOutputRoot,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "custom.instructions.md",
        frontmatter: {
          description: "Custom rule",
        },
        body: "Custom rule content",
      });

      expect(copilotRule.getFilePath()).toBe(
        "/custom/path/.github/instructions/custom.instructions.md",
      );
    });

    it("should create root copilot rule", () => {
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github",
        relativeFilePath: "copilot-instructions.md",
        frontmatter: {
          description: "",
          applyTo: "**",
        },
        body: "Root copilot instructions",
        root: true,
      });

      expect(copilotRule.isRoot()).toBe(true);
      expect(copilotRule.getRelativeDirPath()).toBe(".github");
      expect(copilotRule.getRelativeFilePath()).toBe("copilot-instructions.md");
    });

    it("should validate frontmatter when validation is enabled", () => {
      expect(() => {
        const copilotRule = new CopilotRule({
          outputRoot: testDir,
          relativeDirPath: ".github/instructions",
          relativeFilePath: "test.instructions.md",
          frontmatter: {
            description: "Valid rule",
            applyTo: "*.js",
          },
          body: "Valid content",
          validate: true,
        });
        expect(copilotRule).toBeInstanceOf(CopilotRule);
      }).not.toThrow();
    });

    it("should throw error for invalid frontmatter when validation is enabled", () => {
      expect(() => {
        const copilotRule = new CopilotRule({
          outputRoot: testDir,
          relativeDirPath: ".github/instructions",
          relativeFilePath: "test.instructions.md",
          frontmatter: {
            description: 123, // Invalid type
          } as any,
          body: "Content",
          validate: true,
        });
        expect(copilotRule).toBeInstanceOf(CopilotRule);
      }).toThrow();
    });

    it("should create instance without validation by default", () => {
      expect(() => {
        const copilotRule = new CopilotRule({
          outputRoot: testDir,
          relativeDirPath: ".github/instructions",
          relativeFilePath: "test.instructions.md",
          frontmatter: {
            description: 123, // Invalid type but validation is disabled
          } as any,
          body: "Content",
        });
        expect(copilotRule).toBeInstanceOf(CopilotRule);
      }).not.toThrow();
    });

    it("should create instance with minimal frontmatter", () => {
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "minimal.instructions.md",
        frontmatter: {},
        body: "Minimal rule content",
      });

      expect(copilotRule.getFrontmatter()).toEqual({});
      expect(copilotRule.getBody()).toBe("Minimal rule content");
    });
  });

  describe("getSettablePaths", () => {
    it("should return correct paths for root and nonRoot", () => {
      const paths = CopilotRule.getSettablePaths();

      expect(paths.root).toEqual({
        relativeDirPath: ".github",
        relativeFilePath: "copilot-instructions.md",
      });

      expect(paths.nonRoot).toEqual({
        relativeDirPath: ".github/instructions",
      });
    });

    it("should have consistent paths structure", () => {
      const paths = CopilotRule.getSettablePaths();

      expect(paths).toHaveProperty("root");
      expect(paths).toHaveProperty("nonRoot");
      expect(paths.root).toHaveProperty("relativeDirPath");
      expect(paths.root).toHaveProperty("relativeFilePath");
      expect(paths.nonRoot).toHaveProperty("relativeDirPath");
    });
  });

  describe("getSettablePaths with global flag", () => {
    it("should return global-specific paths", () => {
      const paths = CopilotRule.getSettablePaths({ global: true });

      expect(paths).toHaveProperty("root");
      expect(paths.root).toEqual({
        relativeDirPath: ".copilot",
        relativeFilePath: "copilot-instructions.md",
      });
      expect(paths).toHaveProperty("nonRoot");
      expect(paths.nonRoot).toEqual({
        relativeDirPath: ".copilot/instructions",
      });
    });

    it("should have different paths than regular getSettablePaths", () => {
      const globalPaths = CopilotRule.getSettablePaths({ global: true });
      const regularPaths = CopilotRule.getSettablePaths();

      expect(globalPaths.root.relativeDirPath).not.toBe(regularPaths.root.relativeDirPath);
      expect(globalPaths.root.relativeFilePath).toBe(regularPaths.root.relativeFilePath);
    });
  });

  describe("toRulesyncRule", () => {
    it("should convert non-root CopilotRule to RulesyncRule", () => {
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "test.instructions.md",
        frontmatter: {
          description: "Test rule",
          applyTo: "*.js",
        },
        body: "Test rule content",
      });

      const rulesyncRule = copilotRule.toRulesyncRule();

      expect(rulesyncRule).toBeInstanceOf(RulesyncRule);
      expect(rulesyncRule.getFrontmatter()).toEqual({
        targets: ["*"],
        root: false,
        description: "Test rule",
        globs: ["*.js"],
      });
      expect(rulesyncRule.getBody()).toBe("Test rule content");
      expect(rulesyncRule.getRelativeFilePath()).toBe("test.md");
    });

    it("should keep a comma inside braces when splitting applyTo", () => {
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "ts.instructions.md",
        frontmatter: { applyTo: "src/**/*.{ts,tsx}, docs/**" },
        body: "TypeScript rules",
      });

      expect(copilotRule.toRulesyncRule().getFrontmatter().globs).toEqual([
        "src/**/*.{ts,tsx}",
        "docs/**",
      ]);
    });

    it("should strip .instructions.md extension when converting to RulesyncRule", () => {
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "example.instructions.md",
        frontmatter: {
          description: "Example rule",
          applyTo: "*.ts",
        },
        body: "Example rule content",
      });

      const rulesyncRule = copilotRule.toRulesyncRule();

      expect(rulesyncRule.getRelativeFilePath()).toBe("example.md");
    });

    it("should convert root CopilotRule to RulesyncRule", () => {
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github",
        relativeFilePath: "copilot-instructions.md",
        frontmatter: {
          description: "Root rule",
          applyTo: "**",
        },
        body: "Root rule content",
        root: true,
      });

      const rulesyncRule = copilotRule.toRulesyncRule();

      // applyTo is preserved verbatim; root rule's globs come solely from applyTo.
      expect(rulesyncRule.getFrontmatter()).toEqual({
        targets: ["*"],
        root: true,
        description: "Root rule",
        globs: ["**"],
      });
      expect(rulesyncRule.getBody()).toBe("Root rule content");
    });

    it("should not inject globs when root CopilotRule has no applyTo", () => {
      // Root files generated by rulesync itself contain no frontmatter at all.
      // Re-importing them must not silently add globs, otherwise the
      // generate → import roundtrip would duplicate root rules.
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github",
        relativeFilePath: "copilot-instructions.md",
        frontmatter: {},
        body: "Root rule content",
        root: true,
      });

      const rulesyncRule = copilotRule.toRulesyncRule();

      expect(rulesyncRule.getFrontmatter()).toEqual({
        targets: ["*"],
        root: true,
        description: undefined,
        globs: undefined,
      });
      expect(rulesyncRule.getBody()).toBe("Root rule content");
    });

    it("should preserve 'no globs' across a generate/import cycle for root rules", () => {
      // generate -> import cycle for a root rule with no globs must yield the
      // same frontmatter shape (no globs injected).
      const original = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: "rules",
        relativeFilePath: "overview.md",
        frontmatter: {
          targets: ["*"],
          root: true,
          description: "Project overview",
          globs: [],
        },
        body: "Overview content",
      });

      const copilotRule = CopilotRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: original,
      });

      // Root Copilot file must have no frontmatter.
      expect(copilotRule.getFrontmatter()).toEqual({});

      const reimported = copilotRule.toRulesyncRule();
      const rf = reimported.getFrontmatter();

      expect(rf.root).toBe(true);
      expect(rf.globs).toBeUndefined();
      expect(rf.description).toBeUndefined();
      expect(reimported.getBody()).toBe("Overview content");
    });

    it("should include copilot-specific fields when converting", () => {
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github",
        relativeFilePath: "copilot-instructions.md",
        frontmatter: {
          description: "Root rule",
          applyTo: "**",
          excludeAgent: "code-review",
        },
        body: "Root rule content",
        root: true,
      });

      const rulesyncRule = copilotRule.toRulesyncRule();

      expect(rulesyncRule.getFrontmatter().copilot).toEqual({
        excludeAgent: "code-review",
      });
    });

    it("should handle undefined description in frontmatter", () => {
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "test.instructions.md",
        frontmatter: {
          applyTo: "*.ts",
        },
        body: "Content without description",
      });

      const rulesyncRule = copilotRule.toRulesyncRule();

      expect(rulesyncRule.getFrontmatter().description).toBeUndefined();
    });
  });

  describe("fromRulesyncRule", () => {
    it("should create CopilotRule from non-root RulesyncRule", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: "rules",
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["*"],
          root: false,
          description: "Test rule from rulesync",
          globs: ["*.js", "*.ts"],
        },
        body: "Rulesync rule content",
        validate: true,
      });

      const copilotRule = CopilotRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule,
        validate: true,
      });

      expect(copilotRule.getFrontmatter()).toEqual({
        description: "Test rule from rulesync",
        applyTo: "*.js,*.ts",
      });
      expect(copilotRule.getBody()).toBe("Rulesync rule content");
      expect(copilotRule.getRelativeDirPath()).toBe(".github/instructions");
      expect(copilotRule.getRelativeFilePath()).toBe("test.instructions.md");
      expect(copilotRule.isRoot()).toBe(false);
    });

    it("should create root CopilotRule from root RulesyncRule", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: "rules",
        relativeFilePath: "root.md",
        frontmatter: {
          targets: ["*"],
          root: true,
          description: "Root rule from rulesync",
          globs: ["**/*"],
        },
        body: "Root rulesync rule content",
        validate: true,
      });

      const copilotRule = CopilotRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule,
        validate: true,
      });

      expect(copilotRule.getFrontmatter()).toEqual({});
      expect(copilotRule.getBody()).toBe("Root rulesync rule content");
      expect(copilotRule.getRelativeDirPath()).toBe(".github");
      expect(copilotRule.getRelativeFilePath()).toBe("copilot-instructions.md");
      expect(copilotRule.isRoot()).toBe(true);
    });

    it("should create root CopilotRule in global mode", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: "rules",
        relativeFilePath: "root.md",
        frontmatter: {
          targets: ["*"],
          root: true,
          description: "Root rule from rulesync",
          globs: ["**/*"],
        },
        body: "Root rulesync rule content",
        validate: true,
      });

      const copilotRule = CopilotRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule,
        validate: true,
        global: true,
      });

      expect(copilotRule.isRoot()).toBe(true);
      expect(copilotRule.getRelativeDirPath()).toBe(".copilot");
      expect(copilotRule.getRelativeFilePath()).toBe("copilot-instructions.md");
    });

    it("should use regular paths when global=false for root rule", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: "rules",
        relativeFilePath: "root.md",
        frontmatter: {
          targets: ["*"],
          root: true,
          description: "Root rule from rulesync",
          globs: ["**/*"],
        },
        body: "Root rulesync rule content",
        validate: true,
      });

      const copilotRule = CopilotRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule,
        validate: true,
        global: false,
      });

      expect(copilotRule.getRelativeDirPath()).toBe(".github");
      expect(copilotRule.getRelativeFilePath()).toBe("copilot-instructions.md");
    });

    it("should carry copilot-specific fields from RulesyncRule", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: "rules",
        relativeFilePath: "root.md",
        frontmatter: {
          targets: ["*"],
          root: true,
          description: "Root rule from rulesync",
          globs: ["**/*"],
          copilot: {
            excludeAgent: "coding-agent",
          },
        },
        body: "Root rulesync rule content",
        validate: true,
      });

      const copilotRule = CopilotRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule,
        validate: true,
      });

      expect(copilotRule.getFrontmatter()).toEqual({});
    });

    it("should use default outputRoot when not provided", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: "rules",
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["*"],
          root: false,
          description: "Test rule",
        },
        body: "Content",
        validate: true,
      });

      const copilotRule = CopilotRule.fromRulesyncRule({
        rulesyncRule,
      });

      expect(copilotRule.getOutputRoot()).toBe(testDir);
    });

    it("should handle RulesyncRule without globs", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: "rules",
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["*"],
          root: false,
          description: "Test rule",
          // globs is undefined
        },
        body: "Content",
        validate: true,
      });

      const copilotRule = CopilotRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule,
      });

      expect(copilotRule.getFrontmatter().applyTo).toBeUndefined();
    });
  });

  describe("fromFile", () => {
    it("should create CopilotRule from non-root file", async () => {
      const instructionsDir = join(testDir, ".github", "instructions");
      await ensureDir(instructionsDir);

      const fileContent = `---
description: "Test rule from file"
applyTo: "*.js"
---

This is test rule content from file.`;

      const filePath = join(instructionsDir, "test.instructions.md");
      await writeFileContent(filePath, fileContent);

      const copilotRule = await CopilotRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "test.instructions.md",
        validate: true,
      });

      expect(copilotRule.getFrontmatter()).toEqual({
        description: "Test rule from file",
        applyTo: "*.js",
      });
      expect(copilotRule.getBody()).toBe("This is test rule content from file.");
      expect(copilotRule.getRelativeDirPath()).toBe(".github/instructions");
      expect(copilotRule.getRelativeFilePath()).toBe("test.instructions.md");
      expect(copilotRule.isRoot()).toBe(false);
    });

    it("should create root CopilotRule from copilot-instructions.md", async () => {
      const githubDir = join(testDir, ".github");
      await ensureDir(githubDir);

      const rootContent = "This is the root copilot instructions content.";
      const rootFilePath = join(githubDir, "copilot-instructions.md");
      await writeFileContent(rootFilePath, rootContent);

      const copilotRule = await CopilotRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "copilot-instructions.md",
        validate: true,
      });

      expect(copilotRule.getFrontmatter()).toEqual({});
      expect(copilotRule.getBody()).toBe("This is the root copilot instructions content.");
      expect(copilotRule.getRelativeDirPath()).toBe(".github");
      expect(copilotRule.getRelativeFilePath()).toBe("copilot-instructions.md");
      expect(copilotRule.isRoot()).toBe(true);
    });

    it("should use relativeDirPath to distinguish non-root files named copilot-instructions.md", async () => {
      const instructionsDir = join(testDir, ".github", "instructions");
      await ensureDir(instructionsDir);

      const fileContent = `---
description: "Same filename as root"
applyTo: "**/*.ts"
---

This should be treated as a non-root rule.`;
      await writeFileContent(join(instructionsDir, "copilot-instructions.md"), fileContent);

      const copilotRule = await CopilotRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "copilot-instructions.md",
        validate: true,
      });

      expect(copilotRule.isRoot()).toBe(false);
      expect(copilotRule.getRelativeDirPath()).toBe(".github/instructions");
      expect(copilotRule.getRelativeFilePath()).toBe("copilot-instructions.instructions.md");
      expect(copilotRule.getFrontmatter()).toEqual({
        description: "Same filename as root",
        applyTo: "**/*.ts",
      });
      expect(copilotRule.getBody()).toBe("This should be treated as a non-root rule.");
    });

    it("should normalize a trailing-backslash relativeDirPath when detecting explicit root paths", async () => {
      const githubDir = join(testDir, ".github");
      await ensureDir(githubDir);

      const rootContent = "Root detected with a trailing backslash on relativeDirPath.";
      await writeFileContent(join(githubDir, "copilot-instructions.md"), rootContent);

      const copilotRule = await CopilotRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: ".github\\",
        relativeFilePath: "copilot-instructions.md",
        validate: true,
      });

      expect(copilotRule.isRoot()).toBe(true);
      expect(copilotRule.getBody()).toBe(rootContent);
    });

    it("should treat non-root paths as non-root when relativeDirPath has a mid-path backslash", async () => {
      // Symmetric coverage to the forDeletion equivalent — exercises the
      // sameRelativePath check on the fromFile call site so the original
      // coverage gap flagged in #1603 is closed on both call sites.
      //
      // Note on the fixture path: fromFile reads the file from the *raw*
      // relativeDirPath after the root check (only the comparison goes
      // through normalizeRelativePath). On POSIX `\` is a regular filename
      // character, so we materialize the directory at the literal
      // ".github\instructions" name so the read inside fromFile succeeds.
      const literalDir = join(testDir, ".github\\instructions");
      await ensureDir(literalDir);
      const fileContent = `---
description: "Mid-path backslash on relativeDirPath"
applyTo: "**/*.ts"
---

This should resolve to a non-root rule.`;
      await writeFileContent(join(literalDir, "feature.instructions.md"), fileContent);

      const copilotRule = await CopilotRule.fromFile({
        outputRoot: testDir,
        // Mid-path backslash (".github\\instructions" → ".github\instructions").
        // sameRelativePath normalizes both sides before comparing against
        // paths.root, so the comparison correctly returns false here.
        relativeDirPath: ".github\\instructions",
        relativeFilePath: "feature.instructions.md",
        validate: true,
      });

      expect(copilotRule.isRoot()).toBe(false);
      expect(copilotRule.getBody()).toBe("This should resolve to a non-root rule.");
    });

    it("should detect root only when both relativeDirPath and filename match", async () => {
      const githubDir = join(testDir, ".github");
      await ensureDir(githubDir);

      const rootContent = "Root detected with explicit directory.";
      await writeFileContent(join(githubDir, "copilot-instructions.md"), rootContent);

      const copilotRule = await CopilotRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: ".github",
        relativeFilePath: "copilot-instructions.md",
        validate: true,
      });

      expect(copilotRule.isRoot()).toBe(true);
      expect(copilotRule.getRelativeDirPath()).toBe(".github");
      expect(copilotRule.getRelativeFilePath()).toBe("copilot-instructions.md");
      expect(copilotRule.getBody()).toBe(rootContent);
    });

    it("should load root file from .copilot/copilot-instructions.md when global=true", async () => {
      const copilotDir = join(testDir, ".copilot");
      await ensureDir(copilotDir);

      const rootContent = "Global root content";
      const rootFilePath = join(copilotDir, "copilot-instructions.md");
      await writeFileContent(rootFilePath, rootContent);

      const copilotRule = await CopilotRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "copilot-instructions.md",
        global: true,
      });

      expect(copilotRule.getRelativeDirPath()).toBe(".copilot");
      expect(copilotRule.getRelativeFilePath()).toBe("copilot-instructions.md");
      expect(copilotRule.getBody()).toBe(rootContent);
      expect(copilotRule.getFilePath()).toBe(join(testDir, ".copilot", "copilot-instructions.md"));
    });

    it("should use global paths when global=true", async () => {
      const copilotDir = join(testDir, ".copilot");
      await ensureDir(copilotDir);
      const rootContent = "Global Mode Test";
      await writeFileContent(join(copilotDir, "copilot-instructions.md"), rootContent);

      const copilotRule = await CopilotRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "copilot-instructions.md",
        global: true,
      });

      const globalPaths = CopilotRule.getSettablePaths({ global: true });
      expect(copilotRule.getRelativeDirPath()).toBe(globalPaths.root.relativeDirPath);
      expect(copilotRule.getRelativeFilePath()).toBe(globalPaths.root.relativeFilePath);
    });

    it("should use regular paths when global=false", async () => {
      await ensureDir(join(testDir, ".github"));
      const rootContent = "Non-Global Mode Test";
      await writeFileContent(join(testDir, ".github", "copilot-instructions.md"), rootContent);

      const copilotRule = await CopilotRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "copilot-instructions.md",
        global: false,
      });

      expect(copilotRule.getRelativeDirPath()).toBe(".github");
      expect(copilotRule.getRelativeFilePath()).toBe("copilot-instructions.md");
    });

    it("should use default outputRoot when not provided", async () => {
      const instructionsDir = join(testDir, ".github", "instructions");
      await ensureDir(instructionsDir);

      const fileContent = `---
description: "Test with default outputRoot"
---

Content with default outputRoot.`;

      const filePath = join(instructionsDir, "default.instructions.md");
      await writeFileContent(filePath, fileContent);

      const copilotRule = await CopilotRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "default.instructions.md",
      });

      expect(copilotRule.getOutputRoot()).toBe(testDir);
    });

    it("should throw error for invalid frontmatter with validation", async () => {
      const instructionsDir = join(testDir, ".github", "instructions");
      await ensureDir(instructionsDir);

      const invalidContent = `---
description: 123
invalid_field: "not allowed"
---

Content with invalid frontmatter.`;

      const filePath = join(instructionsDir, "invalid.instructions.md");
      await writeFileContent(filePath, invalidContent);

      await expect(
        CopilotRule.fromFile({
          outputRoot: testDir,
          relativeFilePath: "invalid.instructions.md",
          validate: true,
        }),
      ).rejects.toThrow("Invalid frontmatter");
    });

    it("should handle file without frontmatter", async () => {
      const instructionsDir = join(testDir, ".github", "instructions");
      await ensureDir(instructionsDir);

      const contentWithoutFrontmatter = "Just content without frontmatter.";
      const filePath = join(instructionsDir, "no-frontmatter.instructions.md");
      await writeFileContent(filePath, contentWithoutFrontmatter);

      const copilotRule = await CopilotRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "no-frontmatter.instructions.md",
        validate: true,
      });

      expect(copilotRule.getFrontmatter()).toEqual({});
      expect(copilotRule.getBody()).toBe("Just content without frontmatter.");
    });

    it("should trim whitespace from body content", async () => {
      const instructionsDir = join(testDir, ".github", "instructions");
      await ensureDir(instructionsDir);

      const contentWithWhitespace = `---
description: "Test trimming"
---

  Content with leading/trailing whitespace.  

`;

      const filePath = join(instructionsDir, "trim.instructions.md");
      await writeFileContent(filePath, contentWithWhitespace);

      const copilotRule = await CopilotRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "trim.instructions.md",
      });

      expect(copilotRule.getBody()).toBe("Content with leading/trailing whitespace.");
    });
  });

  describe("forDeletion", () => {
    it("should mark root deletion target when relativeDirPath has a trailing backslash", () => {
      const copilotRule = CopilotRule.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".github\\",
        relativeFilePath: "copilot-instructions.md",
      });

      expect(copilotRule.isRoot()).toBe(true);
    });

    it("should treat non-root paths as non-root when relativeDirPath has a mid-path backslash", () => {
      const copilotRule = CopilotRule.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".github\\instructions",
        relativeFilePath: "feature.instructions.md",
      });

      expect(copilotRule.isRoot()).toBe(false);
    });
  });

  describe("validate", () => {
    it("should return success for valid frontmatter", () => {
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "valid.instructions.md",
        frontmatter: {
          description: "Valid description",
          applyTo: "*.js",
        },
        body: "Valid content",
      });

      const result = copilotRule.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should return success for empty frontmatter", () => {
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "empty.instructions.md",
        frontmatter: {},
        body: "Content with empty frontmatter",
      });

      const result = copilotRule.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should return error for invalid frontmatter", () => {
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "invalid.instructions.md",
        frontmatter: {
          description: 123, // Invalid type
          applyTo: true, // Invalid type
        } as any,
        body: "Content",
        validate: false, // Skip validation in constructor
      });

      const result = copilotRule.validate();

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe("getFrontmatter", () => {
    it("should return the frontmatter object", () => {
      const frontmatter = {
        description: "Test frontmatter",
        applyTo: "*.ts",
      };

      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "test.instructions.md",
        frontmatter,
        body: "Content",
      });

      expect(copilotRule.getFrontmatter()).toEqual(frontmatter);
      expect(copilotRule.getFrontmatter()).toBe(frontmatter); // Same reference
    });
  });

  describe("getBody", () => {
    it("should return the body content", () => {
      const body = "This is the rule body content.";

      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "test.instructions.md",
        frontmatter: {
          description: "Test",
        },
        body,
      });

      expect(copilotRule.getBody()).toBe(body);
      expect(copilotRule.getBody()).toBe(body); // Same reference
    });
  });

  describe("getFileContent", () => {
    it("should omit frontmatter for root rule", () => {
      const body = "This is the root rule content.";
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github",
        relativeFilePath: "copilot-instructions.md",
        frontmatter: {
          description: "Root rule",
          applyTo: "**",
          excludeAgent: "code-review" as const,
        },
        body,
        root: true,
      });

      const fileContent = copilotRule.getFileContent();
      const { frontmatter: parsedFrontmatter, body: parsedBody } = parseFrontmatter(fileContent);

      expect(parsedFrontmatter).toEqual({});
      expect(parsedBody.trim()).toBe(body);
    });

    it("should return body with frontmatter for non-root rule", () => {
      const body = "This is a non-root rule content.";
      const frontmatter = {
        description: "Non-root rule",
        applyTo: "*.js",
      };
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "test.instructions.md",
        frontmatter,
        body,
        root: false,
      });

      const fileContent = copilotRule.getFileContent();

      // Non-root rule should contain frontmatter
      expect(fileContent).toContain("---");
      expect(fileContent).toContain("description: Non-root rule");
      expect(fileContent).toContain("applyTo: '*.js'"); // YAML uses single quotes
      expect(fileContent).toContain(body);
    });

    it("should handle empty body for root rule", () => {
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github",
        relativeFilePath: "copilot-instructions.md",
        frontmatter: {
          description: "",
          applyTo: "**",
        },
        body: "",
        root: true,
      });

      const fileContent = copilotRule.getFileContent();
      const { frontmatter, body } = parseFrontmatter(fileContent);

      expect(frontmatter).toEqual({});
      expect(body.trim()).toBe("");
    });

    it("should handle complex frontmatter for non-root rule", () => {
      const body = "Complex rule content.";
      const frontmatter = {
        description: 'This is a "complex" rule with special characters',
        applyTo: "*.ts,*.tsx,*.js,*.jsx",
      };
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "complex.instructions.md",
        frontmatter,
        body,
        root: false,
      });

      const fileContent = copilotRule.getFileContent();

      expect(fileContent).toContain("---");
      // YAML serializer handles quotes
      expect(fileContent).toContain(
        'description: This is a "complex" rule with special characters',
      );
      expect(fileContent).toContain("applyTo: '*.ts,*.tsx,*.js,*.jsx'");
      expect(fileContent).toContain(body);
    });

    it("should handle minimal frontmatter for non-root rule", () => {
      const body = "Minimal rule content.";
      const copilotRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "minimal.instructions.md",
        frontmatter: {},
        body,
        root: false,
      });

      const fileContent = copilotRule.getFileContent();

      // With empty frontmatter, YAML serializer may output just the body
      // or empty frontmatter section. Let's just check that body is present.
      expect(fileContent).toContain(body);
    });
  });

  describe("CopilotRuleFrontmatterSchema", () => {
    it("should validate valid frontmatter", () => {
      const validFrontmatter = {
        description: "Valid description",
        applyTo: "*.js",
      };

      const result = v.safeParse(CopilotRuleFrontmatterSchema, validFrontmatter);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toEqual(validFrontmatter);
      }
    });

    it("should validate frontmatter with optional fields missing", () => {
      const minimalFrontmatter = {};

      const result = v.safeParse(CopilotRuleFrontmatterSchema, minimalFrontmatter);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toEqual({});
      }
    });

    it("should validate frontmatter with only description", () => {
      const partialFrontmatter = {
        description: "Only description",
      };

      const result = v.safeParse(CopilotRuleFrontmatterSchema, partialFrontmatter);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toEqual(partialFrontmatter);
      }
    });

    it("should validate frontmatter with only applyTo", () => {
      const partialFrontmatter = {
        applyTo: "*.ts",
      };

      const result = v.safeParse(CopilotRuleFrontmatterSchema, partialFrontmatter);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toEqual(partialFrontmatter);
      }
    });

    it("should validate frontmatter with excludeAgent", () => {
      const frontmatterWithExclude = {
        excludeAgent: "coding-agent" as const,
      };

      const result = v.safeParse(CopilotRuleFrontmatterSchema, frontmatterWithExclude);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toEqual(frontmatterWithExclude);
      }
    });

    it("should accept the documented cloud-agent excludeAgent value", () => {
      const result = v.safeParse(CopilotRuleFrontmatterSchema, { excludeAgent: "cloud-agent" });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.excludeAgent).toBe("cloud-agent");
      }
    });

    it("should reject invalid excludeAgent", () => {
      const invalidFrontmatter = {
        excludeAgent: "invalid-agent",
      };

      const result = v.safeParse(CopilotRuleFrontmatterSchema, invalidFrontmatter);

      expect(result.success).toBe(false);
    });

    it("should reject frontmatter with invalid types", () => {
      const invalidFrontmatter = {
        description: 123,
        applyTo: true,
      };

      const result = v.safeParse(CopilotRuleFrontmatterSchema, invalidFrontmatter);

      expect(result.success).toBe(false);
    });

    it("should keep frontmatter fields beyond the schema (looseObject)", () => {
      const extraFieldsFrontmatter = {
        description: "Valid description",
        applyTo: "*.js",
        extraField: "kept by looseObject",
      };

      const result = v.safeParse(CopilotRuleFrontmatterSchema, extraFieldsFrontmatter);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.description).toBe("Valid description");
        expect(result.data.applyTo).toBe("*.js");
        // A field rulesync does not model survives parsing, so importing a
        // hand-written instructions file does not lose it.
        expect(result.data.extraField).toBe("kept by looseObject");
      }
    });
  });

  describe("Integration tests", () => {
    it("should create, convert, and validate round-trip with RulesyncRule", () => {
      // Create original CopilotRule
      const originalCopilot = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "integration.instructions.md",
        frontmatter: {
          description: "Integration test rule",
          applyTo: "*.ts,*.js",
        },
        body: "Integration test content",
      });

      // Convert to RulesyncRule
      const rulesyncRule = originalCopilot.toRulesyncRule();

      // Convert back to CopilotRule
      const convertedCopilot = CopilotRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule,
      });

      // Verify the round-trip conversion
      expect(convertedCopilot.getFrontmatter().description).toBe("Integration test rule");
      // applyTo should be preserved through round-trip conversion
      expect(convertedCopilot.getFrontmatter().applyTo).toBe("*.ts,*.js");
      expect(convertedCopilot.getBody()).toBe("Integration test content");
    });

    it("should handle file operations end-to-end", async () => {
      const instructionsDir = join(testDir, ".github", "instructions");
      await ensureDir(instructionsDir);

      // Create rule from parameters
      const originalRule = new CopilotRule({
        outputRoot: testDir,
        relativeDirPath: ".github/instructions",
        relativeFilePath: "e2e.instructions.md",
        frontmatter: {
          description: "End-to-end test rule",
          applyTo: "*.e2e.js",
        },
        body: "End-to-end test content",
      });

      // Write to file using writeFileContent
      await writeFileContent(originalRule.getFilePath(), originalRule.getFileContent());

      // Read back from file
      const loadedRule = await CopilotRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "e2e.instructions.md",
        validate: true,
      });

      // Verify loaded rule matches original
      expect(loadedRule.getFrontmatter()).toEqual(originalRule.getFrontmatter());
      expect(loadedRule.getBody()).toBe(originalRule.getBody());
      expect(loadedRule.getFilePath()).toBe(originalRule.getFilePath());
    });
  });

  describe("isTargetedByRulesyncRule", () => {
    it("should return true for rules targeting copilot", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: "rules",
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["copilot"],
        },
        body: "Test content",
      });

      expect(CopilotRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    });

    it("should return true for rules targeting all tools (*)", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: "rules",
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["*"],
        },
        body: "Test content",
      });

      expect(CopilotRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    });

    it("should return false for rules not targeting copilot", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: "rules",
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["cursor", "agentsmd"],
        },
        body: "Test content",
      });

      expect(CopilotRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(false);
    });

    it("should return false for empty targets", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: "rules",
        relativeFilePath: "test.md",
        frontmatter: {
          targets: [],
        },
        body: "Test content",
      });

      expect(CopilotRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(false);
    });

    it("should handle mixed targets including copilot", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: "rules",
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["cursor", "copilot", "agentsmd"],
        },
        body: "Test content",
      });

      expect(CopilotRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    });

    it("should handle undefined targets in frontmatter", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: "rules",
        relativeFilePath: "test.md",
        frontmatter: {},
        body: "Test content",
      });

      expect(CopilotRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    });
  });
  describe("name frontmatter", () => {
    it("carries the display name in both directions", () => {
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["*"],
          root: false,
          description: "Style rules",
          globs: ["**/*.ts"],
          copilot: { name: "TypeScript Style", excludeAgent: "code-review" },
        },
        body: "Body",
        relativeDirPath: join(".rulesync", "rules"),
        relativeFilePath: "style.md",
      });

      const copilotRule = CopilotRule.fromRulesyncRule({ rulesyncRule });
      expect(copilotRule.getFileContent()).toContain("name: TypeScript Style");

      const backToRulesync = copilotRule.toRulesyncRule().getFrontmatter();
      expect(backToRulesync.copilot).toEqual({
        name: "TypeScript Style",
        excludeAgent: "code-review",
      });
    });

    it("carries a frontmatter field beyond the schema in both directions", async () => {
      const instructionsDir = join(testDir, ".github", "instructions");
      await ensureDir(instructionsDir);
      await writeFileContent(
        join(instructionsDir, "style.instructions.md"),
        [
          "---",
          "description: Style rules",
          "applyTo: '**/*.ts'",
          // Not modeled by rulesync: it used to be dropped on import and then
          // erased from the file on the next generate.
          "futureCopilotField: keep-me",
          "---",
          "",
          "Body",
          "",
        ].join("\n"),
      );

      const copilotRule = await CopilotRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "style.instructions.md",
      });
      const rulesyncRule = copilotRule.toRulesyncRule();

      expect(rulesyncRule.getFrontmatter().copilot).toEqual({
        futureCopilotField: "keep-me",
      });
      expect(
        CopilotRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule }).getFileContent(),
      ).toContain("futureCopilotField: keep-me");
    });
  });
});
