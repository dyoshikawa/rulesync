import { join } from "node:path";

import * as smolToml from "smol-toml";

import { CODEXCLI_AGENTS_DIR_PATH } from "../../constants/codexcli-paths.js";
import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { getCodexcliRelativeDirPath } from "../../utils/codex-home.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSubagent, RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";
import {
  ToolSubagent,
  ToolSubagentForDeletionParams,
  ToolSubagentFromFileParams,
  ToolSubagentFromRulesyncSubagentParams,
  ToolSubagentSettablePaths,
} from "./tool-subagent.js";

export const CodexCliSubagentTomlSchema = v.looseObject({
  name: v.string(),
  description: v.optional(v.string()),
  developer_instructions: v.optional(v.string()),
  model: v.optional(v.string()),
  model_reasoning_effort: v.optional(v.string()),
  sandbox_mode: v.optional(v.string()),
});

type CodexCliSubagentToml = v.InferOutput<typeof CodexCliSubagentTomlSchema>;

function stringifyCodexCliSubagentToml(tomlObj: CodexCliSubagentToml): string {
  const { developer_instructions, ...restFields } = tomlObj;
  const restToml = smolToml.stringify(restFields).trimEnd();

  if (developer_instructions === undefined) {
    return restToml;
  }

  const developerInstructionsToml = developer_instructions.includes("\n")
    ? developer_instructions.includes("'''")
      ? smolToml.stringify({ developer_instructions }).trimEnd()
      : `developer_instructions = '''\n${developer_instructions}\n'''`
    : smolToml.stringify({ developer_instructions }).trimEnd();

  return [restToml, developerInstructionsToml].filter((value) => value.length > 0).join("\n");
}

export type CodexCliSubagentParams = {
  body: string;
} & AiFileParams;

export class CodexCliSubagent extends ToolSubagent {
  private readonly body: string;

  constructor({ body, ...rest }: CodexCliSubagentParams) {
    if (rest.validate !== false) {
      try {
        const parsed = smolToml.parse(body);
        v.parse(CodexCliSubagentTomlSchema, parsed);
      } catch (error) {
        throw new Error(
          `Invalid TOML in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(error)}`,
          { cause: error },
        );
      }
    }

    super({
      ...rest,
    });

    this.body = body;
  }

  static getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolSubagentSettablePaths {
    return {
      // `CODEX_HOME` relocates `~/.codex/agents/` in global scope.
      relativeDirPath: getCodexcliRelativeDirPath({
        global,
        relativeDirPath: CODEXCLI_AGENTS_DIR_PATH,
      }),
    };
  }

  getBody(): string {
    return this.body;
  }

  toRulesyncSubagent(): RulesyncSubagent {
    let parsed: CodexCliSubagentToml;
    try {
      parsed = v.parse(CodexCliSubagentTomlSchema, smolToml.parse(this.body));
    } catch (error) {
      throw new Error(
        `Failed to parse TOML in ${join(this.getRelativeDirPath(), this.getRelativeFilePath())}: ${formatError(error)}`,
        { cause: error },
      );
    }
    const {
      name,
      description,
      developer_instructions,
      // `short-description` is a field Codex rejects, so it is excluded on the
      // generation side; drop it here too so import/export stay symmetric and a
      // stray value never round-trips into the rulesync `codexcli` section.
      "short-description": _shortDescription,
      ...restFields
    } = parsed;

    // Build codexcli section with all fields except name, description,
    // developer_instructions, and short-description.
    const codexcliSection: Record<string, unknown> = {
      ...restFields,
    };

    const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
      targets: ["codexcli"],
      name,
      description: description,
      // Only include codexcli section if there are fields
      ...(Object.keys(codexcliSection).length > 0 && { codexcli: codexcliSection }),
    };

    return new RulesyncSubagent({
      outputRoot: ".",
      frontmatter: rulesyncFrontmatter,
      body: developer_instructions ?? "",
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: this.getRelativeFilePath().replace(/\.toml$/, ".md"),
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
    const frontmatter = rulesyncSubagent.getFrontmatter();
    const rawSection: Record<string, unknown> = this.getToolSectionForTarget({
      rulesyncSubagent,
      toolTarget: "codexcli",
      logger,
    });
    const codexcliSection = this.filterToolSpecificSection(rawSection, [
      "name",
      "description",
      "developer_instructions",
      "short-description",
    ]);

    // Build TOML object from rulesync frontmatter + codexcli section (tool-specific fields only)
    const tomlObj: CodexCliSubagentToml = {
      name: frontmatter.name,
      ...(frontmatter.description ? { description: frontmatter.description } : {}),
      ...(rulesyncSubagent.getBody() ? { developer_instructions: rulesyncSubagent.getBody() } : {}),
      ...codexcliSection,
    };

    const body = stringifyCodexCliSubagentToml(tomlObj);
    const paths = this.getSettablePaths({ global });
    const relativeFilePath = rulesyncSubagent.getRelativeFilePath().replace(/\.md$/, ".toml");

    return new CodexCliSubagent({
      outputRoot,
      body,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      fileContent: body,
      validate,
      global,
    });
  }

  validate(): ValidationResult {
    try {
      const parsed = smolToml.parse(this.body);
      v.parse(CodexCliSubagentTomlSchema, parsed);
      return { success: true, error: null };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  }

  static isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean {
    return this.isTargetedByRulesyncSubagentDefault({
      rulesyncSubagent,
      toolTarget: "codexcli",
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolSubagentFromFileParams): Promise<CodexCliSubagent> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);

    const subagent = new CodexCliSubagent({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      body: fileContent.trim(),
      fileContent,
      validate,
      global,
    });

    if (validate) {
      const result = subagent.validate();
      if (!result.success) {
        throw new Error(`Invalid TOML in ${filePath}: ${formatError(result.error)}`);
      }
    }

    return subagent;
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolSubagentForDeletionParams): CodexCliSubagent {
    return new CodexCliSubagent({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      body: "",
      fileContent: "",
      validate: false,
    });
  }
}
