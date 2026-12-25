import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { GajaecodeRule } from "./gajaecode-rule.js";
import { OmpRule } from "./omp-rule.js";
import { RulesyncRule } from "./rulesync-rule.js";

const buildRule = ({
  targets = ["*"],
  root = false,
  globs,
  description,
  body = "# Test",
  relativeFilePath = "test.md",
}: {
  targets?: string[];
  root?: boolean;
  globs?: string[];
  description?: string;
  body?: string;
  relativeFilePath?: string;
}): RulesyncRule =>
  new RulesyncRule({
    relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
    relativeFilePath,
    frontmatter: { root, targets: targets as never, globs, description },
    body,
    validate: false,
  });

describe("OmpRule", () => {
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

  describe("getSettablePaths", () => {
    it("should return .omp/AGENTS.md and .omp/rules for project scope", () => {
      const paths = OmpRule.getSettablePaths();
      expect(paths.root).toEqual({ relativeDirPath: ".omp", relativeFilePath: "AGENTS.md" });
      expect(paths.nonRoot.relativeDirPath).toBe(join(".omp", "rules"));
    });

    it("should return ~/.omp/agent/AGENTS.md and ~/.omp/agent/rules for global scope", () => {
      const paths = OmpRule.getSettablePaths({ global: true });
      expect(paths.root).toEqual({
        relativeDirPath: join(".omp", "agent"),
        relativeFilePath: "AGENTS.md",
      });
      expect(paths.nonRoot.relativeDirPath).toBe(join(".omp", "agent", "rules"));
    });
  });

  describe("fromRulesyncRule", () => {
    it("should write the root rule as plain Markdown to .omp/AGENTS.md", () => {
      const rule = OmpRule.fromRulesyncRule({
        rulesyncRule: buildRule({ root: true, body: "# Root" }),
      });

      expect(rule.isRoot()).toBe(true);
      expect(rule.getRelativeDirPath()).toBe(".omp");
      expect(rule.getRelativeFilePath()).toBe("AGENTS.md");
      expect(rule.getFileContent()).toBe("# Root");
    });

    it("should write a rule without scoped globs as alwaysApply", () => {
      const rule = OmpRule.fromRulesyncRule({
        rulesyncRule: buildRule({ globs: ["**/*"], description: "Style" }),
      });

      expect(rule.getRelativeDirPath()).toBe(join(".omp", "rules"));
      expect(rule.getFrontmatter()).toEqual({ description: "Style", alwaysApply: true });
      expect(rule.getFileContent()).toContain("alwaysApply: true");
    });

    it("should keep scoped globs and generate a description when none is given", () => {
      const rule = OmpRule.fromRulesyncRule({
        rulesyncRule: buildRule({ globs: ["src/**/*.ts"] }),
      });

      expect(rule.getFrontmatter()).toEqual({
        description: "Rules for files matching src/**/*.ts",
        globs: ["src/**/*.ts"],
      });
    });

    it("should prefer the rulesync description for a scoped rule", () => {
      const rule = OmpRule.fromRulesyncRule({
        rulesyncRule: buildRule({ globs: ["src/**/*.ts"], description: "TypeScript" }),
      });

      expect(rule.getFrontmatter().description).toBe("TypeScript");
    });
  });

  describe("nested rules", () => {
    it("should flatten a nested rulesync rule into the top-level rules directory", () => {
      const rule = OmpRule.fromRulesyncRule({
        rulesyncRule: buildRule({ relativeFilePath: join("frontend", "style.md") }),
      });

      expect(rule.getRelativeDirPath()).toBe(join(".omp", "rules"));
      expect(rule.getRelativeFilePath()).toBe("frontend-style.md");
    });

    it("should flatten a nested rulesync rule in global scope too", () => {
      const rule = OmpRule.fromRulesyncRule({
        rulesyncRule: buildRule({ relativeFilePath: join("frontend", "style.md") }),
        global: true,
      });

      expect(rule.getRelativeDirPath()).toBe(join(".omp", "agent", "rules"));
      expect(rule.getRelativeFilePath()).toBe("frontend-style.md");
    });

    it("should import a .mdc rule as a .md rulesync rule", async () => {
      await writeFileContent(
        join(testDir, ".omp", "rules", "legacy.mdc"),
        "---\ndescription: Legacy\nglobs: src/**/*.ts\n---\n# Legacy\n",
      );

      const rule = await OmpRule.fromFile({ outputRoot: testDir, relativeFilePath: "legacy.mdc" });
      const rulesyncRule = rule.toRulesyncRule();

      expect(rulesyncRule.getRelativeFilePath()).toBe("legacy.md");
      expect(rulesyncRule.getFrontmatter()).toMatchObject({
        description: "Legacy",
        globs: ["src/**/*.ts"],
      });
    });
  });

  describe("fromFile / toRulesyncRule", () => {
    it("should import the root context file", async () => {
      await writeFileContent(join(testDir, ".omp", "AGENTS.md"), "# Root\n");

      const rule = await OmpRule.fromFile({ outputRoot: testDir, relativeFilePath: "AGENTS.md" });

      expect(rule.isRoot()).toBe(true);
      expect(rule.toRulesyncRule().getRelativeFilePath()).toBe("overview.md");
      expect(rule.toRulesyncRule().getFrontmatter()).toMatchObject({
        root: true,
        globs: ["**/*"],
      });
    });

    it("should treat .omp/rules/AGENTS.md as a non-root rule", async () => {
      await writeFileContent(
        join(testDir, ".omp", "rules", "AGENTS.md"),
        "---\nalwaysApply: true\n---\n# Nested\n",
      );

      const rule = await OmpRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".omp", "rules"),
        relativeFilePath: "AGENTS.md",
      });

      expect(rule.isRoot()).toBe(false);
      expect(rule.getBody()).toBe("# Nested");
    });

    it("should round-trip scoped globs and alwaysApply", async () => {
      await writeFileContent(
        join(testDir, ".omp", "rules", "ts.md"),
        "---\ndescription: TypeScript\nglobs: src/**/*.ts\n---\n# TS\n",
      );
      await writeFileContent(
        join(testDir, ".omp", "rules", "always.md"),
        "---\nalwaysApply: true\nglobs: src/**/*.ts\n---\n# Always\n",
      );

      const scoped = await OmpRule.fromFile({ outputRoot: testDir, relativeFilePath: "ts.md" });
      const always = await OmpRule.fromFile({ outputRoot: testDir, relativeFilePath: "always.md" });

      expect(scoped.toRulesyncRule().getFrontmatter()).toMatchObject({
        root: false,
        description: "TypeScript",
        globs: ["src/**/*.ts"],
      });
      expect(always.toRulesyncRule().getFrontmatter().globs).toEqual(["**/*"]);
    });
  });

  describe("omp.modelInstructions", () => {
    const buildInstructions = ({
      modelInstructions = { models: "**/qwen*" } as Record<string, unknown>,
      relativeFilePath = "qwen.md",
      body = "Keep replies short.",
      ...frontmatter
    }: Record<string, unknown> & {
      modelInstructions?: Record<string, unknown>;
      relativeFilePath?: string;
      body?: string;
    } = {}): RulesyncRule =>
      new RulesyncRule({
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath,
        frontmatter: { targets: ["omp"], omp: { modelInstructions }, ...frontmatter } as never,
        body,
      });

    it.each([
      { global: false, dir: join(".omp", "model-instructions") },
      { global: true, dir: join(".omp", "agent", "model-instructions") },
    ])("should write only the three accepted keys (global: $global)", ({ global, dir }) => {
      const rule = OmpRule.fromRulesyncRule({
        rulesyncRule: buildInstructions({
          relativeFilePath: join("models", "qwen.md"),
          description: "Qwen",
          globs: ["src/**"],
          modelInstructions: {
            models: ["qwen/*", "openrouter/qwen/*"],
            exclude: "**/*coder*",
            at: "critical",
            extra: true,
          },
        }),
        global,
      });

      expect(rule.getRelativeDirPath()).toBe(dir);
      expect(rule.getRelativeFilePath()).toBe("models-qwen.md");
      expect(rule.getFrontmatter()).toEqual({
        models: ["qwen/*", "openrouter/qwen/*"],
        exclude: "**/*coder*",
        at: "critical",
      });
      expect(rule.isExcludedFromRootReferences()).toBe(true);
    });

    it("should ignore the block on a root rule and for gajaecode", () => {
      expect(
        OmpRule.fromRulesyncRule({
          rulesyncRule: buildInstructions({ root: true }),
        }).getRelativeFilePath(),
      ).toBe("AGENTS.md");

      const rulesyncRule = buildInstructions({ targets: ["gajaecode"] });
      const rule = GajaecodeRule.fromRulesyncRule({ rulesyncRule });
      expect(rule.getRelativeDirPath()).toBe(join(".gjc", "rules"));
      expect(rule.getFrontmatter()).toEqual({ alwaysApply: true });
      expect(GajaecodeRule.getExtraFixedFiles()).toEqual([]);
      expect(GajaecodeRule.getRuleOptionWarnings([rulesyncRule])).toEqual([]);
    });

    it.each([{ models: "" }, { models: [] }, { at: "critical" }])(
      "should reject a source block oh-my-pi would skip: %j",
      (modelInstructions) => {
        expect(() => buildInstructions({ modelInstructions })).toThrow(/Invalid frontmatter/);
      },
    );

    it("should warn about blocks that do not do what they look like", () => {
      const warningsFor = (params: Parameters<typeof buildInstructions>[0]) =>
        OmpRule.getRuleOptionWarnings([buildInstructions(params)]);

      expect(warningsFor({})).toEqual([]);
      expect(warningsFor({ root: true })).toEqual([expect.stringContaining("non-root")]);
      expect(warningsFor({ targets: ["*"] })).toEqual([expect.stringContaining("every model")]);
      expect(warningsFor({ globs: ["src/**"] })).toEqual([expect.stringContaining("globs")]);
      expect(warningsFor({ modelInstructions: { models: "a", excludes: "b" } })).toEqual([
        expect.stringContaining('"excludes"'),
      ]);
      expect(warningsFor({ modelInstructions: { models: "a", at: "nope" } })).toEqual([
        expect.stringContaining('"nope"'),
      ]);
      expect(warningsFor({ body: "" })).toEqual([expect.stringContaining("no body")]);
    });

    it("should import a file back into the same block", async () => {
      const dir = join(".omp", "model-instructions");
      const content = "---\nmodels: qwen/*\nat: critical\n---\nKeep replies short.\n";
      await writeFileContent(join(testDir, dir, "qwen.md"), content);

      const rule = await OmpRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: dir,
        relativeFilePath: "qwen.md",
      });
      const rulesyncRule = rule.toRulesyncRule();

      expect(rule.getImportSkipReason()).toBeUndefined();
      expect(rulesyncRule.getRelativeFilePath()).toBe("qwen.md");
      expect(rulesyncRule.getFrontmatter()).toMatchObject({
        targets: ["omp"],
        omp: { modelInstructions: { models: "qwen/*", at: "critical" } },
      });
      expect(OmpRule.fromRulesyncRule({ rulesyncRule }).getFileContent()).toBe(content);
    });

    it.each([
      ["an unknown key", "---\nmodels: a\ndescription: x\n---\nBody", '"description"'],
      ["no models", "---\nat: critical\n---\nBody", "missing or malformed"],
      ["no frontmatter", "Body", "missing or malformed"],
      ["broken YAML", "---\nmodels: *.x\n---\nBody", "not valid YAML"],
      ["a padded glob", '---\nmodels: ["qwen/*", " a "]\n---\nBody', "surrounding spaces"],
      ["a padded exclude", '---\nmodels: a\nexclude: "b "\n---\nBody', "surrounding spaces"],
      ["no body", "---\nmodels: a\n---\n", "no body"],
    ])("should give a skip reason for a file with %s", async (_, content, reason) => {
      const dir = join(".omp", "model-instructions");
      await writeFileContent(join(testDir, dir, "bad.md"), content);
      const rule = await OmpRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: dir,
        relativeFilePath: "bad.md",
      });
      expect(rule.getImportSkipReason()).toContain(reason);
    });
  });

  describe("isTargetedByRulesyncRule", () => {
    it("should be targeted by omp and wildcard rules only", () => {
      expect(OmpRule.isTargetedByRulesyncRule(buildRule({ targets: ["omp"] }))).toBe(true);
      expect(OmpRule.isTargetedByRulesyncRule(buildRule({ targets: ["*"] }))).toBe(true);
      expect(OmpRule.isTargetedByRulesyncRule(buildRule({ targets: ["pi"] }))).toBe(false);
    });
  });
});

