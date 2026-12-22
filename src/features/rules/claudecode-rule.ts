import { join } from "node:path";

import {
  CLAUDECODE_DIR,
  CLAUDECODE_LOOP_FILE_NAME,
  CLAUDECODE_LOOP_MAX_BYTES,
  CLAUDECODE_OUTPUT_STYLES_DIR_PATH,
  CLAUDECODE_RULE_FILE_NAME,
  CLAUDECODE_RULES_DIR_NAME,
} from "../../constants/claudecode-paths.js";
import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import { ValidationResult } from "../../types/ai-file.js";
import {
  getClaudecodeConfigDir,
  getClaudecodeRelativeDirPath,
} from "../../utils/claudecode-config-dir.js";
import { stripControlCharacters } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import { warnWithFallback } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import { ClaudecodeLanguageSettings } from "./claudecode-language-settings.js";
import {
  buildOutputStyleFrontmatter,
  getOutputStyleRuleOptionWarnings,
  isDirectMarkdownChild,
  isOutputStyleChannel,
  quoteFrontmatterValueForWarning,
  resolveTopLevelOutputStyleStem,
} from "./output-style-paths.js";
import { RulesyncRule, RulesyncRuleFrontmatter } from "./rulesync-rule.js";
import {
  ToolRule,
  ToolRuleBuildLocalRootFileParams,
  ToolRuleExtraFixedFile,
  ToolRuleForDeletionParams,
  ToolRuleFromFileParams,
  ToolRuleFromRulesyncRuleParams,
  ToolRuleParams,
  ToolRuleSettablePaths,
  ToolRuleSettablePathsGlobal,
} from "./tool-rule.js";

/**
 * Frontmatter schema for Claude Code modular rules
 * @see https://code.claude.com/docs/en/memory#modular-rules-with-clauderules
 */
const ClaudecodeRuleFrontmatterSchema = v.object({
  paths: v.optional(v.array(v.string())),
});

export type ClaudecodeRuleFrontmatter = v.InferOutput<typeof ClaudecodeRuleFrontmatterSchema>;

/**
 * Frontmatter of a Claude Code custom output style, as rulesync writes and
 * imports it. Every field is optional. `force-for-plugin` is not part of it:
 * it applies only to a plugin's styles, and the `claudecode-plugin` target has
 * no rules feature, so import drops it with a warning. A plain type, not a
 * schema: generate builds it from validated rulesync frontmatter, and import
 * reads it leniently field by field (see
 * `normalizeImportedOutputStyleFrontmatter`).
 * @see https://code.claude.com/docs/en/output-styles
 */
export type ClaudecodeOutputStyleFrontmatter = {
  name?: string;
  description?: string;
  "keep-coding-instructions"?: boolean;
};

/**
 * Claude Code surfaces beyond `CLAUDE.md` / `.claude/rules/` that a non-root
 * rule can opt into via `claudecode.channel`: `loop` is the single
 * `.claude/loop.md` file (opted-in rules concatenate into it), and
 * `output-style` writes each opted-in rule as its own
 * `.claude/output-styles/<name>.md`.
 */
export type ClaudecodeRuleChannel = "loop" | "output-style";

/**
 * The file-name glob `getExtraFixedFiles` returns for the output-styles
 * directory: Claude Code reads the direct `.md` children of it.
 */
const OUTPUT_STYLE_FILE_GLOB = "*.md";

/**
 * Read an imported output style's frontmatter leniently, so one odd value
 * does not cost the whole style: a `"true"` / `"false"` string for
 * `keep-coding-instructions` becomes the boolean, a number or boolean
 * `name` / `description` becomes its string, and anything else that is not
 * the documented type is dropped. Each change is reported with a warning, as
 * is a dropped `force-for-plugin` (plugin styles only).
 */
