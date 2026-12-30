import { join } from "node:path";

import { dump } from "js-yaml";

import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { TRAE_DIR, TRAE_USER_RULES_DIR_PATH } from "../../constants/trae-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { expandBraceAlternations, splitBraceAwareList } from "../../utils/brace-aware-list.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { displayPath, readFileContent } from "../../utils/file.js";
import {
  exceedsFrontmatterSizeLimitAfterQuoting,
  findFrontmatterBlockBounds,
  isFlowListValue,
  parseFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import { warnOnceWithFallback } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import { CursorRule } from "./cursor-rule.js";
import {
  foldCursorGlobs,
  foldLineBreaks,
  quoteGlobsForLog,
  warnGlobsFailImport,
  warnOnGlobsReadAsNull,
  warnOnGlobsReadAsYamlList,
} from "./cursor-style-globs.js";
import { warnOnImportedGlobsWithoutPattern } from "./imported-globs.js";
import { nestedScanExclusionGlobs } from "./nested-scan-exclusions.js";
import { extractRulesDirSubprojectPath } from "./rules-dir-subproject-path.js";
import { RulesyncRule, RulesyncRuleFrontmatter } from "./rulesync-rule.js";
import {
  ToolRule,
  ToolRuleForDeletionParams,
  ToolRuleFromFileParams,
  ToolRuleFromRulesyncRuleParams,
  ToolRuleNestedFilePatterns,
  ToolRuleSettablePaths,
} from "./tool-rule.js";

/**
 * Frontmatter of a Trae project rule. Trae's rule editor writes Cursor's
 * `alwaysApply` / `description` / `globs` triple, with `globs` as an unquoted,
 * comma-separated scalar (`globs: *.py`); a YAML list is accepted on import too,
 * and an empty `globs:` line parses as `null`.
 */
const TraeRuleFrontmatterSchema = v.looseObject({
  // `scene: git_message` also applies the rule to AI-generated commit messages.
  scene: v.optional(v.nullable(v.string())),
  description: v.optional(v.nullable(v.string())),
  globs: v.optional(v.nullable(v.union([v.string(), v.array(v.string())]))),
  alwaysApply: v.optional(v.nullable(v.boolean())),
});

export type TraeRuleFrontmatter = v.InferOutput<typeof TraeRuleFrontmatterSchema>;

/** The frontmatter rulesync writes: Cursor's triple, `globs` joined with commas. */
type TraeRuleOutputFrontmatter = {
  scene?: string;
  alwaysApply?: boolean;
  description?: string;
  globs?: string;
};

/**
 * An unquoted `globs:` value to quote before YAML parsing. YAML's null keywords
 * and block scalar indicators (`|`, `>`) are left for YAML to read, so
 * `globs: null` stays null and `globs: |-` stays a block scalar. A boolean
 * keyword is quoted like any other glob: `globs` is never a boolean, so YAML's
 * reading of `true` / `false` would only fail the schema, while rulesync writes
 * a glob named `true` unquoted and Cursor's importer reads it back as text.
 */
const UNQUOTED_GLOBS_LINE_REGEX =
  /^globs:[ \t]*(?!(?:null|Null|NULL|~)[ \t]*(?:#[^\r\n]*)?$)(?![|>])([^\s"'][^\r\n]*)$/m;

/** Globs that match every file, and so add nothing to an always-applied rule. */
const UNIVERSAL_GLOBS = new Set(["**/*", "*"]);

export type TraeRuleParams = {
  frontmatter: TraeRuleFrontmatter;
  body: string;
} & Omit<AiFileParams, "fileContent">;

export type TraeRuleSettablePaths = Omit<ToolRuleSettablePaths, "root"> & {
  nonRoot: {
    relativeDirPath: string;
  };
};

function normalizeGlobs(globs: string | string[] | null | undefined): string[] {
  if (globs === null || globs === undefined) {
    return [];
  }
  const list = typeof globs === "string" ? splitBraceAwareList(globs) : globs;
  return list.map((glob) => glob.trim()).filter((glob) => glob.length > 0);
}

/**
 * Rule generator for Trae (ByteDance's AI IDE, "TraeCode" in its docs).
 *
 * Trae reads project rules from `.trae/rules/*.md` (recursively, up to three
 * levels of subfolders), each with optional Cursor-style frontmatter that
 * selects one of four application modes:
 *
 * - Always apply: `alwaysApply: true`.
 * - Specific files: `alwaysApply: false` plus `globs`.
 * - Apply intelligently: `alwaysApply: false` plus `description`.
 * - Apply manually (`#Rule` in chat): `alwaysApply: false` alone.
 *
 * There is no root rule file, so every rule (the `root: true` one included)
 * becomes a file under `.trae/rules/`, the same layout as Cursor. Trae also
 * reads a `.trae/rules/` folder in any project subdirectory and applies it
 * when files in that directory are read or mentioned, so a rule carrying
 * `agentsmd.subprojectPath` is written to `<dir>/.trae/rules/` instead (project
 * scope only) and imported back through `getNestedFilePatterns`.
 *
 * Global rules live in `~/.trae/user_rules/`, a directory of Markdown files
 * with the same frontmatter, read recursively up to three levels deep. The
 * docs give only the path; the layout comes from Trae's rule loader
 * (`MultiRuleService` in the shipped workbench bundle), which lists `*.md`
 * files under that directory and creates new ones from the settings UI as
 * `rule-<timestamp>.md`. Because the directory also holds those UI-created
 * rules, the orphan sweep never deletes global files (see `isDeletable`).
 *
 * @see https://docs.trae.ai/ide/rules?_lang=en
 */
export class TraeRule extends ToolRule {
  private readonly frontmatter: TraeRuleFrontmatter;
  private readonly body: string;

  /**
   * User-scope rules directory. TRAE CN overrides this with
   * `.trae-cn/user_rules`. Project rules stay under `.trae/rules` for both
   * editions: the CN docs keep the project directory name `.trae`.
   */
  protected static globalUserRulesDirPath = TRAE_USER_RULES_DIR_PATH;

  static getSettablePaths({ global = false }: { global?: boolean } = {}): TraeRuleSettablePaths {
    return {
      nonRoot: {
        relativeDirPath: global ? this.globalUserRulesDirPath : join(TRAE_DIR, "rules"),
      },
    };
  }

  constructor({ frontmatter, body, ...rest }: TraeRuleParams) {
    if (rest.validate) {
      const result = v.safeParse(TraeRuleFrontmatterSchema, frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
      fileContent: TraeRule.stringifyFrontmatter(body, frontmatter),
    });

    this.frontmatter = frontmatter;
    this.body = body;
  }

  /**
   * Writes Cursor's frontmatter serialization (unquoted, comma-separated
   * `globs`), with Trae's `scene` line added when set.
   */
  private static stringifyFrontmatter(body: string, frontmatter: TraeRuleFrontmatter): string {
    const content = CursorRule.stringifyCursorFrontmatter(body, {
      alwaysApply: frontmatter.alwaysApply ?? undefined,
      description: frontmatter.description ?? undefined,
      globs:
        typeof frontmatter.globs === "string"
          ? frontmatter.globs
          : Array.isArray(frontmatter.globs) && frontmatter.globs.length > 0
            ? frontmatter.globs.join(",")
            : undefined,
    });
    // Flattened to one line, like Cursor's description, so it stays a plain scalar.
    const scene = typeof frontmatter.scene === "string" ? foldLineBreaks(frontmatter.scene) : "";
    if (scene === "") {
      return content;
    }
    // A replacer function, so `$&` / `$'` in the value are not expanded as
    // replacement patterns that could close the frontmatter early.
    const sceneLine = dump({ scene }, { lineWidth: -1 }).trimEnd();
    return content.replace(/^---\n/, () => `---\n${sceneLine}\n`);
  }

  /**
   * Derives Trae's frontmatter from the canonical one. An explicit
   * `trae.alwaysApply` wins; otherwise specific `globs` make a file-scoped
   * rule, a `description` on a rule with no `globs` makes an intelligently
   * applied one, and everything else (the root rule, universal globs, bare
   * rules) is always applied, mirroring the AI Assistant mapping.
   */
  private static buildFrontmatter(frontmatter: RulesyncRuleFrontmatter): TraeRuleOutputFrontmatter {
    // Trae splits `globs` on every comma, so a brace alternation such as
    // `*.{ts,tsx}` is expanded into one glob per branch before it is joined.
    const globs = normalizeGlobs(frontmatter.globs).flatMap((glob) =>
      expandBraceAlternations(glob),
    );
    const specificGlobs = globs.filter((glob) => !UNIVERSAL_GLOBS.has(glob));
    const isRoot = frontmatter.root === true;
    const description = frontmatter.description?.trim() || undefined;

    const isFileScoped = specificGlobs.length > 0 && specificGlobs.length === globs.length;
    const isIntelligent = globs.length === 0 && description !== undefined;
    const derivedAlwaysApply = isRoot || !(isFileScoped || isIntelligent);
    const explicitAlwaysApply = frontmatter.trae?.alwaysApply;
    const alwaysApply = explicitAlwaysApply ?? derivedAlwaysApply;
    const scene = frontmatter.trae?.scene;
    // A rule that is not always applied needs every glob, universal ones
    // included, or it silently becomes a manual rule. An always-applied rule
    // drops the globs (Cursor's staff call the pair a semantic conflict),
    // except the specific ones an explicit `trae.alwaysApply: true` keeps.
    const outputGlobs = !alwaysApply ? globs : explicitAlwaysApply === true ? specificGlobs : [];

    return {
      ...(scene !== undefined && { scene }),
      alwaysApply,
      ...(description !== undefined && { description }),
      ...(outputGlobs.length > 0 && { globs: outputGlobs.join(",") }),
    };
  }

  /**
   * Parses the frontmatter the way Trae's editor writes it: `globs` is an
   * unquoted, comma-separated scalar, which a YAML parser rejects or misreads
   * when it starts with `*`, `{`, `!` and the like. Such a value is quoted
   * before parsing, inside the frontmatter block only so the body is never
   * rewritten. A quoted value, a YAML flow list, a null keyword and a block
   * scalar indicator (`|`, `>`) are left alone; a boolean keyword is quoted
   * like any other glob (see {@link UNQUOTED_GLOBS_LINE_REGEX}). The block
   * bounds are `parseFrontmatter`'s own (it closes the block at the first
   * `\n---`, even inside a `----` line), so the quoting never reaches text it
   * reads as body.
   */
  private static parseTraeFrontmatter(
    fileContent: string,
    filePath: string,
  ): { frontmatter: Record<string, unknown>; body: string } {
    const bounds = findFrontmatterBlockBounds(fileContent);
    if (!bounds) {
      return parseFrontmatter(fileContent, filePath);
    }
    const { blockStart: start, blockEnd: end } = bounds;
    const rawBlock = fileContent.slice(start, end);
    // Refused for its size whatever the quoting does; skip the work.
    if (exceedsFrontmatterSizeLimitAfterQuoting(rawBlock)) {
      return parseFrontmatter(fileContent, filePath);
    }
    const block = rawBlock.replace(UNQUOTED_GLOBS_LINE_REGEX, (match, rawValue: string) => {
      // Trimmed here rather than in the regex, whose lazy value followed by
      // `[ \t]*$` backtracks quadratically on a long run of blanks.
      const value = rawValue.trimEnd();
      // A YAML flow list stays a list; a character-class glob such as
      // `[abc]*.ts` is quoted like any other glob.
      return isFlowListValue(value) ? match : `globs: ${JSON.stringify(value)}`;
    });
    return parseFrontmatter(fileContent.slice(0, start) + block + fileContent.slice(end), filePath);
  }

  /**
   * Generate-time warnings about the `globs` written to `filePath`, which is
   * read the way {@link parseTraeFrontmatter} reads it. A one-line YAML flow
   * list such as `[a-z]` is read back as a list (or fails the import when an
   * item is not a string, such as `[12]`); any other value the importer
   * leaves to YAML as a flow list, such as `[abc` or `[a]x[`, does not parse,
   * and the failure stops the whole Trae import. A glob past the brace
   * expansion cap, or one with a literal comma, still holds a comma that Trae
   * reads as a separator.
   */
  private static warnOnGeneratedGlobs({
    globs: rawGlobs,
    sourceGlobs,
    filePath,
  }: {
    globs: string | undefined;
    sourceGlobs: RulesyncRuleFrontmatter["globs"];
    filePath: string;
  }): void {
    if (rawGlobs === undefined) return;
    const globs = foldCursorGlobs(rawGlobs);
    const shownPath = quoteForLog(displayPath({ filePath }));
    warnOnGlobsReadAsNull({ toolName: "Trae", globs, filePath });
    if (
      !warnOnGlobsReadAsYamlList({ toolName: "Trae", globs, filePath }) &&
      isFlowListValue(globs)
    ) {
      warnGlobsFailImport({
        toolName: "Trae",
        globs,
        filePath,
        reason: "a YAML list that does not parse",
      });
    }
    const commaGlobs = normalizeGlobs(sourceGlobs)
      .flatMap((glob) => expandBraceAlternations(glob))
      .filter((glob) => glob.includes(","));
    if (commaGlobs.length > 0) {
      warnOnceWithFallback(
        undefined,
        `Trae splits globs on every comma, so ${commaGlobs.map(quoteGlobsForLog).join(", ")} in ${shownPath} will not match as written.`,
      );
    }
  }

  static fromRulesyncRule({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
    global = false,
  }: ToolRuleFromRulesyncRuleParams): TraeRule {
    const frontmatter = this.buildFrontmatter(rulesyncRule.getFrontmatter());
    // A directory-scoped rule goes to that directory's own `.trae/rules/`,
    // which Trae applies only while working on files under it. Project scope
    // only: there is no workspace tree to nest under in global scope.
    const { root, agentsmd } = rulesyncRule.getFrontmatter();
    const subprojectPath = !global && root !== true ? agentsmd?.subprojectPath : undefined;
    const relativeDirPath = subprojectPath
      ? join(subprojectPath, TRAE_DIR, "rules")
      : this.getSettablePaths({ global }).nonRoot.relativeDirPath;
    const rule = new this({
      outputRoot,
      frontmatter,
      body: rulesyncRule.getBody(),
      relativeDirPath,
      relativeFilePath: rulesyncRule.getRelativeFilePath(),
      validate,
      global,
    });
    TraeRule.warnOnGeneratedGlobs({
      globs: frontmatter.globs,
      sourceGlobs: rulesyncRule.getFrontmatter().globs,
      filePath: rule.getFilePath(),
    });
    return rule;
  }

  /**
   * The subproject directory whose own `.trae/rules/` holds this rule, or
   * `undefined` for a rule in the project-root `.trae/rules/`.
   */
  private getSubprojectPath(): string | undefined {
    return extractRulesDirSubprojectPath({
      relativeDirPath: this.getRelativeDirPath(),
      toolDir: TRAE_DIR,
    })?.subprojectPath;
  }

  toRulesyncRule(): RulesyncRule {
    const sourceGlobs = normalizeGlobs(this.frontmatter.globs);
    warnOnImportedGlobsWithoutPattern({
      toolName: "Trae",
      field: "globs",
      value: this.frontmatter.alwaysApply === true ? undefined : this.frontmatter.globs,
      globs: sourceGlobs,
      filePath: this.getFilePath(),
    });
    const alwaysApply = this.frontmatter.alwaysApply ?? undefined;
    const description = this.frontmatter.description?.trim() || undefined;
    // `alwaysApply: true` with no globs is "every file" for the tools that
    // know nothing about `alwaysApply`.
    const globs = sourceGlobs.length === 0 && alwaysApply === true ? ["**/*"] : sourceGlobs;

    const frontmatter: RulesyncRuleFrontmatter = {
      targets: ["*"],
      root: false,
      description,
      globs,
    };
    // `trae.alwaysApply` is carried only when the next generate would not
    // derive the same value from `globs` / `description` (e.g. a manual rule).
    const derived = TraeRule.buildFrontmatter(frontmatter).alwaysApply;
    const needsOverride = alwaysApply !== undefined && alwaysApply !== derived;
    const scene = this.frontmatter.scene ?? undefined;
    const trae = {
      ...(needsOverride && { alwaysApply }),
      ...(scene !== undefined && { scene }),
    };

    // A nested rule carries its directory back through `agentsmd.subprojectPath`
    // and targets trae only, so the next generate neither surprises other
    // tools with new nested files nor folds it into their root files. Its
    // `globs` are kept as written rather than replaced with the directory: a
    // directory glob would turn an always-applied rule into a file-scoped one.
    const subprojectPath = this.getSubprojectPath();

    return new RulesyncRule({
      frontmatter: {
        ...frontmatter,
        ...(subprojectPath !== undefined && {
          targets: [(this.constructor as typeof TraeRule).toolTarget],
          agentsmd: { subprojectPath },
        }),
        ...(Object.keys(trae).length > 0 && { trae }),
      },
      body: this.body,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: this.getRelativeFilePath(),
      validate: true,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath: givenRelativeFilePath,
    relativeDirPath: overrideDirPath,
    validate = true,
    global = false,
  }: ToolRuleFromFileParams): Promise<TraeRule> {
    // A file discovered by `getNestedFilePatterns` arrives as its own directory
    // plus its basename; it is re-split into the subproject's rules directory
    // and the path inside it, matching how the root `.trae/rules/` is read.
    // Project scope only: global scope has no nested scan.
    const nested =
      overrideDirPath === undefined || global
        ? undefined
        : extractRulesDirSubprojectPath({ relativeDirPath: overrideDirPath, toolDir: TRAE_DIR });
    const relativeDirPath = nested
      ? join(nested.subprojectPath, TRAE_DIR, "rules")
      : (overrideDirPath ?? this.getSettablePaths({ global }).nonRoot.relativeDirPath);
    const relativeFilePath = nested
      ? join(nested.innerDirPath, givenRelativeFilePath)
      : givenRelativeFilePath;
    const filePath = join(outputRoot, relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body } = TraeRule.parseTraeFrontmatter(fileContent, filePath);

    const result = v.safeParse(TraeRuleFrontmatterSchema, frontmatter);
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
      global,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolRuleForDeletionParams): TraeRule {
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: {},
      body: "",
      validate: false,
      global,
    });
  }

  /**
   * `~/.trae/user_rules/` also holds the global rules created from Trae's
   * settings UI (`rule-<timestamp>.md`), which cannot be told apart from
   * generated ones, so the orphan sweep never removes files there.
   */
  override isDeletable(): boolean {
    return !this.global;
  }

  /**
   * The `.trae/rules/` folders of project subdirectories, which Trae applies
   * when files in that directory are read or mentioned. The shared nested scan
   * ignores every hidden directory, which would skip `.trae` itself, so only a
   * `.trae/rules/` below another hidden directory is ignored here
   * (`extractRulesDirSubprojectPath` rejects one again on import).
   * Import-only, like every other nested scan: these files sit outside the
   * rulesync-owned root `.trae/rules/`, so `--delete` never sweeps them.
   * @see https://docs.trae.ai/ide/rules?_lang=en
   */
  static getNestedFilePatterns(): ToolRuleNestedFilePatterns {
    const rulesDirPath = `${TRAE_DIR}/rules`;
    return {
      include: [`**/${rulesDirPath}/**/*.md`],
      ignore: [
        // The project-root rules directory is read as the `nonRoot` one.
        `${rulesDirPath}/**`,
        `**/.*/**/${rulesDirPath}/**`,
        ...nestedScanExclusionGlobs(),
      ],
      // `rulesync gitignore` ignores `**/.trae/rules/`, so the gitignore filter
      // stops at `<dir>/.trae` instead of testing the rules directory itself.
      ownedDirPath: rulesDirPath,
    };
  }

  validate(): ValidationResult {
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: TraeRuleFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  getFrontmatter(): TraeRuleFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  protected static override readonly toolTarget: ToolTarget = "trae";
}
