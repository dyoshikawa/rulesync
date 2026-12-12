import { join } from "node:path";

import type { McpServer, McpServers } from "../../types/mcp.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isRecord } from "../../utils/type-guards.js";
import { AGENT_PLUGINS_MCP_SCHEMA_URL } from "../shared/agent-plugins-schemas.js";
import type { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  type ToolMcpForDeletionParams,
  type ToolMcpFromFileParams,
  type ToolMcpFromRulesyncMcpParams,
  type ToolMcpParams,
  type ToolMcpSettablePaths,
} from "./tool-mcp.js";

/**
 * Variables an Agent Plugins client sets on every plugin stdio server; the
 * spec makes a server whose `env` defines them invalid.
 *
 * @see https://github.com/agentplugins/agent-plugins-spec/blob/main/spec/1.0.0.md
 */
const RESERVED_ENV: ReadonlySet<string> = new Set(["PLUGIN_ROOT", "PLUGIN_DATA"]);

/**
 * Canonical keys the Agent Plugins server shapes have a slot for. Each shape
 * is closed, so any other key would make the client reject the server.
 */
const STDIO_FIELDS: ReadonlySet<string> = new Set([
  "type",
  "transport",
  "command",
  "args",
  "env",
  "cwd",
]);
const REMOTE_FIELDS: ReadonlySet<string> = new Set([
  "type",
  "transport",
  "url",
  "httpUrl",
  "headers",
]);

export type AgentPluginsMcpServer =
  | {
      type: "stdio";
      command: string;
      args?: string[];
      env?: Record<string, string>;
      cwd?: string;
    }
  | { type: "streamable-http" | "sse"; url: string; headers?: Record<string, string> };

/**
 * How one client reads Agent Plugins `mcp.json`: the target named in warnings,
 * the tool's display name, and whether it starts legacy HTTP+SSE servers.
 */
export type AgentPluginsMcpDialect = {
  target: string;
  tool: string;
  supportsSse: boolean;
  /**
   * Rewrite a stdio `command` of `${PLUGIN_ROOT}/<path>` to `./<path>`, for a
   * client that expands `${PLUGIN_ROOT}` only in `args`, `env` values and
   * `cwd` and refuses it in `command`, where `./` means the plugin root.
   */
  rewritesPluginRootCommand?: boolean;
};

const PLUGIN_ROOT_COMMAND_PREFIX = "${PLUGIN_ROOT}/";

/**
 * `${PLUGIN_ROOT}/<path>` as the equivalent `./<path>`, or the command
 * unchanged when it does not start with the prefix, or when `<path>` is empty
 * or has a `..` segment, so the "bare or ./" warning still reports it.
 */
function rewritePluginRootCommand(command: string): string {
  if (!command.startsWith(PLUGIN_ROOT_COMMAND_PREFIX)) return command;
  const rest = command.slice(PLUGIN_ROOT_COMMAND_PREFIX.length);
  if (rest === "" || rest.split(/[\\/]/).includes("..")) return command;
  return `./${rest}`;
}

function transportOf(server: McpServer): string | undefined {
  const transport = server.transport ?? server.type;
  if (transport === "local") return "stdio";
  if (transport !== undefined) return transport;
  if (server.command !== undefined) return "stdio";
  if (server.url !== undefined || server.httpUrl !== undefined) return "streamable-http";
  return undefined;
}

function warnDroppedFields({
  name,
  server,
  supported,
  dialect,
  logger,
}: {
  name: string;
  server: McpServer;
  supported: ReadonlySet<string>;
  dialect: AgentPluginsMcpDialect;
  logger?: Logger;
}): void {
  const dropped = Object.keys(server).filter(
    (key) => !supported.has(key) && server[key] !== undefined,
  );
  if (dropped.length > 0) {
    logger?.warn(
      `${dialect.target} MCP server "${name}": dropping ${dropped.join(", ")}, ` +
        `which ${dialect.tool}'s plugin mcp.json does not accept.`,
    );
  }
}

