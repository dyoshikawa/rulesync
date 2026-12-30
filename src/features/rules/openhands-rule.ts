import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";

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
import * as v from "../../utils/valibot.js";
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
const OpenhandsRuleFrontmatterSchema = v.looseObject({
  description: v.optional(v.string()),
  paths: v.optional(v.union([v.string(), v.array(v.string())])),
});

export type OpenhandsRuleFrontmatter = v.InferOutput<typeof OpenhandsRuleFrontmatterSchema>;

/**
 * File names OpenHands does not load as rules from a skills directory:
 * `README.md` is skipped, `SKILL.md` turns its directory into one Agent Skill
 * (so none of the other files there load), and the third-party instruction
 * names are loaded as always-on context under a fixed name that the root
 * `AGENTS.md` already claims. Compared case-insensitively, like OpenHands.
 * @see https://github.com/OpenHands/software-agent-sdk/blob/v1.65.0/openhands-sdk/openhands/sdk/skills/skill.py
 */
const RESERVED_FILE_NAMES = new Set([
  "readme.md",
  "skill.md",
  "agents.md",
  "agent.md",
  "claude.md",
  "gemini.md",
]);

/** Files in the rules directory rulesync neither imports nor deletes. */
const UNOWNED_FILE_NAMES = new Set(["readme.md", "skill.md"]);

function hasFileNameIn(relativeFilePath: string, names: ReadonlySet<string>): boolean {
  return names.has(basename(relativeFilePath).toLowerCase());
}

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

/**
 * OpenHands splits a `paths` string on every comma, also inside a brace group,
 * so `*.{ts,tsx}` is the two globs `*.{ts` and `tsx}` there. The import reads
 * it the same way, so the rule keeps the scope it has in OpenHands. A `paths`
 * list is not split.
 *
 * @see https://github.com/OpenHands/software-agent-sdk/blob/v1.73.1/openhands-sdk/openhands/sdk/skills/skill.py `Skill._parse_paths`
 */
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
      const result = v.safeParse(OpenhandsRuleFrontmatterSchema, frontmatter);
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

    const result = v.safeParse(OpenhandsRuleFrontmatterSchema, frontmatter);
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

  /** `README.md` and `SKILL.md` are not rules rulesync wrote, so `--delete` leaves them. */
  override isDeletable(): boolean {
    return !hasFileNameIn(this.relativeFilePath, UNOWNED_FILE_NAMES);
  }

  static getNonRootImportSkipWarning({
    relativeFilePath,
    nonRootRelativeDirPath,
  }: {
    relativeFilePath: string;
    nonRootRelativeDirPath: string;
  }): string | undefined {
    return hasFileNameIn(relativeFilePath, UNOWNED_FILE_NAMES)
      ? `Skipping ${join(nonRootRelativeDirPath, relativeFilePath)} on OpenHands rules import: OpenHands does not read it as a rule.`
      : undefined;
  }

  /**
   * Leave out rules named `README.md` or `SKILL.md`: OpenHands does not read
   * them as rules, and rulesync never deletes such files from the rules
   * directory (see {@link isDeletable}), so writing one would leave an orphan
   * behind (a leftover `SKILL.md` would hide every rule there).
   */
  static alignRulesyncRules(rules: RulesyncRule[]): { rules: RulesyncRule[]; warnings: string[] } {
    const skipped = rules.filter(
      (rule) =>
        !rule.getFrontmatter().root &&
        hasFileNameIn(rule.getRelativeFilePath(), UNOWNED_FILE_NAMES),
    );
    return {
      rules: rules.filter((rule) => !skipped.includes(rule)),
      warnings: skipped.map(
        (rule) =>
          `Skipping the rule ${join(RULESYNC_RULES_RELATIVE_DIR_PATH, rule.getRelativeFilePath())} for ` +
          "OpenHands: it does not load README.md or SKILL.md as a rule (it skips README.md and treats " +
          "SKILL.md as an Agent Skill). Rename the rule.",
      ),
    };
  }

  /**
   * Warn about rules whose file name OpenHands loads as always-on
   * instructions instead of a rule (see {@link RESERVED_FILE_NAMES}).
   */
  static getRuleOptionWarnings(rules: RulesyncRule[]): string[] {
    return rules
      .filter(
        (rule) =>
          !rule.getFrontmatter().root &&
          !rule.getFrontmatter().localRoot &&
          this.isTargetedByRulesyncRule(rule) &&
          hasFileNameIn(rule.getRelativeFilePath(), RESERVED_FILE_NAMES) &&
          !hasFileNameIn(rule.getRelativeFilePath(), UNOWNED_FILE_NAMES),
      )
      .map(
        (rule) =>
          `The rule ${join(RULESYNC_RULES_RELATIVE_DIR_PATH, rule.getRelativeFilePath())} is written to ` +
          `${join(OPENHANDS_RULES_DIR_PATH, rule.getRelativeFilePath())}, but OpenHands loads AGENTS.md, ` +
          "AGENT.md, CLAUDE.md or GEMINI.md as always-on instructions under a fixed name, not as a rule. " +
          "Rename the rule.",
      );
  }

  /**
   * Warn when a `SKILL.md` sits directly in the rules directory: OpenHands
   * then loads the directory as one Agent Skill and none of the rules in it.
   */
  static async getGenerationWarnings({ outputRoot }: { outputRoot: string }): Promise<string[]> {
    const rulesDir = join(outputRoot, OPENHANDS_RULES_DIR_PATH);
    let entries: string[];
    try {
      entries = await readdir(rulesDir);
    } catch {
      return [];
    }
    const skillFile = entries.find((entry) => entry.toLowerCase() === "skill.md");
    if (skillFile === undefined) {
      return [];
    }
    return [
      `${join(OPENHANDS_RULES_DIR_PATH, skillFile)} makes OpenHands load ${OPENHANDS_RULES_DIR_PATH} as a ` +
        "single Agent Skill, so none of the generated rules there are loaded. Move or remove it.",
    ];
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
