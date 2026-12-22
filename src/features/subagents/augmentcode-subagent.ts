import { basename, extname, join } from "node:path";

import {
  AUGMENTCODE_AGENTS_DIR_PATH,
  AUGMENTCODE_ALT_AGENTS_DIR_PATH,
} from "../../constants/augmentcode-paths.js";
import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import type { Logger } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSubagent, RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";
import {
  ToolSubagent,
  ToolSubagentForDeletionParams,
  ToolSubagentFromFileParams,
  ToolSubagentFromRulesyncSubagentParams,
  ToolSubagentSettablePaths,
} from "./tool-subagent.js";

// Auggie accepts a tool list either as a YAML list or as one comma-separated
// string ("Example with comma-separated format: `tools: view,
// codebase-retrieval`" — https://docs.augmentcode.com/cli/subagents). Both are
// accepted on import; rulesync always emits the list form.
const AugmentcodeToolListSchema = v.union([v.array(v.string()), v.string()]);

/**
 * Normalize a documented tool-list value to the list form: a string is split on
 * commas, trimmed, and emptied of blank entries; a list is returned as is. A
 * string that names no tool (`""`, `", ,"`) is treated as unset rather than as
 * an empty allowlist — the author left the value blank, not the tool set — so
 * it yields `undefined`; an authored empty list is kept as written.
 */
function normalizeAugmentcodeToolList(value: string[] | string): string[] | undefined {
  if (Array.isArray(value)) {
    return value;
  }
  const tools = value
    .split(",")
    .map((tool) => tool.trim())
    .filter((tool) => tool.length > 0);
  return tools.length > 0 ? tools : undefined;
}

// AugmentCode (Auggie CLI) subagents are Markdown files with YAML frontmatter.
// Auggie 0.x requires `name` (https://docs.augmentcode.com/cli/v0/subagents);
// Auggie 1.x makes it optional and "Defaults to the filename without `.md`"
// (https://docs.augmentcode.com/cli/subagents), so import accepts a file
// without it and derives the name from the file, while generate always writes
// it so 0.x keeps loading the agent. `description`, `color`, `model`, `tools`
// (allowlist) and `disabled_tools` (denylist) are optional; 0.x lets
// `disabled_tools` win over `tools`, while 1.x requires a tool to be in `tools`
// and not in `disabled_tools`. looseObject preserves unknown keys (such as the
// 1.x `thinking`, `max_turns` or `isolation`) so they round-trip cleanly.
const AugmentcodeSubagentFrontmatterSchema = v.looseObject({
  name: v.optional(v.string()),
  description: v.optional(v.string()),
  color: v.optional(v.string()),
  model: v.optional(v.string()),
  tools: v.optional(AugmentcodeToolListSchema),
  disabled_tools: v.optional(AugmentcodeToolListSchema),
});

export type AugmentcodeSubagentFrontmatter = v.InferOutput<
  typeof AugmentcodeSubagentFrontmatterSchema
>;

type AugmentcodeSubagentParams = {
  frontmatter: AugmentcodeSubagentFrontmatter;
  body: string;
} & Omit<AiFileParams, "fileContent"> & { fileContent?: string };

/**
 * AugmentCode (Auggie CLI) subagents.
 *
 * Subagents live under `.augment/agents/` (workspace/project) and
 * `~/.augment/agents/` (user/global). Both scopes use the same relative path;
 * the global variant is resolved against the home directory by the caller.
 *
 * @see https://docs.augmentcode.com/cli/subagents
 */
export class AugmentcodeSubagent extends ToolSubagent {
  private readonly frontmatter: AugmentcodeSubagentFrontmatter;
  private readonly body: string;

