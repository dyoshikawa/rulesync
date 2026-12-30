import { join } from "node:path";

import {
  FREEHAND_CONFIG_FILE_MODE,
  FREEHAND_CONFIG_FILE_NAME,
} from "../../constants/freehand-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import type { ValidationResult } from "../../types/ai-file.js";
import type { McpServers } from "../../types/mcp.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import {
  getFreehandConfigSharedFileKey,
  getFreehandRelativeDirPath,
  getFreehandRulesyncOutputRoot,
  getFreehandSharedConfigWritePaths,
  warnOnReadableLinkedFreehandConfig,
  warnOnReplacedFreehandConfigKey,
} from "../../utils/freehand.js";
import type { Logger } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  applySharedConfigPatch,
  parseSharedConfigFile,
  undefinedWhenEmpty,
} from "../shared/shared-config-gateway.js";
import {
  declaresNoTransport,
  isRemoteMcpServer,
  type McpServerConfig,
  resolveHttpOrSseRemoteType,
  resolveLocalMcpCommand,
  resolveRemoteMcpUrl,
  skipDisabledMcpServer,
  warnAndSkipMcpServer,
} from "./mcp-transport.js";
import type { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  type ToolMcpForDeletionParams,
  type ToolMcpFromFileParams,
  type ToolMcpFromRulesyncMcpParams,
  type ToolMcpSettablePaths,
} from "./tool-mcp.js";

const FREEHAND_MCP_SERVERS_KEY = "mcp_servers";
const TOOL_NAME = "Freehand";

/** One entry of Freehand's `mcp_servers`. */
type FreehandMcpServer =
  | { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { url: string; headers?: Record<string, string> };

/** A string-to-string record, or `undefined` when the value is not one. */
function toStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (isPrototypePollutionKey(key) || typeof entry !== "string") continue;
    result[key] = entry;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Convert one canonical server into Freehand's shape, or `null` (with a
 * warning) when Freehand has no way to run it. Freehand starts a `command`
 * server as a process over stdio and reaches a `url` server over streamable
 * HTTP; it has no SSE or WebSocket client and no switch that turns a listed
 * server off.
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/src/freehand/mcp.py
 */
function toFreehandServer({
  serverName,
  serverConfig,
  logger,
}: {
  serverName: string;
  serverConfig: McpServerConfig;
  logger?: Logger;
}): FreehandMcpServer | null {
  if (declaresNoTransport(serverConfig)) {
    return warnAndSkipMcpServer({
      toolName: TOOL_NAME,
      serverName,
      reason: "no command or url",
      logger,
    });
  }
  if (
    skipDisabledMcpServer({
      toolName: TOOL_NAME,
      serverName,
      serverConfig,
      reason: "disabled: true, and Freehand has no switch that keeps a listed server off",
      logger,
    })
  ) {
    return null;
  }

  if (isRemoteMcpServer(serverConfig)) {
    const url = resolveRemoteMcpUrl(serverConfig);
    if (url === undefined) {
      return warnAndSkipMcpServer({ toolName: TOOL_NAME, serverName, reason: "no url", logger });
    }
    const remoteType = resolveHttpOrSseRemoteType({
      stated: serverConfig.type ?? serverConfig.transport,
      url,
    });
    if (remoteType !== "http") {
      return warnAndSkipMcpServer({
        toolName: TOOL_NAME,
        serverName,
        reason: "a transport other than streamable HTTP, the only remote transport Freehand speaks",
        logger,
      });
    }
    warnOnUnexpandedPlaceholders({ serverName, fields: { url }, logger });
    const headers = toStringRecord(serverConfig.headers);
    return { url, ...(headers && { headers }) };
  }

  const [command, ...args] = resolveLocalMcpCommand(serverConfig);
  if (command === undefined) {
    return warnAndSkipMcpServer({ toolName: TOOL_NAME, serverName, reason: "no command", logger });
  }
  const cwd =
    typeof serverConfig.cwd === "string" && serverConfig.cwd !== "" ? serverConfig.cwd : undefined;
  warnOnUnexpandedPlaceholders({
    serverName,
    fields: { command, args: args.join(" "), ...(cwd !== undefined && { cwd }) },
    logger,
  });
  const env = toStringRecord(serverConfig.env);
  return {
    command,
    ...(args.length > 0 && { args }),
    ...(env && { env }),
    ...(cwd !== undefined && { cwd }),
  };
}

/**
 * Freehand reads `${NAME}` from the environment only in `env` and `headers`
 * values; anywhere else the placeholder reaches the server as literal text.
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/src/freehand/mcp.py
 */
function warnOnUnexpandedPlaceholders({
  serverName,
  fields,
  logger,
}: {
  serverName: string;
  fields: Record<string, string>;
  logger?: Logger;
}): void {
  const placeholderFields = Object.entries(fields)
    .filter(([, value]) => value.includes("${"))
    .map(([field]) => field);
  if (placeholderFields.length === 0) return;
  logger?.warn(
    `${TOOL_NAME} MCP: ${quoteValueForWarning(serverName)} has a \${...} placeholder in ${placeholderFields.join(", ")}, which Freehand passes on as written: it reads \${NAME} from the environment only in env and headers values.`,
  );
}

