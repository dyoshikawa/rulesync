import { join } from "node:path";

import { KIMCHI_MCP_FILE_NAME } from "../../constants/kimchi-paths.js";
import type { RemovalOutcome, ValidationResult } from "../../types/ai-file.js";
import { isMcpServers, type McpServers } from "../../types/mcp.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import {
  getKimchiRelativeDirPath,
  getKimchiRulesyncOutputRoot,
  getKimchiSharedFileKey,
} from "../../utils/kimchi.js";
import type { Logger } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord, isStringArray } from "../../utils/type-guards.js";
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
  skipServersWithEmptyEnabledTools,
  splitMcpServersByTransport,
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

const TOOL_NAME = "Kimchi";
const MCP_SERVERS_KEY = "mcpServers";
/** The older spelling Kimchi reads when a file has no `mcpServers`. */
const LEGACY_MCP_SERVERS_KEY = "mcp-servers";

/** Canonical keys written under another name or form, so never copied as they are. */
const CONVERTED_KEYS: ReadonlySet<string> = new Set([
  "type",
  "transport",
  "url",
  "httpUrl",
  "command",
  "args",
  "timeout",
  "disabled",
  "enabledTools",
  "disabledTools",
]);

/**
 * The transport keys of one server: `command` plus `args`, or `url`. Kimchi has
 * no transport key. It tries streamable HTTP on a `url` and falls back to SSE,
 * and it speaks no WebSocket.
 */
function toKimchiTransport({
  serverName,
  serverConfig,
  logger,
}: {
  serverName: string;
  serverConfig: McpServerConfig;
  logger?: Logger;
}): Record<string, unknown> | null {
  const skip = (reason: string): null =>
    warnAndSkipMcpServer({ toolName: TOOL_NAME, serverName, reason, logger });

  if (isRemoteMcpServer(serverConfig)) {
    const url = resolveRemoteMcpUrl(serverConfig);
    if (!url) return skip("a remote transport without a url");
    const stated = serverConfig.type ?? serverConfig.transport;
    if (resolveHttpOrSseRemoteType({ stated, url }) === undefined) {
      return skip("a transport Kimchi does not support (it speaks stdio, streamable HTTP and SSE)");
    }
    return { url };
  }
  const [command, ...args] = resolveLocalMcpCommand(serverConfig);
  if (!command) return skip("a stdio transport without a command");
  return { command, ...(args.length > 0 && { args }) };
}

/** Kimchi reads one space-separated `oauth.scope`, not the canonical `scopes` list. */
function toKimchiOauth(oauth: Record<string, unknown>): Record<string, unknown> {
  const { scopes, ...rest } = oauth;
  if (!isStringArray(scopes)) return oauth;
  return scopes.length > 0 && rest.scope === undefined
    ? { ...rest, scope: scopes.join(" ") }
    : rest;
}

/**
 * Kimchi runs an `env` or `headers` value with one leading `!` as a shell
 * command. A value meant literally has to say so, so name where it is (never
 * the value, which can be a secret).
 */
function warnAboutCommandValues({
  serverName,
  server,
  logger,
}: {
  serverName: string;
  server: Record<string, unknown>;
  logger?: Logger;
}): void {
  const names = (["env", "headers"] as const).flatMap((field) => {
    const values = server[field];
    return isRecord(values)
      ? Object.entries(values)
          .filter(
            ([, value]) =>
              typeof value === "string" && value.startsWith("!") && !value.startsWith("!!"),
          )
          .map(([name]) => quoteValueForWarning(`${field}.${name}`))
      : [];
  });
  if (names.length === 0) return;
  logger?.warn(
    `${TOOL_NAME} MCP: ${names.join(", ")} of ${quoteValueForWarning(serverName)} starts with "!", so Kimchi runs the value as a shell command. ` +
      `If it is meant literally, start it with "!!" in a kimchi.mcpServers block.`,
  );
}

/**
 * Convert one canonical server, or return `null` when it is skipped.
 *
 * A server without a transport is an override entry: Kimchi merges files field
 * by field, so `{ "disabled": true }` switches off a server another file
 * defines. Kimchi has no `enabled` key and ignores one, so an off switch is
 * always `disabled: true`.
 */