  constructor({ frontmatter, body, fileContent, ...rest }: AugmentcodeSubagentParams) {
    if (rest.validate !== false) {
      const result = v.safeParse(AugmentcodeSubagentFrontmatterSchema, frontmatter);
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

  static getSettablePaths(_options: { global?: boolean } = {}): ToolSubagentSettablePaths {
    // Auggie CLI additionally discovers subagents from the cross-tool `.agents/`
    // directory (project `.agents/` and user `~/.agents/`). That is an
    // import-only root: generation still writes to `.augment/agents/`.
    return {
      relativeDirPath: AUGMENTCODE_AGENTS_DIR_PATH,
      importDirPaths: [AUGMENTCODE_ALT_AGENTS_DIR_PATH],
    };
  }

  getFrontmatter(): AugmentcodeSubagentFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  toRulesyncSubagent(): RulesyncSubagent {
    const { name, description, tools, disabled_tools, ...rest } = this.frontmatter;
    // The comma-separated string form is normalized here so the round-trip
    // re-emits the list form Auggie also accepts.
    const normalizedTools = tools === undefined ? undefined : normalizeAugmentcodeToolList(tools);
    const normalizedDisabledTools =
      disabled_tools === undefined ? undefined : normalizeAugmentcodeToolList(disabled_tools);
    const toolLists = {
      ...(normalizedTools !== undefined && { tools: normalizedTools }),
      ...(normalizedDisabledTools !== undefined && { disabled_tools: normalizedDisabledTools }),
    };
    const augmentcodeSection = { ...rest, ...toolLists };

    const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
      targets: ["*"] as const,
      // Auggie 1.x falls back to the file name when `name` is absent.
      name: name ?? basename(this.getRelativeFilePath(), extname(this.getRelativeFilePath())),
      description,
      // Round-trip tool-specific fields (color/model/tools/disabled_tools and
      // any future keys) through a dedicated augmentcode section.
      ...(Object.keys(augmentcodeSection).length > 0 && { augmentcode: augmentcodeSection }),
    };

    return new RulesyncSubagent({
      outputRoot: ".",
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: this.getRelativeFilePath(),
      validate: true,
    });
  }

  static fromRulesyncSubagent({
    outputRoot = process.cwd(),
    rulesyncSubagent,
    validate = true,
    global = false,
    logger,
  }: ToolSubagentFromRulesyncSubagentParams): ToolSubagent {
    const rulesyncFrontmatter = rulesyncSubagent.getFrontmatter();
    const augmentcodeSection = this.getToolSectionForTarget({
      rulesyncSubagent,
      toolTarget: "augmentcode",
      logger,
    });

    const augmentcodeFrontmatter = this.sanitizeFrontmatter({
      frontmatter: {
        name: rulesyncFrontmatter.name,
        description: rulesyncFrontmatter.description,
        ...augmentcodeSection,
      },
      relativeFilePath: rulesyncSubagent.getRelativeFilePath(),
      logger,
    });

    const body = rulesyncSubagent.getBody();
    const fileContent = stringifyFrontmatter(body, augmentcodeFrontmatter, {
      avoidBlockScalars: true,
    });
    const paths = this.getSettablePaths({ global });

    return new AugmentcodeSubagent({
      outputRoot,
      frontmatter: augmentcodeFrontmatter,
      body,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: rulesyncSubagent.getRelativeFilePath(),
      fileContent,
      validate,
      global,
    });
  }

  /**
   * Hook for subclasses whose destination honors fewer frontmatter fields.
   * The `.augment/agents/` loader reads every documented field, so this is the
   * identity here.
   */
  protected static sanitizeFrontmatter({
    frontmatter,
  }: {
    frontmatter: AugmentcodeSubagentFrontmatter;
    relativeFilePath: string;
    logger?: Logger;
  }): AugmentcodeSubagentFrontmatter {
    return frontmatter;
  }

  validate(): ValidationResult {
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: AugmentcodeSubagentFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  static isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean {
    return this.isTargetedByRulesyncSubagentDefault({
      rulesyncSubagent,
      toolTarget: "augmentcode",
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolSubagentFromFileParams): Promise<AugmentcodeSubagent> {
    // Honor an explicit discovery root (e.g. the `.agents/` import root) when
    // provided; otherwise fall back to the canonical `.augment/agents/` location.
    const dirPath = relativeDirPath ?? this.getSettablePaths({ global }).relativeDirPath;
    const filePath = join(outputRoot, dirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body: content, hasFrontmatter } = parseFrontmatter(fileContent, filePath);

    // `name` is optional, so a frontmatter block is what marks a Markdown file
    // as an agent; without it, a README or notes file beside the agents (for
    // example in the shared `.agents/` root) would import as one.
    if (!hasFrontmatter) {
      throw new Error(`Missing frontmatter in ${filePath}`);
    }

    const result = v.safeParse(AugmentcodeSubagentFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new AugmentcodeSubagent({
      outputRoot,
      relativeDirPath: dirPath,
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
  }: ToolSubagentForDeletionParams): AugmentcodeSubagent {
    return new AugmentcodeSubagent({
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