function toStdioServer({
  name,
  server,
  dialect,
  logger,
}: {
  name: string;
  server: McpServer;
  dialect: AgentPluginsMcpDialect;
  logger?: Logger;
}): AgentPluginsMcpServer | undefined {
  const commandParts = Array.isArray(server.command)
    ? server.command
    : server.command === undefined
      ? []
      : [server.command];
  const [rawCommand, ...commandArgs] = commandParts;
  const command =
    dialect.rewritesPluginRootCommand === true && rawCommand !== undefined
      ? rewritePluginRootCommand(rawCommand)
      : rawCommand;
  if (command === undefined || command === "") {
    logger?.warn(
      `Skipping ${dialect.target} MCP server "${name}": a stdio server needs a command.`,
    );
    return undefined;
  }
  // The spec resolves `./` against the plugin root and refuses any other path.
  if (!command.startsWith("./") && /[\\/]/.test(command)) {
    logger?.warn(
      `${dialect.target} MCP server "${name}": ${dialect.tool} accepts only a bare executable or a ` +
        `"./"-relative path inside the plugin as the command, so ${JSON.stringify(command)} ` +
        `will be rejected.`,
    );
  }
  if (
    server.cwd !== undefined &&
    !server.cwd.startsWith("./") &&
    !/^\$\{PLUGIN_(?:ROOT|DATA)\}(?:\/|$)/.test(server.cwd)
  ) {
    logger?.warn(
      `${dialect.target} MCP server "${name}": ${dialect.tool} requires cwd to start with "./", ` +
        `"\${PLUGIN_ROOT}" or "\${PLUGIN_DATA}", so ${JSON.stringify(server.cwd)} will be rejected.`,
    );
  }
  const env = Object.fromEntries(
    Object.entries(server.env ?? {}).filter(([key]) => {
      if (!RESERVED_ENV.has(key)) return true;
      logger?.warn(
        `${dialect.target} MCP server "${name}": dropping env ${key}, which ${dialect.tool} ` +
          `reserves for plugin servers.`,
      );
      return false;
    }),
  );
  const args = [...commandArgs, ...(server.args ?? [])];
  return {
    type: "stdio",
    command,
    ...(args.length > 0 && { args }),
    ...(Object.keys(env).length > 0 && { env }),
    ...(server.cwd !== undefined && { cwd: server.cwd }),
  };
}

/**
 * Convert canonical servers to the Agent Plugins 1.0 `mcpServers` map: stdio,
 * streamable-http and, when the dialect starts them, legacy SSE. The format
 * has no per-server disable flag, so disabled servers are skipped with a
 * warning, like servers of any other transport.
 */
export function toAgentPluginsMcpServers({
  mcpServers,
  dialect,
  logger,
}: {
  mcpServers: McpServers;
  dialect: AgentPluginsMcpDialect;
  logger?: Logger;
}): Record<string, AgentPluginsMcpServer> {
  const result: Record<string, AgentPluginsMcpServer> = {};
  for (const [name, server] of Object.entries(mcpServers)) {
    if (isPrototypePollutionKey(name)) {
      logger?.warn(`Skipping ${dialect.target} MCP server "${name}": the name is reserved.`);
      continue;
    }
    if (server.disabled === true) {
      logger?.warn(
        `Skipping disabled ${dialect.target} MCP server "${name}": ${dialect.tool}'s plugin ` +
          `mcp.json has no per-server disable flag.`,
      );
      continue;
    }
    const transport = transportOf(server);
    if (transport === "stdio") {
      warnDroppedFields({
        name,
        server: { ...server, disabled: undefined },
        supported: STDIO_FIELDS,
        dialect,
        logger,
      });
      const converted = toStdioServer({ name, server, dialect, logger });
      if (converted) result[name] = converted;
      continue;
    }
    const remoteType =
      transport === "http" || transport === "streamable-http"
        ? "streamable-http"
        : transport === "sse" && dialect.supportsSse
          ? "sse"
          : undefined;
    if (remoteType !== undefined) {
      const url = server.url ?? server.httpUrl;
      if (url === undefined) {
        logger?.warn(
          `Skipping ${dialect.target} MCP server "${name}": a remote server needs a url.`,
        );
        continue;
      }
      warnDroppedFields({
        name,
        server: { ...server, disabled: undefined },
        supported: REMOTE_FIELDS,
        dialect,
        logger,
      });
      result[name] = {
        type: remoteType,
        url,
        ...(server.headers !== undefined && { headers: server.headers }),
      };
      continue;
    }
    const supportedTransports = dialect.supportsSse
      ? "stdio, streamable-http and sse"
      : "stdio and streamable-http";
    logger?.warn(
      `Skipping ${dialect.target} MCP server "${name}": ${dialect.tool} runs only ` +
        `${supportedTransports} servers from a plugin` +
        (transport === undefined ? "." : `, not ${JSON.stringify(transport)}.`),
    );
  }
  return result;
}

