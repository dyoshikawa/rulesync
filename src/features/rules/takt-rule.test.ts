import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_RELATIVE_DIR_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { fallbackLogger } from "../../utils/logger.js";
import { RulesyncRule } from "./rulesync-rule.js";
import { DEFAULT_TAKT_RULE_DIR, TaktRule } from "./takt-rule.js";

describe("TaktRule", () => {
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
    it("returns the fixed policies facet path in project mode", () => {
      const paths = TaktRule.getSettablePaths();
      expect("nonRoot" in paths && paths.nonRoot?.relativeDirPath).toBe(
        join(".takt", "facets", DEFAULT_TAKT_RULE_DIR),
      );
      expect(DEFAULT_TAKT_RULE_DIR).toBe("policies");
    });

    it("returns a root path in global mode", () => {
      const paths = TaktRule.getSettablePaths({ global: true });
      expect("root" in paths && paths.root?.relativeDirPath).toBe(
        join(".takt", "facets", DEFAULT_TAKT_RULE_DIR),
      );
    });
  });

  describe("fromRulesyncRule", () => {
    it("emits a plain Markdown body under policies/", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "style.md",
        frontmatter: { targets: ["*"] },
        body: "# Style policy",
      });

      const rule = TaktRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule });

      expect(rule.getRelativeDirPath()).toBe(join(".takt", "facets", "policies"));
      expect(rule.getRelativeFilePath()).toBe("style.md");
      expect(rule.getFileContent()).toBe("# Style policy");
    });

    it("renames the emitted stem with takt.name", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "long-source-name.md",
        frontmatter: {
          targets: ["*"],
          ...({ takt: { name: "short" } } as Record<string, unknown>),
        },
        body: "# Body",
      });

      const rule = TaktRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule });
      expect(rule.getRelativeDirPath()).toBe(join(".takt", "facets", "policies"));
      expect(rule.getRelativeFilePath()).toBe("short.md");
    });

    it("throws on an unsafe takt.name value", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "src.md",
        frontmatter: {
          targets: ["*"],
          ...({ takt: { name: "../escape" } } as Record<string, unknown>),
        },
        body: "x",
      });
      expect(() => TaktRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule })).toThrow(
        /Invalid takt\.name/,
      );
    });

    it("prepends an {extends:<parent>} directive when takt.extends is set", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "style.md",
        frontmatter: {
          targets: ["*"],
          ...({ takt: { extends: "base" } } as Record<string, unknown>),
        },
        body: "# Style policy",
      });

      const rule = TaktRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule });
      expect(rule.getFileContent()).toBe("{extends:base}\n\n# Style policy");
    });

    it("throws on an unsafe takt.extends value", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "style.md",
        frontmatter: {
          targets: ["*"],
          ...({ takt: { extends: "../escape" } } as Record<string, unknown>),
        },
        body: "x",
      });
      expect(() => TaktRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule })).toThrow(
        /Invalid takt\.extends/,
      );
    });

    it("redirects the rule to the output-contracts facet when takt.facet is set", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "review-format.md",
        frontmatter: {
          targets: ["*"],
          takt: { facet: "output-contracts" },
        },
        body: "# Review format",
      });

      const rule = TaktRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule });
      expect(rule.getRelativeDirPath()).toBe(join(".takt", "facets", "output-contracts"));
      expect(rule.getRelativeFilePath()).toBe("review-format.md");
      expect(rule.getFileContent()).toBe("# Review format");
    });

    it("defaults to the policies facet when takt.facet is policies or absent", () => {
      const explicit = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "style.md",
        frontmatter: {
          targets: ["*"],
          takt: { facet: "policies" },
        },
        body: "x",
      });
      expect(
        TaktRule.fromRulesyncRule({
          outputRoot: testDir,
          rulesyncRule: explicit,
        }).getRelativeDirPath(),
      ).toBe(join(".takt", "facets", "policies"));
    });

    it("composes takt.facet with takt.name and takt.extends", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "source.md",
        frontmatter: {
          targets: ["*"],
          takt: { facet: "output-contracts", name: "report", extends: "base" },
        },
        body: "# Report contract",
      });

      const rule = TaktRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule });
      expect(rule.getRelativeDirPath()).toBe(join(".takt", "facets", "output-contracts"));
      expect(rule.getRelativeFilePath()).toBe("report.md");
      expect(rule.getFileContent()).toBe("{extends:base}\n\n# Report contract");
    });
  });

  describe("fromRulesyncRule with takt.facet: workflow-rules", () => {
    const makeRule = ({
      body,
      takt,
      relativeFilePath = "findings-handling.md",
    }: {
      body: string;
      takt: Record<string, unknown>;
      relativeFilePath?: string;
    }) =>
      new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath,
        frontmatter: { targets: ["*"], takt: { facet: "workflow-rules", ...takt } },
        body,
      });

    it("writes the rule to .takt/workflows/rules/", () => {
      const rule = TaktRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRule({ body: "# Findings\n\nFix every finding.", takt: {} }),
      });
      expect(rule.getRelativeDirPath()).toBe(join(".takt", "workflows", "rules"));
      expect(rule.getRelativeFilePath()).toBe("findings-handling.md");
      expect(rule.getFileContent()).toBe("# Findings\n\nFix every finding.");
    });

    it("uses takt.name as the rule reference", () => {
      const rule = TaktRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRule({ body: "x", takt: { name: "careful-findings" } }),
      });
      expect(rule.getRelativeFilePath()).toBe("careful-findings.md");
    });

    it("drops takt.extends with a warning, since Takt reads the file verbatim", () => {
      const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const rule = TaktRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRule({ body: "Rule body", takt: { extends: "base" } }),
      });
      expect(rule.getFileContent()).toBe("Rule body");
      expect(rule.getFileContent()).not.toContain("{extends:");
      expect(warn.mock.calls.flat().join("\n")).toMatch(/Ignoring takt\.extends "base"/u);
    });

    it.each([
      ["a Required Output heading", "## Required Output\n\n- summary"],
      ["a Required Outputs heading with decoration", "### **Required Outputs:**"],
      ["a Japanese required-output heading", "## 必須出力\n\n- 要約"],
      ["the inline required-output marker", "Required Output (include headings)"],
      ["a {report:...} reference", "Read {report:plan.md} first."],
      ["a {report:...} reference after an unclosed one", "{report:a then {report:b}"],
      ["a heading whose title follows a line separator", "## \u2028Required Output"],
      ["a {report:...} after a closed {report_history:...}", "{report_history:a} then {report:b}"],
      ["a required-output heading wrapped in tags", "## <b>Required</b> Output<br>"],
      ["a heading whose title follows a lone carriage return", "## \rRequired Output"],
    ])("rejects a body with %s", (_label, body) => {
      expect(() =>
        TaktRule.fromRulesyncRule({
          outputRoot: testDir,
          rulesyncRule: makeRule({ body, takt: {} }),
        }),
      ).toThrow(/Invalid takt workflow rule in findings-handling\.md/u);
    });

    it("accepts the same content in a policy facet", () => {
      const rulesyncRule = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "report.md",
        frontmatter: { targets: ["*"] },
        body: "## Required Output\n\nRead {report:plan.md}.",
      });
      expect(() => TaktRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule })).not.toThrow();
    });

    it.each([
      ["a {report_history:...} reference", "See {report_history:review.md}."],
      ["an unclosed {report:...} reference", "Read {report:plan.md first."],
      ["an empty {report:} reference", "Read {report:} first."],
      ["an empty heading", "#\n\nBody"],
      ["a {report:...} inside a {report_history:...} reference", "{report_history:a{report:b}"],
      ["a heading followed by a line separator only", "##  \u2028"],
      ["a heading with an unclosed tag before the title", "## <Required Output"],
      ["a title that matches only under Unicode case folding", "## Required Output\u017F"],
    ])("accepts a body with %s, as Takt does", (_label, body) => {
      expect(() =>
        TaktRule.fromRulesyncRule({
          outputRoot: testDir,
          rulesyncRule: makeRule({ body, takt: {} }),
        }),
      ).not.toThrow();
    });

    it("is emitted as a global non-root rule, unlike other facets", () => {
      expect(TaktRule.isEmittedAsGlobalNonRootRule(makeRule({ body: "x", takt: {} }))).toBe(true);
      const outputContract = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "style.md",
        frontmatter: { targets: ["*"], takt: { facet: "output-contracts" } },
        body: "x",
      });
      expect(TaktRule.isEmittedAsGlobalNonRootRule(outputContract)).toBe(false);
    });

    it("keeps a heading that only mentions output", () => {
      const rule = TaktRule.fromRulesyncRule({
        outputRoot: testDir,
        rulesyncRule: makeRule({ body: "## Output style\n\nBe brief.", takt: {} }),
      });
      expect(rule.getFileContent()).toBe("## Output style\n\nBe brief.");
    });
  });

  describe("fromFile", () => {
    it("loads a plain Markdown facet file", async () => {
      const facetDir = join(testDir, ".takt", "facets", "policies");
      await ensureDir(facetDir);
      await writeFileContent(join(facetDir, "x.md"), "Hello body\n");

      const rule = await TaktRule.fromFile({ outputRoot: testDir, relativeFilePath: "x.md" });
      expect(rule.getFileContent()).toBe("Hello body");
    });
  });

  describe("forDeletion", () => {
    it("constructs a deletable instance without reading the file", () => {
      const rule = TaktRule.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".takt", "facets", "policies"),
        relativeFilePath: "x.md",
      });
      expect(rule.getFileContent()).toBe("");
    });
  });

  describe("isTargetedByRulesyncRule", () => {
    it("returns true when targets includes takt", () => {
      const r = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "t.md",
        frontmatter: { targets: ["takt"] },
        body: "x",
      });
      expect(TaktRule.isTargetedByRulesyncRule(r)).toBe(true);
    });

    it("returns true on wildcard targets", () => {
      const r = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "t.md",
        frontmatter: { targets: ["*"] },
        body: "x",
      });
      expect(TaktRule.isTargetedByRulesyncRule(r)).toBe(true);
    });

    it("returns false when targets excludes takt", () => {
      const r = new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "t.md",
        frontmatter: { targets: ["claudecode"] },
        body: "x",
      });
      expect(TaktRule.isTargetedByRulesyncRule(r)).toBe(false);
    });
  });
});
