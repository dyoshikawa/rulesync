import { join } from "node:path";

import {
  OMP_LAYOUT,
  OMP_RULE_FILE_NAME,
  OMP_RULES_DIR_NAME,
  type OmpLayout,
} from "../../constants/omp-paths.js";
import {
  RULESYNC_OVERVIEW_FILE_NAME,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import { getOmpRulesyncOutputRoot, getPiLayoutDir } from "../../utils/omp.js";
import * as v from "../../utils/valibot.js";
import { RulesyncRule, RulesyncRuleFrontmatter } from "./rulesync-rule.js";
import {
  ToolRule,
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
};

export type OmpRuleSettablePaths = Omit<ToolRuleSettablePaths, "root" | "nonRoot"> & {
  root: {
    relativeDirPath: string;
    relativeFilePath: string;
  };
  nonRoot: {
    relativeDirPath: string;
  };
};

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

  constructor({ frontmatter, body, ...rest }: OmpRuleParams) {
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
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolRuleFromFileParams): Promise<OmpRule> {
    const paths = this.getSettablePaths({ global });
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
      relativeFilePath: rulesyncRule.getRelativeFilePath().split(/[\\/]/).join("-"),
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
