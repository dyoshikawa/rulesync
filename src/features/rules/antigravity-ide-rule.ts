import { join } from "node:path";

import {
  ANTIGRAVITY_IDE_AGENTS_DIR,
  ANTIGRAVITY_IDE_GEMINI_DIR,
  ANTIGRAVITY_IDE_GLOBAL_RULE_FILE_NAME,
  ANTIGRAVITY_IDE_GLOBAL_RULES_SUBDIR,
  ANTIGRAVITY_IDE_RULE_FILE_NAME,
} from "../../constants/antigravity-ide-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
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
  ToolRuleParams,
} from "./tool-rule.js";
import {
  triggerReadsGlobs,
  toTriggerRulesyncData,
  toTriggerToolFrontmatter,
} from "./trigger-rule-strategies.js";

/**
 * Parameters for creating an AntigravityIdeRule instance.
 * Requires frontmatter and body separately instead of combined fileContent.
 */
export type AntigravityIdeRuleParams = Omit<ToolRuleParams, "fileContent"> & {
  frontmatter: AntigravityRuleFrontmatter;
  body: string;
};

export type AntigravityIdeRuleSettablePaths = {
  root: {
    relativeDirPath: string;
    relativeFilePath: string;
  };
  nonRoot: {
    relativeDirPath: string;
  };
};

/**
 * Rule generator for the Google Antigravity IDE (Antigravity 2.0).
 *
 * It reuses the same trigger-strategy frontmatter logic (see
 * `antigravity-rule.ts`) but defaults to the new plural `.agents/rules/`
 * directory and adds global scope (`~/.gemini/GEMINI.md`).
 *
 * - Project scope: every rule is placed as a non-root file in
 *   `.agents/rules/` with Antigravity trigger frontmatter.
 * - Global scope: a plain `~/.gemini/GEMINI.md` root file without
 *   frontmatter, and non-root rules with trigger frontmatter in
 *   `~/.gemini/config/rules/`. Both are shared with the Antigravity CLI, which
 *   writes the same files for the same rules.
 *
 * @see https://antigravity.google/docs/rules
 */
export class AntigravityIdeRule extends ToolRule {
  private readonly frontmatter: AntigravityRuleFrontmatter;
  private readonly body: string;

  constructor({ frontmatter, body, ...rest }: AntigravityIdeRuleParams) {
    if (rest.validate !== false) {
      const result = v.safeParse(AntigravityRuleFrontmatterSchema, frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
      // Root rules are plain markdown (`AGENTS.md` / `GEMINI.md`) unless the
      // target gives them frontmatter (the plugin's `rules/AGENTS.md`);
      // non-root rules carry Antigravity trigger frontmatter.
      fileContent:
        rest.root && Object.keys(frontmatter).length === 0
          ? body
          : stringifyFrontmatter(body, frontmatter),
    });
    this.frontmatter = frontmatter;
    this.body = body;
  }

  /**
   * Frontmatter written on the root rule. The project `AGENTS.md` and the
   * global `GEMINI.md` take none; a subclass whose root rule sits inside a
   * `rules/` directory, where every `.md` needs a `trigger`, overrides it.
   */
  protected static getRootRuleFrontmatter(): AntigravityRuleFrontmatter {
    return {};
  }

  protected static getGlobalRootPath(): {
    relativeDirPath: string;
    relativeFilePath: string;
  } {
    return {
      relativeDirPath: join(ANTIGRAVITY_IDE_GEMINI_DIR, "."),
      relativeFilePath: ANTIGRAVITY_IDE_GLOBAL_RULE_FILE_NAME,
    };
  }

  protected static getProjectRootPath(): {
    relativeDirPath: string;
    relativeFilePath: string;
  } {
    return {
      relativeDirPath: ".",
      relativeFilePath: ANTIGRAVITY_IDE_RULE_FILE_NAME,
    };
  }

