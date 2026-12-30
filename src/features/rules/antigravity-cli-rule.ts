import { join } from "node:path";

import {
  ANTIGRAVITY_AGENTS_DIR,
  ANTIGRAVITY_GEMINI_DIR,
  ANTIGRAVITY_GLOBAL_RULE_FILE_NAME,
  ANTIGRAVITY_GLOBAL_RULES_SUBDIR,
  ANTIGRAVITY_RULE_FILE_NAME,
} from "../../constants/antigravity-cli-paths.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import { parseFrontmatter, stringifyFrontmatter } from "../../utils/frontmatter.js";
import * as v from "../../utils/valibot.js";
import {
  ANTIGRAVITY_NESTED_RULE_TARGETS,
  AntigravityRuleFrontmatter,
  AntigravityRuleFrontmatterSchema,
  STRATEGIES,
  extractAntigravitySubprojectPath,
  getAntigravityNestedFilePatterns,
  getAntigravityNestedProjectRuleSkipWarning,
  resolveAntigravityNonRootFile,
  isAntigravitySubprojectPathDerived,
  resolveAntigravitySubprojectPath,
  scopeAntigravityFrontmatterToSubproject,
  toAntigravityRuleFileName,
  toSubprojectRelativeGlobs,
  warnAntigravityNestedProjectRule,
} from "./antigravity-rule.js";
import { warnOnImportedGlobsWithoutPattern } from "./imported-globs.js";
import { RulesyncRule } from "./rulesync-rule.js";
import {
  ToolRule,
  ToolRuleForDeletionParams,
  ToolRuleFromFileParams,
  ToolRuleFromRulesyncRuleParams,
  ToolRuleNestedFilePatterns,
  ToolRuleSettablePaths,
  ToolRuleSettablePathsGlobal,
} from "./tool-rule.js";
import {
  triggerReadsGlobs,
  toTriggerRulesyncData,
  toTriggerToolFrontmatter,
} from "./trigger-rule-strategies.js";

export type AntigravityCliRuleSettablePaths = ToolRuleSettablePaths & {
  root: {
    relativeDirPath: string;
    relativeFilePath: string;
  };
};

export type AntigravityCliRuleSettablePathsGlobal = ToolRuleSettablePathsGlobal;

/**
 * Rule generator for the Google Antigravity CLI (`agy`, the Gemini-CLI
 * successor in Antigravity 2.0).
 *
 * The root context file is plain markdown; every non-root file under a
 * `rules/` directory must carry a valid `trigger` frontmatter or the CLI
 * silently discards it, so non-root rules get the same trigger-strategy
 * frontmatter as the IDE's non-root rules (which also keeps the two targets
 * writing identical files to the shared `.agents/rules/` tree).
 *
 * - Project scope: root `AGENTS.md` (the cross-tool standard, matching
 *   `antigravity-ide`); non-root `.agents/rules/*.md`. Antigravity scans only
 *   the immediate `.md` children of `.agents/rules/`, so a nested rulesync rule
 *   (`frontend/react.md`) is flattened into one kebab-case file name
 *   (`frontend-react.md`), the same name the IDE writes.
 * - Global scope: root plain `~/.gemini/GEMINI.md` (shared with the IDE);
 *   non-root `~/.gemini/config/rules/*.md`. The CLI truncates each rule file at
 *   24,000 bytes, so keeping non-root rules as separate files stops a large rule
 *   set from being cut off.
 *
 * @see https://antigravity.google/docs/rules
 */
