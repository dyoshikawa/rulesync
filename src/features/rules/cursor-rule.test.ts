// cspell:ignore Proíbe Usar seções -- unquoted Cursor descriptions used as fixtures

import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import {
  MAX_FRONTMATTER_RAW_CHARS,
  parseFrontmatter,
  stringifyFrontmatter,
} from "../../utils/frontmatter.js";
import { fallbackLogger } from "../../utils/logger.js";
import { CursorRule, CursorRuleFrontmatter } from "./cursor-rule.js";
import { RulesyncRule } from "./rulesync-rule.js";

describe("CursorRule", () => {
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
    it("should create a CursorRule with minimal frontmatter", () => {
      const rule = new CursorRule({
        frontmatter: {},
        body: "Test rule content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
      });

      expect(rule.getFrontmatter()).toEqual({});
      expect(rule.getBody()).toBe("Test rule content");
      expect(rule.getRelativeFilePath()).toBe("test.mdc");
    });

    it("should create a CursorRule with full frontmatter", () => {
      const frontmatter: CursorRuleFrontmatter = {
        description: "Test description",
        globs: "*.ts,*.js",
        alwaysApply: true,
      };

      const rule = new CursorRule({
        frontmatter,
        body: "Test rule content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
      });

      expect(rule.getFrontmatter()).toEqual(frontmatter);
      expect(rule.getBody()).toBe("Test rule content");
    });

    it("should validate frontmatter when validate is true", () => {
      const invalidFrontmatter = {
        description: 123, // Invalid type
        globs: "*.ts",
      } as any;

      const createInvalidRule = () =>
        new CursorRule({
          frontmatter: invalidFrontmatter,
          body: "Test content",
          relativeDirPath: ".cursor/rules",
          relativeFilePath: "test.mdc",
          validate: true,
        });

      expect(createInvalidRule).toThrow();
    });

    it("should not validate frontmatter when validate is false", () => {
      const invalidFrontmatter = {
        description: 123, // Invalid type
        globs: "*.ts",
      } as any;

      const createInvalidRule = () =>
        new CursorRule({
          frontmatter: invalidFrontmatter,
          body: "Test content",
          relativeDirPath: ".cursor/rules",
          relativeFilePath: "test.mdc",
          validate: false,
        });

      expect(createInvalidRule).not.toThrow();
    });

    it("should not emit description in frontmatter when description is undefined", () => {
      const rule = new CursorRule({
        frontmatter: {
          globs: "*.ts",
          alwaysApply: false,
        },
        body: "Rule body content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
      });

      const expectedContent = `---
alwaysApply: false
globs: *.ts
---

Rule body content`;
      expect(rule.getFileContent()).toBe(expectedContent);
      // Ensure no "description:" line appears
      expect(rule.getFileContent()).not.toContain("description:");
    });

    it("should not emit description in frontmatter when description is empty string", () => {
      const rule = new CursorRule({
        frontmatter: {
          description: "",
          globs: "*.ts",
        },
        body: "Rule body content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
      });

      // Empty string description should not produce "description:" in output
      expect(rule.getFileContent()).not.toContain("description:");
    });

    it("should generate correct file content with frontmatter", () => {
      const frontmatter: CursorRuleFrontmatter = {
        description: "Test rule",
        globs: "*.ts",
      };

      const rule = new CursorRule({
        frontmatter,
        body: "Rule body content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
      });

      // MDC files should output globs without quotes
      const expectedContent = `---
description: Test rule
globs: *.ts
---

Rule body content`;
      expect(rule.getFileContent()).toBe(expectedContent);
    });

    it("should generate correct file content with complex glob patterns", () => {
      const frontmatter: CursorRuleFrontmatter = {
        description: "Complex globs test",
        globs: "*.ts,*.tsx,**/*.js",
        alwaysApply: false,
      };

      const rule = new CursorRule({
        frontmatter,
        body: "Test content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
      });

      // MDC files should output globs without quotes
      const expectedContent = `---
alwaysApply: false
description: Complex globs test
globs: *.ts,*.tsx,**/*.js
---

Test content`;
      expect(rule.getFileContent()).toBe(expectedContent);
    });
  });

  describe("fromRulesyncRule", () => {
    const generateGlobs = (globs: string[], relativeFilePath = "a.md") =>
      CursorRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: new RulesyncRule({
          frontmatter: { targets: ["cursor"], globs },
          body: "Rule body",
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath,
        }),
      });

    const reimport = async (rule: CursorRule) => {
      await writeFileContent(rule.getFilePath(), rule.getFileContent());
      const imported = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: rule.getRelativeFilePath(),
      });
      return imported.toRulesyncRule().getFrontmatter().globs;
    };

    it("should name each generated rule by its output path and stay silent when importing quoted globs", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      for (const name of ["first", "second"]) {
        generateGlobs(["[a-z]"], `${name}.md`);
        expect(warnSpy).toHaveBeenLastCalledWith(
          `The globs value "[a-z]" in ".cursor/rules/${name}.mdc" is written unquoted for Cursor, but import reads it back as a YAML list, so a character class such as "[a-z]" comes back as "a-z". Check the imported patterns before regenerating this rule.`,
        );
      }
      expect(warnSpy).toHaveBeenCalledTimes(2);
      warnSpy.mockClear();
      await writeFileContent(
        join(testDir, ".cursor", "rules", "quoted.mdc"),
        '---\nglobs: "[a-z]"\n---\nBody',
      );
      await CursorRule.fromFile({ outputRoot: testDir, relativeFilePath: "quoted.mdc" });
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it.each(["[a-z]", "[0-9]", "[ab]", "[a-z] #x"])(
      "should leave glob %s unquoted and warn that import reads it as a YAML list",
      (glob) => {
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        expect(generateGlobs([glob]).getFileContent()).toBe(
          `---\nglobs: ${glob}\n---\n\nRule body`,
        );
        expect(warnSpy).toHaveBeenCalledOnce();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("import reads it back as a YAML list"),
        );
      },
    );

    it("should read a lone character class back as a one-item list, as the warning says", async () => {
      vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      expect(await reimport(generateGlobs(["[a-z]"]))).toEqual(["a-z"]);
    });

    it.each(["null", "Null", "NULL", "~"])(
      "should warn that glob %s, a YAML null keyword, comes back as no globs",
      async (glob) => {
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        const rule = generateGlobs([glob]);
        expect(rule.getFileContent()).toBe(`---\nglobs: ${glob}\n---\n\nRule body`);
        expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
          `The globs value "${glob}" in ".cursor/rules/a.mdc" is written unquoted for Cursor, but import reads it as YAML null, so the rule comes back with no globs.`,
        );
        expect(await reimport(rule)).toEqual([]);
      },
    );

    it.each([["nULL"], ["null", "*.ts"]])(
      "should not warn about globs %s, which import reads back as written",
      async (...globs) => {
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        const rule = generateGlobs(globs);
        expect(warnSpy).not.toHaveBeenCalled();
        expect(await reimport(rule)).toEqual(globs);
      },
    );

    it.each(["[12]", "[0]", "[!!binary YQ==]", "[{a,b}]"])(
      "should write glob %s, a list of non-strings, without a warning, since import reads it back as glob text",
      async (glob) => {
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        const rule = generateGlobs([glob]);
        expect(rule.getFileContent()).toBe(`---\nglobs: ${glob}\n---\n\nRule body`);
        expect(warnSpy).not.toHaveBeenCalled();
        expect(await reimport(rule)).toEqual([glob]);
      },
    );

    it("should warn that a list with a null item is read back as a YAML list, not that import fails", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const rule = generateGlobs(["[a-z, ~]"]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("import reads it back as a YAML list"),
      );
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("will fail"));
      expect(await reimport(rule)).toEqual(["a-z"]);
    });

    it.each([["[a-z]/**/*.ts"], ["[a-z]", "*.ts"], ["[abc"], ["[a]x["]])(
      "should write %j unquoted without a warning and import it back unchanged",
      async (...globs) => {
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        const rule = generateGlobs(globs);
        expect(rule.getFileContent()).toBe(`---\nglobs: ${globs.join(",")}\n---\n\nRule body`);
        expect(warnSpy).not.toHaveBeenCalled();
        expect(await reimport(rule)).toEqual(globs);
      },
    );

    it("should warn about a comma inside a character class, which import splits", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const rule = generateGlobs(["[a,b]*.ts", "src/**/*.{ts,tsx}"]);
      expect(rule.getFileContent()).toBe(
        "---\nglobs: [a,b]*.ts,src/**/*.{ts,tsx}\n---\n\nRule body",
      );
      expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
        'Cursor separates globs with commas, so "[a,b]*.ts" in ".cursor/rules/a.mdc" will not match as written, and import splits it at the comma.',
      );
      expect(await reimport(rule)).toEqual(["[a", "b]*.ts", "src/**/*.{ts,tsx}"]);
    });

    it("should convert RulesyncRule to CursorRule with basic frontmatter", () => {
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["cursor"],
          root: false,
          description: "Test description",
          globs: ["*.ts", "*.js"],
        },
        body: "Rule content",
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test-rule.md",
      });

      const cursorRule = CursorRule.fromRulesyncRule({
        rulesyncRule,
        outputRoot: testDir,
      });

      expect(cursorRule.getFrontmatter()).toEqual({
        description: "Test description",
        globs: "*.ts,*.js",
        alwaysApply: undefined,
      });
      expect(cursorRule.getBody()).toBe("Rule content");
      expect(cursorRule.getRelativeFilePath()).toBe("test-rule.mdc");
      expect(cursorRule.getRelativeDirPath()).toBe(".cursor/rules");
    });

    it("should handle alwaysApply from cursor-specific settings", () => {
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["cursor"],
          root: false,
          description: "Test",
          globs: [],
          cursor: {
            alwaysApply: true,
          },
        },
        body: "Rule content",
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
      });

      const cursorRule = CursorRule.fromRulesyncRule({
        rulesyncRule,
      });

      expect(cursorRule.getFrontmatter().alwaysApply).toBe(true);
    });

    it("should pass other keys of the cursor section through, and keep them on import", async () => {
      const cursor = {
        alwaysApply: true,
        globs: [],
        metadata: { environments: "cloud", note: "a\nb: c" },
      };
      const rule = CursorRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: new RulesyncRule({
          relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
          relativeFilePath: "cloud.md",
          frontmatter: { targets: ["*"], description: "Cloud only", cursor },
          body: "Body",
        }),
      });

      expect(rule.getFileContent()).toBe(
        "---\nalwaysApply: true\ndescription: Cloud only\nmetadata:\n  environments: cloud\n  note: 'a b: c'\n---\n\nBody",
      );

      await writeFileContent(rule.getFilePath(), rule.getFileContent());
      const imported = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "cloud.mdc",
      });
      expect(imported.toRulesyncRule().getFrontmatter().cursor).toEqual({
        alwaysApply: true,
        description: "Cloud only",
        globs: [],
        metadata: { environments: "cloud", note: "a b: c" },
      });
    });

    it("should single-quote a top-level fence-like extra key in frontmatter", () => {
      const frontmatter = { alwaysApply: true, "---x": 1, after: 2 };
      const output = CursorRule.stringifyCursorFrontmatter("Body", frontmatter);

      expect(output).toBe("---\nalwaysApply: true\n'---x': 1\nafter: 2\n---\n\nBody");
      expect(parseFrontmatter(output).frontmatter).toEqual(frontmatter);
    });

    it("should handle empty globs array", () => {
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["*"],
          root: false,
          globs: [],
        },
        body: "Rule content",
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
      });

      const cursorRule = CursorRule.fromRulesyncRule({
        rulesyncRule,
      });

      expect(cursorRule.getFrontmatter().globs).toBeUndefined();
    });

    it("should omit description when source rule has no description", () => {
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["*"],
          root: false,
          globs: ["*.ts"],
        },
        body: "Rule content without description",
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "no-desc.md",
      });

      const cursorRule = CursorRule.fromRulesyncRule({
        rulesyncRule,
        outputRoot: testDir,
      });

      expect(cursorRule.getFrontmatter().description).toBeUndefined();
      // The generated file should not contain "description:"
      expect(cursorRule.getFileContent()).not.toContain("description:");
    });

    it("should convert .md extension to .mdc", () => {
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["*"],
          root: false,
        },
        body: "Content",
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "my-rule.md",
      });

      const cursorRule = CursorRule.fromRulesyncRule({
        rulesyncRule,
      });

      expect(cursorRule.getRelativeFilePath()).toBe("my-rule.mdc");
    });

    it("should preserve cursor-specific description", () => {
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["*"],
          root: false,
          description: "General description",
          cursor: {
            description: "Cursor-specific description",
          },
        },
        body: "Content",
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
      });

      const cursorRule = CursorRule.fromRulesyncRule({
        rulesyncRule,
      });

      // Should use general description as cursor-specific description in frontmatter
      // is handled differently (cursor.description is for output, not input)
      expect(cursorRule.getFrontmatter().description).toBe("General description");
    });

    it("should respect cursor.globs when explicitly set to empty array", () => {
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["*"],
          root: false,
          description: "Test",
          globs: ["**/*"],
          cursor: {
            globs: [],
          },
        },
        body: "Content",
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
      });

      const cursorRule = CursorRule.fromRulesyncRule({
        rulesyncRule,
      });

      // cursor.globs: [] should override parent globs
      expect(cursorRule.getFrontmatter().globs).toBeUndefined();
    });

    it("should drop a universal cursor.globs left behind by an older import", () => {
      // The shape an earlier Rulesync wrote for a Cursor Always Apply rule.
      // Regenerating has to take the invented glob back out, otherwise every
      // `.rulesync` file already on disk keeps producing the conflicting pair.
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["*"],
          root: false,
          description: "Test",
          globs: ["**/*"],
          cursor: {
            alwaysApply: true,
            globs: ["**/*"],
          },
        },
        body: "Content",
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
      });

      const cursorRule = CursorRule.fromRulesyncRule({ rulesyncRule });

      expect(cursorRule.getFrontmatter().alwaysApply).toBe(true);
      expect(cursorRule.getFrontmatter().globs).toBeUndefined();
    });

    it("should drop a universal canonical glob from a hand-written alwaysApply rule", () => {
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["*"],
          root: false,
          description: "Test",
          globs: ["*"],
          cursor: {
            alwaysApply: true,
          },
        },
        body: "Content",
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
      });

      const cursorRule = CursorRule.fromRulesyncRule({ rulesyncRule });

      expect(cursorRule.getFrontmatter().globs).toBeUndefined();
    });

    it("should keep a specific glob alongside alwaysApply", () => {
      // Only a universal glob is redundant with the flag. A specific one says
      // something `alwaysApply` cannot, so it is the author's to keep.
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["*"],
          root: false,
          description: "Test",
          globs: ["src/**/*.ts"],
          cursor: {
            alwaysApply: true,
          },
        },
        body: "Content",
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
      });

      const cursorRule = CursorRule.fromRulesyncRule({ rulesyncRule });

      expect(cursorRule.getFrontmatter().globs).toBe("src/**/*.ts");
    });

    it("should keep a universal glob on a rule that is not alwaysApply", () => {
      // The drop is scoped to the flag. Without it a universal glob is the only
      // thing making the rule apply everywhere, so removing it would narrow the
      // rule to nothing.
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["*"],
          root: false,
          description: "Test",
          globs: ["**/*"],
          cursor: {
            alwaysApply: false,
          },
        },
        body: "Content",
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
      });

      const cursorRule = CursorRule.fromRulesyncRule({ rulesyncRule });

      expect(cursorRule.getFrontmatter().globs).toBe("**/*");
    });

    it("should keep a universal glob mixed with a specific one", () => {
      // Every glob has to be universal for the list to say nothing the flag
      // does not. One specific pattern in it makes the list meaningful, so it
      // survives whole rather than being partly rewritten.
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["*"],
          root: false,
          description: "Test",
          globs: ["**/*", "src/**"],
          cursor: {
            alwaysApply: true,
          },
        },
        body: "Content",
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
      });

      const cursorRule = CursorRule.fromRulesyncRule({ rulesyncRule });

      expect(cursorRule.getFrontmatter().globs).toBe("**/*,src/**");
    });

    it("should not let a glob carrying newlines write further frontmatter", () => {
      // `globs` is interpolated unquoted, because Cursor's MDC parser reads the
      // pattern literally rather than as YAML. A newline would otherwise close
      // the line and let the rest of the value forge keys -- or a second `---`,
      // replacing the body the agent is handed.
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["*"],
          root: false,
          description: "Test",
          globs: ["*.ts\nalwaysApply: true\n---\nInjected body"],
        },
        body: "Real body",
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
      });

      const content = CursorRule.fromRulesyncRule({ rulesyncRule }).getFileContent();

      expect(content).toContain("globs: *.ts alwaysApply: true --- Injected body");
      expect(content).not.toContain("\nalwaysApply:");
      expect(content.match(/^---$/gm)).toHaveLength(2);
      expect(content).toContain("Real body");
    });

    it("should use parent globs when cursor.globs is not set", () => {
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["*"],
          root: false,
          description: "Test",
          globs: ["*.ts", "*.js"],
        },
        body: "Content",
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
      });

      const cursorRule = CursorRule.fromRulesyncRule({
        rulesyncRule,
      });

      // Should use parent globs when cursor.globs is not explicitly set
      expect(cursorRule.getFrontmatter().globs).toBe("*.ts,*.js");
    });

    it("should use cursor.globs when explicitly set with values", () => {
      const rulesyncRule = new RulesyncRule({
        frontmatter: {
          targets: ["*"],
          root: false,
          description: "Test",
          globs: ["**/*"],
          cursor: {
            globs: ["*.ts", "*.tsx"],
          },
        },
        body: "Content",
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
      });

      const cursorRule = CursorRule.fromRulesyncRule({
        rulesyncRule,
      });

      // cursor.globs should override parent globs
      expect(cursorRule.getFrontmatter().globs).toBe("*.ts,*.tsx");
    });
  });

  describe("parseCursorFrontmatter", () => {
    it("should leave a YAML block list with a brace glob as an array", () => {
      const parsed = CursorRule.parseCursorFrontmatter(
        "---\nglobs:\n  - src/**/*.{ts,tsx}\n  - docs/**\n---\nBody\n",
      );

      expect(parsed.frontmatter.globs).toEqual(["src/**/*.{ts,tsx}", "docs/**"]);
    });

    it("should leave a YAML flow list as an array", () => {
      const parsed = CursorRule.parseCursorFrontmatter(
        '---\nglobs: ["src/**", "test/**"]\n---\nBody\n',
      );

      expect(parsed.frontmatter.globs).toEqual(["src/**", "test/**"]);
    });

    it("should read a bracketed description as plain text, not a YAML flow list", () => {
      const parsed = CursorRule.parseCursorFrontmatter(
        '---\ndescription: [WIP]\nglobs: ["src/**"]\n---\nBody\n',
      );

      expect(parsed.frontmatter.description).toBe("[WIP]");
      expect(parsed.frontmatter.globs).toEqual(["src/**"]);
    });

    it("should decide what is a flow list with the parser that reads the block", () => {
      // js-yaml 5 reads `[!!str]` as a list and js-yaml 4, which reads the
      // block, rejects it: left unquoted, it failed the whole file.
      expect(
        CursorRule.parseCursorFrontmatter("---\nglobs: [!!str]\n---\nBody\n").frontmatter.globs,
      ).toBe("[!!str]");
      // And the other way round: js-yaml 4 reads this as a list, but not of
      // strings, so it is kept as the text Cursor reads.
      expect(
        CursorRule.parseCursorFrontmatter("---\nglobs: [!!binary YQ==]\n---\nBody\n").frontmatter
          .globs,
      ).toBe("[!!binary YQ==]");
    });

    it.each(["[1]", "[!!binary YQ==]", '["*.ts", true]'])(
      "should keep a flow list with an item that is not a string (%s) as glob text",
      (value) => {
        expect(
          CursorRule.parseCursorFrontmatter(`---\nglobs: ${value}\n---\nBody\n`).frontmatter.globs,
        ).toBe(value);
      },
    );

    it.each([
      ["[a, null]", ["a"]],
      ["[a, ~]", ["a"]],
      ["[null]", []],
    ])(
      "should read a flow list with null items (%s) as a list, dropping the nulls",
      (value, globs) => {
        expect(
          CursorRule.parseCursorFrontmatter(`---\nglobs: ${value}\n---\nBody\n`).frontmatter.globs,
        ).toEqual(globs);
      },
    );
  });

  describe("fromFile", () => {
    it("should read and parse a cursor rule file", async () => {
      const filePath = join(testDir, ".cursor/rules", "test.mdc");
      const fileContent = `---
alwaysApply: false
description: Test rule
globs: *.ts,*.tsx,src/**/*.js,**/*.test.ts
---

This is the rule content
`;

      await writeFileContent(filePath, fileContent);

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "test.mdc",
      });

      expect(rule.getFrontmatter()).toEqual({
        description: "Test rule",
        globs: "*.ts,*.tsx,src/**/*.js,**/*.test.ts",
        alwaysApply: false,
      });
      expect(rule.getBody()).toBe("This is the rule content");
      expect(rule.getRelativeFilePath()).toBe("test.mdc");
    });

    it("should import a flow list of non-strings as the glob text Cursor reads, not refuse the file", async () => {
      await writeFileContent(
        join(testDir, ".cursor/rules", "numbers.mdc"),
        "---\nalwaysApply: false\nglobs: [1]\n---\nBody\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "numbers.mdc",
      });

      expect(rule.getFrontmatter().globs).toBe("[1]");
      expect(rule.toRulesyncRule().getFrontmatter().globs).toEqual(["[1]"]);
    });

    it("should read an unquoted description containing a colon-space", async () => {
      const filePath = join(testDir, ".cursor/rules", "colon.mdc");
      await writeFileContent(
        filePath,
        "---\ndescription: Proíbe X: use Y\nalwaysApply: false\n---\nBody\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "colon.mdc",
      });

      expect(rule.getFrontmatter().description).toBe("Proíbe X: use Y");
      expect(rule.getBody()).toBe("Body");
    });

    it("should read an unquoted globs value starting with an asterisk", async () => {
      const filePath = join(testDir, ".cursor/rules", "glob.mdc");
      await writeFileContent(
        filePath,
        "---\ndescription: TypeScript rules\nglobs: **/*.ts\nalwaysApply: false\n---\nBody\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "glob.mdc",
      });

      expect(rule.getFrontmatter().globs).toBe("**/*.ts");
    });

    it("should read globs written as a YAML list", async () => {
      const filePath = join(testDir, ".cursor/rules", "list.mdc");
      await writeFileContent(
        filePath,
        '---\ndescription: Deprecations\nglobs:\n  - "**/deprecations/**"\n  - src/**/*.{ts,tsx}\nalwaysApply: false\n---\nBody\n',
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "list.mdc",
      });

      expect(rule.getFrontmatter().globs).toBe("**/deprecations/**,src/**/*.{ts,tsx}");
      expect(rule.toRulesyncRule().getFrontmatter().globs).toEqual([
        "**/deprecations/**",
        "src/**/*.{ts,tsx}",
      ]);
    });

    it("should import a flow list as separate globs", async () => {
      const filePath = join(testDir, ".cursor/rules", "flow.mdc");
      await writeFileContent(
        filePath,
        '---\ndescription: Flow list\nglobs: ["src/**", "test/**"]\nalwaysApply: false\n---\nBody\n',
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "flow.mdc",
      });

      expect(rule.getFrontmatter().globs).toBe("src/**,test/**");
      expect(rule.toRulesyncRule().getFrontmatter().globs).toEqual(["src/**", "test/**"]);
    });

    it("should import an empty flow list as no globs", async () => {
      const filePath = join(testDir, ".cursor/rules", "empty-list.mdc");
      await writeFileContent(
        filePath,
        "---\ndescription: Empty list\nglobs: []\nalwaysApply: false\n---\nBody\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "empty-list.mdc",
      });

      expect(rule.getFrontmatter().globs).toBe("");
      expect(rule.toRulesyncRule().getFrontmatter().globs).toEqual([]);
    });

    it("should import a flow list written over several lines", async () => {
      const filePath = join(testDir, ".cursor/rules", "multi-line-list.mdc");
      await writeFileContent(
        filePath,
        '---\ndescription: Multi-line list\nglobs: [\n  "src/**",\n  "test/**"\n]\nalwaysApply: false\n---\nBody\n',
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "multi-line-list.mdc",
      });

      expect(rule.getFrontmatter().globs).toBe("src/**,test/**");
    });

    it("should import character-class globs as glob text", async () => {
      // A leading `[` alone does not make a YAML list: YAML rejects both
      // values, which used to fail the whole import.
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      await writeFileContent(
        join(testDir, ".cursor/rules", "class-dirs.mdc"),
        "---\ndescription: Numbered dirs\nglobs: [a-z]/**/[0-9]\nalwaysApply: false\n---\nBody\n",
      );
      await writeFileContent(
        join(testDir, ".cursor/rules", "class-list.mdc"),
        "---\ndescription: Class list\nglobs: [abc]*.ts,src/[x]\nalwaysApply: false\n---\nBody\n",
      );

      const classDirs = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "class-dirs.mdc",
      });
      const classList = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "class-list.mdc",
      });

      expect(classDirs.getFrontmatter().globs).toBe("[a-z]/**/[0-9]");
      expect(classDirs.toRulesyncRule().getFrontmatter().globs).toEqual(["[a-z]/**/[0-9]"]);
      expect(classList.getFrontmatter().globs).toBe("[abc]*.ts,src/[x]");
      expect(classList.toRulesyncRule().getFrontmatter().globs).toEqual(["[abc]*.ts", "src/[x]"]);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("should import a flow list followed by a comment as the list", async () => {
      const filePath = join(testDir, ".cursor/rules", "list-comment.mdc");
      await writeFileContent(
        filePath,
        '---\ndescription: Commented list\nglobs: ["*.ts"] # note\nalwaysApply: false\n---\nBody\n',
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "list-comment.mdc",
      });

      expect(rule.getFrontmatter().globs).toBe("*.ts");
    });

    it("should import a list typed without quotes as glob text and warn", async () => {
      // YAML reads `*` as an alias, so `[*.ts, *.md]` is no list; it used to
      // fail the import and is now kept as written, with a hint.
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const filePath = join(testDir, ".cursor/rules", "unquoted-list.mdc");
      await writeFileContent(
        filePath,
        "---\ndescription: Unquoted list\nglobs: [*.ts, *.md]\nalwaysApply: false\n---\nBody\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "unquoted-list.mdc",
      });

      expect(rule.getFrontmatter().globs).toBe("[*.ts, *.md]");
      expect(rule.toRulesyncRule().getFrontmatter().globs).toEqual(["[*.ts", "*.md]"]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('The globs value "[*.ts, *.md]" in'),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('quote each one, for example ["*.ts", "*.md"]'),
      );
    });

    it.each(["[*.ts]", "[*]"])("should warn about the bracketed glob %s", async (globs) => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const filePath = join(testDir, ".cursor/rules", "star.mdc");
      await writeFileContent(filePath, `---\nglobs: ${globs}\nalwaysApply: false\n---\nBody\n`);

      const rule = await CursorRule.fromFile({ outputRoot: testDir, relativeFilePath: "star.mdc" });

      expect(rule.getFrontmatter().globs).toBe(globs);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it("should refuse a frontmatter block over the size limit", async () => {
      const filePath = join(testDir, ".cursor/rules", "huge.mdc");
      await writeFileContent(
        filePath,
        `---\ndescription: ${"x".repeat(MAX_FRONTMATTER_RAW_CHARS + 1)}\n---\nBody\n`,
      );

      await expect(
        CursorRule.fromFile({ outputRoot: testDir, relativeFilePath: "huge.mdc" }),
      ).rejects.toThrow(/larger than/);
    });

    it("should still read a block brought under the size limit by trimming blanks", async () => {
      // The quoting drops trailing blanks, so the size has to be judged on
      // what survives it rather than on the raw block.
      const filePath = join(testDir, ".cursor/rules", "blanks.mdc");
      await writeFileContent(
        filePath,
        `---\ndescription: Padded${" ".repeat(MAX_FRONTMATTER_RAW_CHARS)}\n---\nBody\n`,
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "blanks.mdc",
      });

      expect(rule.getFrontmatter().description).toBe("Padded");
    });

    it("should keep reading an unclosed bracket glob as text", async () => {
      // Not a list YAML can read, and not continued on the next line either.
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const filePath = join(testDir, ".cursor/rules", "unclosed.mdc");
      await writeFileContent(
        filePath,
        "---\ndescription: Unclosed\nglobs: [abc\nalwaysApply: false\n---\nBody\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "unclosed.mdc",
      });

      expect(rule.getFrontmatter().globs).toBe("[abc");
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("starts with"));
    });

    it("should import a bracketed description as plain text", async () => {
      const filePath = join(testDir, ".cursor/rules", "wip.mdc");
      await writeFileContent(
        filePath,
        "---\ndescription: [WIP]\nglobs: src/**\nalwaysApply: false\n---\nBody\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "wip.mdc",
      });

      expect(rule.getFrontmatter().description).toBe("[WIP]");
      const rulesyncFrontmatter = rule.toRulesyncRule().getFrontmatter();
      expect(rulesyncFrontmatter.description).toBe("[WIP]");
      expect(rulesyncFrontmatter.cursor?.description).toBe("[WIP]");
    });

    it("should import a bracketed description with a comma as one string", async () => {
      // YAML would read `[a, b]` as a two-item list.
      const filePath = join(testDir, ".cursor/rules", "comma.mdc");
      await writeFileContent(filePath, "---\ndescription: [a, b]\nalwaysApply: false\n---\nBody\n");

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "comma.mdc",
      });

      expect(rule.getFrontmatter().description).toBe("[a, b]");
      expect(rule.toRulesyncRule().getFrontmatter().description).toBe("[a, b]");
    });

    it("should round-trip a bracketed description through generate and import", async () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "wip.md",
        frontmatter: { targets: ["*"], description: "[WIP]", globs: ["src/**"] },
        body: "Work in progress.",
      });
      const generated = CursorRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule });
      await writeFileContent(
        join(testDir, generated.getRelativeDirPath(), generated.getRelativeFilePath()),
        generated.getFileContent(),
      );

      const imported = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: generated.getRelativeFilePath(),
      });

      expect(imported.getFrontmatter()).toEqual({ description: "[WIP]", globs: "src/**" });
      expect(imported.toRulesyncRule().getFrontmatter().description).toBe("[WIP]");
    });

    it("should round-trip character-class globs through generate and import", async () => {
      const rulesyncRule = new RulesyncRule({
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "classes.md",
        frontmatter: { targets: ["*"], description: "Classes", globs: ["[abc]*.ts", "src/[x]"] },
        body: "Character classes.",
      });
      const generated = CursorRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule });
      await writeFileContent(
        join(testDir, generated.getRelativeDirPath(), generated.getRelativeFilePath()),
        generated.getFileContent(),
      );

      const imported = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: generated.getRelativeFilePath(),
      });

      expect(generated.getFileContent()).toContain("globs: [abc]*.ts,src/[x]\n");
      expect(imported.getFrontmatter().globs).toBe("[abc]*.ts,src/[x]");
      expect(imported.toRulesyncRule().getFrontmatter().globs).toEqual(["[abc]*.ts", "src/[x]"]);
    });

    it("should leave a null globs value to YAML", async () => {
      const filePath = join(testDir, ".cursor/rules", "null-globs.mdc");
      await writeFileContent(
        filePath,
        "---\ndescription: Null globs\nglobs: null\nalwaysApply: false\n---\nBody\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "null-globs.mdc",
      });

      expect(rule.getFrontmatter().globs).toBeUndefined();
    });

    it("should leave a tilde globs value to YAML", async () => {
      const filePath = join(testDir, ".cursor/rules", "tilde-globs.mdc");
      await writeFileContent(
        filePath,
        "---\ndescription: Tilde globs\nglobs: ~\nalwaysApply: false\n---\nBody\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "tilde-globs.mdc",
      });

      expect(rule.getFrontmatter().globs).toBeUndefined();
    });

    it("should keep a plain scalar continued on the next indented line", async () => {
      const filePath = join(testDir, ".cursor/rules", "continued.mdc");
      await writeFileContent(
        filePath,
        "---\ndescription: first line\n  continued here\nalwaysApply: false\n---\nBody\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "continued.mdc",
      });

      expect(rule.getFrontmatter().description).toBe("first line continued here");
    });

    it("should name the file's full path when its frontmatter is invalid", async () => {
      const filePath = join(testDir, ".cursor/rules", "bad.mdc");
      await writeFileContent(filePath, "---\nalwaysApply: maybe\n---\nBody\n");

      await expect(
        CursorRule.fromFile({ outputRoot: testDir, relativeFilePath: "bad.mdc" }),
      ).rejects.toThrow(filePath);
    });

    it("should keep text after a space and hash in an unquoted description", async () => {
      const filePath = join(testDir, ".cursor/rules", "hash.mdc");
      await writeFileContent(
        filePath,
        "---\ndescription: Usar #region para seções\nalwaysApply: false\n---\nBody\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "hash.mdc",
      });

      expect(rule.getFrontmatter().description).toBe("Usar #region para seções");
    });

    it("should read a description starting with a hash", async () => {
      const filePath = join(testDir, ".cursor/rules", "leading-hash.mdc");
      await writeFileContent(
        filePath,
        "---\ndescription: #region directives\nalwaysApply: false\n---\nBody\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "leading-hash.mdc",
      });

      expect(rule.getFrontmatter().description).toBe("#region directives");
    });

    it("should read a description starting with a dash and space", async () => {
      const filePath = join(testDir, ".cursor/rules", "leading-dash.mdc");
      await writeFileContent(
        filePath,
        "---\ndescription: - Use when\nalwaysApply: false\n---\nBody\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "leading-dash.mdc",
      });

      expect(rule.getFrontmatter().description).toBe("- Use when");
    });

    it("should read a description starting with an at sign", async () => {
      const filePath = join(testDir, ".cursor/rules", "leading-at.mdc");
      await writeFileContent(
        filePath,
        "---\ndescription: @mention rules\nalwaysApply: false\n---\nBody\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "leading-at.mdc",
      });

      expect(rule.getFrontmatter().description).toBe("@mention rules");
    });

    it("should read a boolean-looking description as a string", async () => {
      const filePath = join(testDir, ".cursor/rules", "boolean.mdc");
      await writeFileContent(filePath, "---\ndescription: true\nalwaysApply: false\n---\nBody\n");

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "boolean.mdc",
      });

      expect(rule.getFrontmatter().description).toBe("true");
    });

    it("should leave a globs line in the body untouched", async () => {
      const filePath = join(testDir, ".cursor/rules", "format.mdc");
      await writeFileContent(
        filePath,
        "---\ndescription: How to write rules\nalwaysApply: false\n---\nExample:\n\nglobs: *.ts\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "format.mdc",
      });

      expect(rule.getFrontmatter().globs).toBeUndefined();
      expect(rule.getBody()).toBe("Example:\n\nglobs: *.ts");
    });

    it("should quote unquoted globs under an explicit yaml fence", async () => {
      const filePath = join(testDir, ".cursor/rules", "yaml-fence.mdc");
      await writeFileContent(filePath, "---yaml\nalwaysApply: false\nglobs: *.ts\n---\nBody\n");

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "yaml-fence.mdc",
      });

      expect(rule.getFrontmatter().globs).toBe("*.ts");
      expect(rule.getBody()).toBe("Body");
    });

    it("should trim trailing blanks from an unquoted globs value", async () => {
      const filePath = join(testDir, ".cursor/rules", "blanks.mdc");
      await writeFileContent(filePath, "---\nalwaysApply: false\nglobs: *.ts  \n---\nBody\n");

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "blanks.mdc",
      });

      expect(rule.getFrontmatter().globs).toBe("*.ts");
    });

    it("should not join a body globs line with the next line", async () => {
      const filePath = join(testDir, ".cursor/rules", "empty.mdc");
      await writeFileContent(
        filePath,
        "---\ndescription: Manual\nalwaysApply: false\n---\nglobs:\n*Emphasis* body\n",
      );

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "empty.mdc",
      });

      expect(rule.getFrontmatter()).toEqual({ description: "Manual", alwaysApply: false });
      expect(rule.getBody()).toBe("globs:\n*Emphasis* body");
    });

    it("should round-trip a description containing YAML-special characters", async () => {
      // A description with a ": " sequence (and other YAML indicators) must be emitted
      // as a quoted scalar; otherwise the generated frontmatter is invalid YAML and
      // fromFile throws when reading it back. See the constructor stringify path.
      const description = "Use this rule: enforce strict TypeScript settings";
      const generated = new CursorRule({
        frontmatter: { description, globs: "*.ts", alwaysApply: false },
        body: "Always enable strict mode.",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "strict.mdc",
      });

      const filePath = join(testDir, ".cursor/rules", "strict.mdc");
      await writeFileContent(filePath, generated.getFileContent());

      const parsed = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "strict.mdc",
      });

      expect(parsed.getFrontmatter()).toEqual({
        description,
        globs: "*.ts",
        alwaysApply: false,
      });
      expect(parsed.getBody()).toBe("Always enable strict mode.");
    });

    it("should flatten a multi-line description into a single-line scalar Cursor can read", async () => {
      // A genuinely multi-line description must NOT serialize to a YAML block scalar
      // (`description: |-`): Cursor's simplified MDC parser does not read block-scalar
      // indicators. The newlines are flattened to spaces before serialization.
      const generated = new CursorRule({
        frontmatter: { description: "Line one\nLine two", globs: "*.ts", alwaysApply: false },
        body: "Body.",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "multiline.mdc",
      });

      const content = generated.getFileContent();
      // No block-scalar indicator, and the value is on a single line.
      expect(content).not.toContain("description: |");
      expect(content).not.toContain("description: >");
      expect(content).toContain("description: Line one Line two");

      const filePath = join(testDir, ".cursor/rules", "multiline.mdc");
      await writeFileContent(filePath, content);
      const parsed = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "multiline.mdc",
      });
      expect(parsed.getFrontmatter()).toEqual({
        description: "Line one Line two",
        globs: "*.ts",
        alwaysApply: false,
      });
    });

    it("should flatten and still quote a multi-line description containing YAML indicators", async () => {
      // The riskiest combination: newlines AND injection-significant characters. The
      // value must be flattened to one line AND quoted so it cannot break out of the
      // frontmatter.
      const generated = new CursorRule({
        frontmatter: {
          description: "Line one: foo\n---\nalwaysApply: true",
          globs: "*.ts",
          alwaysApply: false,
        },
        body: "Body.",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "tricky.mdc",
      });

      const content = generated.getFileContent();
      expect(content).not.toContain("description: |");
      // The flattened value is quoted (single line), keeping `---`/`alwaysApply:`
      // safely inside the scalar.
      expect(content).toContain("description: 'Line one: foo --- alwaysApply: true'");

      const filePath = join(testDir, ".cursor/rules", "tricky.mdc");
      await writeFileContent(filePath, content);
      const parsed = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "tricky.mdc",
      });
      expect(parsed.getFrontmatter()).toEqual({
        description: "Line one: foo --- alwaysApply: true",
        globs: "*.ts",
        alwaysApply: false,
      });
    });

    it("should pass a non-string description through unchanged when validation is skipped", () => {
      // On the validate: false path a non-string description must not throw (the flatten
      // guard skips it) and is serialized as-is by js-yaml.
      const generated = new CursorRule({
        frontmatter: { description: 123 as unknown as string },
        body: "Body.",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "non-string.mdc",
        validate: false,
      });

      expect(generated.getFileContent()).toContain("description: 123");
    });

    it("should handle file with no frontmatter", async () => {
      const filePath = join(testDir, ".cursor/rules", "simple.mdc");
      const content = "Just plain content without frontmatter";

      await writeFileContent(filePath, content);

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "simple.mdc",
      });

      expect(rule.getFrontmatter()).toEqual({});
      expect(rule.getBody()).toBe(content);
    });

    it("should validate frontmatter by default", async () => {
      const filePath = join(testDir, ".cursor/rules", "invalid.mdc");
      // `description` and `globs` are read as raw text on import, so a numeric
      // or boolean value there legitimately reads back as a string. Use a key
      // the raw-text pre-pass does not rewrite.
      const invalidContent = stringifyFrontmatter("Content", {
        alwaysApply: 123, // Invalid type
      });

      await writeFileContent(filePath, invalidContent);

      await expect(
        CursorRule.fromFile({
          outputRoot: testDir,
          relativeFilePath: "invalid.mdc",
        }),
      ).rejects.toThrow(/Invalid frontmatter/);
    });

    it("should skip validation when validate is false", async () => {
      const filePath = join(testDir, ".cursor/rules", "invalid.mdc");
      // CursorRule.fromFile always validates during parsing, not respecting validate flag
      // This is different from constructor behavior
      const content = "---\ndescription: Valid string\n---\nContent";

      await writeFileContent(filePath, content);

      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "invalid.mdc",
        validate: false,
      });

      expect(rule.getFrontmatter()).toHaveProperty("description", "Valid string");
    });
  });

  describe("toRulesyncRule", () => {
    it("should convert CursorRule to RulesyncRule with basic settings", () => {
      const cursorRule = new CursorRule({
        frontmatter: {
          description: "Test description",
          globs: "*.ts,*.js",
        },
        body: "Rule content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
        validate: false, // Skip validation to avoid issues with undefined handling
      });

      const rulesyncRule = cursorRule.toRulesyncRule();
      const frontmatter = rulesyncRule.getFrontmatter();

      expect(frontmatter.targets).toEqual(["*"]);
      expect(frontmatter.root).toBe(false);
      expect(frontmatter.description).toBe("Test description");
      expect(frontmatter.globs).toEqual(["*.ts", "*.js"]);
      // cursor property should exclude undefined alwaysApply
      expect(frontmatter.cursor).toEqual({
        description: "Test description",
        globs: ["*.ts", "*.js"],
      });
      expect(rulesyncRule.getBody()).toBe("Rule content");
      expect(rulesyncRule.getRelativeFilePath()).toBe("test.md");
    });

    it("should handle alwaysApply true with no globs", () => {
      const cursorRule = new CursorRule({
        frontmatter: {
          alwaysApply: true,
        },
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "always.mdc",
        validate: false,
      });

      const rulesyncRule = cursorRule.toRulesyncRule();
      const frontmatter = rulesyncRule.getFrontmatter();

      // The canonical field goes always-on so tools without `alwaysApply` still
      // apply the rule everywhere, but `cursor.globs` stays empty: Cursor's own
      // Always Apply template omits `globs`, and pairing it with `**/*` makes
      // some versions classify the rule by its glob instead of as Always.
      expect(frontmatter.globs).toEqual(["**/*"]);
      expect(frontmatter.cursor?.alwaysApply).toBe(true);
      expect(frontmatter.cursor?.globs).toEqual([]);
    });

    it("should treat a globs string of only separators as no globs", () => {
      const cursorRule = new CursorRule({
        frontmatter: {
          alwaysApply: true,
          globs: " , , ",
        },
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "separators.mdc",
        validate: false,
      });

      const frontmatter = cursorRule.toRulesyncRule().getFrontmatter();

      expect(frontmatter.globs).toEqual(["**/*"]);
      expect(frontmatter.cursor?.globs).toEqual([]);
    });

    it("should round-trip an alwaysApply rule with no globs without inventing one", async () => {
      const cursorRule = new CursorRule({
        frontmatter: {
          description: "Ponytail, lazy senior dev mode.",
          alwaysApply: true,
        },
        body: "Keep diffs small.",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "ponytail.mdc",
        validate: false,
      });

      // Through the `.rulesync/rules/*.md` file rather than straight from
      // `toRulesyncRule()`: the fix rests on the explicit empty array surviving
      // YAML serialization and being read back as `[]` rather than as a missing
      // key, and an in-memory hand-off would never exercise that.
      const rulesyncRule = cursorRule.toRulesyncRule();
      const rulesyncPath = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "ponytail.md");
      await writeFileContent(rulesyncPath, rulesyncRule.getFileContent());
      expect(rulesyncRule.getFileContent()).toContain("globs: []");

      const reloaded = await RulesyncRule.fromFile({ relativeFilePath: "ponytail.md" });
      const regenerated = CursorRule.fromRulesyncRule({ rulesyncRule: reloaded });

      expect(regenerated.getFrontmatter().alwaysApply).toBe(true);
      expect(regenerated.getFrontmatter().globs).toBeUndefined();
      expect(regenerated.getFileContent()).not.toContain("globs:");
    });

    it("should handle alwaysApply true with existing globs", () => {
      const cursorRule = new CursorRule({
        frontmatter: {
          alwaysApply: true,
          globs: "*.ts",
        },
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
        validate: false,
      });

      const rulesyncRule = cursorRule.toRulesyncRule();
      const frontmatter = rulesyncRule.getFrontmatter();

      expect(frontmatter.globs).toEqual(["*.ts"]);
      expect(frontmatter.cursor?.globs).toEqual(["*.ts"]);
    });

    it("should handle empty globs string", () => {
      const cursorRule = new CursorRule({
        frontmatter: {
          globs: "",
        },
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
        validate: false,
      });

      const rulesyncRule = cursorRule.toRulesyncRule();
      const frontmatter = rulesyncRule.getFrontmatter();

      expect(frontmatter.globs).toEqual([]);
      expect(frontmatter.cursor?.globs).toBeUndefined();
    });

    it("should split and trim globs properly", () => {
      const cursorRule = new CursorRule({
        frontmatter: {
          globs: "  *.ts , *.js  ,  *.tsx  ",
        },
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
        validate: false,
      });

      const rulesyncRule = cursorRule.toRulesyncRule();
      const frontmatter = rulesyncRule.getFrontmatter();

      expect(frontmatter.globs).toEqual(["*.ts", "*.js", "*.tsx"]);
    });

    it("should keep a brace glob intact", () => {
      const cursorRule = new CursorRule({
        frontmatter: { globs: "**/*.{ts,tsx}" },
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "brace.mdc",
        validate: false,
      });

      const frontmatter = cursorRule.toRulesyncRule().getFrontmatter();

      expect(frontmatter.globs).toEqual(["**/*.{ts,tsx}"]);
      expect(frontmatter.cursor?.globs).toEqual(["**/*.{ts,tsx}"]);
    });

    it("should split a brace glob mixed with plain globs", () => {
      const cursorRule = new CursorRule({
        frontmatter: {
          globs: "**/*.{vue,tsx,jsx,svelte}, src/**/*.ts, tests/**/*.ts",
        },
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "mixed.mdc",
        validate: false,
      });

      const frontmatter = cursorRule.toRulesyncRule().getFrontmatter();

      expect(frontmatter.globs).toEqual([
        "**/*.{vue,tsx,jsx,svelte}",
        "src/**/*.ts",
        "tests/**/*.ts",
      ]);
      expect(frontmatter.cursor?.globs).toEqual(frontmatter.globs);
    });

    it("should keep commas inside nested braces", () => {
      const cursorRule = new CursorRule({
        frontmatter: { globs: "src/**/{a,{b,c}}/*.ts, docs/**/*.md" },
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "nested.mdc",
        validate: false,
      });

      const frontmatter = cursorRule.toRulesyncRule().getFrontmatter();

      expect(frontmatter.globs).toEqual(["src/**/{a,{b,c}}/*.ts", "docs/**/*.md"]);
    });

    it("should convert .mdc extension to .md", () => {
      const cursorRule = new CursorRule({
        frontmatter: {},
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "my-rule.mdc",
        validate: false,
      });

      const rulesyncRule = cursorRule.toRulesyncRule();

      expect(rulesyncRule.getRelativeFilePath()).toBe("my-rule.md");
    });

    it("should set cursor-specific globs to undefined when empty", () => {
      const cursorRule = new CursorRule({
        frontmatter: {
          description: "Test",
        },
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
        validate: false,
      });

      const rulesyncRule = cursorRule.toRulesyncRule();
      const frontmatter = rulesyncRule.getFrontmatter();

      expect(frontmatter.globs).toEqual([]);
      expect(frontmatter.cursor?.globs).toBeUndefined();
    });
  });

  describe("validate", () => {
    it("should return success for valid frontmatter", () => {
      const rule = new CursorRule({
        frontmatter: {
          description: "Valid description",
          globs: "*.ts",
          alwaysApply: true,
        },
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
      });

      const result = rule.validate();
      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should return error for invalid frontmatter types", () => {
      const rule = new CursorRule({
        frontmatter: {
          description: 123 as any,
          globs: true as any,
        },
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
        validate: false, // Skip constructor validation
      });

      const result = rule.validate();
      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });

    it("should handle empty frontmatter object", () => {
      const rule = new CursorRule({
        frontmatter: {},
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
        validate: false,
      });

      const result = rule.validate();
      expect(result.success).toBe(true);
    });
  });

  describe("getters", () => {
    it("should return correct frontmatter", () => {
      const frontmatter: CursorRuleFrontmatter = {
        description: "Test",
        globs: "*.ts",
        alwaysApply: false,
      };

      const rule = new CursorRule({
        frontmatter,
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
      });

      expect(rule.getFrontmatter()).toEqual(frontmatter);
    });

    it("should return correct body", () => {
      const body = "This is the rule body content";
      const rule = new CursorRule({
        frontmatter: {},
        body,
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
      });

      expect(rule.getBody()).toBe(body);
    });
  });

  describe("isTargetedByRulesyncRule", () => {
    it("should return true for rules targeting cursor", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["cursor"],
        },
        body: "Test content",
      });

      expect(CursorRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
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

      expect(CursorRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    });

    it("should return false for rules not targeting cursor", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["cline", "copilot"],
        },
        body: "Test content",
      });

      expect(CursorRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(false);
    });

    it("should return false for empty targets", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {
          targets: [],
        },
        body: "Test content",
      });

      expect(CursorRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(false);
    });

    it("should handle mixed targets including cursor", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {
          targets: ["cline", "cursor", "copilot"],
        },
        body: "Test content",
      });

      expect(CursorRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    });

    it("should handle undefined targets in frontmatter", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: {},
        body: "Test content",
      });

      expect(CursorRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    });
  });

  describe("edge cases", () => {
    it("should handle globs with only whitespace", () => {
      const cursorRule = new CursorRule({
        frontmatter: {
          globs: "   ,  ,   ",
        },
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
        validate: false,
      });

      const rulesyncRule = cursorRule.toRulesyncRule();
      expect(rulesyncRule.getFrontmatter().globs).toEqual([]);
    });

    it("should preserve all optional fields when undefined", () => {
      const cursorRule = new CursorRule({
        frontmatter: {},
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
      });

      const frontmatter = cursorRule.getFrontmatter();
      expect(frontmatter.description).toBeUndefined();
      expect(frontmatter.globs).toBeUndefined();
      expect(frontmatter.alwaysApply).toBeUndefined();
    });

    it("should handle complex glob patterns", () => {
      // Note: Current implementation splits on comma, which breaks glob patterns with braces
      // This is a limitation of the current string-based globs approach
      const globs = "**/*.ts,!node_modules/**,src/**/*.js";
      const cursorRule = new CursorRule({
        frontmatter: {
          globs,
        },
        body: "Content",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "test.mdc",
        validate: false,
      });

      const rulesyncRule = cursorRule.toRulesyncRule();
      expect(rulesyncRule.getFrontmatter().globs).toEqual([
        "**/*.ts",
        "!node_modules/**",
        "src/**/*.js",
      ]);
    });

    it("should roundtrip cursor rules without description (no YAML null)", async () => {
      // Write a cursor rule with no description (simulates generation from a rule imported from Claude Code)
      const filePath = join(testDir, ".cursor/rules", "no-desc.mdc");
      const rule = new CursorRule({
        frontmatter: {
          alwaysApply: true,
        },
        body: "Rule without description",
        relativeDirPath: ".cursor/rules",
        relativeFilePath: "no-desc.mdc",
      });

      // The file content should NOT contain "description:"
      expect(rule.getFileContent()).not.toContain("description:");

      // Write to disk and re-read
      await writeFileContent(filePath, rule.getFileContent());
      const reimported = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "no-desc.mdc",
      });

      // Should parse successfully without validation error
      expect(reimported.getFrontmatter().description).toBeUndefined();
      expect(reimported.getFrontmatter().alwaysApply).toBe(true);
      expect(reimported.getBody()).toBe("Rule without description");
    });

    it("should handle re-importing a cursor file with YAML null description", async () => {
      // Simulates a manually-created or legacy .mdc file with "description:" (YAML null)
      const filePath = join(testDir, ".cursor/rules", "null-desc.mdc");
      const fileContent = `---
description:
alwaysApply: true
---

Rule with null description`;

      await writeFileContent(filePath, fileContent);

      // Should NOT throw a validation error
      const rule = await CursorRule.fromFile({
        outputRoot: testDir,
        relativeFilePath: "null-desc.mdc",
      });

      expect(rule.getFrontmatter().description).toBeUndefined();
      expect(rule.getFrontmatter().alwaysApply).toBe(true);
      expect(rule.getBody()).toBe("Rule with null description");
    });
  });
});
