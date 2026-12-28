import { join } from "node:path";

import {
  AIASSISTANT_MCP_DIR_PATH,
  AIASSISTANT_MCP_FILE_NAME,
} from "../../constants/aiassistant-paths.js";
import { readFileContent } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

/**
 * JetBrains AI Assistant's `mcp.json`. Its statics build `new this(...)` so
 * `JunieMcp`, the same format at another path, only overrides
 * `getSettablePaths`.
 */
export class AiassistantMcp extends ToolMcp {
  private readonly json: Record<string, unknown>;

  constructor(params: ToolMcpParams) {
    super(params);
    this.json = this.fileContent !== undefined ? JSON.parse(blankBom(this.fileContent)) : {};
  }

  getJson(): Record<string, unknown> {
    return this.json;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolMcpSettablePaths {
    // JetBrains AI Assistant reads project-level MCP config from
    // `.ai/mcp/mcp.json` and global (user-level) config from
    // `~/.ai/mcp/mcp.json`. The relative path is identical for both scopes;
    // the base directory changes (cwd for project, home dir for global).
    // Both paths are the plugin's registry-key defaults
    // (`llm.mcp.client.project.mcp.json.path`, resolved against the project
    // directory, and `llm.mcp.client.global.mcp.json.path`, resolved against
    // the user home); see the note in `src/constants/aiassistant-paths.ts`.
    return {
      relativeDirPath: AIASSISTANT_MCP_DIR_PATH,
      relativeFilePath: AIASSISTANT_MCP_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolMcpFromFileParams): Promise<AiassistantMcp> {
    const paths = this.getSettablePaths({ global });
    const fileContent = await readFileContent(
      join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
    );

    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
    });
  }

  static fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    global = false,
  }: ToolMcpFromRulesyncMcpParams): AiassistantMcp {
    const paths = this.getSettablePaths({ global });

    // Preserve top-level fields ($schema, etc.) from the source JSON, but
    // use getMcpServers() so rulesync-only fields and codex-only fields
    // (`envVars`) are stripped before writing the aiassistant config.
    const json = rulesyncMcp.getJson();
    const fileContent = JSON.stringify(
      { ...json, mcpServers: rulesyncMcp.getMcpServers() },
      null,
      2,
    );

    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    return this.toRulesyncMcpDefault();
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): AiassistantMcp {
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
