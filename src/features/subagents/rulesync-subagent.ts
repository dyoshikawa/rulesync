import { join } from "node:path";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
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
// Tool-specific sections (e.g., claudecode:) are preserved as additional keys
export const RulesyncSubagentFrontmatterSchema = v.looseObject({
  targets: v.optional(RulesyncTargetsSchema, ["*"]),
  name: v.string(),
  description: v.optional(v.string()),
  // Amp custom agents, generated as `amp.createAgent` configs in a
  // rulesync-owned plugin. `model` is required by Amp; `toolName` and
  // `description` describe the delegating tool; every other key is passed to
  // `createAgent` as is. https://ampcode.com/docs/plugin-api
  amp: v.optional(
    v.looseObject({
      model: v.optional(v.string()),
      toolName: v.optional(v.string()),
      description: v.optional(v.string()),
      instructions: v.optional(v.string()),
      reasoningEffort: v.optional(v.string()),
      omitDefaultSystemPrompt: v.optional(v.boolean()),
      compactionThresholdTokens: v.optional(v.pipe(v.number(), v.safeInteger(), v.gtValue(0))),
      features: v.optional(v.array(v.string())),
      display: v.optional(v.looseObject({ label: v.string(), color: v.optional(v.string()) })),
    }),
  ),
  takt: v.optional(
    v.looseObject({
      name: v.optional(v.string()),
    }),
  ),
  roo: v.optional(
    v.looseObject({
      slug: v.optional(v.string()),
      whenToUse: v.optional(v.string()),
      roleDefinition: v.optional(v.string()),
      customInstructions: v.optional(v.string()),
      groups: v.optional(v.array(v.unknown())),
    }),
  ),
  // IBM Bob custom modes: Roo's mode fields, in their own section because Bob
  // spells its tool groups differently (`execute` rather than `command`).
  bob: v.optional(
    v.looseObject({
      slug: v.optional(v.string()),
      whenToUse: v.optional(v.string()),
      roleDefinition: v.optional(v.string()),
      customInstructions: v.optional(v.string()),
      groups: v.optional(v.array(v.unknown())),
      // `allowedSubagents` is left untyped: import lifts whatever a hand-written
      // file holds, and generation emits it only when it is a string list.
    }),
  ),
  // Zoo Code (community continuation of Roo Code): shared mode fields ride the
  // `roo:` section above; this section carries only the post-fork divergence.
  zoocode: v.optional(
    v.looseObject({
      /** Per-mode MCP server allowlist (Zoo Code v3.60.0+); omitted = all. */
      allowedMcpServers: v.optional(v.array(v.string())),
    }),
  ),
  // ZCode's documented subagent keys, spelled out so their types are checked
  // here rather than only once the file is written. They are camelCase and
  // case-sensitive; unknown keys still ride through, as everywhere else.
  zcode: v.optional(
    v.looseObject({
      model: v.optional(v.string()),
      thoughtLevel: v.optional(v.string()),
      color: v.optional(v.string()),
      tools: v.optional(v.array(v.string())),
      disallowedTools: v.optional(v.array(v.string())),
      maxTurns: v.optional(v.pipe(v.number(), v.safeInteger(), v.gtValue(0))),
      injectAgentsMd: v.optional(v.boolean()),
      mcpServers: v.optional(v.array(v.string())),
    }),
  ),
  // Pool's documented per-agent keys (`subagents.agents.<name>` of its
  // settings file), spelled out so their types are checked when the rulesync
  // file is read. `description`/`instructions` override the shared field and
  // the body; unknown keys still ride through, as everywhere else.
  pool: v.optional(
    v.looseObject({
      type: v.optional(v.picklist(["in_process", "command", "agent_server"])),
      description: v.optional(v.string()),
      instructions: v.optional(v.string()),
      command: v.optional(v.string()),
      args: v.optional(v.array(v.string())),
      env: v.optional(v.record(v.string(), v.string())),
      agent_server: v.optional(v.string()),
      session_config_options: v.optional(v.record(v.string(), v.unknown())),
      inherit_agent_config: v.optional(v.boolean()),
      disabled: v.optional(v.boolean()),
    }),
  ),
  vibe: v.optional(
    v.looseObject({
      agent_type: v.optional(v.picklist(["agent", "subagent"])),
      display_name: v.optional(v.string()),
      description: v.optional(v.string()),
      safety: v.optional(v.string()),
      active_model: v.optional(v.string()),
      system_prompt: v.optional(v.string()),
      system_prompt_id: v.optional(v.string()),
      compaction_prompt: v.optional(v.string()),
      compaction_prompt_id: v.optional(v.string()),
      enabled_tools: v.optional(v.array(v.string())),
      disabled_tools: v.optional(v.array(v.string())),
      tools: v.optional(v.record(v.string(), v.looseObject({}))),
    }),
  ),
});

