import { join } from "node:path";

import { KILO_AGENTS_DIR_PATH, KILO_GLOBAL_AGENTS_DIR_PATH } from "../../constants/kilo-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import { ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import * as v from "../../utils/valibot.js";
import { OpenCodeStyleSubagent, OpenCodeStyleSubagentParams } from "./opencode-style-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";
import {
  ToolSubagent,
  ToolSubagentForDeletionParams,
  ToolSubagentFromFileParams,
  ToolSubagentFromRulesyncSubagentParams,
  ToolSubagentSettablePaths,
} from "./tool-subagent.js";

/** Default `mode` applied to Kilo subagents (single source of truth). */
const KILO_DEFAULT_MODE = "all";

export const KiloSubagentFrontmatterSchema = v.looseObject({
  description: v.optional(v.string()),
  mode: v.optional(v.string(), KILO_DEFAULT_MODE),
  name: v.optional(v.string()),
  displayName: v.optional(v.string()),
  deprecated: v.optional(v.boolean()),
  native: v.optional(v.boolean()),
  hidden: v.optional(v.boolean()),
  top_p: v.optional(v.number()),
  temperature: v.optional(v.number()),
  color: v.optional(v.string()),
  // Kilo custom modes accept a per-tool permission object (`{ <tool>: { allow,
  // deny, ask } }`, glob-aware), in addition to a bare string. Accept both so an
  // object value is no longer rejected. https://kilo.ai/docs/customize/custom-modes
  permission: v.optional(v.union([v.string(), v.record(v.string(), v.unknown())])),
  model: v.optional(v.string()),
  variant: v.optional(v.string()),
  prompt: v.optional(v.string()),
  options: v.optional(v.record(v.string(), v.unknown())),
  // Maximum agentic iterations before Kilo forces a text-only response — a
  // positive integer, not a list of step objects. Kilo's deprecated `maxSteps`
  // alias is neither modeled nor normalized: it passes through this looseObject
  // untouched, so a file that uses it keeps using it.
  // https://kilo.ai/docs/customize/custom-subagents
  steps: v.optional(v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(1)))),
  disable: v.optional(v.boolean()),
});
export type KiloSubagentFrontmatter = v.InferOutput<typeof KiloSubagentFrontmatterSchema>;
export type KiloSubagentParams = Omit<OpenCodeStyleSubagentParams, "frontmatter"> & {
  frontmatter: KiloSubagentFrontmatter;
};

export class KiloSubagent extends OpenCodeStyleSubagent {
  declare protected readonly frontmatter: KiloSubagentFrontmatter;

  constructor(params: KiloSubagentParams) {
    // Apply the Kilo schema (which also fills the `mode` default) up front so the
    // stored frontmatter is normalized and `validate()` can stay side-effect-free.
    // Kilo's schema is a strict superset of the parent's, so the parent's own
    // validation is redundant — pass `validate: false` to skip it (the check has
    // already happened here).
    let frontmatter = params.frontmatter;
    if (params.validate !== false) {
      const result = v.safeParse(KiloSubagentFrontmatterSchema, params.frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(params.relativeDirPath, params.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
      frontmatter = result.data;
    }

    super({ ...params, frontmatter, validate: false });
  }

  protected getToolTarget(): Extract<ToolTarget, "opencode" | "kilo"> {
    return "kilo";
  }

  getFrontmatter(): KiloSubagentFrontmatter {
    return this.frontmatter;
  }

  /**
   * Pure validation (matches every sibling subagent): checks the stored
   * frontmatter against the Kilo schema without mutating it. Default application
   * happens in the constructor, not here.
   */
  validate(): ValidationResult {
    return validateFrontmatterSchema({
      schema: KiloSubagentFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  static getSettablePaths({
    global = false,
  }: {
    global?: boolean;
  } = {}): ToolSubagentSettablePaths {
    return {
      relativeDirPath: global ? KILO_GLOBAL_AGENTS_DIR_PATH : KILO_AGENTS_DIR_PATH,
    };
  }

  static fromRulesyncSubagent({
    outputRoot = process.cwd(),
    rulesyncSubagent,
    validate = true,
    global = false,
    logger,
  }: ToolSubagentFromRulesyncSubagentParams): ToolSubagent {
    const rulesyncFrontmatter = rulesyncSubagent.getFrontmatter();
    const kiloSection = this.getToolSectionForTarget({
      rulesyncSubagent,
      logger,
      toolTarget: "kilo",
    });

    const parseResult = v.safeParse(KiloSubagentFrontmatterSchema, {
      ...kiloSection,
      description: rulesyncFrontmatter.description,
      ...(rulesyncFrontmatter.name && { name: rulesyncFrontmatter.name }),
    });

    if (!parseResult.success) {
      throw new Error(
        `Invalid frontmatter in ${rulesyncSubagent.getRelativeFilePath()}: ${formatError(parseResult.error)}`,
      );
    }
    const kiloFrontmatter: KiloSubagentFrontmatter = parseResult.data;

    const body = rulesyncSubagent.getBody();
    const fileContent = stringifyFrontmatter(body, kiloFrontmatter);
    const paths = this.getSettablePaths({ global });

    return new KiloSubagent({
      outputRoot,
      frontmatter: kiloFrontmatter,
      body,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: rulesyncSubagent.getRelativeFilePath(),
      fileContent,
      validate,
      global,
    });
  }

  static isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean {
    return this.isTargetedByRulesyncSubagentDefault({
      rulesyncSubagent,
      toolTarget: "kilo",
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolSubagentFromFileParams): Promise<KiloSubagent> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body: content } = parseFrontmatter(fileContent, filePath);

    const result = v.safeParse(KiloSubagentFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new KiloSubagent({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      frontmatter: result.data,
      body: content.trim(),
      fileContent,
      validate,
      global,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolSubagentForDeletionParams): KiloSubagent {
    return new KiloSubagent({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: { description: "", mode: KILO_DEFAULT_MODE },
      body: "",
      fileContent: "",
      validate: false,
      global,
    });
  }
}
