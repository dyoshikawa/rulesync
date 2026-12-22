import { join } from "node:path";

import { CLAUDECODE_AGENTS_DIR_PATH } from "../../constants/claudecode-paths.js";
import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { getClaudecodeRelativeDirPath } from "../../utils/claudecode-config-dir.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import type { Logger } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import { warnOnOversizedClaudecodeFrontmatter } from "../shared/claudecode-frontmatter-size.js";
import { RulesyncSubagent, RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";
import {
  parseGeneratedSubagentFrontmatter,
  ToolSubagent,
  ToolSubagentForDeletionParams,
  ToolSubagentFromFileParams,
  ToolSubagentFromRulesyncSubagentParams,
  ToolSubagentSettablePaths,
} from "./tool-subagent.js";

// looseObject preserves unknown keys during parsing
export const ClaudecodeSubagentFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.optional(v.string()),
  model: v.optional(v.string()),
  tools: v.optional(v.union([v.string(), v.array(v.string())])),
  disallowedTools: v.optional(v.union([v.string(), v.array(v.string())])),
  permissionMode: v.optional(v.string()),
  maxTurns: v.optional(v.number()),
  skills: v.optional(v.union([v.string(), v.array(v.string())])),
  color: v.optional(v.string()),
  memory: v.optional(v.string()),
  effort: v.optional(v.string()),
  isolation: v.optional(v.string()),
  background: v.optional(v.boolean()),
  initialPrompt: v.optional(v.string()),
  // Nested config objects are accepted loosely for now; dedicated schemas are a follow-up.
  mcpServers: v.optional(v.unknown()),
  hooks: v.optional(v.unknown()),
});

export type ClaudecodeSubagentFrontmatter = v.InferOutput<
  typeof ClaudecodeSubagentFrontmatterSchema
>;

export type ClaudecodeSubagentParams = {
  frontmatter: ClaudecodeSubagentFrontmatter;
  body: string;
} & AiFileParams;

export class ClaudecodeSubagent extends ToolSubagent {
  private readonly frontmatter: ClaudecodeSubagentFrontmatter;
  private readonly body: string;

  constructor({ frontmatter, body, ...rest }: ClaudecodeSubagentParams) {
    // Set properties before calling super to ensure they're available for validation
    if (rest.validate !== false) {
      const result = v.safeParse(ClaudecodeSubagentFrontmatterSchema, frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
    });

    this.frontmatter = frontmatter;
    this.body = body;
  }

  static getSettablePaths({ global }: { global?: boolean } = {}): ToolSubagentSettablePaths {
    // `CLAUDE_CONFIG_DIR` relocates `~/.claude/agents/` in global scope.
    return {
      relativeDirPath: getClaudecodeRelativeDirPath({
        global,
        relativeDirPath: CLAUDECODE_AGENTS_DIR_PATH,
      }),
    };
  }

  getFrontmatter(): ClaudecodeSubagentFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  override getImportIdentity(): string {
    return this.frontmatter.name;
  }

  toRulesyncSubagent(): RulesyncSubagent {
    const { name, description, model, ...restFields } = this.frontmatter;

    // Build claudecode section with known and unknown fields
    const claudecodeSection: Record<string, unknown> = {
      ...(model && { model }),
      ...restFields,
    };

    const isNested = this.getRelativeFilePath().split(/[/\\]/u).length > 1;
    const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
      // Other targets may only support flat agent directories. Keep nested
      // Claude imports scoped to Claude so a default generate cannot create
      // target files that their orphan sweeps will never discover.
      targets: isNested ? (["claudecode"] as const) : (["*"] as const),
      name,
      description,
      // Only include claudecode section if there are fields
      ...(Object.keys(claudecodeSection).length > 0 && { claudecode: claudecodeSection }),
    };