function normalizeImportedOutputStyleFrontmatter({
  frontmatter,
  filePath,
}: {
  frontmatter: Record<string, unknown>;
  filePath: string;
}): ClaudecodeOutputStyleFrontmatter {
  const label = `Claude Code output style ${stripControlCharacters(filePath)}`;
  const result: ClaudecodeOutputStyleFrontmatter = {};
  for (const key of ["name", "description"] as const) {
    if (!Object.hasOwn(frontmatter, key)) {
      continue;
    }
    const value = frontmatter[key];
    if (typeof value === "string") {
      result[key] = value;
    } else if (typeof value === "number" || typeof value === "boolean") {
      result[key] = String(value);
      warnWithFallback(
        undefined,
        `${label}: ${key} value ${quoteFrontmatterValueForWarning(value)} is not a string; importing it as "${String(value)}".`,
      );
    } else {
      warnWithFallback(
        undefined,
        `${label}: ${key} value ${quoteFrontmatterValueForWarning(value)} is not a string; ignoring it.`,
      );
    }
  }
  if (Object.hasOwn(frontmatter, "keep-coding-instructions")) {
    const value = frontmatter["keep-coding-instructions"];
    const normalized = typeof value === "string" ? value.trim().toLowerCase() : value;
    if (typeof value === "boolean") {
      result["keep-coding-instructions"] = value;
    } else if (normalized === "true" || normalized === "false") {
      result["keep-coding-instructions"] = normalized === "true";
      warnWithFallback(
        undefined,
        `${label}: keep-coding-instructions value ${quoteFrontmatterValueForWarning(value)} is a string; importing it as ${normalized}.`,
      );
    } else {
      warnWithFallback(
        undefined,
        `${label}: keep-coding-instructions value ${quoteFrontmatterValueForWarning(value)} is not true or false; ignoring it.`,
      );
    }
  }
  if (Object.hasOwn(frontmatter, "force-for-plugin")) {
    warnWithFallback(
      undefined,
      `${label}: force-for-plugin applies only to a plugin's output styles, which rulesync does not generate; dropping it.`,
    );
  }
  return result;
}

export type ClaudecodeRuleParams = Omit<ToolRuleParams, "fileContent"> & {
  frontmatter: ClaudecodeRuleFrontmatter;
  body: string;
  /** Marks a `loop.md` or output-style instance instead of a memory rule. */
  channel?: ClaudecodeRuleChannel;
  /** The style's frontmatter, for `channel: "output-style"` only. */
  outputStyleFrontmatter?: ClaudecodeOutputStyleFrontmatter;
  /**
   * Why an imported file must not become a rulesync rule (see
   * {@link ToolRule.getImportSkipReason}).
   */
  importSkipReason?: string;
};

export type ClaudecodeRuleSettablePaths = Omit<ToolRuleSettablePaths, "root"> & {
  root: {
    relativeDirPath: string;
    relativeFilePath: string;
  };
  alternativeRoots?: Array<{
    relativeDirPath: string;
    relativeFilePath: string;
  }>;
  nonRoot: {
    relativeDirPath: string;
  };
};

export type ClaudecodeRuleSettablePathsGlobal = ToolRuleSettablePathsGlobal;

/**
 * Rule generator for Claude Code AI assistant (Modular Rules)
 *
 * Generates modular rule files based on rulesync rule content.
 * Supports the Claude Code modular rules system.
 *
 * Modular rules format:
 * - {project}/CLAUDE.md (root: true)
 * - {project}/.claude/rules/*.md (root: false, with optional `paths` frontmatter)
 *
 * A non-root rule can opt into one of two further surfaces with
 * `claudecode.channel`, at project and global scope alike (the paths are the
 * same under the project and the home directory):
 * - `loop` → `.claude/loop.md`, the default prompt of a bare `/loop`. Plain
 *   Markdown; several opted-in rules concatenate in source order.
 * - `output-style` → `.claude/output-styles/<rule file name>.md`, a custom
 *   output style with `name` / `description` / `keep-coding-instructions`
 *   frontmatter, selected with the `outputStyle` setting.
 *
 * Both are shared with files users write by hand, so they are imported but
 * never deleted or gitignored (`importOnly`).
 *
 * @see https://code.claude.com/docs/en/memory#modular-rules-with-clauderules
 * @see https://code.claude.com/docs/en/scheduled-tasks#customize-the-default-prompt-with-loop-md
 * @see https://code.claude.com/docs/en/output-styles
 */
