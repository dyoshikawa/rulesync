import { join, relative } from "node:path";

import { QODER_DIR, QODER_RULE_FILE_NAME } from "../../constants/qoder-paths.js";
import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { splitBraceAwareList } from "../../utils/brace-aware-list.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import {
  filterOutPathsInGitIgnoredDirectories,
  findFilesByGlobs,
  readFileContent,
  toPosixPath,
} from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import { warnWithFallback } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import { warnOnImportedGlobsWithoutPattern } from "./imported-globs.js";
import { nestedScanExclusionGlobs } from "./nested-scan-exclusions.js";
import {
  buildOutputStyleFrontmatter,
  getOutputStyleRuleOptionWarnings,
  isDirectMarkdownChild,
  isOutputStyleChannel,
  resolveTopLevelOutputStyleStem,
} from "./output-style-paths.js";
import { extractRulesDirSubprojectPath } from "./rules-dir-subproject-path.js";
import { RulesyncRule, RulesyncRuleFrontmatter } from "./rulesync-rule.js";
import {
  ToolRule,
  ToolRuleBuildLocalRootFileParams,
  ToolRuleExtraFixedFile,
  ToolRuleForDeletionParams,
  ToolRuleFromFileParams,
  ToolRuleFromRulesyncRuleParams,
  ToolRuleNestedFilePatterns,
  ToolRuleParams,
  ToolRuleSettablePaths,
} from "./tool-rule.js";

/**
 * Frontmatter of a Qoder topic rule (`.qoder/rules/*.md`). `trigger` accepts
 * the four documented activation modes; the schema stays loose (any string,
 * unknown keys kept) for forward compatibility. `alwaysApply` and `paths` are
 * the documented compatibility spellings of `trigger: always_on` / `manual`
 * and `trigger: glob` + `glob`; they are read on import but never written.
 *
 * @see https://docs.qoder.com/en/cli/04-extending-qoder-cli/memory
 */
const QoderRuleFrontmatterSchema = v.looseObject({
  trigger: v.optional(v.string()),
  alwaysApply: v.optional(v.boolean()),
  description: v.optional(v.string()),
  glob: v.optional(v.union([v.string(), v.array(v.string())])),
  paths: v.optional(v.union([v.string(), v.array(v.string())])),
});

export type QoderRuleFrontmatter = v.InferOutput<typeof QoderRuleFrontmatterSchema>;

export type QoderRuleParams = Omit<ToolRuleParams, "fileContent"> & {
  frontmatter: QoderRuleFrontmatter;
  body: string;
  /**
   * Marks a custom output style (`.qoder/output-styles/<name>.md`, opted into
   * with `qoder.channel: output-style`) instead of a topic rule.
   */
  outputStyle?: boolean;
};

export type QoderRuleSettablePaths = Omit<ToolRuleSettablePaths, "root" | "nonRoot"> & {
  root: {
    relativeDirPath: string;
    relativeFilePath: string;
  };
  nonRoot: {
    relativeDirPath: string;
  };
};

/**
 * Globs that match every file. On a rule they mean "always on", which is the
 * default activation, so they never become a `trigger: glob` rule.
 */
const UNIVERSAL_GLOBS = new Set(["**/*", "*", "**"]);

/**
 * Activation modes that the trigger inference reproduces from `globs` alone.
 * Any other mode is kept in the `qoder` section so it survives a round trip.
 */
const INFERABLE_TRIGGERS = new Set(["always_on", "glob"]);

/**
 * The file-name glob `getExtraFixedFiles` returns for the output-styles
 * directory, so import enumerates every style in it (never deletion: the
 * directory also holds hand-written styles).
 */
const OUTPUT_STYLE_FILE_GLOB = "*.md";

/**
 * The targets that write Qoder files from the `qoder` frontmatter section:
 * `qoder` and its China-region variant `qodercn`.
 */
const QODER_FAMILY_TOOL_TARGETS: readonly ToolTarget[] = ["qoder", "qodercn"];

/**
 * The subproject directory a nested rule is scoped to, as a POSIX path without
 * a leading `./` or trailing `/`, or `undefined` for the project root.
 */
function normalizeSubprojectPath(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const normalized = toPosixPath(value)
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
  return normalized === "" || normalized === "." ? undefined : normalized;
}

/**
 * Whether a normalized subproject path climbs out of the project with a `..`
 * segment or is absolute (POSIX `/...` or a Windows drive such as `C:`), which
 * cannot become a folder of `.qoder/rules/`.
 */
