import { join } from "node:path";

import { z } from "zod/mini";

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
import { stripControlCharacters } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import { ClaudecodeLanguageSettings } from "./claudecode-language-settings.js";
import {
  buildOutputStyleFrontmatter,
  getOutputStyleRuleOptionWarnings,
  isDirectMarkdownChild,
  isOutputStyleChannel,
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
const ClaudecodeRuleFrontmatterSchema = z.object({
  paths: z.optional(z.array(z.string())),
});

export type ClaudecodeRuleFrontmatter = z.infer<typeof ClaudecodeRuleFrontmatterSchema>;

/**
 * Frontmatter of a Claude Code custom output style. Every field is optional,
 * and Claude Code ignores unknown ones, so the schema stays loose.
 * `force-for-plugin` only applies to a plugin's styles; it is accepted here
 * so a hand-written project style still imports.
 * @see https://code.claude.com/docs/en/output-styles
 */
const ClaudecodeOutputStyleFrontmatterSchema = z.looseObject({
  name: z.optional(z.string()),
  description: z.optional(z.string()),
  "keep-coding-instructions": z.optional(z.boolean()),
  "force-for-plugin": z.optional(z.boolean()),
});

export type ClaudecodeOutputStyleFrontmatter = z.infer<
  typeof ClaudecodeOutputStyleFrontmatterSchema
>;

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
      return {
        root: {
          relativeDirPath: join(CLAUDECODE_DIR, "."),
          relativeFilePath: CLAUDECODE_RULE_FILE_NAME,
        },
        nonRoot: {
          relativeDirPath: join(CLAUDECODE_DIR, CLAUDECODE_RULES_DIR_NAME),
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
  static getExtraFixedFiles(_params: { global?: boolean } = {}): ToolRuleExtraFixedFile[] {
    return [
      {
        relativeDirPath: CLAUDECODE_DIR,
        relativeFilePath: CLAUDECODE_LOOP_FILE_NAME,
        importOnly: true,
      },
      {
        relativeDirPath: CLAUDECODE_OUTPUT_STYLES_DIR_PATH,
        relativeFilePath: OUTPUT_STYLE_FILE_GLOB,
        importOnly: true,
      },
    ];
  }

  /**
   * Warnings about `claudecode` channel frontmatter: see
   * {@link getOutputStyleRuleOptionWarnings}, plus `keep-coding-instructions`
   * without `channel: output-style`, a `loop` rule that also targets other
   * tools, and a `loop.md` past the size Claude Code truncates at.
   */
  static getRuleOptionWarnings(rules: RulesyncRule[]): string[] {
    const isTargeted = (rule: RulesyncRule) => this.isTargetedByRulesyncRule(rule);
    const warnings = getOutputStyleRuleOptionWarnings({
      rules,
      sectionKey: "claudecode",
      isTargetedByRulesyncRule: isTargeted,
    });
    const loopBodies: string[] = [];
    for (const rule of rules) {
      const frontmatter = rule.getFrontmatter();
      const section = frontmatter.claudecode;
      if (frontmatter.root || !section || !isTargeted(rule)) {
        continue;
      }
      const fileName = stripControlCharacters(rule.getRelativeFilePath());
      if (section.channel !== "output-style" && section["keep-coding-instructions"] !== undefined) {
        warnings.push(
          `${fileName} sets claudecode.keep-coding-instructions, which is read only with claudecode.channel: output-style; ignoring it.`,
        );
      }
      if (section.channel === "loop") {
        loopBodies.push(rule.getBody().trim());
        if ((frontmatter.targets ?? ["*"]).some((target) => target !== "claudecode")) {
          warnings.push(
            `${fileName} sets claudecode.channel: loop but also targets other tools, which receive it as an ordinary rule. Set \`targets: ["claudecode"]\` to keep the /loop prompt to Claude Code.`,
          );
        }
      }
    }
    const loopBytes = Buffer.byteLength(
      loopBodies.filter((body) => body.length > 0).join("\n\n"),
      "utf8",
    );
    if (loopBytes > CLAUDECODE_LOOP_MAX_BYTES) {
      warnings.push(
        `The claudecode.channel: loop rules add up to ${loopBytes} bytes in ${CLAUDECODE_DIR}/${CLAUDECODE_LOOP_FILE_NAME}, but Claude Code truncates loop.md beyond ${CLAUDECODE_LOOP_MAX_BYTES} bytes.`,
      );
    }
    return warnings;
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

  private static isLoopPath({
    relativeDirPath,
    relativeFilePath,
  }: {
    relativeDirPath: string | undefined;
    relativeFilePath: string;
  }): boolean {
    return relativeDirPath === CLAUDECODE_DIR && relativeFilePath === CLAUDECODE_LOOP_FILE_NAME;
  }

  private static isOutputStylePath({
    relativeDirPath,
    relativeFilePath,
  }: {
    relativeDirPath: string | undefined;
    relativeFilePath: string;
  }): boolean {
    return isDirectMarkdownChild({
      outputStylesDirPath: CLAUDECODE_OUTPUT_STYLES_DIR_PATH,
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
      const result = ClaudecodeRuleFrontmatterSchema.safeParse(frontmatter);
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
    if (this.isLoopPath({ relativeDirPath: overrideDirPath, relativeFilePath })) {
      const fileContent = await readFileContent(
        join(outputRoot, CLAUDECODE_DIR, CLAUDECODE_LOOP_FILE_NAME),
      );
      return new ClaudecodeRule({
        outputRoot,
        relativeDirPath: CLAUDECODE_DIR,
        relativeFilePath: CLAUDECODE_LOOP_FILE_NAME,
        frontmatter: {},
        body: fileContent.trim(),
        validate,
        root: false,
        channel: "loop",
      });
    }

    if (this.isOutputStylePath({ relativeDirPath: overrideDirPath, relativeFilePath })) {
      return this.outputStyleFromFile({ outputRoot, relativeFilePath, validate });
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
    const result = ClaudecodeRuleFrontmatterSchema.safeParse(frontmatter);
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
  }: {
    outputRoot: string;
    relativeFilePath: string;
    validate: boolean;
  }): Promise<ClaudecodeRule> {
    const filePath = join(outputRoot, CLAUDECODE_OUTPUT_STYLES_DIR_PATH, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const base = {
      outputRoot,
      relativeDirPath: CLAUDECODE_OUTPUT_STYLES_DIR_PATH,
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
    const result = ClaudecodeOutputStyleFrontmatterSchema.safeParse(parsed.frontmatter);
    if (!result.success) {
      return new ClaudecodeRule({
        ...base,
        body: parsed.body.trim(),
        importSkipReason: `its frontmatter is invalid (${formatError(result.error)}).`,
      });
    }
    return new ClaudecodeRule({
      ...base,
      body: parsed.body.trim(),
      outputStyleFrontmatter: result.data,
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
    // directory, so they do not depend on `global`.
    const channel = this.findChannel(rulesyncRule);
    if (channel === "loop") {
      return new ClaudecodeRule({
        outputRoot,
        frontmatter: {},
        body: rulesyncRule.getBody(),
        relativeDirPath: CLAUDECODE_DIR,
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
        relativeDirPath: CLAUDECODE_OUTPUT_STYLES_DIR_PATH,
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