export class ClaudecodeRule extends ToolRule {
  /**
   * Build this tool's separate personal local-root file (`localRootMode:
   * "separate-local-file"`), for generation and import. See
   * {@link ToolRuleBuildLocalRootFileParams}.
   */
  static buildLocalRootFile({
    outputRoot,
    global,
    fileName,
    body,
    relativeDirPath,
    localRoot,
  }: ToolRuleBuildLocalRootFileParams): ToolRule {
    const paths = ClaudecodeRule.getSettablePaths({ global });
    return new ClaudecodeRule({
      outputRoot,
      relativeDirPath: relativeDirPath ?? paths.root.relativeDirPath,
      relativeFilePath: fileName,
      frontmatter: {},
      body,
      validate: true,
      root: true,
      localRoot,
    });
  }

  private readonly frontmatter: ClaudecodeRuleFrontmatter;
  private readonly body: string;
  private readonly channel: ClaudecodeRuleChannel | undefined;
  private readonly outputStyleFrontmatter: ClaudecodeOutputStyleFrontmatter;
  private readonly importSkipReason: string | undefined;

  static getSettablePaths({
    global,
  }: {
    global?: boolean;
  } = {}): ClaudecodeRuleSettablePaths | ClaudecodeRuleSettablePathsGlobal {
    if (global) {
      // Claude Code reads user-scoped modular rules from `~/.claude/rules/*.md`
      // (https://code.claude.com/docs/en/memory — "User-level rules"), so global
      // non-root rules are generated there instead of being dropped.
      // `CLAUDE_CONFIG_DIR` relocates that directory, which then is the output
      // root itself (see `getClaudecodeRelativeDirPath`).
      return {
        root: {
          relativeDirPath: getClaudecodeRelativeDirPath({
            global,
            relativeDirPath: join(CLAUDECODE_DIR, "."),
          }),
          relativeFilePath: CLAUDECODE_RULE_FILE_NAME,
        },
        nonRoot: {
          relativeDirPath: getClaudecodeRelativeDirPath({
            global,
            relativeDirPath: join(CLAUDECODE_DIR, CLAUDECODE_RULES_DIR_NAME),
          }),
        },
      };
    }
    return {
      root: {
        relativeDirPath: ".",
        relativeFilePath: CLAUDECODE_RULE_FILE_NAME,
      },
      alternativeRoots: [
        {
          relativeDirPath: CLAUDECODE_DIR,
          relativeFilePath: CLAUDECODE_RULE_FILE_NAME,
        },
      ],
      nonRoot: {
        relativeDirPath: join(CLAUDECODE_DIR, CLAUDECODE_RULES_DIR_NAME),
      },
    };
  }

  /**
   * The settings file the rules feature patches `language` into (see
   * {@link ClaudecodeLanguageSettings}): not a rule path, so `getSettablePaths`
   * does not report it, but the shared-config gateway must know the rules
   * feature writes there.
   */
  static getExtraSharedWritePaths({
    global = false,
  }: { global?: boolean } = {}): SharedWritePath[] {
    return [ClaudecodeLanguageSettings.getSettablePaths({ global })];
  }

