import { basename, join } from "node:path";

import { RULESYNC_CHECKS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import {
  RulesyncFile,
  RulesyncFileFromFileParams,
  RulesyncFileParams,
} from "../../types/rulesync-file.js";
import { RulesyncTargetsSchema, ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import * as v from "../../utils/valibot.js";

// looseObject preserves unknown keys during parsing
// so unknown tool-specific keys survive a generate/import round-trip.
export const RulesyncCheckFrontmatterSchema = v.looseObject({
  targets: v.optional(RulesyncTargetsSchema, ["*"]),
  description: v.optional(v.string()),
  // Kept generically named `severity` in the canonical source so a future tool
  // with its own severity naming can map onto it; maps to Amp's `severity-default`.
  // Bounded and well-documented, so a strict enum is appropriate here.
  // @see https://ampcode.com/docs/review
  severity: v.optional(v.picklist(["low", "medium", "high", "critical"])),
  tools: v.optional(v.array(v.string())),
});

// Input type allows targets to be omitted (will use default value)
type RulesyncCheckFrontmatterInput = v.InferInput<typeof RulesyncCheckFrontmatterSchema> &
  Partial<Record<ToolTarget, Record<string, unknown>>>;
// Output type has targets always present after parsing
export type RulesyncCheckFrontmatter = v.InferOutput<typeof RulesyncCheckFrontmatterSchema> &
  Partial<Record<ToolTarget, Record<string, unknown>>>;

type RulesyncCheckParams = Omit<RulesyncFileParams, "fileContent"> & {
  frontmatter: RulesyncCheckFrontmatterInput;
  body: string;
};

type RulesyncCheckSettablePaths = {
  relativeDirPath: string;
};

type RulesyncCheckFromFileParams = RulesyncFileFromFileParams;

export class RulesyncCheck extends RulesyncFile {
  private readonly frontmatter: RulesyncCheckFrontmatter;
  private readonly body: string;

  constructor({ frontmatter, body, ...rest }: RulesyncCheckParams) {
    // Parse frontmatter to apply defaults and validate
    const parseResult = v.safeParse(RulesyncCheckFrontmatterSchema, frontmatter);
    if (!parseResult.success && rest.validate !== false) {
      throw new Error(
        `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(parseResult.error)}`,
      );
    }
    // Apply defaults manually when validation is disabled but parsing failed.
    // Merge with frontmatter to preserve tool-specific sections (looseObject passthrough).
    const parsedFrontmatter: RulesyncCheckFrontmatter = parseResult.success
      ? { ...frontmatter, ...parseResult.data }
      : { ...frontmatter, targets: frontmatter?.targets ?? ["*"] };

    super({
      ...rest,
      fileContent: stringifyFrontmatter(body, parsedFrontmatter),
    });

    this.frontmatter = parsedFrontmatter;
    this.body = body;
  }

  static getSettablePaths(): RulesyncCheckSettablePaths {
    return {
      relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
    };
  }

  getFrontmatter(): RulesyncCheckFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  validate(): ValidationResult {
    // Check if frontmatter is set (may be undefined during construction)
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: RulesyncCheckFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: RulesyncCheckFromFileParams): Promise<RulesyncCheck> {
    // `relativeDirPath` overrides the class-level default when the caller
    // (a processor loading from a non-default source tree such as
    // `.rulesync.local/checks`) needs to point at a tree whose basename
    // differs from `.rulesync`. See the `inputRoots` design note.
    const dirPath = relativeDirPath ?? this.getSettablePaths().relativeDirPath;
    const filePath = join(outputRoot, dirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body: content, hasFrontmatter } = parseFrontmatter(fileContent, filePath);

    if (!hasFrontmatter) {
      throw new Error(
        `Missing frontmatter in ${filePath}. Rulesync files must begin with a YAML frontmatter block delimited by '---'.`,
      );
    }

    // Validate frontmatter using RulesyncCheckFrontmatterSchema
    const result = v.safeParse(RulesyncCheckFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${relativeFilePath}: ${formatError(result.error)}`);
    }

    const filename = basename(relativeFilePath);

    return new RulesyncCheck({
      outputRoot,
      relativeDirPath: dirPath,
      relativeFilePath: filename,
      frontmatter: result.data,
      body: content.trim(),
    });
  }
}