function isUnsafeSubprojectPath(subprojectPath: string): boolean {
  return (
    subprojectPath.startsWith("/") ||
    /^[A-Za-z]:/.test(subprojectPath) ||
    subprojectPath.split("/").includes("..")
  );
}

/**
 * Qoder CLI's fixed injection limits (UTF-8 bytes per file): content over a
 * limit is truncated, and the model is told to `Read` the rest.
 * @see https://docs.qoder.com/cli/memory
 */
const QODER_AGENTS_MD_MAX_BYTES = 24 * 1024;
const QODER_RULE_MAX_BYTES = 8 * 1024;

/**
 * Whether `glob` names the subproject directory itself (`<subprojectPath>`,
 * `./<subprojectPath>/`, ...), which covers the whole subproject.
 */
function isSubprojectDirectoryGlob({
  glob,
  subprojectPath,
}: {
  glob: string;
  subprojectPath: string;
}): boolean {
  return glob.replace(/^(\.\/)+/, "").replace(/\/+$/, "") === subprojectPath;
}

/**
 * Rewrite a glob of a legacy `<subprojectPath>/.qoder/rules/` file, which was
 * relative to the subproject, to a project-relative one, used on import. The glob is
 * prefixed as written, not normalized: `posix.join` would resolve a `../`
 * segment and change what the glob matches.
 */
function toProjectRelativeGlob({
  glob,
  subprojectPath,
}: {
  glob: string;
  subprojectPath: string;
}): string {
  const negated = glob.startsWith("!");
  const pattern = (negated ? glob.slice(1) : glob).replace(/^(\.\/|\/)+/, "");
  return `${negated ? "!" : ""}${subprojectPath}/${pattern}`;
}

function normalizeGlobList(value: string | string[] | undefined): string[] {
  if (value === undefined) {
    return [];
  }
  const list = typeof value === "string" ? splitBraceAwareList(value) : value;
  return list.map((glob) => glob.trim()).filter((glob) => glob !== "");
}

/**
 * The activation mode a Qoder rule file declares, resolving the compatibility
 * spellings the way Qoder does: `trigger` wins over `alwaysApply`, and bare
 * `glob` / `paths` scope the rule to matching files. Qoder documents
 * `alwaysApply: false` as equivalent to `trigger: manual` (unlike Cursor, a
 * description or globs next to it do not change the mode).
 */
function resolveTrigger(frontmatter: QoderRuleFrontmatter): string {
  if (frontmatter.trigger !== undefined) {
    return frontmatter.trigger;
  }
  if (frontmatter.alwaysApply === true) {
    return "always_on";
  }
  if (frontmatter.alwaysApply === false) {
    return "manual";
  }
  if (normalizeGlobList(frontmatter.glob ?? frontmatter.paths).length > 0) {
    return "glob";
  }
  return "always_on";
}

/** Warns about glob text without a glob in a rule that states no mode: it reads as always on. */
function warnOnGlobTextWithoutMode({
  frontmatter,
  filePath,
}: {
  frontmatter: QoderRuleFrontmatter;
  filePath: string;
}): void {
  if (frontmatter.trigger !== undefined || frontmatter.alwaysApply !== undefined) {
    return;
  }
  const value = frontmatter.glob ?? frontmatter.paths;
  warnOnImportedGlobsWithoutPattern({
    toolName: "Qoder",
    field: frontmatter.glob === undefined ? "paths" : "glob",
    value,
    globs: normalizeGlobList(value),
    filePath,
  });
}

