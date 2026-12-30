import { join } from "node:path";

import {
  CODEBUDDY_DIR,
  CODEBUDDY_RULE_FILE_NAME,
  CODEBUDDY_RULES_DIR_NAME,
} from "../../constants/codebuddy-paths.js";
import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import type { RulesyncTargets } from "../../types/tool-targets.js";
import { splitBraceAwareList } from "../../utils/brace-aware-list.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import * as v from "../../utils/valibot.js";
import { warnOnImportedGlobsWithoutPattern } from "./imported-globs.js";
import { RulesyncRule, RulesyncRuleFrontmatter } from "./rulesync-rule.js";
import {
  ToolRule,
  ToolRuleBuildLocalRootFileParams,
  ToolRuleForDeletionParams,
  ToolRuleFromFileParams,
  ToolRuleFromRulesyncRuleParams,
  ToolRuleParams,
  ToolRuleSettablePaths,
  ToolRuleSettablePathsGlobal,
} from "./tool-rule.js";

/**
 * Frontmatter schema for CodeBuddy Code modular rules.
 * @see https://www.codebuddy.ai/docs/cli/memory
 */
const CodebuddyRuleFrontmatterSchema = v.object({
  description: v.optional(v.string()),
  // Documented as `string`/`string[]`, and every example in the Rule Control
  // Fields section uses the bare-string form, so both have to parse.
  paths: v.optional(v.union([v.string(), v.array(v.string())])),
  alwaysApply: v.optional(v.boolean()),
  // Defaults to `true`; `false` makes CodeBuddy skip loading the rule
  // entirely, so it has to survive an import/generate round trip.
  enabled: v.optional(v.boolean()),
});

export type CodebuddyRuleFrontmatter = v.InferOutput<typeof CodebuddyRuleFrontmatterSchema>;

/**
 * Normalizes the documented `string` / `string[]` shapes of `paths` to the
 * list form the rest of the adapter works with, splitting a comma-separated
 * scalar into its patterns (see `splitBraceAwareList`). An empty list
 * and an empty string both mean "no paths".
 */
function normalizeCodebuddyPaths(paths: string | string[] | undefined): string[] | undefined {
  if (paths === undefined) {
    return undefined;
  }
  const list = (typeof paths === "string" ? splitBraceAwareList(paths) : paths).filter(
    (path) => path.trim() !== "",
  );
  return list.length > 0 ? list : undefined;
}

/**
 * A universal glob (matching everything) is redundant on an Always Apply
 * rule and, paired with `alwaysApply: true`, is the same semantic conflict
 * `CursorRule.resolveCursorGlobs` avoids for Cursor: `alwaysApply` already
 * applies the rule everywhere, so also emitting an explicit
 * `paths: ["**\/*"]` is at best redundant and, on a subsequent
 * import/generate round-trip, misleadingly implies the rule is scoped by
 * path rather than always-on.
 */
const UNIVERSAL_PATHS = new Set(["**/*", "*"]);

export type CodebuddyRuleParams = Omit<ToolRuleParams, "fileContent"> & {
  frontmatter: CodebuddyRuleFrontmatter;
  body: string;
};