describe("OmpRule with a relocated agent directory", () => {
  const originalProfile = process.env.OMP_PROFILE;
  const originalHomeDir = process.env.HOME_DIR;

  beforeEach(() => {
    process.env.HOME_DIR = "/rulesync-home";
  });

  afterEach(() => {
    if (originalProfile === undefined) delete process.env.OMP_PROFILE;
    else process.env.OMP_PROFILE = originalProfile;
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
  });

  it("drops the .omp/agent prefix in global scope when OMP_PROFILE is set", () => {
    process.env.OMP_PROFILE = "work";
    expect(OmpRule.getSettablePaths({ global: true })).toEqual({
      root: { relativeDirPath: ".", relativeFilePath: "AGENTS.md" },
      nonRoot: { relativeDirPath: "rules" },
    });
    expect(OmpRule.getSettablePaths({ global: false }).root.relativeDirPath).toBe(".omp");

    process.env.OMP_PROFILE = "";
    expect(OmpRule.getSettablePaths({ global: true }).root.relativeDirPath).toBe(
      join(".omp", "agent"),
    );
  });

  it("recognizes the relocated root file for deletion", () => {
    process.env.OMP_PROFILE = "work";
    expect(
      OmpRule.forDeletion({
        relativeDirPath: ".",
        relativeFilePath: "AGENTS.md",
        global: true,
      }).isRoot(),
    ).toBe(true);
  });

  it("imports back into the rulesync home rather than the agent directory", () => {
    process.env.OMP_PROFILE = "work";
    const rule = new OmpRule({
      outputRoot: "/rulesync-home/.omp/profiles/work/agent",
      relativeDirPath: ".",
      relativeFilePath: "AGENTS.md",
      frontmatter: {},
      body: "Root",
      root: true,
      global: true,
    });
    expect(rule.toRulesyncRule().getOutputRoot()).toBe("/rulesync-home");
  });

  it("leaves the Gajae-Code descendant on its own layout", () => {
    process.env.OMP_PROFILE = "work";
    expect(GajaecodeRule.getSettablePaths({ global: true }).root.relativeDirPath).toBe(
      join(".gjc", "agent"),
    );
    const rule = new GajaecodeRule({
      outputRoot: "/rulesync-home",
      relativeDirPath: join(".gjc", "agent"),
      relativeFilePath: "AGENTS.md",
      frontmatter: {},
      body: "Root",
      root: true,
      global: true,
    });
    expect(rule.toRulesyncRule().getOutputRoot()).toBe("/rulesync-home");
  });
});
