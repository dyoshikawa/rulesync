import { join } from "node:path";

import { BB_MCP_FILE_NAME, BB_RESERVED_MCP_SERVER_NAME } from "../../constants/bb-paths.js";
import { isMcpServers, type McpServers } from "../../types/mcp.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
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

function isStringRecord(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

/**
 * Why bb would skip this server, or `undefined` when bb accepts it. Mirrors
 * bb's zod schema for workspace servers: a stdio entry (`type` omitted or
 * `"stdio"`) needs a non-empty string `command`, string `args` and a
 * string-valued `env`; a remote entry needs `type: "http"` or `"sse"`, a
 * non-empty `url` and string-valued `headers`. Anything else (another `type`
 * such as `streamable-http` or `ws`, a bare `url` with no `type`, an array
 * `command`) fails the union and bb drops the server.
 * @see https://github.com/get-bb/bb/blob/main/packages/provider-bridge-acp/src/bridge/workspace-mcp-servers.ts
 */
function describeBbSkipReason(config: Record<string, unknown>): string | undefined {
  const type = config.type;
  if (type === undefined || type === "stdio") {
    if (typeof config.command !== "string" || config.command.length === 0) {
      return typeof config.url === "string" && type === undefined
        ? 'a remote server needs `type: "http"` or `type: "sse"`'
        : "a stdio server needs `command` as a non-empty string";
    }
    if (
      config.args !== undefined &&
      !(Array.isArray(config.args) && config.args.every((arg) => typeof arg === "string"))
    ) {
      return "`args` must be a list of strings";
    }
    if (config.env !== undefined && !isStringRecord(config.env)) {
      return "every `env` value must be a string";
    }
    return undefined;
  }
  if (type === "http" || type === "sse") {
    if (typeof config.url !== "string" || config.url.length === 0) {
      return "a remote server needs a non-empty `url`";
    }
    if (config.headers !== undefined && !isStringRecord(config.headers)) {
      return "every `headers` value must be a string";
    }
    return undefined;
  }
  return `bb supports only the "stdio", "http" and "sse" types, not ${JSON.stringify(type)}`;
}

/**
 * Warn about servers bb will not run as written. The entries are still
 * written: the file is shared with Claude Code and other agents, which read
 * them on their own terms.
 */
function warnAboutBbIncompatibleServers({
  mcpServers,
  relativePath,
  logger,
}: {
  mcpServers: McpServers;
  relativePath: string;
  logger?: Logger;
}): void {
  if (!logger) return;
  for (const [name, config] of Object.entries(mcpServers)) {
    if (!isRecord(config)) continue;
    // bb reserves `bb-bridge` for its own server and skips a workspace server
    // of that name.
    if (name === BB_RESERVED_MCP_SERVER_NAME) {
      logger.warn(
        `MCP server "${name}" in ${relativePath} is reserved by bb and will not be passed to bb's ACP agents. Rename it to reach them.`,
      );
      continue;
    }
    const reason = describeBbSkipReason(config);
    if (reason !== undefined) {
      logger.warn(
        `MCP server "${name}" in ${relativePath} will be skipped by bb's ACP agents: ${reason}.`,
      );
      continue;
    }
    if (config.disabled === true) {
      logger.warn(
        `MCP server "${name}" in ${relativePath} is marked \`disabled: true\`, which bb ignores: bb's ACP agents still start it.`,
      );
    }
  }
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

    warnAboutBbIncompatibleServers({
      mcpServers,
      relativePath: join(paths.relativeDirPath, paths.relativeFilePath),
      logger,
    });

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