export class AntigravityCliRule extends ToolRule {
  static getSettablePaths({
    global,
  }: {
    global?: boolean;
  } = {}): AntigravityCliRuleSettablePaths | AntigravityCliRuleSettablePathsGlobal {
    if (global) {
      return {
        root: {
          relativeDirPath: join(ANTIGRAVITY_GEMINI_DIR, "."),
          relativeFilePath: ANTIGRAVITY_GLOBAL_RULE_FILE_NAME,
        },
        nonRoot: {
          relativeDirPath: join(ANTIGRAVITY_GEMINI_DIR, ANTIGRAVITY_GLOBAL_RULES_SUBDIR),
        },
      };
    }
    return {
      root: {
        relativeDirPath: ".",
        relativeFilePath: ANTIGRAVITY_RULE_FILE_NAME,
      },
      nonRoot: {
        relativeDirPath: join(ANTIGRAVITY_AGENTS_DIR, "rules"),
      },
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolRuleFromFileParams): Promise<AntigravityCliRule> {
    const paths = this.getSettablePaths({ global });
    // A non-root file that happens to share the root file's name (e.g.
    // `~/.gemini/config/rules/GEMINI.md`) is not the root rule.
    const isRoot =
      relativeFilePath === paths.root.relativeFilePath &&
      (relativeDirPath === undefined || relativeDirPath === paths.root.relativeDirPath);

    if (isRoot) {
      const relativePath = paths.root.relativeFilePath;
      const fileContent = await readFileContent(
        join(outputRoot, paths.root.relativeDirPath, relativePath),
      );

      return new AntigravityCliRule({
        outputRoot,
        relativeDirPath: paths.root.relativeDirPath,
        relativeFilePath: paths.root.relativeFilePath,
        fileContent,
        validate,
        root: true,
        global,
      });
    }

    if (!paths.nonRoot) {
      throw new Error(`nonRoot path is not set for ${relativeFilePath}`);
    }

    const nonRoot = resolveAntigravityNonRootFile({
      relativeDirPath,
      relativeFilePath,
      defaultDirPath: paths.nonRoot.relativeDirPath,
    });
    if (!global) {
      warnAntigravityNestedProjectRule(nonRoot);
    }
    const relativePath = join(nonRoot.relativeDirPath, nonRoot.relativeFilePath);
    const fileContent = await readFileContent(join(outputRoot, relativePath));
    const rule = new AntigravityCliRule({
      outputRoot,
      relativeDirPath: nonRoot.relativeDirPath,
      relativeFilePath: nonRoot.relativeFilePath,
      fileContent,
      validate,
      root: false,
      global,
    });
    if (validate) {
      const result = rule.validate();
      if (!result.success) {
        throw new Error(`Invalid frontmatter in ${relativePath}: ${result.error.message}`);
      }
    }
    return rule;
  }

  static fromRulesyncRule({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
    global = false,
  }: ToolRuleFromRulesyncRuleParams): AntigravityCliRule {
    const paths = this.getSettablePaths({ global });
    const params = this.buildToolRuleParamsDefault({
      outputRoot,
      rulesyncRule,
      validate,
      rootPath: paths.root,
      nonRootPath: paths.nonRoot,
    });
    if (params.root) {
      return new AntigravityCliRule({ ...params, global });
    }

    // Non-root rules live in a `rules/` directory, where a file without a
    // valid `trigger` is discarded, so derive it the same way the IDE does for
    // its non-root rules (a plain rule becomes `always_on`).
    const rulesyncFrontmatter = rulesyncRule.getFrontmatter();
    const triggerFrontmatter = toTriggerToolFrontmatter({
      strategies: STRATEGIES,
      stored: rulesyncFrontmatter.antigravity,
      rulesyncFrontmatter,
    });

    // A subproject-scoped rule goes to the project-root `.agents/rules/` as a
    // rule limited to that subproject (project scope only). Every non-root rule
    // gets the file name the IDE writes too, flattened because Antigravity
    // scans `.agents/rules/` and `~/.gemini/config/rules/` flat.
    const subprojectPath = resolveAntigravitySubprojectPath({ rulesyncRule, global });
    const frontmatter =
      subprojectPath === undefined
        ? triggerFrontmatter
        : scopeAntigravityFrontmatterToSubproject({
            frontmatter: triggerFrontmatter,
            subprojectPath,
            globsIncludeSubproject: isAntigravitySubprojectPathDerived(rulesyncRule),
            rulePath: rulesyncRule.getRelativePathFromCwd(),
          });
    return new AntigravityCliRule({
      ...params,
      relativeFilePath: toAntigravityRuleFileName({
        relativeFilePath: params.relativeFilePath,
        subprojectPath,
        global,
      }),
      fileContent: stringifyFrontmatter(rulesyncRule.getBody(), frontmatter),
      global,
    });
  }

  toRulesyncRule(): RulesyncRule {
    if (this.root) {
      return this.toRulesyncRuleDefault();
    }

    const { frontmatter, body } = this.parseNonRootContent();
    const rulesyncData = toTriggerRulesyncData({
      strategies: STRATEGIES,
      key: "antigravity",
      frontmatter,
    });
    warnOnImportedGlobsWithoutPattern({
      toolName: "Antigravity",
      field: "globs",
      value: triggerReadsGlobs(frontmatter.trigger) ? frontmatter.globs : undefined,
      globs: rulesyncData.globs,
      filePath: this.getFilePath(),
    });

    // A nested rule carries its directory back the same way the IDE's does.
    const subprojectPath = this.global
      ? undefined
      : extractAntigravitySubprojectPath(this.getRelativeDirPath())?.subprojectPath;

    return new RulesyncRule({
      outputRoot: process.cwd(),
      relativeDirPath: RulesyncRule.getSettablePaths().recommended.relativeDirPath,
      relativeFilePath: this.getRelativeFilePath(),
      frontmatter: {
        root: false,
        targets: subprojectPath === undefined ? ["*"] : [...ANTIGRAVITY_NESTED_RULE_TARGETS],
        ...(subprojectPath === undefined
          ? rulesyncData
          : toSubprojectRelativeGlobs(rulesyncData, subprojectPath)),
        ...(subprojectPath !== undefined && { agentsmd: { subprojectPath } }),
      },
      body,
    });
  }

  /**
   * The legacy `.agents/rules/` folders of project subdirectories, which
   * Antigravity no longer loads, imported back as directory-scoped rules so
   * the next generate moves them into the project-root `.agents/rules/`.
   * @see https://antigravity.google/docs/rules
   */
  static getNestedFilePatterns(): ToolRuleNestedFilePatterns {
    return getAntigravityNestedFilePatterns();
  }

  /**
   * Skip a stale nested `.agents/rules/<dir>/*.md` whose flattened file exists.
   * @see getAntigravityNestedProjectRuleSkipWarning
   */
  static getNonRootImportSkipWarning(params: {
    relativeFilePath: string;
    nonRootRelativeDirPath: string;
    scannedRelativeFilePaths: string[];
  }): string | undefined {
    return getAntigravityNestedProjectRuleSkipWarning(params);
  }

  validate() {
    // Root rules (`AGENTS.md` / `GEMINI.md`) are plain markdown without
    // frontmatter requirements; non-root rules need Antigravity trigger
    // frontmatter.
    if (this.root) {
      return { success: true as const, error: null };
    }
    try {
      const { frontmatter } = this.parseNonRootContent();
      const result = v.safeParse(AntigravityRuleFrontmatterSchema, frontmatter);
      if (!result.success) {
        return { success: false as const, error: new Error(formatError(result.error)) };
      }
    } catch (error) {
      return {
        success: false as const,
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
    return { success: true as const, error: null };
  }

  /**
   * `~/.gemini/config/rules/` is shared with the Antigravity IDE and holds
   * global rules the user created outside rulesync, which cannot be told apart
   * from generated ones, so the orphan sweep never removes files there.
   */
  override isDeletable(): boolean {
    return !this.global || this.root;
  }

  private parseNonRootContent(): {
    frontmatter: AntigravityRuleFrontmatter;
    body: string;
  } {
    const { frontmatter, body } = parseFrontmatter(this.getFileContent(), this.getFilePath());
    return { frontmatter: frontmatter as AntigravityRuleFrontmatter, body };
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolRuleForDeletionParams): AntigravityCliRule {
    const paths = this.getSettablePaths({ global });
    const isRoot =
      relativeFilePath === paths.root.relativeFilePath &&
      relativeDirPath === paths.root.relativeDirPath;

    return new AntigravityCliRule({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      root: isRoot,
      global,
    });
  }

  protected static override readonly toolTarget = "antigravity-cli";
}
