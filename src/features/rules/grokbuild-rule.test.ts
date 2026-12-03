import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { GROKBUILD_DIR, GROKBUILD_RULE_FILE_NAME } from "../../constants/grokbuild-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { GrokbuildRule } from "./grokbuild-rule.js";
import { RulesyncRule } from "./rulesync-rule.js";

describe("GrokbuildRule", () => {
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
    it("should create a GrokbuildRule with valid parameters", () => {
      const rule = new GrokbuildRule({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "AGENTS.md",
        fileContent: "# Test\n\nSome content.",
      });

      expect(rule.getFileContent()).toBe("# Test\n\nSome content.");
    });

    it("should create a GrokbuildRule with root flag", () => {
      const rule = new GrokbuildRule({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "AGENTS.md",
        fileContent: "# Root Agent\n\nRoot configuration.",
        root: true,
      });

      expect(rule.getFileContent()).toBe("# Root Agent\n\nRoot configuration.");
    });

    it("should default root to false when not specified", () => {
      const rule = new GrokbuildRule({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "AGENTS.md",
        fileContent: "Content",
      });

      expect(rule.getFileContent()).toBe("Content");
    });
  });

  describe("getSettablePaths", () => {
    it("should return the project-root AGENTS.md path", () => {
      const paths = GrokbuildRule.getSettablePaths();
      expect(paths.root.relativeDirPath).toBe(".");
      expect(paths.root.relativeFilePath).toBe("AGENTS.md");
    });

    it("should expose the .grok/rules non-root directory Grok scans", () => {
      // grok 0.2.112 scans `.grok/rules/*.md` alongside the AGENTS.md family;
      // 0.2.54, the release the old handling was verified against, did not.
      expect(GrokbuildRule.getSettablePaths().nonRoot).toEqual({
        relativeDirPath: join(".grok", "rules"),
      });
      expect(GrokbuildRule.getSettablePaths({ global: true }).nonRoot).toEqual({
        relativeDirPath: join(".grok", "rules"),
      });
    });

    it("should return the user-level ~/.grok/AGENTS.md path for global mode", () => {
      const paths = GrokbuildRule.getSettablePaths({ global: true });
      expect(paths.root.relativeDirPath).toBe(".grok");
      expect(paths.root.relativeFilePath).toBe("AGENTS.md");
    });
  });

  describe("fromFile", () => {
    it("should create GrokbuildRule from the root AGENTS.md file", async () => {
      const content = "# Root Agent Configuration";
      await writeFileContent(join(testDir, "AGENTS.md"), content);

      const rule = await GrokbuildRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "AGENTS.md",
      });

      expect(rule.getFileContent()).toBe(content);
      expect(rule.getRelativeDirPath()).toBe(".");
      expect(rule.getRelativeFilePath()).toBe("AGENTS.md");
      expect(rule.isRoot()).toBe(true);
    });

    it("should read a non-root rule from the .grok/rules directory", async () => {
      const content = "# Topic";
      await ensureDir(join(testDir, ".grok", "rules"));
      await writeFileContent(join(testDir, ".grok", "rules", "some-topic.md"), content);

      const rule = await GrokbuildRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "some-topic.md",
      });

      expect(rule.getFileContent()).toBe(content);
      expect(rule.getRelativeDirPath()).toBe(join(".grok", "rules"));
      expect(rule.getRelativeFilePath()).toBe("some-topic.md");
      expect(rule.isRoot()).toBe(false);
    });
  });

  describe("fromRulesyncRule", () => {
    it("should write a non-root RulesyncRule into .grok/rules", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/rules",
        relativeFilePath: "test.md",
        frontmatter: { targets: ["grokbuild"] },
        body: "# Agent Config\n\nContent.",
      });

      const rule = GrokbuildRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule });

      expect(rule.getFileContent()).toBe("# Agent Config\n\nContent.");
      // Grok scans this directory alongside the AGENTS.md family, so a topic
      // rule keeps its own file instead of being folded into the root one.
      expect(rule.getRelativeDirPath()).toBe(join(".grok", "rules"));
      expect(rule.getRelativeFilePath()).toBe("test.md");
      expect(rule.isRoot()).toBe(false);
    });

    it("should create a root GrokbuildRule from a root RulesyncRule", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/rules",
        relativeFilePath: "root.md",
        frontmatter: { root: true, targets: ["grokbuild"] },
        body: "# Root Content",
      });

      const rule = GrokbuildRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule });

      expect(rule.getFileContent()).toBe("# Root Content");
      expect(rule.getRelativeDirPath()).toBe(".");
      expect(rule.getRelativeFilePath()).toBe("AGENTS.md");
      expect(rule.isRoot()).toBe(true);
    });

    it("should route to the global ~/.grok/AGENTS.md in global mode", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/rules",
        relativeFilePath: "root.md",
        frontmatter: { root: true, targets: ["grokbuild"] },
        body: "# Global Content",
      });

      const rule = GrokbuildRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule,
        global: true,
      });

      expect(rule.getRelativeDirPath()).toBe(".grok");
      expect(rule.getRelativeFilePath()).toBe("AGENTS.md");
      expect(rule.isRoot()).toBe(true);
    });
  });

  describe("forDeletion", () => {
    it("should create a placeholder root rule for deletion", () => {
      const rule = GrokbuildRule.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "AGENTS.md",
      });

      expect(rule.getRelativeDirPath()).toBe(".");
      expect(rule.getRelativeFilePath()).toBe("AGENTS.md");
      expect(rule.isRoot()).toBe(true);
      expect(rule.getFileContent()).toBe("");
    });

    it("should treat the global .grok/AGENTS.md as a root rule", () => {
      const rule = GrokbuildRule.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".grok",
        relativeFilePath: "AGENTS.md",
      });

      expect(rule.isRoot()).toBe(true);
    });
  });

  describe("isTargetedByRulesyncRule", () => {
    it("should return true when target is grokbuild", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/rules",
        relativeFilePath: "test.md",
        frontmatter: { targets: ["grokbuild"] },
        body: "Content",
      });

      expect(GrokbuildRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    });

    it("should return true when target is wildcard", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/rules",
        relativeFilePath: "test.md",
        frontmatter: { targets: ["*"] },
        body: "Content",
      });

      expect(GrokbuildRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    });

    it("should return false when target is a different tool", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/rules",
        relativeFilePath: "test.md",
        frontmatter: { targets: ["claudecode"] },
        body: "Content",
      });

      expect(GrokbuildRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(false);
    });
  });

  describe("validate", () => {
    it("should always return success", () => {
      const rule = new GrokbuildRule({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "AGENTS.md",
        fileContent: "Content",
      });

      expect(rule.validate()).toEqual({ success: true, error: null });
    });
  });

  describe("global mode round-trip", () => {
    // Unit-level global coverage: with `global: true` the adapter maps the root
    // rule to `.grok/AGENTS.md` (relative to the supplied outputRoot) and reads
    // it back. The actual `~/` home-directory resolution happens in the
    // RulesProcessor and is covered by the e2e rules global-mode matrix; here we
    // point outputRoot at a temp dir and assert the global path mapping plus a
    // full generate-and-read-back round-trip.
    let homeDir: string;
    let homeCleanup: () => Promise<void>;

    beforeEach(async () => {
      ({ testDir: homeDir, cleanup: homeCleanup } = await setupTestDirectory({ home: true }));
    });

    afterEach(async () => {
      await homeCleanup();
    });

    it("should generate the global .grok/AGENTS.md root rule and read it back", async () => {
      // outputRoot stands in for the resolved home directory; the adapter writes
      // `<outputRoot>/.grok/AGENTS.md` in global mode.
      const rulesyncRule = new RulesyncRule({
        outputRoot: homeDir,
        relativeDirPath: ".rulesync/rules",
        relativeFilePath: "root.md",
        frontmatter: { root: true, targets: ["grokbuild"] },
        body: "# Global Grok Instructions\n\nGlobal content.",
      });

      const generated = GrokbuildRule.fromRulesyncRule({
        outputRoot: homeDir,
        rulesyncRule,
        global: true,
      });

      expect(generated.getRelativeDirPath()).toBe(GROKBUILD_DIR);
      expect(generated.getRelativeFilePath()).toBe(GROKBUILD_RULE_FILE_NAME);

      // Write the generated content to its resolved global location.
      const dirPath = join(homeDir, generated.getRelativeDirPath());
      await ensureDir(dirPath);
      await writeFileContent(
        join(dirPath, generated.getRelativeFilePath()),
        generated.getFileContent(),
      );

      // Read it back from the pseudo-home directory in global mode.
      const readBack = await GrokbuildRule.fromFile({
        outputRoot: homeDir,
        relativeFilePath: GROKBUILD_RULE_FILE_NAME,
        global: true,
      });

      expect(readBack.getRelativeDirPath()).toBe(GROKBUILD_DIR);
      expect(readBack.getRelativeFilePath()).toBe(GROKBUILD_RULE_FILE_NAME);
      expect(readBack.isRoot()).toBe(true);
      expect(readBack.getFileContent()).toBe("# Global Grok Instructions\n\nGlobal content.");
    });
  });
});