  static getSettablePaths({
    global = false,
  }: {
    global?: boolean;
  } = {}): AntigravityIdeRuleSettablePaths {
    if (global) {
      return {
        root: this.getGlobalRootPath(),
        nonRoot: {
          relativeDirPath: join(ANTIGRAVITY_IDE_GEMINI_DIR, ANTIGRAVITY_IDE_GLOBAL_RULES_SUBDIR),
        },
      };
    }
    // Project scope: the root rule is emitted as a plain cross-tool `AGENTS.md`
    // at the project root (read by Antigravity IDE v1.20.3+ in addition to
    // GEMINI.md), and non-root rules go under `.agents/rules/` with trigger
    // frontmatter.
    return {
      root: this.getProjectRootPath(),
      nonRoot: {
        relativeDirPath: join(ANTIGRAVITY_IDE_AGENTS_DIR, "rules"),
      },
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolRuleFromFileParams): Promise<AntigravityIdeRule> {
    const paths = this.getSettablePaths({ global });
    // Root rules (project `AGENTS.md`, global `GEMINI.md`) are plain markdown
    // without Antigravity trigger frontmatter. A non-root file that happens to
    // share the root file's name (e.g. `~/.gemini/config/rules/GEMINI.md`) is
    // not the root rule.
    const isRoot =
      relativeFilePath === paths.root.relativeFilePath &&
      (relativeDirPath === undefined || relativeDirPath === paths.root.relativeDirPath);
    if (isRoot) {
      const rootPath = paths.root;
      const rootFilePath = join(outputRoot, rootPath.relativeDirPath, rootPath.relativeFilePath);
      const rootContent = await readFileContent(rootFilePath);
      const rootFrontmatter = this.getRootRuleFrontmatter();
      // A root rule that takes frontmatter is read with or without it, and
      // only its body is kept: the frontmatter is fixed by the target.
      const rootBody =
        Object.keys(rootFrontmatter).length === 0
          ? rootContent
          : parseFrontmatter(rootContent, rootFilePath).body;
      return new this({
        outputRoot,
        relativeDirPath: rootPath.relativeDirPath,
        relativeFilePath: rootPath.relativeFilePath,
        frontmatter: rootFrontmatter,
        body: rootBody,
        validate,
        root: true,
        global,
      });
    }

    const nonRoot = this.supportsSubprojectRules()
      ? resolveAntigravityNonRootFile({
          relativeDirPath,
          relativeFilePath,
          defaultDirPath: paths.nonRoot.relativeDirPath,
        })
      : { relativeDirPath: paths.nonRoot.relativeDirPath, relativeFilePath };
    if (!global && this.supportsSubprojectRules()) {
      warnAntigravityNestedProjectRule(nonRoot);
    }
    const filePath = join(outputRoot, nonRoot.relativeDirPath, nonRoot.relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body } = parseFrontmatter(fileContent, filePath);

    let parsedFrontmatter: AntigravityRuleFrontmatter;
    if (validate) {
      const result = v.safeParse(AntigravityRuleFrontmatterSchema, frontmatter);
      if (result.success) {
        parsedFrontmatter = result.data;
      } else {
        throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
      }
    } else {
      parsedFrontmatter = frontmatter as AntigravityRuleFrontmatter;
    }

    return new this({
      outputRoot,
      relativeDirPath: nonRoot.relativeDirPath,
      relativeFilePath: nonRoot.relativeFilePath,
      body,
      frontmatter: parsedFrontmatter,
      validate,
      root: false,
      global,
    });
  }

  /**
   * Whether a rule scoped to a subproject is limited to that subproject with
   * globs, and legacy `<subprojectPath>/.agents/rules/` folders are imported.
   * A subclass that writes somewhere other than a project tree (the plugin
   * bundle) turns it off.
   */
  protected static supportsSubprojectRules(): boolean {
    return true;
  }

  /**
   * The legacy `.agents/rules/` folders of project subdirectories, which
   * Antigravity no longer loads, imported back as directory-scoped rules so
   * the next generate moves them into the project-root `.agents/rules/`.
   * @see https://antigravity.google/docs/rules
   */
  static getNestedFilePatterns(): ToolRuleNestedFilePatterns {
    return this.supportsSubprojectRules()
      ? getAntigravityNestedFilePatterns()
      : { include: [], ignore: [] };
  }

  /**
   * Skip a stale nested `.agents/rules/<dir>/*.md` whose flattened file exists
   * (not for the plugin, whose rules directory is not `.agents/rules/`).
   * @see getAntigravityNestedProjectRuleSkipWarning
   */
  static getNonRootImportSkipWarning(params: {
    relativeFilePath: string;
    nonRootRelativeDirPath: string;
    scannedRelativeFilePaths: string[];
  }): string | undefined {
    return getAntigravityNestedProjectRuleSkipWarning(params);
  }

  static fromRulesyncRule({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
    global = false,
  }: ToolRuleFromRulesyncRuleParams): AntigravityIdeRule {
    const paths = this.getSettablePaths({ global });

    // Root rule: emit a plain project `AGENTS.md` or global `GEMINI.md` (no
    // Antigravity trigger frontmatter), mirroring the agentsmd adapter.
    // Non-root rules keep their trigger frontmatter.
    if (rulesyncRule.getFrontmatter().root) {
      const rootPath = paths.root;
      return new this({
        outputRoot,
        relativeDirPath: rootPath.relativeDirPath,
        relativeFilePath: rootPath.relativeFilePath,
        frontmatter: this.getRootRuleFrontmatter(),
        body: rulesyncRule.getBody(),
        validate,
        root: true,
        global,
      });
    }

    const rulesyncFrontmatter = rulesyncRule.getFrontmatter();

    const triggerFrontmatter = toTriggerToolFrontmatter({
      strategies: STRATEGIES,
      stored: rulesyncFrontmatter.antigravity,
      rulesyncFrontmatter,
    });

    // A subproject-scoped rule goes to the project-root `.agents/rules/` as a
    // rule limited to that subproject, under the file name the CLI uses too.
    const subprojectPath = this.supportsSubprojectRules()
      ? resolveAntigravitySubprojectPath({ rulesyncRule, global })
      : undefined;
    const frontmatter =
      subprojectPath === undefined
        ? triggerFrontmatter
        : scopeAntigravityFrontmatterToSubproject({
            frontmatter: triggerFrontmatter,
            subprojectPath,
            globsIncludeSubproject: isAntigravitySubprojectPathDerived(rulesyncRule),
            rulePath: rulesyncRule.getRelativePathFromCwd(),
          });
    // The rules directories are shared with the CLI, so use the name the CLI
    // writes there.
    const relativeFilePath = toAntigravityRuleFileName({
      relativeFilePath: rulesyncRule.getRelativeFilePath(),
      subprojectPath,
      global,
    });

    return new this({
      outputRoot,
      relativeDirPath: paths.nonRoot.relativeDirPath,
      relativeFilePath,
      frontmatter,
      body: rulesyncRule.getBody(),
      validate,
      root: false,
      global,
    });
  }

  toRulesyncRule(): RulesyncRule {
    if (this.root) {
      // The root rule round-trips as a plain root rule; any root frontmatter
      // is target-fixed and dropped.
      return this.toRulesyncRuleDefault({ body: this.body });
    }

    const rulesyncData = toTriggerRulesyncData({
      strategies: STRATEGIES,
      key: "antigravity",
      frontmatter: this.frontmatter,
    });
    warnOnImportedGlobsWithoutPattern({
      toolName: "Antigravity",
      field: "globs",
      value: triggerReadsGlobs(this.frontmatter.trigger) ? this.frontmatter.globs : undefined,
      globs: rulesyncData.globs,
      filePath: this.getFilePath(),
    });
    // A nested rule carries its directory back through `agentsmd.subprojectPath`
    // and targets the two Antigravity tools only, so the next generate neither
    // surprises other tools with new nested files nor folds it into their root
    // files.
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
      body: this.body,
    });
  }

  getBody(): string {
    return this.body;
  }

  getFrontmatter(): AntigravityRuleFrontmatter {
    return this.frontmatter;
  }

  validate(): ValidationResult {
    const result = v.safeParse(AntigravityRuleFrontmatterSchema, this.frontmatter);
    if (!result.success) {
      return { success: false, error: new Error(formatError(result.error)) };
    }
    return { success: true, error: null };
  }

  /**
   * `~/.gemini/config/rules/` is shared with the Antigravity CLI and holds
   * global rules the user created outside rulesync, which cannot be told apart
   * from generated ones, so the orphan sweep never removes files there.
   */
  override isDeletable(): boolean {
    return !this.global || this.root;
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolRuleForDeletionParams): AntigravityIdeRule {
    // The global GEMINI.md and the project-root AGENTS.md are both plain root
    // files; non-root rules live under `.agents/rules/` or
    // `~/.gemini/config/rules/`.
    const rootPath = this.getSettablePaths({ global }).root;
    const isRoot =
      relativeFilePath === rootPath.relativeFilePath &&
      relativeDirPath === rootPath.relativeDirPath;
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: {},
      body: "",
      validate: false,
      root: isRoot,
      global,
    });
  }

  protected static override readonly toolTarget = "antigravity-ide";
}