  /**
   * The channel files, enumerated for import only: `.claude/loop.md` and
   * `.claude/output-styles/` (the same paths under the home directory) also
   * hold files users write by hand, which rulesync cannot tell from its own,
   * so `--delete` and the derived `.gitignore` leave them alone.
   */
  static getExtraFixedFiles({
    global = false,
  }: { global?: boolean } = {}): ToolRuleExtraFixedFile[] {
    return [
      {
        relativeDirPath: this.getLoopDirPath({ global }),
        relativeFilePath: CLAUDECODE_LOOP_FILE_NAME,
        importOnly: true,
      },
      {
        relativeDirPath: this.getOutputStylesDirPath({ global }),
        relativeFilePath: OUTPUT_STYLE_FILE_GLOB,
        importOnly: true,
      },
    ];
  }

  /**
   * Warnings about `claudecode` channel frontmatter: see
   * {@link getOutputStyleRuleOptionWarnings} (including
   * `keep-coding-instructions` without `channel: output-style`), plus a
   * `loop` rule that also targets other tools.
   */
  static getRuleOptionWarnings(rules: RulesyncRule[]): string[] {
    const isTargeted = (rule: RulesyncRule) => this.isTargetedByRulesyncRule(rule);
    const warnings = getOutputStyleRuleOptionWarnings({
      rules,
      sectionKey: "claudecode",
      checkKeepCodingInstructions: true,
      isTargetedByRulesyncRule: isTargeted,
    });
    for (const rule of rules) {
      const frontmatter = rule.getFrontmatter();
      if (
        frontmatter.root ||
        frontmatter.claudecode?.channel !== "loop" ||
        !isTargeted(rule) ||
        (frontmatter.targets ?? ["*"]).every((target) => target === "claudecode")
      ) {
        continue;
      }
      warnings.push(
        `${stripControlCharacters(rule.getRelativeFilePath())} sets claudecode.channel: loop but also targets other tools, which receive it as an ordinary rule. Set \`targets: ["claudecode"]\` to keep the /loop prompt to Claude Code.`,
      );
    }
    return warnings;
  }

  /**
   * Warn when the generated `loop.md` is larger than Claude Code reads:
   * content beyond {@link CLAUDECODE_LOOP_MAX_BYTES} bytes is truncated.
   * Measured on the file as written, after the loop rules are concatenated.
   */
  static async getGenerationWarnings({
    toolRules,
    global,
  }: {
    toolRules: ToolRule[];
    outputRoot: string;
    global: boolean;
  }): Promise<string[]> {
    const warnings: string[] = [];
    for (const toolRule of toolRules) {
      if (!(toolRule instanceof ClaudecodeRule) || toolRule.getChannel() !== "loop") {
        continue;
      }
      const bytes = Buffer.byteLength(toolRule.getFileContent(), "utf8");
      if (bytes > CLAUDECODE_LOOP_MAX_BYTES) {
        const path =
          global && getClaudecodeConfigDir() !== undefined
            ? toolRule.getFilePath()
            : `${global ? "~/" : ""}${CLAUDECODE_DIR}/${CLAUDECODE_LOOP_FILE_NAME}`;
        warnings.push(
          `${path} is ${bytes} bytes, but Claude Code truncates loop.md beyond ${CLAUDECODE_LOOP_MAX_BYTES} bytes. Shorten the claudecode.channel: loop rules.`,
        );
      }
    }
    return warnings;
  }