/**
 * Rule generator for Qoder.
 *
 * - Project scope: the root rule is the project-root `AGENTS.md` (plain
 *   Markdown); non-root rules are one file per rule under `.qoder/rules/`
 *   with `trigger` frontmatter.
 * - Global scope: `~/.qoder/AGENTS.md` and `~/.qoder/rules/*.md` (the
 *   `qodercn` subclass swaps `~/.qoder/` for `~/.qoder-cn/` through
 *   {@link QoderRule.globalConfigDir}).
 *
 * Trigger inference, when the rule has no `qoder.trigger`:
 * - specific (non-universal) globs → `trigger: glob` + `glob: [...]`
 * - no globs or a universal glob → `trigger: always_on`
 *
 * A `qoder.trigger` (for example `model_decision` or `manual`) always takes
 * precedence and round-trips through import.
 *
 * Qoder (CLI 1.1.106 and later) discovers project rules only under the
 * project-root `.qoder/rules/` (read recursively) and matches their globs
 * relative to the project root. A non-root rule carrying
 * `agentsmd.subprojectPath` is therefore written to
 * `.qoder/rules/<dir>/<name>.md` (project scope only) with its
 * project-relative `globs` kept; a rule that would otherwise be always on is
 * scoped to `<dir>/**`. Legacy `<dir>/.qoder/rules/` files, which earlier
 * rulesync versions wrote and Qoder no longer loads, are still imported
 * through `getNestedFilePatterns` (with a warning) so the next generate
 * moves them to the root.
 *
 * A non-root rule with `qoder.channel: output-style` becomes a custom output
 * style instead, `.qoder/output-styles/<rule file name>.md` (both scopes),
 * with the rule's `description` and optional `qoder.name` as the style's
 * `description` / `name` frontmatter.
 *
 * @see https://docs.qoder.com/en/cli/04-extending-qoder-cli/memory
 * @see https://docs.qoder.com/cli/output-styles
 */
export class QoderRule extends ToolRule {
  /**
   * The user-level config directory (relative to the home directory). The
   * project tree is always `.qoder/`; Qoder CN reads `~/.qoder-cn/` instead.
   */
  protected static readonly globalConfigDir: string = QODER_DIR;

  /** The config directory of the given scope, relative to the output root. */
  private static configDir(global: boolean): string {
    return global ? this.globalConfigDir : QODER_DIR;
  }

  /** The topic-rules directory of the given scope. */
  private static rulesDir(global: boolean): string {
    return join(this.configDir(global), "rules");
  }

  /** The custom output-styles directory of the given scope. */
  private static outputStylesDir(global: boolean): string {
    return join(this.configDir(global), "output-styles");
  }

  /**
   * Whether `relativeDirPath` is a topic-rules directory of either scope.
   * Deletion is not told the scope, so both spellings count.
   */
  private static isRulesDir(relativeDirPath: string | undefined): boolean {
    return relativeDirPath === this.rulesDir(false) || relativeDirPath === this.rulesDir(true);
  }

  /**
   * Build this tool's separate personal local-root file (`localRootMode:
   * "separate-local-file"`), for generation and import. See
   * {@link ToolRuleBuildLocalRootFileParams}.
   */
  static buildLocalRootFile({
    outputRoot,
    fileName,
    body,
    relativeDirPath,
    localRoot,
  }: ToolRuleBuildLocalRootFileParams): ToolRule {
    // `AGENTS.local.md` sits next to the project-root `AGENTS.md` Qoder reads,
    // not under `.qoder/`, and is plain markdown with no trigger frontmatter.
    return new this({
      outputRoot,
      relativeDirPath: relativeDirPath ?? ".",
      relativeFilePath: fileName,
      frontmatter: {},
      body,
      validate: true,
      root: true,
      localRoot,
    });
  }

  private readonly frontmatter: QoderRuleFrontmatter;
  private readonly body: string;
  private readonly outputStyle: boolean;

  constructor({ frontmatter, body, outputStyle = false, ...rest }: QoderRuleParams) {
    if (rest.validate) {
      const result = v.safeParse(QoderRuleFrontmatterSchema, frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
      // The root AGENTS.md is plain Markdown; topic rules carry frontmatter,
      // and so does an output style unless it has none to carry.
      fileContent:
        rest.root || (outputStyle && Object.keys(frontmatter).length === 0)
          ? body
          : stringifyFrontmatter(body, frontmatter),
    });

    this.frontmatter = frontmatter;
    this.body = body;
    this.outputStyle = outputStyle;
  }

  /**
   * Whether the given path is a custom output style: a direct `.md` child of
   * the output-styles directory, at either scope (deletion is not told the
   * scope, so both spellings count).
   */
  private static isOutputStylePath({
    relativeDirPath,
    relativeFilePath,
  }: {
    relativeDirPath: string | undefined;
    relativeFilePath: string;
  }): boolean {
    return [false, true].some((global) =>
      isDirectMarkdownChild({
        outputStylesDirPath: this.outputStylesDir(global),
        relativeDirPath,
        relativeFilePath,
      }),
    );
  }

