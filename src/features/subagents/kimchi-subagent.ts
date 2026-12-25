import { basename, extname, join } from "node:path";

import { KIMCHI_AGENTS_DIR_NAME } from "../../constants/kimchi-paths.js";
import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import { getKimchiRelativeDirPath, getKimchiRulesyncOutputRoot } from "../../utils/kimchi.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSubagent, type RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";
import {
  ToolSubagent,
  type ToolSubagentForDeletionParams,
  type ToolSubagentFromFileParams,
  type ToolSubagentFromRulesyncSubagentParams,
  type ToolSubagentSettablePaths,
} from "./tool-subagent.js";

// Every key is optional upstream; the others (`display_name`, `models`,
// `thinking`, `tools`, `disallowed_tools`, `extensions`, `skills`, `max_turns`,
// `prompt_mode`, ...) pass through the `kimchi` section as authored.
// https://github.com/getkimchi/kimchi/blob/v1.70.1/docs/agents.md#frontmatter-reference
const KimchiSubagentFrontmatterSchema = v.looseObject({
  description: v.optional(v.string()),
});

type KimchiSubagentFrontmatter = v.InferOutput<typeof KimchiSubagentFrontmatterSchema>;

type KimchiSubagentParams = AiFileParams & {
  frontmatter: KimchiSubagentFrontmatter;
  body: string;
};

/**
 * Kimchi subagent: a Markdown file with YAML frontmatter directly in
 * `.kimchi/agents/` (project, trusted folders only; wins over a user agent of
 * the same name) or `~/.config/kimchi/harness/agents/` (user). The body is the
 * subagent's system prompt.
 *
 * Kimchi names an agent by its file name and reads no `name` key, so none is
 * written.
 *
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/docs/agents.md
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/src/extensions/agents/personas/custom-agents.ts
 */
export class KimchiSubagent extends ToolSubagent {
  private readonly frontmatter: KimchiSubagentFrontmatter;
  private readonly body: string;

  constructor({ frontmatter, body, ...rest }: KimchiSubagentParams) {
    if (rest.validate !== false) {
      const result = v.safeParse(KimchiSubagentFrontmatterSchema, frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }
    super(rest);
    this.frontmatter = frontmatter;
    this.body = body;
  }

  static getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolSubagentSettablePaths {
    return {
      relativeDirPath: getKimchiRelativeDirPath({
        global,
        relativeDirPath: KIMCHI_AGENTS_DIR_NAME,
      }),
    };
  }

  getFrontmatter(): KimchiSubagentFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  toRulesyncSubagent(): RulesyncSubagent {
    // A `name` left in a file written for another tool has no effect in Kimchi.
    const { name: _name, description, ...rest } = this.frontmatter;
    const fileName = basename(this.getRelativeFilePath());
    const frontmatter: RulesyncSubagentFrontmatter = {
      targets: ["*"],
      name: basename(fileName, extname(fileName)),
      ...(description !== undefined && { description }),
      ...(Object.keys(rest).length > 0 && { kimchi: rest }),
    };

    return new RulesyncSubagent({
      outputRoot: getKimchiRulesyncOutputRoot({
        nativeOutputRoot: this.outputRoot,
        global: this.global,
      }),
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: this.getRelativeFilePath(),
      frontmatter,
      body: this.body,
      validate: true,
      global: this.global,
    });
  }

  static fromRulesyncSubagent({
    outputRoot = process.cwd(),
    rulesyncSubagent,
    validate = true,
    global = false,
    logger,
  }: ToolSubagentFromRulesyncSubagentParams): KimchiSubagent {
    const { description } = rulesyncSubagent.getFrontmatter();
    const { name: _name, ...section } = this.getToolSectionForTarget({
      rulesyncSubagent,
      toolTarget: "kimchi",
      logger,
    });
    const frontmatter = {
      ...(description !== undefined && { description }),
      ...section,
    } as KimchiSubagentFrontmatter;
    const body = rulesyncSubagent.getBody();

    return new this({
      outputRoot,
      relativeDirPath: this.getSettablePaths({ global }).relativeDirPath,
      relativeFilePath: rulesyncSubagent.getRelativeFilePath(),
      frontmatter,
      body,
      fileContent: stringifyFrontmatter(body, frontmatter, { avoidBlockScalars: true }),
      validate,
      global,
    });
  }

  validate(): ValidationResult {
    return validateFrontmatterSchema({
      schema: KimchiSubagentFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  static isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean {
    return this.isTargetedByRulesyncSubagentDefault({ rulesyncSubagent, toolTarget: "kimchi" });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolSubagentFromFileParams): Promise<KimchiSubagent> {
    const { relativeDirPath } = this.getSettablePaths({ global });
    const filePath = join(outputRoot, relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body } = parseFrontmatter(fileContent, filePath);
    const result = v.safeParse(KimchiSubagentFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: result.data,
      body: body.trim(),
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
  }: ToolSubagentForDeletionParams): KimchiSubagent {
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: {},
      body: "",
      fileContent: "",
      validate: false,
      global,
    });
  }
}
