import { join } from "node:path";

import { z } from "zod/mini";

import { OPENHANDS_RULES_DIR_PATH } from "../../constants/openhands-paths.js";
import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import { RulesyncRule, RulesyncRuleFrontmatter } from "./rulesync-rule.js";
import {
  ToolRule,
  ToolRuleForDeletionParams,
  ToolRuleFromFileParams,
  ToolRuleFromRulesyncRuleParams,
  ToolRuleSettablePaths,
} from "./tool-rule.js";

// Legacy OpenHands skill frontmatter, limited to what a rule needs. `paths`
// makes the file a path-triggered rule (injected when the agent reads, edits
// or creates a matching workspace file); without it the file is always loaded.
// OpenHands also accepts `paths` as a comma-separated string.
// @see https://docs.openhands.dev/overview/skills/path
const OpenhandsRuleFrontmatterSchema = z.looseObject({
  description: z.optional(z.string()),
  paths: z.optional(z.union([z.string(), z.array(z.string())])),
});

export type OpenhandsRuleFrontmatter = z.infer<typeof OpenhandsRuleFrontmatterSchema>;

/** Globs that match the whole project, and so mean "always loaded". */
const UNIVERSAL_GLOBS = new Set(["**/*", "*", "**"]);

export type OpenhandsRuleParams = {
  frontmatter: OpenhandsRuleFrontmatter;
  body: string;
} & Omit<AiFileParams, "fileContent">;

export type OpenhandsRuleSettablePaths = Omit<ToolRuleSettablePaths, "root"> & {
  nonRoot: {
    relativeDirPath: string;
  };
};

function normalizePaths(paths: OpenhandsRuleFrontmatter["paths"]): string[] {
  const list = typeof paths === "string" ? paths.split(",") : (paths ?? []);
  return list.map((path) => path.trim()).filter((path) => path.length > 0);
}

/**
 * Rule generator for **OpenHands**: each non-root rule becomes a legacy
 * OpenHands skill file `.openhands/skills/rules/<name>.md`. A rule with
 * `globs` gets a `paths:` list and is injected only when the agent touches a
 * matching file (a path-triggered rule); a rule without globs, or with globs
 * that match everything, is always loaded.
 *
 * The root rule is not written: OpenHands reads the `AGENTS.md` the `agentsmd`
 * target writes (the factory's `skipsRootRule`).
 *
 * @see https://docs.openhands.dev/overview/skills/path
 */
export class OpenhandsRule extends ToolRule {
  private readonly frontmatter: OpenhandsRuleFrontmatter;
  private readonly body: string;

  static getSettablePaths(_options: { global?: boolean } = {}): OpenhandsRuleSettablePaths {
    return {
      nonRoot: {
        relativeDirPath: OPENHANDS_RULES_DIR_PATH,
      },
    };
  }

  constructor({ frontmatter, body, ...rest }: OpenhandsRuleParams) {
    if (rest.validate) {
      const result = OpenhandsRuleFrontmatterSchema.safeParse(frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
      fileContent: stringifyFrontmatter(body, frontmatter, { avoidBlockScalars: true }),
    });

    this.frontmatter = frontmatter;
    this.body = body;
  }

  static fromRulesyncRule({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
  }: ToolRuleFromRulesyncRuleParams): OpenhandsRule {
    const rulesyncFrontmatter = rulesyncRule.getFrontmatter();
    const globs = (rulesyncFrontmatter.globs ?? [])
      .map((glob) => glob.trim())
      .filter((glob) => glob.length > 0);
    const isAlwaysLoaded = globs.length === 0 || globs.some((glob) => UNIVERSAL_GLOBS.has(glob));
    const description = rulesyncFrontmatter.description?.trim();

    const frontmatter: OpenhandsRuleFrontmatter = {
      ...(description && { description }),
      ...(!isAlwaysLoaded && { paths: globs }),
    };

    return new OpenhandsRule({
      outputRoot,
      frontmatter,
      body: rulesyncRule.getBody(),
      relativeDirPath: this.getSettablePaths().nonRoot.relativeDirPath,
      relativeFilePath: rulesyncRule.getRelativeFilePath(),
      validate,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
  }: ToolRuleFromFileParams): Promise<OpenhandsRule> {
    const relativeDirPath = this.getSettablePaths().nonRoot.relativeDirPath;
    const filePath = join(outputRoot, relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body } = parseFrontmatter(fileContent, filePath);

    const result = OpenhandsRuleFrontmatterSchema.safeParse(frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new OpenhandsRule({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: result.data,
      body: body.trim(),
      validate,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolRuleForDeletionParams): OpenhandsRule {
    return new OpenhandsRule({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: {},
      body: "",
      validate: false,
    });
  }

  toRulesyncRule(): RulesyncRule {
    const paths = normalizePaths(this.frontmatter.paths);
    const rulesyncFrontmatter: RulesyncRuleFrontmatter = {
      targets: ["*"],
      root: false,
      description: this.frontmatter.description,
      // A file without `paths` is always loaded, which other tools express
      // as a rule that matches every file.
      globs: paths.length > 0 ? paths : ["**/*"],
    };

    return new RulesyncRule({
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: this.relativeFilePath,
      validate: true,
    });
  }

  validate(): ValidationResult {
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: OpenhandsRuleFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  getFrontmatter(): OpenhandsRuleFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  protected static override readonly toolTarget = "openhands";
}
