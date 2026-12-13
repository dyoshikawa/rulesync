import { join } from "node:path";

import { AIDERDESK_DIR, AIDERDESK_MCP_FILE_NAME } from "../../constants/aiderdesk-paths.js";
import { isMcpServers, type McpServer, type McpServers } from "../../types/mcp.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { parseMcpJsonOrThrow } from "./mcp-json-config.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

const LABEL = "AiderDesk";

/**
 * Server keys AiderDesk reads (`McpServerConfig`): `command` / `args` / `env`
 * for stdio servers, `url` / `headers` for remote servers (Streamable HTTP
 * with an SSE fallback), and `scope` (`project` / `task` / `global`) for how
 * the server process is shared.
 * @see https://github.com/magiksoft/aider-desk/blob/main/packages/common/src/types/common.ts
 */
const AIDERDESK_SERVER_KEYS = ["command", "args", "env", "url", "headers", "scope"] as const;

/**
 * Canonical keys that carry no meaning for AiderDesk and are dropped silently:
 * AiderDesk picks the transport from `command` / `url` itself.
 */
const SILENTLY_DROPPED_KEYS = new Set(["type", "transport", "httpUrl"]);

/**
 * Convert one canonical server to AiderDesk's shape, or `null` when it cannot
 * be expressed (it is disabled, or has neither a command nor a url).
 */
function toAiderdeskServer({
  name,
  server,
  logger,
}: {
  name: string;
  server: McpServer;
  logger?: Logger;
}): Record<string, unknown> | null {
  if (server.disabled === true) {
    warnWithFallback(
      logger,
      `AiderDesk MCP: skipping the server "${name}": it is disabled, and AiderDesk has no per-server disabled flag.`,
    );
    return null;
  }

  const command = Array.isArray(server.command) ? server.command[0] : server.command;
  const commandArgs = Array.isArray(server.command) ? server.command.slice(1) : [];
  const args = [...commandArgs, ...(server.args ?? [])];
  const url = server.url ?? server.httpUrl;

  if (command === undefined && url === undefined) {
    warnWithFallback(
      logger,
      `AiderDesk MCP: skipping the server "${name}": it has neither a command nor a url.`,
    );
    return null;
  }

  if (command !== undefined && url !== undefined) {
    warnWithFallback(
      logger,
      `AiderDesk MCP: the server "${name}" sets both a command and a url; AiderDesk starts the command, so the url${server.headers !== undefined ? " and headers are" : " is"} dropped.`,
    );
  }

  const result: Record<string, unknown> = {};
  if (command !== undefined) {
    result.command = command;
    if (args.length > 0) result.args = args;
    if (server.env !== undefined) result.env = server.env;
  } else {
    result.url = url;
    if (server.headers !== undefined) result.headers = server.headers;
  }
  if (server.scope !== undefined) result.scope = server.scope;

  const dropped = Object.keys(server).filter(
    (key) =>
      !(AIDERDESK_SERVER_KEYS as readonly string[]).includes(key) &&
      !SILENTLY_DROPPED_KEYS.has(key) &&
      server[key] !== undefined,
  );
  if (dropped.length > 0) {
    warnWithFallback(
      logger,
      `AiderDesk MCP: the server "${name}" sets ${dropped.join(", ")}, which AiderDesk does not read; dropped.`,
    );
  }
  return result;
}

/**
 * MCP generator for **AiderDesk**: `{ "mcpServers": { ... } }` in
 * `.aider-desk/mcp-servers.json` (project) and `~/.aider-desk/mcp-servers.json`
 * (global). Project servers take precedence over global ones of the same name.
 *
 * AiderDesk's MCP settings tab edits the same files, so keys other than
 * `mcpServers` are kept, and the global file is never deleted.
 *
 * @see https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/agent-mode/mcp-servers.md
 */
export class AiderdeskMcp extends ToolMcp {
  private readonly json: Record<string, unknown>;

  constructor(params: ToolMcpParams) {
    super(params);
    this.json =
      this.fileContent !== undefined
        ? parseMcpJsonOrThrow({
            fileContent: this.fileContent,
            relativePath: join(this.relativeDirPath, this.relativeFilePath),
            label: LABEL,
          })
        : {};
  }

  getJson(): Record<string, unknown> {
    return this.json;
  }

  override isDeletable(): boolean {
    return !this.global;
  }

  static getSettablePaths(_options?: { global?: boolean }): ToolMcpSettablePaths {
    // The same relative path under the project root and the home directory.
    return {
      relativeDirPath: AIDERDESK_DIR,
      relativeFilePath: AIDERDESK_MCP_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolMcpFromFileParams): Promise<AiderdeskMcp> {
    const paths = this.getSettablePaths({ global });
    const fileContent =
      (await readFileContentOrNull(
        join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
      )) ?? JSON.stringify({ mcpServers: {} }, null, 2);

    return new AiderdeskMcp({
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
  }: ToolMcpFromRulesyncMcpParams): Promise<AiderdeskMcp> {
    const paths = this.getSettablePaths({ global });
    const relativePath = join(paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = await readFileContentOrNull(join(outputRoot, relativePath));
    const existing =
      existingContent === null
        ? {}
        : parseMcpJsonOrThrow({ fileContent: existingContent, relativePath, label: LABEL });

    const mcpServers: Record<string, unknown> = {};
    for (const [name, server] of Object.entries(rulesyncMcp.getMcpServers())) {
      if (isPrototypePollutionKey(name)) continue;
      const converted = toAiderdeskServer({ name, server, logger });
      if (converted !== null) mcpServers[name] = converted;
    }

    return new AiderdeskMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify({ ...existing, mcpServers }, null, 2),
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const mcpServers: McpServers = isMcpServers(this.json.mcpServers) ? this.json.mcpServers : {};
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers }, null, 2),
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): AiderdeskMcp {
    return new AiderdeskMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