function toKimchiServer({
  serverName,
  serverConfig,
  logger,
}: {
  serverName: string;
  serverConfig: McpServerConfig;
  logger?: Logger;
}): Record<string, unknown> | null {
  const isOverride = declaresNoTransport(serverConfig);
  const transport = isOverride ? {} : toKimchiTransport({ serverName, serverConfig, logger });
  if (transport === null) return null;

  const result: Record<string, unknown> = { ...transport };
  for (const [key, value] of Object.entries(serverConfig)) {
    if (CONVERTED_KEYS.has(key) || isPrototypePollutionKey(key)) continue;
    result[key] = value;
  }
  const { timeout, disabled, enabledTools, disabledTools } = serverConfig;
  if (timeout !== undefined && Number.isFinite(timeout) && timeout > 0) {
    result.requestTimeoutMs = timeout;
  }
  if (enabledTools !== undefined) result.includeTools = enabledTools;
  if (disabledTools !== undefined && disabledTools.length > 0) result.excludeTools = disabledTools;
  if (disabled !== undefined) result.disabled = disabled;
  if (isRecord(result.oauth)) result.oauth = toKimchiOauth(result.oauth);
  warnAboutCommandValues({ serverName, server: result, logger });
  if (Object.keys(result).length === 0) {
    return warnAndSkipMcpServer({
      toolName: TOOL_NAME,
      serverName,
      reason: "no command or url and nothing to override",
      logger,
    });
  }
  return result;
}

function toKimchiServers({
  mcpServers,
  logger,
}: {
  mcpServers: McpServers;
  logger?: Logger;
}): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  // Kimchi reads an empty `includeTools` as no filter at all.
  const kept = skipServersWithEmptyEnabledTools({ mcpServers, toolName: TOOL_NAME, logger });
  for (const [serverName, serverConfig] of Object.entries(kept)) {
    if (isPrototypePollutionKey(serverName) || !isRecord(serverConfig)) continue;
    const server = toKimchiServer({ serverName, serverConfig, logger });
    if (server !== null) result[serverName] = server;
  }
  return result;
}

/** Read Kimchi's servers back, reversing the renames of {@link toKimchiServer}. */
function fromKimchiServers(servers: McpServers): McpServers {
  const result: McpServers = {};
  for (const [serverName, entry] of Object.entries(servers)) {
    if (isPrototypePollutionKey(serverName) || !isRecord(entry)) continue;
    // `enabled` has no effect in Kimchi, while in a rulesync file `false` drops
    // the server for every tool.
    const {
      requestTimeoutMs,
      includeTools,
      excludeTools,
      enabled: _enabled,
      ...rest
    } = entry as Record<string, unknown>;
    result[serverName] = {
      ...rest,
      ...(typeof requestTimeoutMs === "number" &&
        requestTimeoutMs > 0 && { timeout: requestTimeoutMs }),
      ...(isStringArray(includeTools) && includeTools.length > 0 && { enabledTools: includeTools }),
      ...(isStringArray(excludeTools) &&
        excludeTools.length > 0 && { disabledTools: excludeTools }),
    };
  }
  return result;
}

/**
 * MCP generator for Kimchi.
 *
 * Servers go to `mcpServers` of `.kimchi/mcp.json` (project, read only after
 * the folder is trusted, and merged field by field over the user file) or
 * `~/.config/kimchi/harness/mcp.json` (user, which Kimchi Studio and
 * `kimchi setup` write too). Every other key of an existing file (`settings`,
 * `imports`) is kept, with its comments. Kimchi expands `${VAR}` itself.
 *
 * @see https://docs.kimchi.dev/docs/coding-mcp-servers.md
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/docs/mcp-project-overrides.md
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/src/extensions/mcp/config.ts
 * @see https://unpkg.com/pi-mcp-adapter@5.3.2/types.ts (`ServerEntry`)
 */
export class KimchiMcp extends ToolMcp {
  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolMcpSettablePaths {
    return {
      relativeDirPath: getKimchiRelativeDirPath({ global }),
      relativeFilePath: KIMCHI_MCP_FILE_NAME,
    };
  }