    return new RulesyncSubagent({
      outputRoot: ".", // RulesyncCommand outputRoot is always the project root directory
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: this.getRelativeFilePath(),
      validate: true,
    });
  }

  /**
   * Last chance to adjust the tool frontmatter before it is written. The base
   * implementation only warns about names Claude Code rejects; plugin-scoped
   * subclasses extend it to drop fields Claude Code refuses to honor for
   * plugin-shipped agents.
   */
  protected static sanitizeFrontmatter({
    frontmatter,
    relativeFilePath,
    logger,
  }: {
    frontmatter: ClaudecodeSubagentFrontmatter;
    relativeFilePath: string;
    logger?: Logger;
  }): ClaudecodeSubagentFrontmatter {
    // Claude Code 2.1.218 rejects agent markdown files whose name contains `:`,
    // which it reserves for plugin namespacing (`<plugin>:<agent>`). The name is
    // the author's to fix, so warn rather than failing the whole generate run.
    // @see https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md
    if (frontmatter.name.includes(":")) {
      logger?.warn(
        `Claude Code will reject the subagent in ${relativeFilePath}: the name "${frontmatter.name}" ` +
          `contains ":", which is reserved for plugin namespacing.`,
      );
    }
    return frontmatter;
  }

  static fromRulesyncSubagent({
    outputRoot = process.cwd(),
    rulesyncSubagent,
    validate = true,
    global = false,
    logger,
  }: ToolSubagentFromRulesyncSubagentParams): ToolSubagent {
    const rulesyncFrontmatter = rulesyncSubagent.getFrontmatter();
    const claudecodeSection = this.filterToolSpecificSection(
      this.getToolSectionForTarget({ rulesyncSubagent, toolTarget: "claudecode", logger }),
      ["name", "description"],
    );

    // Build claudecode frontmatter from rulesync frontmatter + claudecode section
    const rawClaudecodeFrontmatter = {
      name: rulesyncFrontmatter.name,
      description: rulesyncFrontmatter.description,
      ...claudecodeSection,
    };

    // Validate with ClaudecodeSubagentFrontmatterSchema (validates model if present)
    const parsedFrontmatter = parseGeneratedSubagentFrontmatter({
      schema: ClaudecodeSubagentFrontmatterSchema,
      frontmatter: rawClaudecodeFrontmatter,
      toolTarget: "claudecode",
      rulesyncSubagent,
    });

    const claudecodeFrontmatter = this.sanitizeFrontmatter({
      frontmatter: parsedFrontmatter,
      relativeFilePath: rulesyncSubagent.getRelativeFilePath(),
      logger,
    });

    // Generate proper file content with Claude Code specific frontmatter
    const body = rulesyncSubagent.getBody();
    const fileContent = stringifyFrontmatter(body, claudecodeFrontmatter);
    warnOnOversizedClaudecodeFrontmatter({
      kind: "agent",
      name: rulesyncSubagent.getRelativeFilePath(),
      frontmatter: claudecodeFrontmatter,
      global,
      logger,
    });

    const paths = this.getSettablePaths({ global });

    return new ClaudecodeSubagent({
      outputRoot: outputRoot,
      frontmatter: claudecodeFrontmatter,
      body,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: rulesyncSubagent.getRelativeFilePath(),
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
      schema: ClaudecodeSubagentFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  static isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean {
    return this.isTargetedByRulesyncSubagentDefault({
      rulesyncSubagent,
      toolTarget: "claudecode",
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolSubagentFromFileParams): Promise<ClaudecodeSubagent> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);
    // Read file content
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body: content } = parseFrontmatter(fileContent, filePath);

    // Validate frontmatter using ClaudecodeSubagentFrontmatterSchema
    const result = v.safeParse(ClaudecodeSubagentFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new ClaudecodeSubagent({
      outputRoot: outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: relativeFilePath,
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
  }: ToolSubagentForDeletionParams): ClaudecodeSubagent {
    return new ClaudecodeSubagent({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: { name: "", description: "" },
      body: "",
      fileContent: "",
      validate: false,
    });
  }
}