/** Read Freehand's `mcp_servers` back into canonical servers. */
function fromFreehandServers(mcpServers: unknown): McpServers {
  const result: McpServers = {};
  if (!isRecord(mcpServers)) return result;
  for (const [serverName, entry] of Object.entries(mcpServers)) {
    if (isPrototypePollutionKey(serverName) || !isRecord(entry)) continue;
    // Freehand reaches a server over HTTP whenever it has a `url`, so `url`
    // wins over `command` here as it does there.
    if (typeof entry.url === "string" && entry.url !== "") {
      const headers = toStringRecord(entry.headers);
      result[serverName] = { type: "http", url: entry.url, ...(headers && { headers }) };
      continue;
    }
    if (typeof entry.command !== "string" || entry.command === "") continue;
    const args = Array.isArray(entry.args)
      ? entry.args.filter((arg): arg is string => typeof arg === "string")
      : [];
    const env = toStringRecord(entry.env);
    result[serverName] = {
      type: "stdio",
      command: entry.command,
      ...(args.length > 0 && { args }),
      ...(env && { env }),
      ...(typeof entry.cwd === "string" && entry.cwd !== "" && { cwd: entry.cwd }),
    };
  }
  return result;
}

/**
 * Freehand MCP servers, global scope only.
 *
 * Freehand keeps MCP servers under `mcp_servers` in the user settings file
 * `~/.freehand/config.json` (or `$FREEHAND_HOME/config.json`) and has no
 * project configuration ("A repository cannot add servers"). A server is
 * `{ "command", "args", "env" }` (plus the `cwd` its stdio client reads) or
 * `{ "url", "headers" }`; `${NAME}` in `env` and `headers` values is read from
 * the environment at each call, the same placeholder rulesync passes through.
 * The file holds every other Freehand setting, so only `mcp_servers` is
 * replaced and the file is never deleted. Freehand's own `persistent` flag
 * (`freehand mcp add --persistent`) has no canonical field and is not carried.
 *
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/usage.md#mcp-servers
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/config.md
 */
export class FreehandMcp extends ToolMcp {
  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolMcpSettablePaths {
    return {
      relativeDirPath: getFreehandRelativeDirPath({ global }),
      relativeFilePath: FREEHAND_CONFIG_FILE_NAME,
    };
  }

  /**
   * Both spellings of `config.json` (under `.freehand/`, and at the root of
   * `FREEHAND_HOME`), so the write-order derivation does not depend on the
   * environment of the process that loads it.
   */
  static getExtraSharedWritePaths(): SharedWritePath[] {
    return getFreehandSharedConfigWritePaths();
  }

  private parseConfig(): Record<string, unknown> {
    return parseSharedConfigFile({
      fileKey: getFreehandConfigSharedFileKey({ global: this.global }),
      fileContent: this.fileContent,
      filePath: join(this.relativeDirPath, this.relativeFilePath),
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolMcpFromFileParams): Promise<FreehandMcp> {
    const paths = this.getSettablePaths({ global });
    const fileContent =
      (await readFileContentOrNull(
        join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
      )) ?? "{}";
    return new FreehandMcp({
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
  }: ToolMcpFromRulesyncMcpParams): Promise<FreehandMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";

    const fileKey = getFreehandConfigSharedFileKey({ global });
    const servers: Record<string, FreehandMcpServer> = {};
    for (const [serverName, serverConfig] of Object.entries(rulesyncMcp.getMcpServers())) {
      if (isPrototypePollutionKey(serverName)) continue;
      const server = toFreehandServer({ serverName, serverConfig, logger });
      if (server !== null) servers[serverName] = server;
    }

    const generated = undefinedWhenEmpty(servers);
    await warnOnReadableLinkedFreehandConfig({ filePath, logger });
    warnOnReplacedFreehandConfigKey({
      existingContent,
      fileKey,
      key: FREEHAND_MCP_SERVERS_KEY,
      generated,
      filePath,
      logger,
    });

    return new FreehandMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey,
        feature: "mcp",
        existingContent,
        // With no server left the key is retracted rather than left as an
        // empty object, so the file states nothing rulesync no longer generates.
        patch: { [FREEHAND_MCP_SERVERS_KEY]: generated },
        filePath,
        logger,
      }),
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const config = this.parseConfig();
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify(
        { mcpServers: fromFreehandServers(config[FREEHAND_MCP_SERVERS_KEY]) },
        null,
        2,
      ),
      outputRoot: getFreehandRulesyncOutputRoot({
        nativeOutputRoot: this.outputRoot,
        global: this.global,
      }),
    });
  }

  validate(): ValidationResult {
    let config: Record<string, unknown>;
    try {
      config = this.parseConfig();
    } catch (error) {
      return {
        success: false,
        error: new Error(`Failed to parse Freehand config.json: ${formatError(error)}`),
      };
    }
    const mcpServers = config[FREEHAND_MCP_SERVERS_KEY];
    if (mcpServers !== undefined && !isRecord(mcpServers)) {
      return {
        success: false,
        error: new Error(`${FREEHAND_MCP_SERVERS_KEY} in Freehand config.json must be an object`),
      };
    }
    return { success: true, error: null };
  }

  /** `config.json` holds every other Freehand setting, so it is never deleted. */
  override isDeletable(): boolean {
    return false;
  }

  override getFileMode(): number {
    return FREEHAND_CONFIG_FILE_MODE;
  }

  override enforcesFileMode(): boolean {
    return true;
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): FreehandMcp {
    // SAFETY: `isDeletable()` returns false, so this `{}` is never written.
    return new FreehandMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
