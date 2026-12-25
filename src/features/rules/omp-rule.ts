import { join } from "node:path";

import {
  OMP_LAYOUT,
  OMP_MODEL_INSTRUCTIONS_DIR_NAME,
  OMP_RULE_FILE_NAME,
  OMP_RULES_DIR_NAME,
  type OmpLayout,
} from "../../constants/omp-paths.js";
import {
  RULESYNC_OVERVIEW_FILE_NAME,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import { stripControlCharacters } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import { getOmpRulesyncOutputRoot, getPiLayoutDir } from "../../utils/omp.js";
import * as v from "../../utils/valibot.js";
import { isDirectMarkdownChild } from "./output-style-paths.js";
import {
  RulesyncRule,
  RulesyncRuleFrontmatter,
  RulesyncRuleFrontmatterSchema,
} from "./rulesync-rule.js";
import {
  ToolRule,
  ToolRuleExtraFixedFile,
  ToolRuleForDeletionParams,
  ToolRuleFromFileParams,
  ToolRuleFromRulesyncRuleParams,
  ToolRuleParams,
  ToolRuleSettablePaths,
} from "./tool-rule.js";

/**
 * Frontmatter of an oh-my-pi rule file (`RuleFrontmatter` in
 * `packages/coding-agent/src/capability/rule.ts`). Only the keys rulesync
 * maps are modeled; the rest (`condition`, `scope`, `agents`, ...) pass
 * through unchanged.
 */
const OmpRuleFrontmatterSchema = v.looseObject({
  description: v.optional(v.string()),
  // `buildRule` accepts a single pattern or a list.
  globs: v.optional(v.union([v.string(), v.array(v.string())])),
  alwaysApply: v.optional(v.boolean()),
  // `false` makes discovery skip the file.
  enabled: v.optional(v.boolean()),
});

export type OmpRuleFrontmatter = v.InferOutput<typeof OmpRuleFrontmatterSchema>;

export type OmpRuleParams = Omit<ToolRuleParams, "fileContent"> & {
  frontmatter: OmpRuleFrontmatter;
  body: string;
  /** Marks a per-model instruction file (`model-instructions/<name>.md`). */
  modelInstructions?: boolean;
  /** Why import must skip the file; see {@link OmpRule.getImportSkipReason}. */
  importSkipReason?: string;
};

type OmpModelInstructions = NonNullable<
  NonNullable<RulesyncRuleFrontmatter["omp"]>["modelInstructions"]
>;

/** The only frontmatter keys oh-my-pi accepts in a per-model instruction file. */
const MODEL_INSTRUCTION_KEYS: ReadonlySet<string> = new Set(["models", "exclude", "at"]);

/**
 * The prompt sections `at` can name in oh-my-pi v19.8.14. oh-my-pi skips a
 * file with any other value, so an unlisted one is written with a warning.
 */
const MODEL_INSTRUCTION_SECTIONS: ReadonlySet<string> = new Set([
  "engineering",
  "skills_rules",
  "tools",
  "general",
  "tool_io",
  "specialized_tools",
  "exploration",
  "delegation",
  "before_editing",
  "verify",
  "cleanup",
  "delivery",
  "critical",
  "append",
]);

export type OmpRuleSettablePaths = Omit<ToolRuleSettablePaths, "root" | "nonRoot"> & {
  root: {
    relativeDirPath: string;
    relativeFilePath: string;
  };
  nonRoot: {
    relativeDirPath: string;
  };
};

/**
 * Why oh-my-pi would skip a per-model instruction file (see
 * `parseModelInstructionFile` in `src/session/model-instructions.ts`), or
 * `undefined`. An unknown `at` is let through: sections are added upstream.
 */
function findModelInstructionsProblem({
  frontmatter,
  body,
}: {
  frontmatter: Record<string, unknown>;
  body: string;
}): string | undefined {
  const unknownKeys = Object.keys(frontmatter).filter((key) => !MODEL_INSTRUCTION_KEYS.has(key));
  if (unknownKeys.length > 0) {
    return `it has unknown frontmatter key(s) ${unknownKeys.map((key) => JSON.stringify(key)).join(", ")}`;
  }
  // The source schema trims, but oh-my-pi skips a file over such a glob, and
  // import must not turn a file without effect into one that has it.
  const strings = [frontmatter.models, frontmatter.exclude, frontmatter.at].flat();
  if (strings.some((value) => typeof value === "string" && value !== value.trim())) {
    return "its `models`, `exclude` or `at` has surrounding spaces";
  }
  const parsed = v.safeParse(RulesyncRuleFrontmatterSchema, {
    omp: { modelInstructions: frontmatter },
  });
  if (!parsed.success) return "its `models`, `exclude` or `at` is missing or malformed";
  return body.trim() === "" ? "it has no body" : undefined;
}

/** Globs that match every file: equivalent to an always-apply rule. */
const UNIVERSAL_GLOBS = new Set(["**/*", "**", "*"]);

function normalizeGlobs(globs: string | string[] | undefined): string[] {
  if (globs === undefined) return [];
  return (typeof globs === "string" ? [globs] : globs).filter((glob) => glob.trim() !== "");
}

/**
 * Rule generator for oh-my-pi (`omp`).
 *
 * - Root rule: `.omp/AGENTS.md` (project) / `~/.omp/agent/AGENTS.md` (global),
 *   the native context file. It shadows a root `AGENTS.md` at the same
 *   directory depth, so the two are never loaded twice.
 * - Non-root rules: `.omp/rules/*.md` (project) / `~/.omp/agent/rules/*.md`
 *   (global) with `description` / `globs` / `alwaysApply` frontmatter.
 *
 * oh-my-pi only surfaces a rule that is `alwaysApply: true` (injected into
 * the system prompt) or has a `description` (listed in the rule index and read
 * on demand); any other rule is silently dropped. A rulesync rule with
 * universal or no globs is therefore written as `alwaysApply: true`, and a
 * glob-scoped rule without a description gets one generated from its globs,
 * as oh-my-pi itself does for glob-scoped Copilot instructions.
 *
 * oh-my-pi reads only the top level of its rules directory, so a nested
 * rulesync rule (`frontend/style.md`) is flattened into a single file name
 * (`frontend-style.md`). Import reads the same top-level `*.md` and `*.mdc`
 * files oh-my-pi does; an imported `.mdc` rule becomes a `.md` rulesync rule,
 * and generation always writes `.md`.
 *
 * A non-root rule with an `omp.modelInstructions` block is written to
 * `.omp/model-instructions/*.md` (project) / `~/.omp/agent/model-instructions/`
 * (global) instead, with only the `models` / `exclude` / `at` frontmatter of
 * that block: oh-my-pi adds it to the prompt while a matching model is active
 * and skips a file with any other key. oh-my-pi only, not its descendants.
 *
 * `.omp/RULES.md` (sticky rule) and `.omp/SYSTEM.md` (system prompt
 * replacement) are never emitted.
 *
 * @see https://github.com/can1357/oh-my-pi/blob/main/docs/context-files.md
 * Descendants of oh-my-pi with the same rule discovery (Gajae-Code) subclass
 * this and override only {@link OmpRule.layout}.
 *
 * @see https://github.com/can1357/oh-my-pi/blob/main/docs/rulebook-matching-pipeline.md
 */
export class OmpRule extends ToolRule {
  /** Directory layout; oh-my-pi descendants (Gajae-Code) override it. */
  protected static readonly layout: OmpLayout = OMP_LAYOUT;

  private readonly frontmatter: OmpRuleFrontmatter;
  private readonly body: string;
  private readonly modelInstructions: boolean;
  private readonly importSkipReason: string | undefined;

  /** The per-model instructions directory, or `undefined` for a descendant without one. */
  private static modelInstructionsDir(global: boolean): string | undefined {
    if (this.layout.toolTarget !== "omp") return undefined;
    return join(getPiLayoutDir({ layout: this.layout, global }), OMP_MODEL_INSTRUCTIONS_DIR_NAME);
  }

  private static isModelInstructionsPath({
    relativeDirPath,
    relativeFilePath,
    global,
  }: {
    relativeDirPath: string | undefined;
    relativeFilePath: string;
    global: boolean;
  }): boolean {
    const dirPath = this.modelInstructionsDir(global);
    return (
      dirPath !== undefined &&
      isDirectMarkdownChild({ outputStylesDirPath: dirPath, relativeDirPath, relativeFilePath })
    );
  }

  /** The block that opts a non-root rule into a per-model instruction file. */
  private static getModelInstructions(
    rulesyncRule: RulesyncRule,
  ): OmpModelInstructions | undefined {
    const { root, omp } = rulesyncRule.getFrontmatter();
    return this.layout.toolTarget === "omp" && !root ? omp?.modelInstructions : undefined;
  }

  /**
   * The per-model instructions directory, enumerated for import only: it also
   * holds files users write by hand that rulesync cannot tell from its own, so
   * `--delete` leaves it alone and it is not a gitignore entry.
   */
  static getExtraFixedFiles({
    global = false,
  }: { global?: boolean } = {}): ToolRuleExtraFixedFile[] {
    const relativeDirPath = this.modelInstructionsDir(global);
    return relativeDirPath === undefined
      ? []
      : [{ relativeDirPath, relativeFilePath: "*.md", importOnly: true }];
  }

  /** Warnings about `omp.modelInstructions` blocks that do not do what they look like. */
  static getRuleOptionWarnings(rules: RulesyncRule[]): string[] {
    if (this.layout.toolTarget !== "omp") return [];
    const warnings: string[] = [];
    for (const rule of rules) {
      const { root, targets, globs, omp } = rule.getFrontmatter();
      const block = omp?.modelInstructions;
      if (block === undefined || !this.isTargetedByRulesyncRule(rule)) continue;
      const fileName = stripControlCharacters(rule.getRelativeFilePath());
      if (root) {
        warnings.push(
          `${fileName} sets omp.modelInstructions, which is read on non-root rules only; ignoring it.`,
        );
        continue;
      }
      if ((targets ?? ["*"]).some((target) => target !== "omp")) {
        warnings.push(
          `${fileName} sets omp.modelInstructions but also targets other tools, which receive it as an ordinary rule for every model. Set \`targets: ["omp"]\` to keep it to the selected models.`,
        );
      }
      if (normalizeGlobs(globs).some((glob) => !UNIVERSAL_GLOBS.has(glob.trim()))) {
        warnings.push(
          `${fileName} sets both omp.modelInstructions and globs; oh-my-pi selects per-model instructions by model only, so its globs are not written for omp.`,
        );
      }
      const unknownKeys = Object.keys(block).filter((key) => !MODEL_INSTRUCTION_KEYS.has(key));
      if (unknownKeys.length > 0) {
        warnings.push(
          `${fileName} sets unknown omp.modelInstructions key(s) ${unknownKeys.map((key) => JSON.stringify(key)).join(", ")}; they are not written, because oh-my-pi skips a file that has them.`,
        );
      }
      if (block.at !== undefined && !MODEL_INSTRUCTION_SECTIONS.has(block.at)) {
        warnings.push(
          `${fileName} sets omp.modelInstructions.at to ${JSON.stringify(block.at)}, which is not a prompt section of oh-my-pi v19.8.14; oh-my-pi skips the file unless it knows the section.`,
        );
      }
      if (rule.getBody().trim() === "") {
        warnings.push(
          `${fileName} sets omp.modelInstructions but has no body; oh-my-pi skips an empty file.`,
        );
      }
    }
    return warnings;
  }

  /** oh-my-pi places per-model instructions itself; they are not rules to reference. */
  override isExcludedFromRootReferences(): boolean {
    return this.modelInstructions;
  }

  /** A file oh-my-pi itself skips must not become a rule that takes effect. */
  override getImportSkipReason(): string | undefined {
    return this.importSkipReason;
  }

  static getSettablePaths({
    global,
  }: {
    global?: boolean;
  } = {}): OmpRuleSettablePaths {
    // oh-my-pi follows `OMP_PROFILE` / `PI_CODING_AGENT_DIR` / `PI_CONFIG_DIR`
    // in global scope (see `getOmpAgentDir`); its descendants do not.
    const dir = getPiLayoutDir({ layout: this.layout, global: global ?? false });
    return {
      root: {
        relativeDirPath: join(dir, "."),
        relativeFilePath: OMP_RULE_FILE_NAME,
      },
      nonRoot: {
        relativeDirPath: join(dir, OMP_RULES_DIR_NAME),
      },
    };
  }

  constructor({
    frontmatter,
    body,
    modelInstructions = false,
    importSkipReason,
    ...rest
  }: OmpRuleParams) {
    if (rest.validate) {
      const result = v.safeParse(OmpRuleFrontmatterSchema, frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
      // The root context file is plain Markdown; rule files carry frontmatter.
      fileContent:
        rest.root || Object.values(frontmatter).every((value) => value === undefined)
          ? body
          : stringifyFrontmatter(body, frontmatter),
    });

    this.frontmatter = frontmatter;
    this.body = body;
    this.modelInstructions = modelInstructions;
    this.importSkipReason = importSkipReason;
  }

  /**
   * Read a per-model instruction file. One oh-my-pi would skip carries the
   * reason instead of throwing, so a hand-written file cannot fail the import.
   */
  private static async fromModelInstructionsFile({
    outputRoot,
    relativeDirPath,
    relativeFilePath,
    global,
  }: {
    outputRoot: string;
    relativeDirPath: string;
    relativeFilePath: string;
    global: boolean;
  }): Promise<OmpRule> {
    const filePath = join(outputRoot, relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    let frontmatter: Record<string, unknown> = {};
    let body = "";
    let problem: string | undefined;
    try {
      ({ frontmatter, body } = parseFrontmatter(fileContent, filePath));
      problem = findModelInstructionsProblem({ frontmatter, body });
    } catch {
      problem = "its frontmatter is not valid YAML";
    }
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter,
      body: body.trim(),
      validate: false,
      root: false,
      global,
      modelInstructions: true,
      ...(problem !== undefined && { importSkipReason: `${problem}, so oh-my-pi skips it.` }),
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolRuleFromFileParams): Promise<OmpRule> {
    const paths = this.getSettablePaths({ global });
    if (
      relativeDirPath !== undefined &&
      this.isModelInstructionsPath({ relativeDirPath, relativeFilePath, global })
    ) {
      return this.fromModelInstructionsFile({
        outputRoot,
        relativeDirPath,
        relativeFilePath,
        global,
      });
    }

    // A `.omp/rules/AGENTS.md` is an ordinary rule file, so the file name
    // alone does not identify the root; the directory must match too.
    const isRoot =
      relativeFilePath === paths.root.relativeFilePath &&
      (relativeDirPath === undefined || relativeDirPath === paths.root.relativeDirPath);

    if (isRoot) {
      const fileContent = await readFileContent(
        join(outputRoot, paths.root.relativeDirPath, paths.root.relativeFilePath),
      );
      return new this({
        outputRoot,
        relativeDirPath: paths.root.relativeDirPath,
        relativeFilePath: paths.root.relativeFilePath,
        frontmatter: {},
        body: fileContent.trim(),
        validate,
        root: true,
        global,
      });
    }

    const filePath = join(outputRoot, paths.nonRoot.relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body } = parseFrontmatter(fileContent, filePath);
    const result = v.safeParse(OmpRuleFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new this({
      outputRoot,
      relativeDirPath: paths.nonRoot.relativeDirPath,
      relativeFilePath,
      frontmatter: result.data,
      body: body.trim(),
      validate,
      root: false,
      global,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolRuleForDeletionParams): OmpRule {
    const paths = this.getSettablePaths({ global });
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: {},
      body: "",
      validate: false,
      root:
        relativeFilePath === paths.root.relativeFilePath &&
        relativeDirPath === paths.root.relativeDirPath,
    });
  }

  static fromRulesyncRule({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
    global = false,
  }: ToolRuleFromRulesyncRuleParams): OmpRule {
    const rulesyncFrontmatter = rulesyncRule.getFrontmatter();
    const paths = this.getSettablePaths({ global });
    const body = rulesyncRule.getBody();

    if (rulesyncFrontmatter.root) {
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

    // oh-my-pi reads only the top level of either directory.
    const relativeFilePath = rulesyncRule.getRelativeFilePath().split(/[\\/]/).join("-");
    const modelInstructions = this.getModelInstructions(rulesyncRule);
    const modelInstructionsDirPath = this.modelInstructionsDir(global);
    if (modelInstructions !== undefined && modelInstructionsDirPath !== undefined) {
      const { models, exclude, at } = modelInstructions;
      return new this({
        outputRoot,
        relativeDirPath: modelInstructionsDirPath,
        relativeFilePath,
        // No other key: oh-my-pi skips a file that has one.
        frontmatter: {
          models,
          ...(exclude !== undefined && { exclude }),
          ...(at !== undefined && { at }),
        },
        body,
        validate,
        root: false,
        modelInstructions: true,
      });
    }

    const globs = normalizeGlobs(rulesyncFrontmatter.globs);
    const scopedGlobs = globs.every((glob) => UNIVERSAL_GLOBS.has(glob.trim())) ? [] : globs;
    const frontmatter: OmpRuleFrontmatter =
      scopedGlobs.length === 0
        ? { description: rulesyncFrontmatter.description, alwaysApply: true }
        : {
            description:
              rulesyncFrontmatter.description ??
              `Rules for files matching ${scopedGlobs.join(", ")}`,
            globs: scopedGlobs,
          };

    return new this({
      outputRoot,
      relativeDirPath: paths.nonRoot.relativeDirPath,
      relativeFilePath,
      frontmatter,
      body,
      validate,
      root: false,
    });
  }

  /**
   * Where the imported `.rulesync/` file is written: the native output root,
   * or the rulesync home when oh-my-pi's agent directory has been moved by
   * the environment in global scope.
   */
  protected getRulesyncOutputRoot(): string {
    const layout = (this.constructor as typeof OmpRule).layout;
    if (layout.toolTarget !== "omp") return this.getOutputRoot();
    return getOmpRulesyncOutputRoot({
      nativeOutputRoot: this.getOutputRoot(),
      global: this.global,
    });
  }

  toRulesyncRule(): RulesyncRule {
    if (this.modelInstructions) {
      return new RulesyncRule({
        outputRoot: this.getRulesyncOutputRoot(),
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: this.getRelativeFilePath(),
        // Scoped to omp: any other tool would apply it to every model.
        frontmatter: {
          root: false,
          targets: ["omp"],
          omp: { modelInstructions: this.frontmatter as OmpModelInstructions },
        },
        body: this.body,
        validate: true,
      });
    }

    const scopedGlobs = normalizeGlobs(this.frontmatter.globs);
    const rulesyncFrontmatter: RulesyncRuleFrontmatter = this.isRoot()
      ? { targets: ["*"], root: true, description: this.description, globs: ["**/*"] }
      : {
          targets: ["*"],
          root: false,
          description: this.frontmatter.description,
          globs:
            this.frontmatter.alwaysApply === true || scopedGlobs.length === 0
              ? ["**/*"]
              : scopedGlobs,
        };

    return new RulesyncRule({
      outputRoot: this.getRulesyncOutputRoot(),
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: this.isRoot()
        ? RULESYNC_OVERVIEW_FILE_NAME
        : this.getRelativeFilePath().replace(/\.mdc$/, ".md"),
      validate: true,
    });
  }

  validate(): ValidationResult {
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: OmpRuleFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  getFrontmatter(): OmpRuleFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  // The target comes from the layout, so a descendant overrides only `layout`.
  static override isTargetedByRulesyncRule(rulesyncRule: RulesyncRule): boolean {
    return this.isTargetedByRulesyncRuleDefault({
      rulesyncRule,
      toolTarget: this.layout.toolTarget,
    });
  }
}
