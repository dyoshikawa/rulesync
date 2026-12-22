import { basename, join } from "node:path";

import { AMP_CHECKS_GLOBAL_DIR, AMP_CHECKS_PROJECT_DIR } from "../../constants/amp-paths.js";
import { RULESYNC_CHECKS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { ALL_TOOL_TARGETS, type ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import * as v from "../../utils/valibot.js";
import { RulesyncCheck, RulesyncCheckFrontmatter } from "./rulesync-check.js";
import {
  ToolCheck,
  ToolCheckForDeletionParams,
  ToolCheckFromFileParams,
  ToolCheckFromRulesyncCheckParams,
  ToolCheckSettablePaths,
} from "./tool-check.js";

// looseObject preserves unknown keys during parsing
// so unknown Amp-specific keys survive a generate/import round-trip.
// `severity-default` is bounded and documented, so a strict enum is appropriate.
// @see https://ampcode.com/docs/review
export const AmpCheckFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.optional(v.string()),
  "severity-default": v.optional(v.picklist(["low", "medium", "high", "critical"])),
  tools: v.optional(v.array(v.string())),
});

export type AmpCheckFrontmatter = v.InferOutput<typeof AmpCheckFrontmatterSchema>;

type AmpCheckParams = {
  frontmatter: AmpCheckFrontmatter;
  body: string;
} & Omit<AiFileParams, "fileContent"> & {
    // When omitted, the raw file content is derived from `frontmatter` + `body`.
    fileContent?: string;
  };

/**
 * Represents an Amp code review check.
 *
 * Amp reads code review checks as Markdown files with YAML frontmatter,
 * scoped to the project (`.agents/checks/`) and user-wide (`~/.config/amp/checks/`;
 * Amp also reads `~/.config/agents/checks/`, which rulesync does not write).
 * Amp has since removed `amp review` and deprecated project-defined checks
 * in `.agents/checks/`, together with the `@amp/review-checks` plugin that runs
 * them. rulesync keeps writing this format because Goose discovers the same
 * `.agents/checks/` directory and existing setups may still load the plugin.
 * @see https://ampcode.com/docs/review
 */
export class AmpCheck extends ToolCheck {
  private readonly frontmatter: AmpCheckFrontmatter;
  private readonly body: string;

  constructor({ frontmatter, body, fileContent, ...rest }: AmpCheckParams) {
    // Set properties before calling super to ensure they're available for validation
    if (rest.validate !== false) {
      const result = v.safeParse(
        (new.target as typeof AmpCheck).getFrontmatterSchema(),
        frontmatter,
      );
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
      fileContent: fileContent ?? stringifyFrontmatter(body, frontmatter),
    });

