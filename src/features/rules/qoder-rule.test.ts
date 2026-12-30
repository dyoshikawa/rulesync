import { join, relative } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { findFilesByGlobs, toPosixPath, writeFileContent } from "../../utils/file.js";
import { fallbackLogger } from "../../utils/logger.js";
import { QoderRule } from "./qoder-rule.js";
import { RulesyncRule, type RulesyncRuleFrontmatter } from "./rulesync-rule.js";

describe("QoderRule", () => {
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

  const makeRulesyncRule = (frontmatter: Partial<RulesyncRuleFrontmatter>, body = "Rule body") =>
    new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "topic.md",
      frontmatter: { targets: ["*"], ...frontmatter },
      body,
    });

  it("should place the root rule and topic rules for both scopes", () => {
    const project = QoderRule.getSettablePaths();
    expect(project.root).toEqual({ relativeDirPath: ".", relativeFilePath: "AGENTS.md" });
    expect(project.nonRoot.relativeDirPath).toBe(join(".qoder", "rules"));

    const global = QoderRule.getSettablePaths({ global: true });
    expect(global.root).toEqual({ relativeDirPath: ".qoder", relativeFilePath: "AGENTS.md" });
    expect(global.nonRoot.relativeDirPath).toBe(join(".qoder", "rules"));
  });

  it("should write the root rule as plain markdown", () => {
    const rule = QoderRule.fromRulesyncRule({
      outputRoot: testDir,
      rulesyncRule: makeRulesyncRule({ root: true, description: "Root" }, "# Project"),
    });

    expect(rule.isRoot()).toBe(true);
    expect(rule.getRelativeFilePath()).toBe("AGENTS.md");
    expect(rule.getFileContent()).toBe("# Project");
  });

  it("should infer trigger: glob from specific globs", () => {
    const rule = QoderRule.fromRulesyncRule({
      outputRoot: testDir,
      rulesyncRule: makeRulesyncRule({ globs: ["src/api/**", "**/*.test.ts"], description: "API" }),
    });

    expect(rule.getRelativeDirPath()).toBe(join(".qoder", "rules"));
    expect(rule.getFrontmatter()).toEqual({
      trigger: "glob",
      glob: ["src/api/**", "**/*.test.ts"],
      description: "API",
    });
  });

  it("should infer trigger: always_on from a universal glob or no globs", () => {
    for (const globs of [["**/*"], [], undefined]) {
      const rule = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({ globs }),
      });
      expect(rule.getFrontmatter()).toEqual({ trigger: "always_on" });
    }
  });

  it("should let the qoder section override the inferred trigger", () => {
    const rule = QoderRule.fromRulesyncRule({
      outputRoot: testDir,
      rulesyncRule: makeRulesyncRule({
        globs: ["**/*"],
        description: "Use when editing API handlers",
        qoder: { trigger: "model_decision" },
      }),
    });

    expect(rule.getFrontmatter()).toEqual({
      trigger: "model_decision",
      description: "Use when editing API handlers",
    });
  });

  it("should fall back to always_on with a warning for a glob trigger without specific globs", () => {
    const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});

    const rule = QoderRule.fromRulesyncRule({
      outputRoot: testDir,
      rulesyncRule: makeRulesyncRule({ globs: ["**/*"], qoder: { trigger: "glob" } }),
    });

    expect(rule.getFrontmatter()).toEqual({ trigger: "always_on" });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('qoder.trigger "glob"'));
  });

  it("should warn when a model_decision trigger has no description", () => {
    const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});

    const rule = QoderRule.fromRulesyncRule({
      outputRoot: testDir,
      rulesyncRule: makeRulesyncRule({ qoder: { trigger: "model_decision" } }),
    });

    expect(rule.getFrontmatter()).toEqual({ trigger: "model_decision" });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('qoder.trigger "model_decision"'));
  });

  it("should keep unmapped keys and an empty glob trigger in the qoder section on import", async () => {
    const rulesDir = join(testDir, ".qoder", "rules");
    await writeFileContent(
      join(rulesDir, "extra.md"),
      "---\ntrigger: glob\nglob: src/**/*.ts\npriority: 3\n---\nExtra body",
    );
    await writeFileContent(join(rulesDir, "empty-glob.md"), "---\ntrigger: glob\n---\nEmpty");

    const load = async (relativeFilePath: string) =>
      (
        await QoderRule.fromFile({
          outputRoot: testDir,
          relativeDirPath: join(".qoder", "rules"),
          relativeFilePath,
        })
      ).toRulesyncRule();

    const extra = await load("extra.md");
    expect(extra.getFrontmatter()).toMatchObject({
      globs: ["src/**/*.ts"],
      qoder: { priority: 3 },
    });
    expect(extra.getFrontmatter().qoder).not.toHaveProperty("trigger");
    expect(
      QoderRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule: extra }).getFrontmatter(),
    ).toEqual({ priority: 3, trigger: "glob", glob: ["src/**/*.ts"] });

    const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
    const emptyGlob = await load("empty-glob.md");
    expect(emptyGlob.getFrontmatter()).toMatchObject({
      globs: [],
      qoder: { trigger: "glob" },
    });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("without a glob list"));
    // Regenerating it falls back to always_on with a warning.
    expect(
      QoderRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule: emptyGlob }).getFrontmatter(),
    ).toEqual({ trigger: "always_on" });
  });

  it("should import topic rules, resolving the compatibility spellings", async () => {
    const rulesDir = join(testDir, ".qoder", "rules");
    await writeFileContent(
      join(rulesDir, "glob.md"),
      "---\ntrigger: glob\nglob: src/**/*.ts\n---\nGlob body",
    );
    await writeFileContent(join(rulesDir, "paths.md"), "---\npaths:\n  - docs/**\n---\nPaths body");
    await writeFileContent(
      join(rulesDir, "decision.md"),
      "---\ntrigger: model_decision\ndescription: Use for tests\n---\nDecision body",
    );
    await writeFileContent(join(rulesDir, "manual.md"), "---\nalwaysApply: false\n---\nManual");
    await writeFileContent(join(rulesDir, "plain.md"), "Plain body");

    const load = async (relativeFilePath: string) =>
      (
        await QoderRule.fromFile({
          outputRoot: testDir,
          relativeDirPath: join(".qoder", "rules"),
          relativeFilePath,
        })
      )
        .toRulesyncRule()
        .getFrontmatter();

    expect(await load("glob.md")).toMatchObject({ root: false, globs: ["src/**/*.ts"] });
    expect(await load("glob.md")).not.toHaveProperty("qoder");
    expect(await load("paths.md")).toMatchObject({ globs: ["docs/**"] });
    expect(await load("decision.md")).toMatchObject({
      globs: [],
      description: "Use for tests",
      qoder: { trigger: "model_decision" },
    });
    expect(await load("manual.md")).toMatchObject({ globs: [], qoder: { trigger: "manual" } });
    expect(await load("plain.md")).toMatchObject({ globs: ["**/*"] });
  });

  it("should import the root AGENTS.md as the root rule", async () => {
    await writeFileContent(join(testDir, "AGENTS.md"), "# Root\n");

    const rule = await QoderRule.fromFile({
      outputRoot: testDir,
      relativeDirPath: ".",
      relativeFilePath: "AGENTS.md",
    });

    expect(rule.isRoot()).toBe(true);
    expect(rule.toRulesyncRule().getFrontmatter()).toMatchObject({ root: true, globs: ["**/*"] });
    expect(rule.toRulesyncRule().getRelativeFilePath()).toBe("overview.md");
    expect(rule.toRulesyncRule().getBody()).toBe("# Root");
  });

  it("should treat a topic rule named AGENTS.md inside .qoder/rules as non-root", async () => {
    await writeFileContent(join(testDir, ".qoder", "rules", "AGENTS.md"), "Topic");

    const rule = await QoderRule.fromFile({
      outputRoot: testDir,
      relativeDirPath: join(".qoder", "rules"),
      relativeFilePath: "AGENTS.md",
    });

    expect(rule.isRoot()).toBe(false);
  });

  describe("match-everything globs next to other globs", () => {
    it("should make a rule always_on when a universal glob sits next to specific globs", () => {
      for (const frontmatter of [
        { globs: ["**/*", "src/*.ts"] },
        { globs: ["src/*.ts"], qoder: { glob: ["src/*.ts", "**/*"] } },
      ]) {
        const rule = QoderRule.fromRulesyncRule({
          outputRoot: testDir,
          rulesyncRule: makeRulesyncRule(frontmatter),
        });
        expect(rule.getFrontmatter().trigger).toBe("always_on");
        expect(rule.getFrontmatter().glob).toBeUndefined();
      }
    });

    it("should say why a qoder.trigger glob rule with a universal glob is written as always_on", () => {
      const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const rule = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({
          globs: ["**/*", "src/*.ts"],
          qoder: { trigger: "glob" },
        }),
      });
      expect(rule.getFrontmatter().trigger).toBe("always_on");
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("its globs include a match-everything glob"),
      );
    });

    it("should keep the universal glob next to a negation", () => {
      const rule = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({ globs: ["**/*", "!dist/**"] }),
      });
      expect(rule.getFrontmatter()).toMatchObject({
        trigger: "glob",
        glob: ["**/*", "!dist/**"],
      });
    });
  });

  describe("injection limits", () => {
    it("should warn when a topic rule file, frontmatter included, is over 8 KiB", () => {
      const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      // "---\ntrigger: always_on\n---\n" + body + "\n"
      const overhead = "---\ntrigger: always_on\n---\n\n".length;
      QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({}, "a".repeat(8 * 1024 - overhead)),
      });
      expect(warn).not.toHaveBeenCalled();
      QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({}, "a".repeat(8 * 1024 - overhead + 1)),
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("8 KiB per-file limit"));
    });

    it("should warn when the project root AGENTS.md is over 24 KiB, but not in global scope", () => {
      const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const body = "\u3042".repeat(9 * 1024);
      QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        global: true,
        rulesyncRule: makeRulesyncRule({ root: true }, body),
      });
      expect(warn).not.toHaveBeenCalled();
      QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({ root: true }, body),
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("24 KiB per-file limit"));
    });
  });

  describe("subproject rules", () => {
    it("should write a directory-scoped rule under the root .qoder/rules scoped to its directory", () => {
      const rule = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({
          description: "App",
          agentsmd: { subprojectPath: "packages/app" },
        }),
      });
      expect(rule.getFilePath()).toBe(
        join(testDir, ".qoder", "rules", "packages", "app", "topic.md"),
      );
      expect(rule.getFileContent()).toBe(
        "---\ntrigger: glob\nglob:\n  - packages/app/**\ndescription: App\n---\nRule body\n",
      );
    });

    it("should keep project-relative globs as written", () => {
      const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const rule = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({
          globs: ["packages/app/src/**/*.ts", "!packages/app/src/gen/**", "docs/**/*.md"],
          agentsmd: { subprojectPath: "packages/app/" },
        }),
      });
      expect(rule.getRelativeDirPath()).toBe(join(".qoder", "rules"));
      expect(rule.getRelativeFilePath()).toBe(join("packages", "app", "topic.md"));
      expect(rule.getFrontmatter()).toMatchObject({
        trigger: "glob",
        glob: ["packages/app/src/**/*.ts", "!packages/app/src/gen/**", "docs/**/*.md"],
      });
      expect(warn).not.toHaveBeenCalled();
    });

    it("should scope a match-everything or bare directory glob to the subproject", () => {
      for (const globs of [
        ["**/*"],
        ["packages/app"],
        ["packages/app/"],
        ["./packages/app"],
        ["packages/app", "packages/app/src/*.ts"],
      ]) {
        const rule = QoderRule.fromRulesyncRule({
          outputRoot: testDir,
          rulesyncRule: makeRulesyncRule({
            globs,
            agentsmd: { subprojectPath: "packages/app" },
          }),
        });
        expect(rule.getFrontmatter().trigger).toBe("glob");
        expect(rule.getFrontmatter().glob?.[0]).toBe("packages/app/**");
      }
    });

    it("should scope a list of only negations to the subproject", () => {
      const rule = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({
          globs: ["!packages/app/dist/**"],
          agentsmd: { subprojectPath: "packages/app" },
        }),
      });
      expect(rule.getFrontmatter()).toEqual({
        trigger: "glob",
        glob: ["packages/app/**", "!packages/app/dist/**"],
      });
    });

    it("should ignore a subprojectPath that leaves the project, with a warning", () => {
      const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      for (const subprojectPath of [
        "../outside",
        "packages/../../outside",
        "/abs",
        "C:\\outside",
        "d:/outside",
      ]) {
        const rule = QoderRule.fromRulesyncRule({
          outputRoot: testDir,
          rulesyncRule: makeRulesyncRule({ agentsmd: { subprojectPath } }),
        });
        expect(rule.getRelativeDirPath()).toBe(join(".qoder", "rules"));
        expect(rule.getRelativeFilePath()).toBe("topic.md");
        expect(rule.getFrontmatter().trigger).toBe("always_on");
      }
      expect(warn).toHaveBeenCalledTimes(5);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Rule "topic.md" sets agentsmd.subprojectPath "C:\\\\outside"'),
      );
    });

    it("should report legacy subdirectory .qoder/rules files at generate time", async () => {
      expect(await QoderRule.getGenerateWarnings({ outputRoot: testDir })).toEqual([]);
      await writeFileContent(join(testDir, ".qoder", "rules", "root.md"), "Body\n");
      await writeFileContent(
        join(testDir, "packages", "app", ".qoder", "rules", "app.md"),
        "Body\n",
      );
      const warnings = await QoderRule.getGenerateWarnings({ outputRoot: testDir });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('"packages/app/.qoder/rules/app.md"');
      expect(warnings[0]).not.toContain("root.md");
      expect(await QoderRule.getGenerateWarnings({ outputRoot: testDir, global: true })).toEqual(
        [],
      );
    });

    it("should write qoder.glob verbatim and keep an explicit trigger", () => {
      const explicit = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({
          globs: ["packages/app/**/*.ts"],
          agentsmd: { subprojectPath: "packages/app" },
          qoder: { glob: ["lib/**"] },
        }),
      });
      expect(explicit.getFrontmatter().glob).toEqual(["lib/**"]);

      const modelDecision = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({
          description: "App",
          agentsmd: { subprojectPath: "packages/app" },
          qoder: { trigger: "model_decision" },
        }),
      });
      expect(modelDecision.getFrontmatter()).toEqual({
        trigger: "model_decision",
        description: "App",
      });
    });

    it("should round-trip a generated directory-scoped rule through the root .qoder/rules", async () => {
      const rule = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({
          globs: ["packages/app/src/**/*.ts"],
          agentsmd: { subprojectPath: "packages/app" },
        }),
      });
      await writeFileContent(rule.getFilePath(), rule.getFileContent());
      const imported = await QoderRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".qoder", "rules"),
        relativeFilePath: join("packages", "app", "topic.md"),
      });
      const rulesyncRule = imported.toRulesyncRule();
      expect(rulesyncRule.getFrontmatter().globs).toEqual(["packages/app/src/**/*.ts"]);
      const regenerated = QoderRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule });
      expect(regenerated.getFilePath()).toBe(rule.getFilePath());
      expect(regenerated.getFileContent()).toBe(rule.getFileContent());
    });

    it("should prefix negated, ./ and / globs on import", async () => {
      await writeFileContent(
        join(testDir, "packages", "app", ".qoder", "rules", "neg.md"),
        "---\ntrigger: glob\nglob: src/**,!./src/gen/*.ts,/lib/*.ts\n---\nBody\n",
      );
      const rule = await QoderRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join("packages", "app", ".qoder", "rules"),
        relativeFilePath: "neg.md",
      });
      expect(rule.toRulesyncRule().getFrontmatter().globs).toEqual([
        "packages/app/src/**",
        "!packages/app/src/gen/*.ts",
        "packages/app/lib/*.ts",
      ]);
    });

    it("should keep ../ segments of a legacy nested glob on import instead of resolving them", async () => {
      await writeFileContent(
        join(testDir, "packages", "app", ".qoder", "rules", "shared.md"),
        "---\ntrigger: glob\nglob: ../shared/**/*.ts,./src/*.ts\n---\nBody\n",
      );
      const rule = await QoderRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join("packages", "app", ".qoder", "rules"),
        relativeFilePath: "shared.md",
      });
      const rulesyncRule = rule.toRulesyncRule();
      expect(rulesyncRule.getFrontmatter().globs).toEqual([
        "packages/app/../shared/**/*.ts",
        "packages/app/src/*.ts",
      ]);

      const regenerated = QoderRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule });
      expect(regenerated.getFrontmatter().glob).toEqual([
        "packages/app/../shared/**/*.ts",
        "packages/app/src/*.ts",
      ]);
    });

    it("should never nest the root rule, a global rule or an output style", () => {
      const root = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({
          root: true,
          agentsmd: { subprojectPath: "packages/app" },
        }),
      });
      expect(root.getRelativeDirPath()).toBe(".");

      const global = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        global: true,
        rulesyncRule: makeRulesyncRule({ agentsmd: { subprojectPath: "packages/app" } }),
      });
      expect(global.getRelativeDirPath()).toBe(join(".qoder", "rules"));

      const style = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({
          agentsmd: { subprojectPath: "packages/app" },
          qoder: { channel: "output-style" },
        }),
      });
      expect(style.getRelativeDirPath()).toBe(join(".qoder", "output-styles"));
    });

    it("should import a legacy nested rule with a warning and move it to the root .qoder/rules", async () => {
      const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      await writeFileContent(
        join(testDir, "packages", "app", ".qoder", "rules", "sub", "app.md"),
        "---\ntrigger: model_decision\ndescription: App rules\n---\nBody\n",
      );
      const rule = await QoderRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join("packages", "app", ".qoder", "rules", "sub"),
        relativeFilePath: "app.md",
      });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Qoder rule "packages/app/.qoder/rules/sub/app.md"'),
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('writes it under ".qoder/rules/packages/app/"'),
      );
      expect(rule.isRoot()).toBe(false);
      expect(rule.getRelativeDirPath()).toBe(join("packages", "app", ".qoder", "rules"));
      expect(rule.getRelativeFilePath()).toBe(join("sub", "app.md"));

      const rulesyncRule = rule.toRulesyncRule();
      expect(rulesyncRule.getRelativeFilePath()).toBe(join("sub", "app.md"));
      expect(rulesyncRule.getFrontmatter()).toMatchObject({
        targets: ["qoder"],
        description: "App rules",
        agentsmd: { subprojectPath: "packages/app" },
        qoder: { trigger: "model_decision" },
      });

      const regenerated = QoderRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule });
      expect(regenerated.getFilePath()).toBe(
        join(testDir, ".qoder", "rules", "packages", "app", "sub", "app.md"),
      );
      expect(regenerated.getFrontmatter().trigger).toBe("model_decision");
    });

    it("should migrate a legacy always_on nested rule to a glob scoped to its directory", async () => {
      vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      await writeFileContent(
        join(testDir, "packages", "app", ".qoder", "rules", "app.md"),
        "---\ntrigger: always_on\n---\nBody\n",
      );
      const rule = await QoderRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join("packages", "app", ".qoder", "rules"),
        relativeFilePath: "app.md",
      });
      const regenerated = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: rule.toRulesyncRule(),
      });
      expect(regenerated.getFrontmatter()).toEqual({
        trigger: "glob",
        glob: ["packages/app/**"],
      });
    });

    it("should not treat project-root rules or the root file as nested", async () => {
      await writeFileContent(join(testDir, ".qoder", "rules", "a.md"), "Body\n");
      const topic = await QoderRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".qoder", "rules"),
        relativeFilePath: "a.md",
      });
      const frontmatter = topic.toRulesyncRule().getFrontmatter();
      expect(frontmatter.targets).toEqual(["*"]);
      expect(frontmatter.agentsmd).toBeUndefined();

      await writeFileContent(join(testDir, "AGENTS.md"), "# Root\n");
      const root = await QoderRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "AGENTS.md",
      });
      expect(root.isRoot()).toBe(true);
    });

    it("should scan subdirectory .qoder/rules but not the root one or hidden directories", async () => {
      for (const path of [
        join(".qoder", "rules", "root.md"),
        join("packages", "app", ".qoder", "rules", "app.md"),
        join("packages", "app", ".qoder", "rules", "sub", "deep.md"),
        join(".worktrees", "feature", ".qoder", "rules", "copy.md"),
        join("packages", "app", "node_modules", "dep", ".qoder", "rules", "dep.md"),
        join("dist", ".qoder", "rules", "built.md"),
      ]) {
        await writeFileContent(join(testDir, path), "Body\n");
      }
      const patterns = QoderRule.getNestedFilePatterns();
      const matched = await findFilesByGlobs(patterns.include, {
        cwd: testDir,
        type: "file",
        ignore: patterns.ignore,
      });
      expect(matched.map((path) => toPosixPath(relative(testDir, path))).toSorted()).toEqual([
        "packages/app/.qoder/rules/app.md",
        "packages/app/.qoder/rules/sub/deep.md",
      ]);
    });
  });

  describe("output-style channel", () => {
    const makeStyleRule = (
      frontmatter: Partial<RulesyncRuleFrontmatter>,
      relativeFilePath = "concise-review.md",
    ) =>
      new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath,
        frontmatter: { targets: ["qoder"], ...frontmatter },
        body: "Answer in bullet points.",
      });

    it("should write the rule to .qoder/output-styles/ with name and description frontmatter", () => {
      for (const global of [false, true]) {
        const rule = QoderRule.fromRulesyncRule({
          outputRoot: testDir,
          global,
          rulesyncRule: makeStyleRule({
            description: "Short answers",
            qoder: { channel: "output-style", name: "Concise Review" },
          }),
        });

        expect(rule.getRelativeDirPath()).toBe(join(".qoder", "output-styles"));
        expect(rule.getRelativeFilePath()).toBe("concise-review.md");
        expect(rule.isRoot()).toBe(false);
        expect(rule.isExcludedFromRootReferences()).toBe(true);
        expect(rule.getFileContent()).toContain("name: Concise Review");
        expect(rule.getFileContent()).toContain("description: Short answers");
        expect(rule.getFileContent()).not.toContain("trigger");
        expect(rule.getFileContent()).toContain("Answer in bullet points.");
      }
    });

    it("should write a plain body when the style has no frontmatter to carry", () => {
      const rule = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeStyleRule({ qoder: { channel: "output-style" } }),
      });

      expect(rule.getFileContent()).toBe("Answer in bullet points.");
    });

    it("should refuse an output-style rule nested in a subdirectory", () => {
      expect(() =>
        QoderRule.fromRulesyncRule({
          outputRoot: testDir,
          rulesyncRule: makeStyleRule(
            { qoder: { channel: "output-style" } },
            join("styles", "concise.md"),
          ),
        }),
      ).toThrow(/nested in a subdirectory/);
    });

    it("should keep the output-style keys out of a topic rule", () => {
      const rule = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({ root: true, qoder: { channel: "output-style" } }),
      });
      expect(rule.isRoot()).toBe(true);

      const topic = QoderRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRulesyncRule({ qoder: { name: "Ignored" } }),
      });
      expect(topic.getRelativeDirPath()).toBe(join(".qoder", "rules"));
      expect(topic.getFrontmatter()).not.toHaveProperty("name");
    });

    it("should list the output-styles directory for import only", () => {
      expect(QoderRule.getExtraFixedFiles()).toEqual([
        {
          relativeDirPath: join(".qoder", "output-styles"),
          relativeFilePath: "*.md",
          importOnly: true,
        },
      ]);
    });

    it("should import an output style back as a qoder-only output-style rule", async () => {
      await writeFileContent(
        join(testDir, ".qoder", "output-styles", "concise-review.md"),
        "---\nname: Concise Review\ndescription: Short answers\n---\n\nAnswer in bullet points.\n",
      );

      const rule = await QoderRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".qoder", "output-styles"),
        relativeFilePath: "concise-review.md",
      });
      const rulesyncRule = rule.toRulesyncRule();

      expect(rulesyncRule.getRelativeFilePath()).toBe("concise-review.md");
      expect(rulesyncRule.getFrontmatter()).toMatchObject({
        root: false,
        targets: ["qoder"],
        description: "Short answers",
        qoder: { channel: "output-style", name: "Concise Review" },
      });
      expect(rulesyncRule.getBody()).toBe("Answer in bullet points.");

      const regenerated = QoderRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule });
      expect(regenerated.getRelativeDirPath()).toBe(join(".qoder", "output-styles"));
      expect(regenerated.getRelativeFilePath()).toBe("concise-review.md");
    });
  });

  it("should only target qoder or wildcard rules", () => {
    expect(QoderRule.isTargetedByRulesyncRule(makeRulesyncRule({ targets: ["qoder"] }))).toBe(true);
    expect(QoderRule.isTargetedByRulesyncRule(makeRulesyncRule({ targets: ["cursor"] }))).toBe(
      false,
    );
  });
});
