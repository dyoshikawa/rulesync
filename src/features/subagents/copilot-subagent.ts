import { join } from "node:path";

import {
  COPILOT_AGENTS_DIR_PATH,
  COPILOTCLI_AGENTS_DIR_PATH,
} from "../../constants/copilot-paths.js";
import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSubagent, RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";
import {
  ToolSubagent,
  ToolSubagentForDeletionParams,
  ToolSubagentFromFileParams,
  ToolSubagentFromRulesyncSubagentParams,
  ToolSubagentSettablePaths,
} from "./tool-subagent.js";

const CopilotSubagentFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.optional(v.string()),
  tools: v.optional(v.union([v.string(), v.array(v.string())])),
});

type CopilotSubagentFrontmatter = v.InferOutput<typeof CopilotSubagentFrontmatterSchema>;

type CopilotSubagentParams = {
  frontmatter: CopilotSubagentFrontmatter;
  body: string;
} & AiFileParams;

const normalizeTools = (tools: string | string[] | undefined): string[] => {
  if (!tools) {
    return [];
  }

  return Array.isArray(tools) ? tools : [tools];
};

const toCopilotAgentFilePath = (relativeFilePath: string): string => {
  if (relativeFilePath.endsWith(".agent.md")) {
    return relativeFilePath;
  }

  if (relativeFilePath.endsWith(".md")) {
    return relativeFilePath.replace(/\.md$/, ".agent.md");
  }

  return relativeFilePath;
};

const toRulesyncFilePath = (relativeFilePath: string): string => {
  if (relativeFilePath.endsWith(".agent.md")) {
    return relativeFilePath.replace(/\.agent\.md$/, ".md");
  }

  return relativeFilePath;
};

export class CopilotSubagent extends ToolSubagent {
  private readonly frontmatter: CopilotSubagentFrontmatter;
  private readonly body: string;

  constructor({ frontmatter, body, ...rest }: CopilotSubagentParams) {
    if (rest.validate !== false) {
      const result = v.safeParse(CopilotSubagentFrontmatterSchema, frontmatter);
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

  static getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolSubagentSettablePaths {
    if (global) {
      // VS Code Copilot user-profile (global) custom agents live under the home
      // directory at `~/.copilot/agents/`, the same location the Copilot CLI
      // uses. The harness sets `outputRoot` to the home dir for `--global`.
      // Reference: https://code.visualstudio.com/docs/copilot/agents/custom-agents
      return { relativeDirPath: COPILOTCLI_AGENTS_DIR_PATH };
    }
    return {
      relativeDirPath: COPILOT_AGENTS_DIR_PATH,
    };
  }

  getFrontmatter(): CopilotSubagentFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  toRulesyncSubagent(): RulesyncSubagent {
    const { name, description, tools, ...rest } = this.frontmatter;

    const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
      targets: ["*"] as const,
      name,
      description,
      copilot: {
        ...(tools && { tools }),
        ...rest,
      },
    };

    return new RulesyncSubagent({
      outputRoot: ".", // RulesyncCommand outputRoot is always the project root directory
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: toRulesyncFilePath(this.getRelativeFilePath()),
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
    const copilotSection = this.getToolSectionForTarget({
      rulesyncSubagent,
      logger,
      toolTarget: "copilot",
    });

    // Copilot custom-agent `tools` semantics: omitting the field grants the
    // agent access to all available tools (including `agent/runSubagent`),
    // while specifying it restricts the agent to only the listed tools. So we
    // emit `tools` verbatim only when the user actually listed tools, and never
    // force-inject `agent/runSubagent` — that orchestration capability is
    // opt-in, added explicitly by users who need cross-subagent delegation.
    // https://docs.github.com/en/copilot/reference/github-copilot-cli/custom-agents-configuration
    const { tools: _rawTools, ...copilotRest } = copilotSection;
    const toolsField = copilotSection.tools;
    const userTools = normalizeTools(
      Array.isArray(toolsField) || typeof toolsField === "string" ? toolsField : undefined,
    );

    const copilotFrontmatter: CopilotSubagentFrontmatter = {
      name: rulesyncFrontmatter.name,
      description: rulesyncFrontmatter.description,
      ...copilotRest,
      ...(userTools.length > 0 && { tools: userTools }),
    };

    const body = rulesyncSubagent.getBody();
    const fileContent = stringifyFrontmatter(body, copilotFrontmatter);
    const paths = this.getSettablePaths({ global });

    return new CopilotSubagent({
      outputRoot: outputRoot,
      frontmatter: copilotFrontmatter,
      body,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: toCopilotAgentFilePath(rulesyncSubagent.getRelativeFilePath()),
      fileContent,
      validate,
      global,
    });
  }

  validate(): ValidationResult {
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: CopilotSubagentFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  static isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean {
    return this.isTargetedByRulesyncSubagentDefault({
      rulesyncSubagent,
      toolTarget: "copilot",
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolSubagentFromFileParams): Promise<CopilotSubagent> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body: content } = parseFrontmatter(fileContent, filePath);

    const result = v.safeParse(CopilotSubagentFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new CopilotSubagent({
      outputRoot: outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: relativeFilePath,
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
  }: ToolSubagentForDeletionParams): CopilotSubagent {
    return new CopilotSubagent({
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