  /**
   * Skip importing `.claude/loop.md` when `.rulesync/rules/` already has
   * `claudecode.channel: loop` rules under other names: generate wrote the
   * file from them, so importing it as `loop.md` would add a second copy of
   * their content, and the next generate would concatenate both.
   */
  static getImportSkipReasonForSourceRules({
    toolRule,
    sourceRules,
  }: {
    toolRule: ToolRule;
    sourceRules: RulesyncRule[];
  }): string | undefined {
    if (!(toolRule instanceof ClaudecodeRule) || toolRule.getChannel() !== "loop") {
      return undefined;
    }
    const loopRules = sourceRules.filter(
      (rule) =>
        this.findChannel(rule) === "loop" &&
        this.isTargetedByRulesyncRule(rule) &&
        // Any other spelling (`LOOP.md` too) is another rule file on a
        // case-sensitive file system, so it counts as a duplicate source.
        rule.getRelativeFilePath() !== CLAUDECODE_LOOP_FILE_NAME,
    );
    if (loopRules.length === 0) {
      return undefined;
    }
    const names = loopRules
      .map((rule) => stripControlCharacters(rule.getRelativeFilePath()))
      .join(", ");
    return `${RULESYNC_RULES_RELATIVE_DIR_PATH} already has claudecode.channel: loop rules (${names}) that generate writes to ${CLAUDECODE_LOOP_FILE_NAME}, so importing it as ${CLAUDECODE_LOOP_FILE_NAME} would duplicate their content on the next generate. Edit those rules instead, or remove them and import again.`;
  }

  /** Which channel, if any, a rule opts into (non-root rules only). */
  private static findChannel(rulesyncRule: RulesyncRule): ClaudecodeRuleChannel | undefined {
    const frontmatter = rulesyncRule.getFrontmatter();
    const channel = frontmatter.claudecode?.channel;
    if (isOutputStyleChannel({ root: frontmatter.root, channel })) {
      return "output-style";
    }
    return !frontmatter.root && channel === "loop" ? "loop" : undefined;
  }

  /**
   * Whether generate writes `rulesyncRule` as a modular rule file in the
   * `.claude/rules/` directory, gated by the rule's own `globs`: a non-root,
   * non-`localRoot` rule that targets Claude Code, opts into no other channel,
   * and sets no `claudecode.paths` other than its `globs` (as a set; an empty
   * `claudecode.paths` does not count). Other tools that read `.claude/rules/`
   * themselves (Amp) use it to leave such a rule to this target instead of
   * loading it twice, so a file gated differently from their own copy keeps
   * that copy.
   */
  static writesModularRuleGatedByGlobs(rulesyncRule: RulesyncRule): boolean {
    const frontmatter = rulesyncRule.getFrontmatter();
    if (
      frontmatter.root ||
      frontmatter.localRoot ||
      !this.isTargetedByRulesyncRule(rulesyncRule) ||
      this.findChannel(rulesyncRule) !== undefined
    ) {
      return false;
    }
    const claudecodePaths = frontmatter.claudecode?.paths;
    if (claudecodePaths === undefined) {
      return true;
    }
    const paths = new Set(claudecodePaths);
    const globs = new Set(frontmatter.globs ?? []);
    return (
      paths.size > 0 && paths.size === globs.size && [...paths].every((path) => globs.has(path))
    );
  }

  /**
   * The directory of `loop.md`: `.claude/` under the project or the home
   * directory, or the root of a `CLAUDE_CONFIG_DIR` relocation.
   */
  private static getLoopDirPath({ global }: { global: boolean }): string {
    return getClaudecodeRelativeDirPath({ global, relativeDirPath: CLAUDECODE_DIR });
  }

  /** `.claude/output-styles/`, relocated by `CLAUDE_CONFIG_DIR` in global scope. */
  private static getOutputStylesDirPath({ global }: { global: boolean }): string {
    return getClaudecodeRelativeDirPath({
      global,
      relativeDirPath: CLAUDECODE_OUTPUT_STYLES_DIR_PATH,
    });
  }

  private static isLoopPath({
    relativeDirPath,
    relativeFilePath,
    global,
  }: {
    relativeDirPath: string | undefined;
    relativeFilePath: string;
    global: boolean;
  }): boolean {
    return (
      relativeDirPath === this.getLoopDirPath({ global }) &&
      relativeFilePath === CLAUDECODE_LOOP_FILE_NAME
    );
  }

  private static isOutputStylePath({
    relativeDirPath,
    relativeFilePath,
    global,
  }: {
    relativeDirPath: string | undefined;
    relativeFilePath: string;
    global: boolean;
  }): boolean {
    return isDirectMarkdownChild({
      outputStylesDirPath: this.getOutputStylesDirPath({ global }),
      relativeDirPath,
      relativeFilePath,
    });
  }

