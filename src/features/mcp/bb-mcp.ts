import { join } from "node:path";

import { BB_MCP_FILE_NAME, BB_RESERVED_MCP_SERVER_NAME } from "../../constants/bb-paths.js";
import { isMcpServers, type McpServers } from "../../types/mcp.js";
import { readFileContentOrNull } from "../../utils/file.js";
import {
  omitPrototypePollutionKeys,
  PROTOTYPE_POLLUTION_KEYS,
} from "../../utils/prototype-pollution.js";
import { isRecord } from "../../utils/type-guards.js";
import { parseMcpJsonObjectOrThrow } from "./mcp-json-config.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

const EMPTY_MCP_CONFIG = JSON.stringify({ mcpServers: {} }, null, 2);

/**
 * Parse the project `.mcp.json`. The file is shared with other agents, so a
 * malformed file or a non-object root is refused rather than being spread
 * into the regenerated file.
 */
function parseBbMcpConfig({
  fileContent,
  relativePath,
}: {
  fileContent: string;
  relativePath: string;
}): Record<string, unknown> {
  return parseMcpJsonObjectOrThrow({
    fileContent: fileContent || "{}",
    relativePath,
    label: "bb",
    parse: JSON.parse,
  });
}

/**
 * Read the server map back into the canonical shape. The file uses Claude
 * Code's spelling, which is rulesync's own, so entries pass through with only
 * prototype-pollution keys dropped.
 */
function convertFromBbFormat(mcpServers: unknown): McpServers {
  if (!isMcpServers(mcpServers)) {
    return {};
  }
  const result: McpServers = {};
  for (const [serverName, serverConfig] of Object.entries(mcpServers)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(serverName) || !isRecord(serverConfig)) continue;
    result[serverName] = omitPrototypePollutionKeys(serverConfig);
  }
  return result;
}

/**
 * bb MCP configuration (project scope only).
 *
 * bb (0.51.0+) reads the thread folder's `.mcp.json` in Claude Code's format
 * and passes its servers to every ACP agent it runs (Antigravity, OpenCode,
 * Grok Build, Hermes Agent, custom ACP agents, ...), next to its own
 * `bb-bridge` server; Claude Code reads the same file itself. It is the same
 * file the `claudecode`, `codebuddy`, `commandcode` and `qoder` targets write,
 * so the servers are written in the same pass-through shape `ClaudecodeMcp`
 * uses: whichever target generates last leaves byte-identical content.
 * Top-level sibling keys are kept, and `--delete` may remove the file.
 *
 * bb has no file-based user-level MCP config (its MCP connections gateway
 * stores connections in bb's own database), so global scope is unsupported.
 *
 * @see https://github.com/get-bb/bb/blob/main/docs/configuration.md#custom-acp-agents
 * @see https://github.com/get-bb/bb/pull/8454
 */
export class BbMcp extends ToolMcp {
  private readonly json: Record<string, unknown>;

  constructor(params: ToolMcpParams) {
    super(params);
    this.json = parseBbMcpConfig({
      fileContent: this.fileContent,
      relativePath: join(this.relativeDirPath, this.relativeFilePath),
    });
  }

  getJson(): Record<string, unknown> {
    return this.json;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolMcpSettablePaths {
    return { relativeDirPath: ".", relativeFilePath: BB_MCP_FILE_NAME };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolMcpFromFileParams): Promise<BbMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? EMPTY_MCP_CONFIG;

    return new BbMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
    });
  }

  static async fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromRulesyncMcpParams): Promise<BbMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    // Read without initializing so this stays side-effect-free under
    // `--dry-run`/`--check`; the actual write happens later in `writeAiFiles`.
    const existingContent = (await readFileContentOrNull(filePath)) ?? EMPTY_MCP_CONFIG;
    // Use getMcpServers() (not getJson()) so rulesync-only fields are stripped.
    const mcpServers = rulesyncMcp.getMcpServers();

    // bb reserves `bb-bridge` for its own server and skips a workspace server
    // of that name. The entry is still written — the file is shared with
    // Claude Code and other agents, which do read it — but bb users are told.
    if (Object.hasOwn(mcpServers, BB_RESERVED_MCP_SERVER_NAME)) {
      logger?.warn(
        `MCP server "${BB_RESERVED_MCP_SERVER_NAME}" in ${join(paths.relativeDirPath, paths.relativeFilePath)} is reserved by bb and will not be passed to bb's ACP agents. Rename it to reach them.`,
      );
    }

    const fileContent = JSON.stringify(
      {
        ...parseBbMcpConfig({
          fileContent: existingContent,
          relativePath: join(paths.relativeDirPath, paths.relativeFilePath),
        }),
        mcpServers,
      },
      null,
      2,
    );

    return new BbMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const mcpServers = convertFromBbFormat(this.json.mcpServers);
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers }, null, 2),
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): BbMcp {
    return new BbMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