export type CodebuddyRuleSettablePaths = Omit<ToolRuleSettablePaths, "root"> & {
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

export type CodebuddyRuleSettablePathsGlobal = ToolRuleSettablePathsGlobal;

/**
 * Rule generator for CodeBuddy Code, Tencent Cloud's terminal coding agent
 * (`@tencent-ai/codebuddy-code`). Its configuration surface mirrors Claude
 * Code closely.
 *
 * Rules format:
 * - {project}/CODEBUDDY.md (root: true), also read from {project}/.codebuddy/CODEBUDDY.md
 * - {project}/.codebuddy/rules/*.md (root: false, with optional
 *   `description` / `paths` / `alwaysApply` / `enabled` frontmatter)
 * - Global: ~/.codebuddy/CODEBUDDY.md and ~/.codebuddy/rules/*.md
 *
 * @see https://www.codebuddy.ai/docs/cli/memory
 * @see https://www.codebuddy.ai/docs/cli/codebuddy-dir
 */
export class CodebuddyRule extends ToolRule {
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
    // `CODEBUDDY.local.md` sits next to the project-root `CODEBUDDY.md` — the
    // primary root, not the `.codebuddy/` alternative one — and is a plain
    // memory file with no rule frontmatter.
    const paths = CodebuddyRule.getSettablePaths({ global });
    return new CodebuddyRule({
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

  private readonly frontmatter: CodebuddyRuleFrontmatter;
  private readonly body: string;

  static getSettablePaths({
    global,
  }: {
    global?: boolean;
  } = {}): CodebuddyRuleSettablePaths | CodebuddyRuleSettablePathsGlobal {
    if (global) {
      // CodeBuddy Code reads user-scoped rules from `~/.codebuddy/rules/*.md`
      // (https://www.codebuddy.ai/docs/cli/codebuddy-dir), so global non-root
      // rules are generated there instead of being dropped.
      return {
        root: {
          relativeDirPath: join(CODEBUDDY_DIR, "."),
          relativeFilePath: CODEBUDDY_RULE_FILE_NAME,
        },
        nonRoot: {
          relativeDirPath: join(CODEBUDDY_DIR, CODEBUDDY_RULES_DIR_NAME),
        },
      };
    }
    return {
      root: {
        relativeDirPath: ".",
        relativeFilePath: CODEBUDDY_RULE_FILE_NAME,
      },
      alternativeRoots: [
        {
          relativeDirPath: CODEBUDDY_DIR,
          relativeFilePath: CODEBUDDY_RULE_FILE_NAME,
        },
      ],
      nonRoot: {
        relativeDirPath: join(CODEBUDDY_DIR, CODEBUDDY_RULES_DIR_NAME),
      },
    };
  }

  constructor({ frontmatter, body, ...rest }: CodebuddyRuleParams) {
    // Validate frontmatter before calling super
    if (rest.validate) {
      const result = v.safeParse(CodebuddyRuleFrontmatterSchema, frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
      // Root file: no frontmatter (a plain memory file); Non-root file: with
      // optional description/enabled/alwaysApply/paths frontmatter.
      fileContent: rest.root ? body : CodebuddyRule.generateFileContent(body, frontmatter),
    });

    this.frontmatter = frontmatter;
    this.body = body;
  }

  private static generateFileContent(body: string, frontmatter: CodebuddyRuleFrontmatter): string {
    if (
      frontmatter.description === undefined &&
      frontmatter.paths === undefined &&
      frontmatter.alwaysApply === undefined &&
      frontmatter.enabled === undefined
    ) {
      return body;
    }
    return stringifyFrontmatter(body, {
      description: frontmatter.description,
      enabled: frontmatter.enabled,
      alwaysApply: frontmatter.alwaysApply,
      paths: frontmatter.paths,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
    relativeDirPath: overrideDirPath,
  }: ToolRuleFromFileParams): Promise<CodebuddyRule> {
    const paths = this.getSettablePaths({ global });
    const isRoot = relativeFilePath === paths.root.relativeFilePath;

    if (isRoot) {
      const rootDirPath = overrideDirPath ?? paths.root.relativeDirPath;
      const fileContent = await readFileContent(
        join(outputRoot, rootDirPath, paths.root.relativeFilePath),
      );

      return new CodebuddyRule({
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

    const result = v.safeParse(CodebuddyRuleFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new CodebuddyRule({
      outputRoot,
      relativeDirPath: paths.nonRoot.relativeDirPath,
      relativeFilePath,
      frontmatter: result.data,
      body: content.trim(),
      validate,
      root: false,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolRuleForDeletionParams): CodebuddyRule {
    const paths = this.getSettablePaths({ global });
    const isRoot = relativeFilePath === paths.root.relativeFilePath;

    return new CodebuddyRule({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: {},
      body: "",
      validate: false,
      root: isRoot,
    });
  }

  /**
   * Resolves the `paths` / `alwaysApply` pair against CodeBuddy's Rule Type
   * Determination table, which reads:
   *
   * | `alwaysApply`    | `paths`   | Rule type                          |
   * | ---------------- | --------- | ---------------------------------- |
   * | `true` (default) | any       | ALWAYS — always injected            |
   * | `false`          | has value | MANUAL — triggered on matching file |
   * | `false`          | none      | not supported; the rule is dropped  |
   *
   * The default being `true` is the opposite of Cursor, which the adapter was
   * modeled on. The shipped loader (`@tencent-ai/codebuddy-code` 2.151.0,
   * `dist/codebuddy.js`) is looser than the table — it resolves
   * `alwaysApply = fm.alwaysApply === true || (!hasPaths && fm.alwaysApply !== false)`,
   * so `paths` without `alwaysApply` is already MANUAL — but the explicit
   * `alwaysApply: false` is written anyway: it is correct under both readings
   * and the documented one is what a reader of the file goes by.
   *
   * @see https://www.codebuddy.ai/docs/cli/memory
   */
  private static resolveCodebuddyRuleType({
    paths,
    alwaysApply,
  }: {
    paths: string[] | undefined;
    alwaysApply: boolean | undefined;
  }): Pick<CodebuddyRuleFrontmatter, "paths" | "alwaysApply"> {
    const scopedPaths =
      paths && paths.length > 0 && !paths.every((path) => UNIVERSAL_PATHS.has(path.trim()))
        ? paths
        : undefined;

    if (alwaysApply === true) {
      // ALWAYS ignores `paths`, so a universal glob is pure noise; a scoped
      // one is kept because dropping it would lose the author's intent.
      return { paths: scopedPaths, alwaysApply: true };
    }
    if (scopedPaths === undefined) {
      // `alwaysApply: false` with no paths is the row CodeBuddy refuses to
      // load, so leave the key implicit and let the documented default apply
      // rather than emitting a rule the tool silently ignores.
      return { paths: undefined, alwaysApply: undefined };
    }
    return { paths: scopedPaths, alwaysApply: false };
  }

  static fromRulesyncRule({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
    global = false,
  }: ToolRuleFromRulesyncRuleParams): CodebuddyRule {
    const rulesyncFrontmatter = rulesyncRule.getFrontmatter();
    const root = rulesyncFrontmatter.root ?? false;
    const paths = this.getSettablePaths({ global });
    const body = rulesyncRule.getBody();

    if (root) {
      return new CodebuddyRule({
        outputRoot,
        frontmatter: {},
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

    // codebuddy.paths takes precedence over the canonical globs.
    const codebuddyPaths = normalizeCodebuddyPaths(rulesyncFrontmatter.codebuddy?.paths);
    const globs = rulesyncFrontmatter.globs;
    const ruleType = CodebuddyRule.resolveCodebuddyRuleType({
      paths: codebuddyPaths ?? (globs?.length ? globs : undefined),
      alwaysApply: rulesyncFrontmatter.codebuddy?.alwaysApply,
    });

    // For overlapping parameters, the tool-specific value takes precedence
    // over the shared rulesync value.
    const description =
      rulesyncFrontmatter.codebuddy?.description ?? rulesyncFrontmatter.description;

    const codebuddyFrontmatter: CodebuddyRuleFrontmatter = {
      description,
      paths: ruleType.paths,
      alwaysApply: ruleType.alwaysApply,
      enabled: rulesyncFrontmatter.codebuddy?.enabled,
    };

    return new CodebuddyRule({
      outputRoot,
      frontmatter: codebuddyFrontmatter,
      body,
      relativeDirPath: paths.nonRoot.relativeDirPath,
      relativeFilePath: rulesyncRule.getRelativeFilePath(),
      validate,
      root,
    });
  }

  toRulesyncRule(): RulesyncRule {
    const targets: RulesyncTargets = ["*"];

    if (this.isRoot()) {
      const rulesyncFrontmatter: RulesyncRuleFrontmatter = {
        targets,
        root: true,
        description: this.description,
        globs: ["**/*"],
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

    // An Always Apply rule with no explicit paths is always-on for every
    // other tool too, so it maps to the universal glob, mirroring the Cursor
    // adapter's `alwaysApply` handling. This follows the shipped loader (see
    // `resolveCodebuddyRuleType`): a file is ALWAYS when `alwaysApply: true`
    // is set, or when it has no `paths` and does not say `false`. `paths`
    // without `alwaysApply` is therefore a path-triggered rule, and the key is
    // carried over as written — materializing `true` there would turn the
    // scope into an always-on rule on the next generate.
    const sourcePaths = normalizeCodebuddyPaths(this.frontmatter.paths) ?? [];
    warnOnImportedGlobsWithoutPattern({
      toolName: "CodeBuddy",
      field: "paths",
      value: this.frontmatter.alwaysApply === true ? undefined : this.frontmatter.paths,
      globs: sourcePaths,
      filePath: this.getFilePath(),
    });
    const isAlways =
      this.frontmatter.alwaysApply === true ||
      (sourcePaths.length === 0 && this.frontmatter.alwaysApply !== false);
    const globs = sourcePaths.length === 0 && isAlways ? ["**/*"] : sourcePaths;
    const alwaysApply = this.frontmatter.alwaysApply;

    const rulesyncFrontmatter: RulesyncRuleFrontmatter = {
      targets,
      root: false,
      description: this.frontmatter.description,
      globs,
      ...((this.frontmatter.paths !== undefined ||
        this.frontmatter.alwaysApply !== undefined ||
        this.frontmatter.enabled !== undefined ||
        this.frontmatter.description !== undefined) && {
        codebuddy: {
          paths: sourcePaths.length > 0 ? sourcePaths : undefined,
          alwaysApply,
          enabled: this.frontmatter.enabled,
          description: this.frontmatter.description,
        },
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
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: CodebuddyRuleFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  getFrontmatter(): CodebuddyRuleFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  protected static override readonly toolTarget = "codebuddy";
}