  constructor({
    frontmatter,
    body,
    channel,
    outputStyleFrontmatter = {},
    importSkipReason,
    ...rest
  }: ClaudecodeRuleParams) {
    // Validate frontmatter before calling super
    if (rest.validate) {
      const result = v.safeParse(ClaudecodeRuleFrontmatterSchema, frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
      // Root file and loop.md: no frontmatter; output style: the style's
      // frontmatter; other non-root files: optional paths frontmatter
      fileContent:
        channel === "output-style"
          ? ClaudecodeRule.generateOutputStyleContent(body, outputStyleFrontmatter)
          : rest.root || channel === "loop"
            ? body
            : ClaudecodeRule.generateFileContent(body, frontmatter),
    });

    this.frontmatter = frontmatter;
    this.body = body;
    this.channel = channel;
    this.outputStyleFrontmatter = outputStyleFrontmatter;
    this.importSkipReason = importSkipReason;
  }

  private static generateOutputStyleContent(
    body: string,
    frontmatter: ClaudecodeOutputStyleFrontmatter,
  ): string {
    return Object.keys(frontmatter).length > 0 ? stringifyFrontmatter(body, frontmatter) : body;
  }

  /**
   * Claude Code loads `loop.md` and output styles itself, so they are never
   * listed among the root file's references.
   */
  override isExcludedFromRootReferences(): boolean {
    return this.channel !== undefined;
  }

  override getImportSkipReason(): string | undefined {
    return this.importSkipReason;
  }

  /**
   * `loop.md` has no frontmatter, so loop rules always concatenate, even
   * when a body starts with a `---` horizontal rule.
   */
  override composesAsPlainMarkdown(): boolean {
    return this.channel === "loop" || super.composesAsPlainMarkdown();
  }

  getChannel(): ClaudecodeRuleChannel | undefined {
    return this.channel;
  }