  /** See {@link getOutputStyleRuleOptionWarnings}. */
  static getRuleOptionWarnings(rules: RulesyncRule[]): string[] {
    return getOutputStyleRuleOptionWarnings({
      rules,
      sectionKey: "qoder",
      toolTarget: this.toolTarget,
      // `qoder` and `qodercn` both read the `qoder` section and write the same
      // output style, so targeting both of them is not "other tools".
      outputStyleTargets: QODER_FAMILY_TOOL_TARGETS,
      isTargetedByRulesyncRule: (rule) => this.isTargetedByRulesyncRule(rule),
    });
  }

  /** Whether a rule opts into the `output-style` channel (non-root only). */
  private static isOutputStyleRule(rulesyncRule: RulesyncRule): boolean {
    const frontmatter = rulesyncRule.getFrontmatter();
    return isOutputStyleChannel({ root: frontmatter.root, channel: frontmatter.qoder?.channel });
  }

  /**
   * The output-styles directory, enumerated for import only: it also holds
   * styles users write by hand (including personal ones in
   * `~/.qoder/output-styles/`) that rulesync cannot tell from its own, so
   * `--delete` leaves it alone.
   */
  static getExtraFixedFiles({
    global = false,
  }: { global?: boolean } = {}): ToolRuleExtraFixedFile[] {
    return [
      {
        relativeDirPath: this.outputStylesDir(global),
        relativeFilePath: OUTPUT_STYLE_FILE_GLOB,
        importOnly: true,
      },
    ];
  }

  /** Qoder loads output styles itself; they are not rules to reference. */
  override isExcludedFromRootReferences(): boolean {
    return this.outputStyle;
  }

  static getSettablePaths({
    global = false,
  }: {
    global?: boolean;
  } = {}): QoderRuleSettablePaths {
    return {
      root: {
        // The project file sits at the project root; the user file sits inside
        // `~/.qoder/` (`~/.qoder-cn/` for Qoder CN), which the processor
        // reaches by supplying the home directory as outputRoot.
        relativeDirPath: global ? join(this.globalConfigDir, ".") : ".",
        relativeFilePath: QODER_RULE_FILE_NAME,
      },
      nonRoot: {
        relativeDirPath: this.rulesDir(global),
      },
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolRuleFromFileParams): Promise<QoderRule> {
    const paths = this.getSettablePaths({ global });
    if (this.isOutputStylePath({ relativeDirPath, relativeFilePath })) {
      const outputStylesDirPath = this.outputStylesDir(global);
      const filePath = join(outputRoot, outputStylesDirPath, relativeFilePath);
      const { frontmatter, body } = parseFrontmatter(await readFileContent(filePath), filePath);
      return new this({
        outputRoot,
        relativeDirPath: outputStylesDirPath,
        relativeFilePath,
        frontmatter,
        body: body.trim(),
        validate,
        root: false,
        outputStyle: true,
      });
    }
    // A file discovered by `getNestedFilePatterns` arrives as its own directory
    // plus its basename; it is re-split into the subproject's rules directory
    // and the path inside it, matching how the root `.qoder/rules/` is read.
    // Checked first: the root dispatch below reads every other directory as a
    // root-file location.
    const nested =
      relativeDirPath === undefined || global
        ? undefined
        : extractRulesDirSubprojectPath({ relativeDirPath, toolDir: QODER_DIR });
    if (nested) {
      warnWithFallback(
        undefined,
        `Qoder rule ${quoteForLog(toPosixPath(join(relativeDirPath ?? ".", relativeFilePath)))} sits in a subdirectory's .qoder/rules/, which Qoder no longer loads (it reads project rules only from the root .qoder/rules/). It is imported with agentsmd.subprojectPath ${quoteForLog(nested.subprojectPath)}; the next generate writes it under ${quoteForLog(`.qoder/rules/${nested.subprojectPath}/`)}, so delete the old file afterwards.`,
      );
      return this.fromTopicRuleFile({
        outputRoot,
        relativeDirPath: join(nested.subprojectPath, this.rulesDir(false)),
        relativeFilePath: join(nested.innerDirPath, relativeFilePath),
        validate,
      });
    }

    // Dispatch on the directory the processor resolved, not on the file name:
    // a topic rule named `AGENTS.md` inside `.qoder/rules/` must not be misread
    // as the root file. Fall back to the file name when the caller omits it.
    const isRoot =
      relativeDirPath !== undefined
        ? relativeDirPath !== paths.nonRoot.relativeDirPath
        : relativeFilePath === paths.root.relativeFilePath;

    if (isRoot) {
      const rootDirPath = relativeDirPath ?? paths.root.relativeDirPath;
      const fileContent = await readFileContent(
        join(outputRoot, rootDirPath, paths.root.relativeFilePath),
      );
      return new this({
        outputRoot,
        relativeDirPath: rootDirPath,
        relativeFilePath: paths.root.relativeFilePath,
        frontmatter: {},
        body: fileContent.trim(),
        validate,
        root: true,
      });
    }

    return this.fromTopicRuleFile({
      outputRoot,
      relativeDirPath: paths.nonRoot.relativeDirPath,
      relativeFilePath,
      validate,
    });
  }

  /** Read a topic rule from a `.qoder/rules/` directory (root or nested). */
  private static async fromTopicRuleFile({
    outputRoot,
    relativeDirPath,
    relativeFilePath,
    validate,
  }: {
    outputRoot: string;
    relativeDirPath: string;
    relativeFilePath: string;
    validate: boolean;
  }): Promise<QoderRule> {
    const filePath = join(outputRoot, relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body } = parseFrontmatter(fileContent, filePath);

    const result = v.safeParse(QoderRuleFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: result.data,
      body: body.trim(),
      validate,
      root: false,
    });
  }