    this.frontmatter = frontmatter;
    this.body = body;
  }

  /**
   * The tool target this check format belongs to, which is also the name of
   * its tool-specific frontmatter section. Goose reads the same per-file
   * format with a few extra keys, so `GooseCheck` reuses this class through
   * these hooks.
   */
  protected static getCheckToolTarget(): ToolTarget {
    return "amp";
  }

  /** The frontmatter schema a check file of this tool is validated against. */
  protected static getFrontmatterSchema(): v.GenericSchema<unknown, AmpCheckFrontmatter> {
    return AmpCheckFrontmatterSchema;
  }

  /**
   * Frontmatter keys only this tool reads. Import moves them into the tool's
   * own section so they are not passed on to every other checks target.
   */
  protected static getToolOnlyKeys(): readonly string[] {
    return [];
  }

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolCheckSettablePaths {
    return {
      relativeDirPath: global ? AMP_CHECKS_GLOBAL_DIR : AMP_CHECKS_PROJECT_DIR,
    };
  }

  getFrontmatter(): AmpCheckFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  toRulesyncCheck(): RulesyncCheck {
    // The `name` field is re-derived from the file basename on generate, so it is
    // intentionally dropped here (the file basename carries the check identity).
    const {
      name: _name,
      description,
      "severity-default": severityDefault,
      tools,
      ...restFields
    } = this.frontmatter;

    // Keys only this tool reads go into its own section, so they stay with it.
    const checkClass = this.constructor as typeof AmpCheck;
    const toolOnlyKeys = new Set(checkClass.getToolOnlyKeys());
    const sharedFields = Object.fromEntries(
      Object.entries(restFields).filter(([key]) => !toolOnlyKeys.has(key)),
    );
    const toolSection = Object.fromEntries(
      Object.entries(restFields).filter(([key]) => toolOnlyKeys.has(key)),
    );

    const rulesyncFrontmatter: RulesyncCheckFrontmatter = {
      targets: ["*"] as const,
      ...(description !== undefined && { description }),
      ...(severityDefault !== undefined && { severity: severityDefault }),
      ...(tools !== undefined && { tools }),
      ...sharedFields,
      ...(Object.keys(toolSection).length > 0 && {
        [checkClass.getCheckToolTarget()]: toolSection,
      }),
    };

    return new RulesyncCheck({
      outputRoot: ".", // RulesyncCheck outputRoot is always the project root directory
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
      relativeFilePath: this.getRelativeFilePath(),
      validate: true,
    });
  }

  static fromRulesyncCheck({
    outputRoot = process.cwd(),
    rulesyncCheck,
    validate = true,
    global = false,
  }: ToolCheckFromRulesyncCheckParams): AmpCheck {
    const rulesyncFrontmatter = rulesyncCheck.getFrontmatter();
    const relativeFilePath = rulesyncCheck.getRelativeFilePath();

    // Amp requires `name`; derive it from the source file basename.
    const name = basename(relativeFilePath, ".md");

    // Drop the standard targeting field and map `severity` to Amp's
    // `severity-default`; everything else (including unknown keys) passes through.
    const { targets: _targets, description, severity, tools, ...restFields } = rulesyncFrontmatter;

    // Tool-target sections (e.g. `amp:`) are per-tool overrides, not check
    // content: exclude them all from the passthrough, then merge this tool's
    // own section last so a tool-specific value takes precedence over the
    // canonical one. `name` is excluded from the override because the check
    // identity is carried by the file basename.
    const toolTargetKeys = new Set<string>(ALL_TOOL_TARGETS);
    const passthroughFields = Object.fromEntries(
      Object.entries(restFields).filter(([key]) => !toolTargetKeys.has(key) && key !== "name"),
    );
    const toolTarget = this.getCheckToolTarget();
    const rawSection = rulesyncFrontmatter[toolTarget];
    const toolSection = this.filterToolSpecificSection(
      rawSection !== null && typeof rawSection === "object" && !Array.isArray(rawSection)
        ? (rawSection as Record<string, unknown>)
        : {},
      ["name"],
    );

    const rawAmpFrontmatter = {
      name,
      ...(description !== undefined && { description }),
      ...(severity !== undefined && { "severity-default": severity }),
      ...(tools !== undefined && { tools }),
      ...passthroughFields,
      ...toolSection,
    };

    const result = v.safeParse(this.getFrontmatterSchema(), rawAmpFrontmatter);
    if (!result.success) {
      throw new Error(
        `Invalid ${toolTarget} check frontmatter in ${relativeFilePath}: ${formatError(result.error)}`,
      );
    }

    const ampFrontmatter = result.data;
    const body = rulesyncCheck.getBody();
    const fileContent = stringifyFrontmatter(body, ampFrontmatter);
    const paths = this.getSettablePaths({ global });

    return new this({
      outputRoot,
      frontmatter: ampFrontmatter,
      body,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      fileContent,
      validate,
    });
  }

  validate(): ValidationResult {
    // Check if frontmatter is set (may be undefined during construction)
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: (this.constructor as typeof AmpCheck).getFrontmatterSchema(),
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  static isTargetedByRulesyncCheck(rulesyncCheck: RulesyncCheck): boolean {
    return this.isTargetedByRulesyncCheckDefault({
      rulesyncCheck,
      toolTarget: this.getCheckToolTarget(),
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolCheckFromFileParams): Promise<AmpCheck> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);
    // Read file content
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body: content } = parseFrontmatter(fileContent, filePath);

    const result = v.safeParse(this.getFrontmatterSchema(), frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      frontmatter: result.data,
      body: content.trim(),
      fileContent,
      validate,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolCheckForDeletionParams): AmpCheck {
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: { name: "" },
      body: "",
      fileContent: "",
      validate: false,
    });
  }
}