  private parseConfig(fileContent = this.fileContent): Record<string, unknown> {
    return parseSharedConfigFile({
      fileKey: this.fileKey(),
      fileContent,
      filePath: join(this.relativeDirPath, this.relativeFilePath),
    });
  }

  private fileKey(): string {
    return getKimchiSharedFileKey({
      global: this.global,
      relativeFilePath: KIMCHI_MCP_FILE_NAME,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolMcpFromFileParams): Promise<KimchiMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    return new KimchiMcp({
      outputRoot,
      ...paths,
      fileContent: (await readFileContentOrNull(filePath)) ?? "{}",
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
  }: ToolMcpFromRulesyncMcpParams): Promise<KimchiMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const fileKey = getKimchiSharedFileKey({ global, relativeFilePath: KIMCHI_MCP_FILE_NAME });
    const servers = toKimchiServers({ mcpServers: rulesyncMcp.getMcpServers(), logger });

    if (global) {
      // Kimchi Studio and `kimchi setup` add servers to the user file, so name
      // the ones the run drops.
      const existing = parseSharedConfigFile({ fileKey, fileContent: existingContent, filePath });
      const existingServers = existing[MCP_SERVERS_KEY] ?? existing[LEGACY_MCP_SERVERS_KEY];
      const dropped = isRecord(existingServers)
        ? Object.keys(existingServers).filter((name) => !Object.hasOwn(servers, name))
        : [];
      if (dropped.length > 0) {
        logger?.warn(
          `${TOOL_NAME} MCP: removing ${dropped.map((name) => quoteValueForWarning(name)).join(", ")} from ${filePath}: ` +
            `Rulesync owns "${MCP_SERVERS_KEY}" there, and .rulesync/mcp.json defines no such server for Kimchi.`,
        );
      }
    }

    return new KimchiMcp({
      outputRoot,
      ...paths,
      fileContent: applySharedConfigPatch({
        fileKey,
        feature: "mcp",
        existingContent,
        patch: {
          [MCP_SERVERS_KEY]: undefinedWhenEmpty(servers),
          [LEGACY_MCP_SERVERS_KEY]: undefined,
        },
        filePath,
        logger,
      }),
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const config = this.parseConfig();
    const servers = config[MCP_SERVERS_KEY] ?? config[LEGACY_MCP_SERVERS_KEY];
    // An entry without a transport overrides a server of another Kimchi file,
    // so it goes to the block only Kimchi reads.
    const { shared, toolOnly } = splitMcpServersByTransport(
      fromKimchiServers(isMcpServers(servers) ? servers : {}),
    );
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify(
        {
          mcpServers: shared,
          ...(Object.keys(toolOnly).length > 0 && { kimchi: { mcpServers: toolOnly } }),
        },
        null,
        2,
      ),
      outputRoot: getKimchiRulesyncOutputRoot({
        nativeOutputRoot: this.outputRoot,
        global: this.global,
      }),
    });
  }

  validate(): ValidationResult {
    try {
      this.parseConfig();
      return { success: true, error: null };
    } catch (error) {
      return {
        success: false,
        error: new Error(`Failed to parse Kimchi mcp.json: ${formatError(error)}`),
      };
    }
  }

  /** The user file is shared with Kimchi Studio and `kimchi setup`. */
  override isDeletable(): boolean {
    return !this.global;
  }

  /** A project file keeps what is not rulesync's, such as `settings`. */
  override keepsContentOnRemoval(): boolean {
    return true;
  }

  override composeContentAfterRemoval({
    existingContent,
  }: {
    existingContent: string;
  }): RemovalOutcome {
    try {
      const content = applySharedConfigPatch({
        fileKey: this.fileKey(),
        feature: "mcp",
        existingContent,
        patch: { [MCP_SERVERS_KEY]: undefined, [LEGACY_MCP_SERVERS_KEY]: undefined },
        filePath: this.getFilePath(),
      });
      return Object.keys(this.parseConfig(content)).length > 0
        ? { action: "rewrite", content }
        : { action: "delete" };
    } catch {
      // Not a file rulesync could have written: leave it to the user.
      return { action: "keep" };
    }
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): KimchiMcp {
    return new KimchiMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