  static fromRulesyncRule({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
    global = false,
  }: ToolRuleFromRulesyncRuleParams): QoderRule {
    const rulesyncFrontmatter = rulesyncRule.getFrontmatter();
    const root = rulesyncFrontmatter.root ?? false;
    const paths = this.getSettablePaths({ global });
    const body = rulesyncRule.getBody();

    if (this.isOutputStyleRule(rulesyncRule)) {
      return this.buildOutputStyle({ outputRoot, rulesyncRule, validate, global });
    }

    if (root) {
      // Qoder's limit applies to project `AGENTS.md` files only.
      if (!global) {
        this.warnIfOverLimit({
          content: body,
          limit: QODER_AGENTS_MD_MAX_BYTES,
          label: `Root rule ${quoteForLog(rulesyncRule.getRelativeFilePath())} (written to ${quoteForLog(paths.root.relativeFilePath)})`,
        });
      }
      return new this({
        outputRoot,
        relativeDirPath: paths.root.relativeDirPath,
        relativeFilePath: paths.root.relativeFilePath,
        frontmatter: {},
        body,
        validate,
        root: true,
      });
    }

    // Qoder reads project rules only from the root `.qoder/rules/` (recursively),
    // so a directory-scoped rule goes to a subfolder named after its directory
    // there. Project scope only: there is no workspace tree in global scope.
    const subprojectPath = global
      ? undefined
      : this.resolveSubprojectPath({
          subprojectPath: rulesyncFrontmatter.agentsmd?.subprojectPath,
          relativeFilePath: rulesyncRule.getRelativeFilePath(),
        });
    const relativeFilePath =
      subprojectPath !== undefined
        ? join(subprojectPath, rulesyncRule.getRelativeFilePath())
        : rulesyncRule.getRelativeFilePath();

    const rule = new this({
      outputRoot,
      relativeDirPath: paths.nonRoot.relativeDirPath,
      relativeFilePath,
      frontmatter: QoderRule.buildFrontmatter({
        rulesyncFrontmatter,
        relativeFilePath: rulesyncRule.getRelativeFilePath(),
        subprojectPath,
      }),
      body,
      validate,
      root: false,
    });
    // Measured on the whole written file, frontmatter included, so it may warn
    // slightly before Qoder actually truncates the rule.
    this.warnIfOverLimit({
      content: rule.getFileContent(),
      limit: QODER_RULE_MAX_BYTES,
      label: `Rule ${quoteForLog(rulesyncRule.getRelativeFilePath())}`,
    });
    return rule;
  }