// Input type allows targets to be omitted (will use default value)
type RulesyncSubagentFrontmatterInput = v.InferInput<typeof RulesyncSubagentFrontmatterSchema> &
  Partial<Record<ToolTarget, Record<string, unknown>>>;
// Output type has targets always present after parsing
export type RulesyncSubagentFrontmatter = v.InferOutput<typeof RulesyncSubagentFrontmatterSchema> &
  Partial<Record<ToolTarget, Record<string, unknown>>>;

export type RulesyncSubagentParams = Omit<RulesyncFileParams, "fileContent"> & {
  frontmatter: RulesyncSubagentFrontmatterInput;
  body: string;
};

export type RulesyncSubagentSettablePaths = {
  relativeDirPath: string;
};

export type RulesyncSubagentFromFileParams = RulesyncFileFromFileParams;

export class RulesyncSubagent extends RulesyncFile {
  private readonly frontmatter: RulesyncSubagentFrontmatter;
  private readonly body: string;

  constructor({ frontmatter: rawFrontmatter, body, ...rest }: RulesyncSubagentParams) {
    // A section under a deprecated target alias (`grokcli:`) is read as its
    // replacement's section.
    const frontmatter = resolveToolTargetAliasesInBlocks({
      value: rawFrontmatter,
      label: join(rest.relativeDirPath, rest.relativeFilePath),
    }) as RulesyncSubagentParams["frontmatter"];
    // Parse frontmatter to apply defaults and validate
    const parseResult = v.safeParse(RulesyncSubagentFrontmatterSchema, frontmatter);
    if (!parseResult.success && rest.validate !== false) {
      throw new Error(
        `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(parseResult.error)}`,
      );
    }
    // Apply defaults manually when validation is disabled but parsing failed
    // Merge with frontmatter to preserve tool-specific sections (looseObject passthrough)
    const parsedFrontmatter: RulesyncSubagentFrontmatter = parseResult.success
      ? { ...frontmatter, ...parseResult.data }
      : { ...frontmatter, targets: frontmatter?.targets ?? ["*"] };

    super({
      ...rest,
      fileContent: stringifyFrontmatter(body, parsedFrontmatter),
    });

    this.frontmatter = parsedFrontmatter;
    this.body = body;
  }

  static getSettablePaths(): RulesyncSubagentSettablePaths {
    return {
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    };
  }

  getFrontmatter(): RulesyncSubagentFrontmatter {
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
      schema: RulesyncSubagentFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: RulesyncSubagentFromFileParams): Promise<RulesyncSubagent> {
    // `relativeDirPath` overrides the class-level default when the caller
    // (a processor loading from a non-default source tree such as
    // `.rulesync.local/subagents`) needs to point at a tree whose basename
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

    // Validate frontmatter using SubagentFrontmatterSchema
    const result = v.safeParse(RulesyncSubagentFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${relativeFilePath}: ${formatError(result.error)}`);
    }

    return new RulesyncSubagent({
      outputRoot,
      relativeDirPath: dirPath,
      relativeFilePath,
      frontmatter: result.data,
      body: content.trim(),
    });
  }
}