  private static generateFileContent(body: string, frontmatter: ClaudecodeRuleFrontmatter): string {
    // Only include frontmatter if paths is defined
    if (frontmatter.paths) {
      return stringifyFrontmatter(body, { paths: frontmatter.paths });
    }
    return body;
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
    relativeDirPath: overrideDirPath,
  }: ToolRuleFromFileParams): Promise<ClaudecodeRule> {
    if (this.isLoopPath({ relativeDirPath: overrideDirPath, relativeFilePath, global })) {
      const loopDirPath = this.getLoopDirPath({ global });
      const fileContent = await readFileContent(
        join(outputRoot, loopDirPath, CLAUDECODE_LOOP_FILE_NAME),
      );
      return new ClaudecodeRule({
        outputRoot,
        relativeDirPath: loopDirPath,
        relativeFilePath: CLAUDECODE_LOOP_FILE_NAME,
        frontmatter: {},
        body: fileContent.trim(),
        validate,
        root: false,
        channel: "loop",
      });
    }

    if (this.isOutputStylePath({ relativeDirPath: overrideDirPath, relativeFilePath, global })) {
      return this.outputStyleFromFile({ outputRoot, relativeFilePath, validate, global });
    }

    const paths = this.getSettablePaths({ global });
    const isRoot = relativeFilePath === paths.root.relativeFilePath;

    if (isRoot) {
      const rootDirPath = overrideDirPath ?? paths.root.relativeDirPath;
      const fileContent = await readFileContent(
        join(outputRoot, rootDirPath, paths.root.relativeFilePath),
      );

      return new ClaudecodeRule({
        outputRoot,
        relativeDirPath: rootDirPath,
        relativeFilePath: paths.root.relativeFilePath,
        frontmatter: {},
        body: fileContent.trim(),
        validate,
        root: true,
      });
    }

    if (!paths.nonRoot) {
      throw new Error(`nonRoot path is not set for ${relativeFilePath}`);
    }

    const relativePath = join(paths.nonRoot.relativeDirPath, relativeFilePath);
    const filePath = join(outputRoot, relativePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body: content } = parseFrontmatter(fileContent, filePath);

    // Validate frontmatter
    const result = v.safeParse(ClaudecodeRuleFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new ClaudecodeRule({
      outputRoot,
      relativeDirPath: paths.nonRoot.relativeDirPath,
      relativeFilePath,
      frontmatter: result.data,
      body: content.trim(),
      validate,
      root: false,
    });
  }

  /**
   * Read a hand-written or generated output style. A style whose frontmatter
   * does not parse is skipped on import with a warning rather than failing
   * the whole import (Claude Code still loads it, under its file name with no
   * fields set).
   */
  private static async outputStyleFromFile({
    outputRoot,
    relativeFilePath,
    validate,
    global,
  }: {
    outputRoot: string;
    relativeFilePath: string;
    validate: boolean;
    global: boolean;
  }): Promise<ClaudecodeRule> {
    const outputStylesDirPath = this.getOutputStylesDirPath({ global });
    const filePath = join(outputRoot, outputStylesDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const base = {
      outputRoot,
      relativeDirPath: outputStylesDirPath,
      relativeFilePath,
      frontmatter: {},
      validate,
      root: false,
      channel: "output-style" as const,
    };
    let parsed: { frontmatter: Record<string, unknown>; body: string };
    try {
      parsed = parseFrontmatter(fileContent, filePath);
    } catch (error) {
      return new ClaudecodeRule({
        ...base,
        body: fileContent,
        importSkipReason: `its frontmatter does not parse (${formatError(error)}).`,
      });
    }
    return new ClaudecodeRule({
      ...base,
      body: parsed.body.trim(),
      outputStyleFrontmatter: normalizeImportedOutputStyleFrontmatter({
        frontmatter: parsed.frontmatter,
        filePath: join(CLAUDECODE_OUTPUT_STYLES_DIR_PATH, relativeFilePath),
      }),
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolRuleForDeletionParams): ClaudecodeRule {
    const paths = this.getSettablePaths({ global });
    const isRoot = relativeFilePath === paths.root.relativeFilePath;

    return new ClaudecodeRule({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: {},
      body: "",
      validate: false,
      root: isRoot,
    });
  }

  static fromRulesyncRule({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
    global = false,
  }: ToolRuleFromRulesyncRuleParams): ClaudecodeRule {
    const rulesyncFrontmatter = rulesyncRule.getFrontmatter();
    const root = rulesyncFrontmatter.root ?? false;
    const paths = this.getSettablePaths({ global });

    // The channel paths are the same under the project and the home
    // directory; only a `CLAUDE_CONFIG_DIR` relocation changes them.
    const channel = this.findChannel(rulesyncRule);
    if (channel === "loop") {
      return new ClaudecodeRule({
        outputRoot,
        frontmatter: {},
        body: rulesyncRule.getBody(),
        relativeDirPath: this.getLoopDirPath({ global }),
        relativeFilePath: CLAUDECODE_LOOP_FILE_NAME,
        validate,
        root: false,
        channel,
      });
    }
    if (channel === "output-style") {
      const sourcePath = rulesyncRule.getRelativeFilePath();
      const stem = resolveTopLevelOutputStyleStem({
        sourcePath,
        message: `Rule '${sourcePath}' sets claudecode.channel: output-style but is nested in a subdirectory: Claude Code reads only the files directly in ${CLAUDECODE_OUTPUT_STYLES_DIR_PATH}/, so move it to the top of ${RULESYNC_RULES_RELATIVE_DIR_PATH}.`,
      });
      const section = rulesyncFrontmatter.claudecode;
      const keepCodingInstructions = section?.["keep-coding-instructions"];
      return new ClaudecodeRule({
        outputRoot,
        frontmatter: {},
        body: rulesyncRule.getBody(),
        outputStyleFrontmatter: {
          ...buildOutputStyleFrontmatter({
            name: section?.name,
            description: rulesyncFrontmatter.description,
          }),
          ...(keepCodingInstructions !== undefined && {
            "keep-coding-instructions": keepCodingInstructions,
          }),
        },
        relativeDirPath: this.getOutputStylesDirPath({ global }),
        relativeFilePath: `${stem}.md`,
        validate,
        root: false,
        channel,
      });
    }

    // Convert globs to paths format
    // claudecode.paths takes precedence over globs
    const claudecodePaths = rulesyncFrontmatter.claudecode?.paths;
    const globs = rulesyncFrontmatter.globs;
    const pathsValue = claudecodePaths ?? (globs?.length ? globs : undefined);

    const claudecodeFrontmatter: ClaudecodeRuleFrontmatter = {
      paths: root ? undefined : pathsValue,
    };

    const body = rulesyncRule.getBody();

    if (root) {
      return new ClaudecodeRule({
        outputRoot,
        frontmatter: claudecodeFrontmatter,
        body,
        relativeDirPath: paths.root.relativeDirPath,
        relativeFilePath: paths.root.relativeFilePath,
        validate,
        root,
      });
    }

    if (!paths.nonRoot) {
      throw new Error(`nonRoot path is not set for ${rulesyncRule.getRelativeFilePath()}`);
    }

    return new ClaudecodeRule({
      outputRoot,
      frontmatter: claudecodeFrontmatter,
      body,
      relativeDirPath: paths.nonRoot.relativeDirPath,
      relativeFilePath: rulesyncRule.getRelativeFilePath(),
      validate,
      root,
    });
  }

  toRulesyncRule(): RulesyncRule {
    if (this.channel === "loop") {
      // Imported under the file's own name, `loop.md`.
      return new RulesyncRule({
        outputRoot: this.getOutputRoot(),
        frontmatter: { root: false, targets: ["claudecode"], claudecode: { channel: "loop" } },
        body: this.body,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: this.getRelativeFilePath(),
        validate: true,
      });
    }
    if (this.channel === "output-style") {
      // The style's frontmatter maps back onto `description` and
      // `claudecode.name` / `claudecode.keep-coding-instructions`, and the
      // file keeps its own name, so generate writes it back to the same path.
      const {
        name,
        description,
        "keep-coding-instructions": keepCodingInstructions,
      } = this.outputStyleFrontmatter;
      return new RulesyncRule({
        outputRoot: this.getOutputRoot(),
        frontmatter: {
          root: false,
          targets: ["claudecode"],
          ...(description !== undefined && { description }),
          claudecode: {
            channel: "output-style",
            ...(name !== undefined && name.trim() !== "" && { name }),
            ...(keepCodingInstructions !== undefined && {
              "keep-coding-instructions": keepCodingInstructions,
            }),
          },
        },
        body: this.body,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: this.getRelativeFilePath(),
        validate: true,
      });
    }

    // Convert paths field to globs array
    let globs: string[] | undefined;
    if (this.isRoot()) {
      globs = ["**/*"];
    } else if (this.frontmatter.paths) {
      // paths is already an array
      globs = this.frontmatter.paths;
    }

    const rulesyncFrontmatter: RulesyncRuleFrontmatter = {
      targets: ["*"],
      root: this.isRoot(),
      description: this.description,
      globs,
      ...(this.frontmatter.paths && {
        claudecode: { paths: this.frontmatter.paths },
      }),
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
    // Check if frontmatter is set (may be undefined during construction)
    if (!this.frontmatter || this.channel !== undefined) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: ClaudecodeRuleFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  getFrontmatter(): ClaudecodeRuleFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  protected static override readonly toolTarget = "claudecode";
}