  /**
   * Write an `output-style` rule as `.qoder/output-styles/<name>.md`. The file
   * name is the rule's own, so a rule nested under `.rulesync/rules/` is
   * refused: Qoder reads only the files directly in `output-styles/`.
   */
  private static buildOutputStyle({
    outputRoot,
    rulesyncRule,
    validate,
    global,
  }: {
    outputRoot: string;
    rulesyncRule: RulesyncRule;
    validate: boolean;
    global: boolean;
  }): QoderRule {
    const { description, qoder } = rulesyncRule.getFrontmatter();
    const sourcePath = rulesyncRule.getRelativeFilePath();
    const stem = resolveTopLevelOutputStyleStem({
      sourcePath,
      message: `Rule '${sourcePath}' sets qoder.channel: output-style but is nested in a subdirectory: Qoder reads only the files directly in .qoder/output-styles/, so move it to the top of ${RULESYNC_RULES_RELATIVE_DIR_PATH}.`,
    });
    return new this({
      outputRoot,
      relativeDirPath: this.outputStylesDir(global),
      relativeFilePath: `${stem}.md`,
      frontmatter: buildOutputStyleFrontmatter({ name: qoder?.name, description }),
      body: rulesyncRule.getBody(),
      validate,
      root: false,
      outputStyle: true,
    });
  }

  private static buildFrontmatter({
    rulesyncFrontmatter,
    relativeFilePath,
    subprojectPath,
  }: {
    rulesyncFrontmatter: RulesyncRuleFrontmatter;
    relativeFilePath: string;
    subprojectPath?: string;
  }): QoderRuleFrontmatter {
    const {
      trigger: storedTrigger,
      glob: storedGlob,
      // Output-style keys, never written to a topic rule.
      channel: _channel,
      name: _name,
      ...section
    } = rulesyncFrontmatter.qoder ?? {};
    // `qoder.glob` is Qoder's own value and is written verbatim; canonical
    // `globs` are project-relative, as Qoder matches them, and are scoped to a
    // directory-scoped rule's directory when they would match everything.
    const sourceGlobs =
      storedGlob !== undefined
        ? normalizeGlobList(storedGlob)
        : QoderRule.scopeGlobsToSubproject({
            globs: normalizeGlobList(rulesyncFrontmatter.globs),
            subprojectPath,
          });
    // A universal glob next to specific ones still matches every file, so the
    // rule is always on. A negation narrows it, which only a glob list can
    // express, so the list is then kept whole, universal glob included.
    const coversEverything =
      sourceGlobs.some((glob) => UNIVERSAL_GLOBS.has(glob)) &&
      !sourceGlobs.some((glob) => glob.startsWith("!"));
    const specificGlobs = coversEverything ? [] : sourceGlobs;
    let trigger = storedTrigger ?? (specificGlobs.length > 0 ? "glob" : "always_on");
    const description = section.description ?? rulesyncFrontmatter.description;

    // Qoder never injects a `glob` rule without a valid `glob`, nor a
    // `model_decision` rule without a description.
    if (trigger === "glob" && specificGlobs.length === 0) {
      warnWithFallback(
        undefined,
        coversEverything
          ? `Rule ${quoteForLog(relativeFilePath)} sets qoder.trigger "glob", but its globs include a match-everything glob, so the rule applies to every file. Writing it as "always_on" instead; remove the match-everything glob to scope it.`
          : `Rule ${quoteForLog(relativeFilePath)} sets qoder.trigger "glob" without specific globs, which Qoder would never apply. Writing it as "always_on" instead; add specific globs (or qoder.glob) to scope it.`,
      );
      trigger = "always_on";
    }
    if (trigger === "model_decision" && (description === undefined || description === "")) {
      warnWithFallback(
        undefined,
        `Rule ${quoteForLog(relativeFilePath)} sets qoder.trigger "model_decision" without a description, so Qoder will not apply it. Add a description.`,
      );
    }

    return {
      ...section,
      trigger,
      ...(trigger === "glob" && specificGlobs.length > 0 && { glob: specificGlobs }),
      ...(description !== undefined && description !== "" && { description }),
    };
  }

  /**
   * Scope a directory-scoped rule's project-relative globs to `subprojectPath`.
   * Its file sits in the root `.qoder/rules/`, where Qoder matches globs
   * relative to the project root, so specific globs are kept as written. A
   * match-everything glob, the bare subproject directory, or no glob at all
   * becomes `<subprojectPath>/**`, so the rule applies only inside that
   * directory instead of to every file.
   */
  private static scopeGlobsToSubproject({
    globs,
    subprojectPath,
  }: {
    globs: string[];
    subprojectPath: string | undefined;
  }): string[] {
    if (subprojectPath === undefined) {
      return globs;
    }
    const directoryGlob = `${subprojectPath}/**`;
    const scoped = globs.map((glob) =>
      UNIVERSAL_GLOBS.has(glob) || isSubprojectDirectoryGlob({ glob, subprojectPath })
        ? directoryGlob
        : glob,
    );
    const unique = [...new Set(scoped)];
    // Negations only narrow a match, so a list of nothing but negations would
    // match no file; scope it to the directory first.
    return unique.every((glob) => glob.startsWith("!")) ? [directoryGlob, ...unique] : unique;
  }

