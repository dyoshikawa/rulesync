import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { OpenhandsRule } from "./openhands-rule.js";
import { RulesProcessor } from "./rules-processor.js";
import { RulesyncRule, type RulesyncRuleFrontmatter } from "./rulesync-rule.js";

const RULES_DIR = join(".openhands", "skills", "rules");

function makeRulesyncRule(frontmatter: RulesyncRuleFrontmatter, body = "Rule body."): RulesyncRule {
  return new RulesyncRule({
    relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
    relativeFilePath: "typescript.md",
    frontmatter,
    body,
  });
}

describe("OpenhandsRule", () => {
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

  it("writes non-root rules to .openhands/skills/rules", () => {
    expect(OpenhandsRule.getSettablePaths()).toEqual({ nonRoot: { relativeDirPath: RULES_DIR } });
  });

  describe("fromRulesyncRule", () => {
    it("turns globs into a paths list (a path-triggered rule)", () => {
      const rule = OpenhandsRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({
          targets: ["*"],
          description: "TypeScript style",
          globs: ["src/**/*.ts", " test/**/*.ts "],
        }),
      });

      expect(rule.getRelativeDirPath()).toBe(RULES_DIR);
      expect(rule.getRelativeFilePath()).toBe("typescript.md");
      expect(rule.getFileContent()).toBe(
        "---\ndescription: TypeScript style\npaths:\n  - src/**/*.ts\n  - test/**/*.ts\n---\nRule body.\n",
      );
    });

    it.each([
      { name: "no globs", globs: undefined },
      { name: "empty globs", globs: [] },
      { name: "a project-wide glob", globs: ["**/*"] },
    ])("writes an always-loaded skill for $name", ({ globs }) => {
      const rule = OpenhandsRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({ targets: ["*"], ...(globs && { globs }) }),
      });

      expect(rule.getFileContent()).toBe("Rule body.\n");
    });
  });

  describe("fromFile and toRulesyncRule", () => {
    it("reads a paths list back as globs", async () => {
      await writeFileContent(
        join(testDir, RULES_DIR, "typescript.md"),
        "---\ndescription: TypeScript style\npaths:\n  - src/**/*.ts\n---\n\nRule body.\n",
      );

      const rule = await OpenhandsRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "typescript.md",
      });
      const rulesyncRule = rule.toRulesyncRule();

      expect(rulesyncRule.getFrontmatter()).toEqual({
        targets: ["*"],
        root: false,
        description: "TypeScript style",
        globs: ["src/**/*.ts"],
      });
      expect(rulesyncRule.getBody()).toBe("Rule body.");
      expect(rulesyncRule.getRelativeFilePath()).toBe("typescript.md");
    });

    it("accepts the comma-separated paths form OpenHands also reads", async () => {
      await writeFileContent(
        join(testDir, RULES_DIR, "docs.md"),
        "---\npaths: docs/**, README.md\n---\n\nDocs.\n",
      );

      const rule = await OpenhandsRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "docs.md",
      });

      expect(rule.toRulesyncRule().getFrontmatter().globs).toEqual(["docs/**", "README.md"]);
    });

    it("splits a paths string inside braces and leaves a paths list whole, like OpenHands", async () => {
      const importPaths = async (paths: string) => {
        await writeFileContent(join(testDir, RULES_DIR, "ts.md"), `---\n${paths}\n---\n\nTS.\n`);
        const rule = await OpenhandsRule.fromFile({
          outputRoot: testDir,
          relativeFilePath: "ts.md",
        });
        return rule.toRulesyncRule().getFrontmatter().globs;
      };

      expect(await importPaths('paths: "*.{ts,tsx}"')).toEqual(["*.{ts", "tsx}"]);
      expect(await importPaths('paths:\n  - "*.{ts,tsx}"')).toEqual(["*.{ts,tsx}"]);
    });

    it("reads a file without paths as a rule for every file", async () => {
      await writeFileContent(join(testDir, RULES_DIR, "general.md"), "Be concise.\n");

      const rule = await OpenhandsRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "general.md",
      });

      expect(rule.toRulesyncRule().getFrontmatter().globs).toEqual(["**/*"]);
    });
  });

  describe("files OpenHands does not load as rules", () => {
    it("never deletes README.md or SKILL.md", () => {
      for (const relativeFilePath of ["README.md", "skill.md", join("nested", "SKILL.md")]) {
        expect(
          OpenhandsRule.forDeletion({ relativeDirPath: RULES_DIR, relativeFilePath }).isDeletable(),
        ).toBe(false);
      }
      expect(
        OpenhandsRule.forDeletion({
          relativeDirPath: RULES_DIR,
          relativeFilePath: "typescript.md",
        }).isDeletable(),
      ).toBe(true);
    });

    it("skips README.md and SKILL.md on import with a warning", () => {
      expect(
        OpenhandsRule.getNonRootImportSkipWarning({
          relativeFilePath: "Readme.md",
          nonRootRelativeDirPath: RULES_DIR,
        }),
      ).toContain(join(RULES_DIR, "Readme.md"));
      expect(
        OpenhandsRule.getNonRootImportSkipWarning({
          relativeFilePath: "typescript.md",
          nonRootRelativeDirPath: RULES_DIR,
        }),
      ).toBeUndefined();
    });

    it("warns about rules named like files OpenHands treats differently", () => {
      const named = (
        relativeFilePath: string,
        frontmatter: Partial<RulesyncRuleFrontmatter> = {},
      ) =>
        new RulesyncRule({
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath,
          frontmatter: { ...frontmatter, targets: frontmatter.targets ?? ["*"] },
          body: "Body.",
        });

      const warnings = OpenhandsRule.getRuleOptionWarnings([
        named("readme.md"),
        named(join("nested", "AGENTS.md")),
        named("claude.md", { root: true }),
        named("gemini.md", { targets: ["cursor"] }),
        named("typescript.md"),
      ]);

      // readme.md is skipped instead (see the RulesProcessor test below).
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(join("nested", "AGENTS.md"));
    });

    it("warns at generate when a SKILL.md sits in the rules directory", async () => {
      expect(await OpenhandsRule.getGenerationWarnings({ outputRoot: testDir })).toEqual([]);

      await writeFileContent(join(testDir, RULES_DIR, "SKILL.md"), "---\nname: rules\n---\n");

      const warnings = await OpenhandsRule.getGenerationWarnings({ outputRoot: testDir });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("single Agent Skill");
    });
  });

  describe("RulesProcessor", () => {
    it("leaves root and localRoot rules out without a missing-root warning", async () => {
      const rulesDir = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH);
      await writeFileContent(join(rulesDir, "overview.md"), "---\nroot: true\n---\n\n# Root\n");
      await writeFileContent(join(rulesDir, "local.md"), "---\nlocalRoot: true\n---\n\nLocal\n");
      await writeFileContent(
        join(rulesDir, "typescript.md"),
        "---\nglobs: ['src/**/*.ts']\n---\n\nUse strict mode.\n",
      );
      await writeFileContent(
        join(rulesDir, "cursor-only.md"),
        "---\ntargets: ['cursor']\n---\n\nCursor only.\n",
      );
      const logger = createMockLogger();
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "openhands",
      });

      const rulesyncFiles = await processor.loadRulesyncFiles();
      const toolFiles = await processor.convertRulesyncFilesToToolFiles(rulesyncFiles);

      expect(toolFiles.map((file) => file.getRelativePathFromCwd())).toEqual([
        join(RULES_DIR, "typescript.md"),
      ]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("skips rules named README.md or SKILL.md, at any depth, with a warning", async () => {
      const rulesDir = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH);
      await writeFileContent(join(rulesDir, "ReadMe.md"), "---\nglobs: ['**/*']\n---\n\nR\n");
      await writeFileContent(
        join(rulesDir, "nested", "skill.md"),
        "---\nglobs: ['src/**']\n---\n\nS\n",
      );
      await writeFileContent(join(rulesDir, "typescript.md"), "---\nglobs: ['src/**']\n---\n\nT\n");
      const logger = createMockLogger();
      const processor = new RulesProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "openhands",
      });

      const toolFiles = await processor.convertRulesyncFilesToToolFiles(
        await processor.loadRulesyncFiles(),
      );

      expect(toolFiles.map((file) => file.getRelativePathFromCwd())).toEqual([
        join(RULES_DIR, "typescript.md"),
      ]);
      expect(logger.warn).toHaveBeenCalledTimes(2);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("ReadMe.md"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(join("nested", "skill.md")));
    });

    it("is project-only", () => {
      expect(RulesProcessor.getToolTargets({ global: false })).toContain("openhands");
      expect(RulesProcessor.getToolTargets({ global: true })).not.toContain("openhands");
    });
  });
});