/** Convert an Agent Plugins `mcpServers` map back to canonical servers. */
export function fromAgentPluginsMcpServers(servers: Record<string, unknown>): McpServers {
  const result: McpServers = {};
  for (const [name, raw] of Object.entries(servers)) {
    if (isPrototypePollutionKey(name) || !isRecord(raw)) continue;
    const { type, ...rest } = raw;
    if (type === "stdio") {
      result[name] = { ...rest };
      continue;
    }
    if (type === "streamable-http" || type === "sse") {
      result[name] = { type: type === "sse" ? "sse" : "http", ...rest };
    }
  }
  return result;
}

/**
 * MCP servers inside an Agent Plugins 1.0 bundle (`<plugin>/mcp.json`): a
 * `$schema` plus `mcpServers`, each server discriminated by `type`. The bundle
 * is generated in full by rulesync, so the file is written whole and may be
 * deleted. Subclasses name the client through {@link getDialect} and may pick
 * the `$schema` through {@link resolveSchemaUrl}.
 *
 * @see https://github.com/agentplugins/agent-plugins-spec/blob/main/spec/1.0.0.md
 */
export class AgentPluginsToolMcp extends ToolMcp {
  private readonly json: Record<string, unknown>;

  constructor(params: ToolMcpParams) {
    super(params);
    const filePath = join(this.relativeDirPath, this.relativeFilePath);
    const { tool } = (this.constructor as typeof AgentPluginsToolMcp).getDialect();
    let parsed: unknown;
    try {
      parsed = JSON.parse(this.fileContent || "{}");
    } catch (error) {
      throw new Error(
        `Failed to parse ${tool} plugin MCP config in ${filePath}: ${formatError(error)}`,
        { cause: error },
      );
    }
    if (!isRecord(parsed)) {
      throw new Error(
        `Failed to parse ${tool} plugin MCP config in ${filePath}: expected a JSON object`,
      );
    }
    this.json = parsed;
  }

  protected static getDialect(): AgentPluginsMcpDialect {
    throw new Error("Please implement this method in the subclass.");
  }

  /** The `$schema` written on a generated `mcp.json`. */
  protected static async resolveSchemaUrl(_params: { outputRoot: string }): Promise<string> {
    return AGENT_PLUGINS_MCP_SCHEMA_URL;
  }

  getJson(): Record<string, unknown> {
    return this.json;
  }

  static override getSettablePaths(): ToolMcpSettablePaths {
    return { relativeDirPath: ".", relativeFilePath: "mcp.json" };
  }

  static override async fromFile({
    outputRoot = process.cwd(),
    validate = true,
  }: ToolMcpFromFileParams): Promise<AgentPluginsToolMcp> {
    const paths = this.getSettablePaths();
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: (await readFileContentOrNull(filePath)) ?? '{"mcpServers":{}}',
      validate,
    });
  }

  static override async fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    logger,
  }: ToolMcpFromRulesyncMcpParams): Promise<AgentPluginsToolMcp> {
    const paths = this.getSettablePaths();
    const mcpServers = toAgentPluginsMcpServers({
      mcpServers: rulesyncMcp.getMcpServers(),
      dialect: this.getDialect(),
      logger,
    });
    const $schema = await this.resolveSchemaUrl({ outputRoot });
    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify({ $schema, mcpServers }, null, 2),
      validate,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const servers = isRecord(this.json.mcpServers) ? this.json.mcpServers : {};
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers: fromAgentPluginsMcpServers(servers) }, null, 2),
    });
  }

  static override forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolMcpForDeletionParams): AgentPluginsToolMcp {
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: JSON.stringify({ mcpServers: {} }, null, 2),
      validate: false,
    });
  }
}