  /**
   * The normalized `agentsmd.subprojectPath` of a rule, or `undefined` for none.
   * A path with a `..` segment would put the rule outside `.qoder/rules/`, so
   * it is ignored with a warning and the rule is written as a project-wide one.
   */
  private static resolveSubprojectPath({
    subprojectPath,
    relativeFilePath,
  }: {
    subprojectPath: string | undefined;
    relativeFilePath: string;
  }): string | undefined {
    const normalized = normalizeSubprojectPath(subprojectPath);
    if (normalized !== undefined && isUnsafeSubprojectPath(normalized)) {
      warnWithFallback(
        undefined,
        `Rule ${quoteForLog(relativeFilePath)} sets agentsmd.subprojectPath ${quoteForLog(subprojectPath ?? normalized)}, which leaves the project, so it is ignored and the rule is written to .qoder/rules/ without a directory scope.`,
      );
      return undefined;
    }
    return normalized;
  }

  toRulesyncRule(): RulesyncRule {
    if (this.isRoot()) {
      return this.toRulesyncRuleDefault();
    }
    if (this.outputStyle) {
      // The style's `name` / `description` map back onto `qoder.name` /
      // `description`, and the file keeps its own name, so generate writes it
      // back to the same path.
      const { name, description } = this.frontmatter;
      return new RulesyncRule({
        outputRoot: this.getOutputRoot(),
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: this.getRelativeFilePath(),
        frontmatter: {
          root: false,
          targets: [(this.constructor as typeof QoderRule).toolTarget],
          ...(typeof description === "string" && { description }),
          qoder: {
            channel: "output-style",
            ...(typeof name === "string" && name.trim() !== "" && { name }),
          },
        },
        body: this.body,
        validate: true,
      });
    }

    const trigger = resolveTrigger(this.frontmatter);
    const {
      trigger: _trigger,
      alwaysApply: _alwaysApply,
      description,
      glob,
      paths,
      ...unmapped
    } = this.frontmatter;
    // A nested rule's globs are relative to its subproject; canonical `globs`
    // are project-relative, so the subproject is put back in front.
    const subprojectPath = extractRulesDirSubprojectPath({
      relativeDirPath: this.getRelativeDirPath(),
      toolDir: QODER_DIR,
    })?.subprojectPath;
    const fileGlobs = normalizeGlobList(glob ?? paths).map((fileGlob) =>
      subprojectPath === undefined
        ? fileGlob
        : toProjectRelativeGlob({ glob: fileGlob, subprojectPath }),
    );
    warnOnGlobTextWithoutMode({ frontmatter: this.frontmatter, filePath: this.getFilePath() });
    const globs = trigger === "glob" ? fileGlobs : trigger === "always_on" ? ["**/*"] : [];
    // Keep the mode when inference from `globs` would not reproduce it: a
    // non-inferable mode, or a `glob` rule whose glob list is empty.
    const keepTrigger =
      !INFERABLE_TRIGGERS.has(trigger) || (trigger === "glob" && fileGlobs.length === 0);
    const section = { ...unmapped, ...(keepTrigger && { trigger }) };
    if (trigger === "glob" && fileGlobs.length === 0) {
      warnWithFallback(
        undefined,
        `Qoder rule ${quoteForLog(this.getRelativeFilePath())} has trigger "glob" without a glob list, so Qoder never applies it. It is imported with qoder.trigger "glob", which the next generate writes as "always_on"; add globs, or set qoder.trigger to "manual" to keep it inactive.`,
      );
    }

    // A nested rule carries its directory back through `agentsmd.subprojectPath`
    // and targets this target only, so the next generate neither surprises other
    // tools with new nested files nor folds it into their root files. An
    // always-on rule keeps `**/*` rather than a directory glob, which would
    // turn it into a file-scoped one.

    const rulesyncFrontmatter: RulesyncRuleFrontmatter = {
      targets:
        subprojectPath === undefined ? ["*"] : [(this.constructor as typeof QoderRule).toolTarget],
      root: false,
      description,
      globs,
      ...(subprojectPath !== undefined && { agentsmd: { subprojectPath } }),
      ...(Object.keys(section).length > 0 && { qoder: section }),
    };

    return new RulesyncRule({
      outputRoot: this.getOutputRoot(),
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: this.getRelativeFilePath(),
      validate: true,
    });
  }

