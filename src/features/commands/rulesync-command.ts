import { join } from "node:path";

import { RULESYNC_COMMANDS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import {
  RulesyncFile,
  RulesyncFileFromFileParams,
  RulesyncFileParams,
} from "../../types/rulesync-file.js";
import { resolveToolTargetAliasesInBlocks } from "../../types/tool-target-aliases.js";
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
// Tool-specific sections (e.g., claudecode:, copilot:) are preserved as additional keys
export const RulesyncCommandFrontmatterSchema = v.looseObject({
  targets: v.optional(RulesyncTargetsSchema, ["*"]),
  description: v.optional(v.string()),
  takt: v.optional(
    v.looseObject({
      name: v.optional(v.string()),
      // Facet inheritance: emit a leading `{extends:<parent>}` directive (Takt 0.39.0+).
      // Commands map to the `instructions` facet, which supports inheritance.
      extends: v.optional(v.string()),
    }),
  ),
});

// Input type allows targets to be omitted (will use default value)
type RulesyncCommandFrontmatterInput = v.InferInput<typeof RulesyncCommandFrontmatterSchema> &
  Partial<Record<ToolTarget, Record<string, unknown>>>;
// Output type has targets always present after parsing
export type RulesyncCommandFrontmatter = v.InferOutput<typeof RulesyncCommandFrontmatterSchema> &
  Partial<Record<ToolTarget, Record<string, unknown>>>;

export type RulesyncCommandParams = {
  frontmatter: RulesyncCommandFrontmatterInput;
  body: string;
} & Omit<RulesyncFileParams, "fileContent">;

export type RulesyncCommandSettablePaths = {
  relativeDirPath: string;
};

export class RulesyncCommand extends RulesyncFile {
  private readonly frontmatter: RulesyncCommandFrontmatter;
  private readonly body: string;

  constructor({ frontmatter: rawFrontmatter, body, ...rest }: RulesyncCommandParams) {
    // A section under a deprecated target alias (`grokcli:`) is read as its
    // replacement's section.
    const frontmatter = resolveToolTargetAliasesInBlocks({
      value: rawFrontmatter,
      label: join(rest.relativeDirPath, rest.relativeFilePath),
    }) as RulesyncCommandParams["frontmatter"];
    // Parse frontmatter to apply defaults and validate
    const parseResult = v.safeParse(RulesyncCommandFrontmatterSchema, frontmatter);
    if (!parseResult.success && rest.validate) {
      throw new Error(
        `Invalid frontmatter in ${join(rest.outputRoot ?? process.cwd(), rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(parseResult.error)}`,
      );
    }
    // Apply defaults manually when validation is disabled but parsing failed
    // Merge with frontmatter to preserve tool-specific sections (looseObject passthrough)
    const parsedFrontmatter: RulesyncCommandFrontmatter = parseResult.success
      ? { ...frontmatter, ...parseResult.data }
      : { ...frontmatter, targets: frontmatter.targets ?? ["*"] };

    super({
      ...rest,
      fileContent: stringifyFrontmatter(body, parsedFrontmatter),
    });

    this.frontmatter = parsedFrontmatter;
    this.body = body;
  }

  static getSettablePaths(): RulesyncCommandSettablePaths {
    return {
      relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
    };
  }

  getFrontmatter(): RulesyncCommandFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  withRelativeFilePath(newRelativeFilePath: string): RulesyncCommand {
    return new RulesyncCommand({
      outputRoot: this.getOutputRoot(),
      relativeDirPath: this.getRelativeDirPath(),
      relativeFilePath: newRelativeFilePath,
      frontmatter: this.getFrontmatter(),
      body: this.getBody(),
    });
  }

  validate(): ValidationResult {
    // Check if frontmatter is set (may be undefined during construction)
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: RulesyncCommandFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: RulesyncFileFromFileParams): Promise<RulesyncCommand> {
    // `relativeDirPath` overrides the class-level default when the caller
    // (a processor loading from a non-default source tree such as
    // `.rulesync.local/commands`) needs to point at a tree whose basename
    // differs from `.rulesync`. See the `inputRoots` design note.
    const dirPath = relativeDirPath ?? RulesyncCommand.getSettablePaths().relativeDirPath;
    const filePath = join(outputRoot, dirPath, relativeFilePath);

    const fileContent = await readFileContent(filePath);
    const { frontmatter, body: content, hasFrontmatter } = parseFrontmatter(fileContent, filePath);

    if (!hasFrontmatter) {
      throw new Error(
        `Missing frontmatter in ${filePath}. Rulesync files must begin with a YAML frontmatter block delimited by '---'.`,
      );
    }

    // Validate frontmatter using CommandFrontmatterSchema
    const result = v.safeParse(RulesyncCommandFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${relativeFilePath}: ${formatError(result.error)}`);
    }

    return new RulesyncCommand({
      outputRoot,
      relativeDirPath: dirPath,
      relativeFilePath,
      frontmatter: result.data,
      body: content.trim(),
    });
  }
}