  validate(): ValidationResult {
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: QoderRuleFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  getFrontmatter(): QoderRuleFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolRuleForDeletionParams): QoderRule {
    const outputStyle = this.isOutputStylePath({ relativeDirPath, relativeFilePath });
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: {},
      body: "",
      validate: false,
      root:
        !outputStyle &&
        !this.isRulesDir(relativeDirPath) &&
        relativeFilePath === QODER_RULE_FILE_NAME,
      outputStyle,
    });
  }

  /**
   * Warn when generated content is over one of Qoder's injection limits, past
   * which Qoder truncates it.
   */
  private static warnIfOverLimit({
    content,
    limit,
    label,
  }: {
    content: string;
    limit: number;
    label: string;
  }): void {
    const size = Buffer.byteLength(content, "utf8");
    if (size > limit) {
      warnWithFallback(
        undefined,
        `${label} is ${size} bytes, over Qoder's ${limit / 1024} KiB per-file limit; Qoder truncates it and the model has to read the rest on demand. Split it into smaller rules.`,
      );
    }
  }

  /**
   * Generate-time warning about legacy `<dir>/.qoder/rules/` files: Qoder no
   * longer loads them and `generate --delete` does not sweep them (they sit
   * outside the rulesync-owned root `.qoder/rules/`). Found with the same scan
   * import uses; project scope only. `generate` runs it once per output root,
   * shared by `qoder` and `qodercn` (see `RulesProcessor.warnForGenerate`).
   */
  static async getGenerateWarnings({
    outputRoot = process.cwd(),
    global = false,
  }: {
    outputRoot?: string;
    global?: boolean;
  }): Promise<string[]> {
    if (global) {
      return [];
    }
    const patterns = this.getNestedFilePatterns();
    const matched = await findFilesByGlobs(patterns.include, {
      cwd: outputRoot,
      type: "file",
      followSymbolicLinks: false,
      ignore: patterns.ignore,
    });
    const filePaths = filterOutPathsInGitIgnoredDirectories({
      rootDir: outputRoot,
      filePaths: matched,
      ownedDirPath: patterns.ownedDirPath,
    })
      .map((filePath) => toPosixPath(relative(outputRoot, filePath)))
      .toSorted();
    if (filePaths.length === 0) {
      return [];
    }
    return [
      `Qoder no longer loads rules from subdirectory .qoder/rules/ folders (only the project-root .qoder/rules/), so these files are ignored: ${filePaths.map(quoteForLog).join(", ")}. Import them with "rulesync import --targets qoder --features rules" to move them under the root .qoder/rules/, then delete them; generate --delete does not remove them.`,
    ];
  }

  /**
   * The `.qoder/rules/` folders of project subdirectories, which earlier
   * rulesync versions wrote for directory-scoped rules. Qoder CLI 1.1.106 and
   * later no longer loads them; they are still imported (with a warning) so
   * the next generate moves them to the root `.qoder/rules/`. The shared nested
   * scan ignores every hidden directory, which would skip `.qoder` itself, so
   * only a `.qoder/rules/` below another hidden directory is ignored here
   * (`extractRulesDirSubprojectPath` rejects one again on import). Import-only,
   * like every other nested scan: these files sit outside the rulesync-owned
   * root `.qoder/rules/`, so `--delete` never sweeps them.
   * @see https://docs.qoder.com/cli/memory
   */
  static getNestedFilePatterns(): ToolRuleNestedFilePatterns {
    const rulesDirPath = `${QODER_DIR}/rules`;
    return {
      include: [`**/${rulesDirPath}/**/*.md`],
      ignore: [
        // The project-root rules directory is read as the `nonRoot` one.
        `${rulesDirPath}/**`,
        `**/.*/**/${rulesDirPath}/**`,
        ...nestedScanExclusionGlobs(),
      ],
      // `rulesync gitignore` ignores `**/.qoder/rules/`, so the gitignore filter
      // stops at `<dir>/.qoder` instead of testing the rules directory itself.
      ownedDirPath: rulesDirPath,
    };
  }

  protected static override readonly toolTarget: ToolTarget = "qoder";
}
