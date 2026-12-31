import { join } from "node:path";

import {
  QWENCODE_DIR,
  QWENCODE_PROJECT_MCP_FILE_NAME,
  QWENCODE_SETTINGS_FILE_NAME,
} from "../../constants/qwencode-paths.js";
import { McpServers } from "../../types/mcp.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject, isStringArray } from "../../utils/type-guards.js";
import {
  applySharedConfigPatch,
  sharedConfigFileKey,
  undefinedWhenEmpty,
} from "../shared/shared-config-gateway.js";
import {
  type McpServerConfig,
  REMOTE_TRANSPORTS,
  resolveHttpOrSseRemoteType,
  resolveLocalMcpCommand,
  resolveRemoteMcpUrl,
  skipDisabledMcpServer,
  warnAndSkipMcpServer,
} from "./mcp-transport.js";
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
 * Write a remote server the way Qwen Code reads its transport: from the field
 * that holds the URL (`httpUrl` is Streamable HTTP, `url` is SSE), never from
 * `type`, so the canonical `type` / `transport` select the field and are left
 * out. A stdio server is returned as it is, and a server Qwen Code cannot reach
 * or cannot keep off is skipped with a warning (`null`).
 *
 * A bare `url` stays a `url`: Qwen Code has always read it as SSE, so moving it
 * to `httpUrl` would break a working SSE server. The other choice is as likely
 * to be meant, hence the warning.
 * https://github.com/QwenLM/qwen-code/blob/v0.31.1/packages/core/src/tools/mcp-client.ts#L3491
 *
 * The harness engine Qwen Code is preparing (private and unused at v0.31.1)
 * reads a `url` without `type: "sse"` as Streamable HTTP and calls `httpUrl`
 * deprecated. When it ships, SSE servers need `type: "sse"` here and the import
 * of a bare `url` has to follow.
 * https://github.com/QwenLM/qwen-code/blob/v0.31.1/packages/harness/core/src/mcp/connector/transport/url.ts#L47
 */
function toQwencodeTransport({
  serverName,
  serverConfig,
  logger,
}: {
  serverName: string;
  serverConfig: McpServerConfig;
  logger?: Logger;
}): Record<string, unknown> | null {
  const { type, transport, url, httpUrl, ...rest } = serverConfig;
  // Qwen Code reads no per-server `disabled`, only the `mcp.excluded` list,
  // which also holds names the user put there.
  // https://github.com/QwenLM/qwen-code/blob/v0.31.1/packages/core/src/config/config.ts#L9389
  if (
    skipDisabledMcpServer({
      toolName: "Qwen Code",
      serverName,
      serverConfig,
      reason: "disabled: true, which Qwen Code does not read (the server would still run)",
      logger,
    })
  ) {
    return null;
  }

  const stated = type ?? transport;
  if (stated === undefined ? !url && !httpUrl : !REMOTE_TRANSPORTS.has(stated)) {
    return { ...serverConfig };
  }

  const urlOfRemote = resolveRemoteMcpUrl(serverConfig);
  if (!urlOfRemote && resolveLocalMcpCommand(serverConfig).length > 0) {
    logger?.warn(
      `Qwen Code MCP: ${quoteValueForWarning(serverName)} states the "${stated}" transport but has a "command" and no "url", so Qwen Code starts it as a local process.`,
    );
    return { ...serverConfig };
  }
  if (!urlOfRemote) {
    return warnAndSkipMcpServer({
      toolName: "Qwen Code",
      serverName,
      reason: "a remote transport without a url",
      logger,
    });
  }
  // Qwen Code prefers `httpUrl` when a server holds both fields.
  const resolvedUrl = stated === "sse" ? urlOfRemote : httpUrl || urlOfRemote;
  const remoteType = resolveHttpOrSseRemoteType({ stated, url: resolvedUrl });
  if (remoteType === undefined || /^wss?:\/\//i.test(resolvedUrl)) {
    return warnAndSkipMcpServer({
      toolName: "Qwen Code",
      serverName,
      reason: "a WebSocket transport, which Qwen Code does not support",
      logger,
    });
  }
  if (remoteType === "sse") {
    return { ...rest, url: resolvedUrl };
  }
  if (stated !== undefined || httpUrl) {
    return { ...rest, httpUrl: resolvedUrl };
  }
  logger?.warn(
    `Qwen Code MCP: ${quoteValueForWarning(serverName)} has a "url" but no "type", so Qwen Code connects to it over SSE. Set "type" to "http" for a Streamable HTTP server, or to "sse" to keep SSE.`,
  );
  return { ...rest, url: resolvedUrl };
}

/**
 * Map rulesync's canonical servers to Qwen Code's shape: the transport (see
 * {@link toQwencodeTransport}) and the per-server tool filters. Qwen uses
 * `includeTools` (allowlist) / `excludeTools` (denylist) while rulesync uses
 * `enabledTools` / `disabledTools`.
 * https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/mcp.md
 */
function convertToQwencodeFormat({
  mcpServers,
  logger,
}: {
  mcpServers: McpServers;
  logger?: Logger;
}): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(mcpServers).flatMap(([serverName, serverConfig]) => {
      const newServer = toQwencodeTransport({ serverName, serverConfig, logger });
      if (newServer === null) {
        return [];
      }
      if ("enabledTools" in newServer) {
        newServer.includeTools = newServer.enabledTools;
        delete newServer.enabledTools;
      }
      if ("disabledTools" in newServer) {
        newServer.excludeTools = newServer.disabledTools;
        delete newServer.disabledTools;
      }
      return [[serverName, newServer]];
    }),
  );
}

/**
 * State the transport Qwen Code derives from the URL field, so other targets
 * get a usable server: `httpUrl` becomes `type: "http"` plus `url`, and a `url`
 * that states no remote type becomes `type: "sse"`. A stated remote type is
 * kept. It is Claude's shape when the entry comes from `.mcp.json`, and in
 * `settings.json`, where Qwen Code ignores it, it still tells what the author
 * meant (rulesync up to v55.0.0 wrote `type: "http"` plus `url` there).
 */
function fromQwencodeTransport(server: Record<string, unknown>): Record<string, unknown> {
  const { type, transport, httpUrl, ...rest } = server;
  if (typeof httpUrl === "string" && httpUrl !== "") {
    return { ...rest, type: "http", url: httpUrl };
  }
  if (typeof rest.url !== "string" || rest.url === "" || REMOTE_TRANSPORTS.has(type ?? transport)) {
    return server;
  }
  return { ...rest, type: "sse" };
}

/**
 * Map Qwen Code's servers back to rulesync's canonical transport fields and
 * tool filter names.
 */
function convertFromQwencodeFormat(mcpServers: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(mcpServers).map(([serverName, serverConfig]) => {
      const newServer = fromQwencodeTransport({
        ...(serverConfig as Record<string, unknown>),
      });
      if ("includeTools" in newServer) {
        newServer.enabledTools = newServer.includeTools;
        delete newServer.includeTools;
      }
      if ("excludeTools" in newServer) {
        newServer.disabledTools = newServer.excludeTools;
        delete newServer.excludeTools;
      }
      return [serverName, newServer];
    }),
  );
}

/**
 * Server-level allow/deny lists Qwen Code reads from the `mcp` object in
 * `settings.json`, carried in rulesync as `qwencode.allowed` /
 * `qwencode.excluded` in `.rulesync/mcp.json`.
 * https://qwenlm.github.io/qwen-code-docs/en/users/features/mcp/
 */
const QWENCODE_MCP_SERVER_LIST_KEYS = ["allowed", "excluded"] as const;

function pickServerLists(source: unknown): Record<string, string[]> {
  if (!isPlainObject(source)) {
    return {};
  }
  return Object.fromEntries(
    QWENCODE_MCP_SERVER_LIST_KEYS.flatMap((key) => {
      const value = source[key];
      return isStringArray(value) ? [[key, value]] : [];
    }),
  );
}

/**
 * Build the `mcp` patch for `settings.json`, or `undefined` when the rulesync
 * source authors neither list. The gateway replaces `mcp` wholesale, so the
 * object is recomputed from the existing file: keys rulesync does not manage
 * (`mcp.serverCommand`, timeouts, …) and a list the source leaves out survive.
 */
function buildMcpSettingsPatch({
  rulesyncMcp,
  existingContent,
}: {
  rulesyncMcp: RulesyncMcp;
  existingContent: string;
}): Record<string, unknown> | undefined {
  const lists = pickServerLists((rulesyncMcp.getJson() as Record<string, unknown>).qwencode);
  if (Object.keys(lists).length === 0) {
    return undefined;
  }
  let existingMcp: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(blankBom(existingContent));
    if (isPlainObject(parsed) && isPlainObject(parsed.mcp)) {
      existingMcp = parsed.mcp;
    }
  } catch {
    // An unparseable file is reported by the gateway when the patch is applied.
  }
  return { ...existingMcp, ...lists };
}

/**
 * Read the `mcpServers` of the project-root `.mcp.json`, or `{}` when the file
 * is absent or declares no server map. Entries keep Claude's `type`-based
 * transport shape, which is already rulesync's canonical shape; one without a
 * `type` is SSE to Qwen Code here too (see {@link fromQwencodeTransport}). Like Qwen Code,
 * a malformed file is reported and skipped so it cannot hide the servers of
 * `.qwen/settings.json`.
 */
async function readProjectMcpJsonServers({
  outputRoot,
  logger,
}: {
  outputRoot: string;
  logger?: Logger;
}): Promise<Record<string, unknown>> {
  const filePath = join(outputRoot, QWENCODE_PROJECT_MCP_FILE_NAME);
  const content = await readFileContentOrNull(filePath);
  if (content === null) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(blankBom(content));
  } catch (error) {
    logger?.warn(`Skipping malformed ${filePath} for Qwen Code MCP import: ${formatError(error)}`);
    return {};
  }
  return isPlainObject(parsed) && isPlainObject(parsed.mcpServers) ? parsed.mcpServers : {};
}

export class QwencodeMcp extends ToolMcp {
  private readonly json: Record<string, unknown>;

  constructor(params: ToolMcpParams) {
    super(params);
    this.json = JSON.parse(blankBom(this.fileContent || "{}"));
  }

  getJson(): Record<string, unknown> {
    return this.json;
  }

  static getSettablePaths({ global }: { global?: boolean } = {}): ToolMcpSettablePaths {
    if (global) {
      return {
        relativeDirPath: QWENCODE_DIR,
        relativeFilePath: QWENCODE_SETTINGS_FILE_NAME,
      };
    }
    return {
      relativeDirPath: QWENCODE_DIR,
      relativeFilePath: QWENCODE_SETTINGS_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromFileParams): Promise<QwencodeMcp> {
    const paths = this.getSettablePaths({ global });
    const fileContent =
      (await readFileContentOrNull(
        join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
      )) ?? '{"mcpServers":{}}';
    const json = JSON.parse(blankBom(fileContent));
    // In project scope Qwen Code also loads the Claude-parity `.mcp.json`
    // beneath `.qwen/settings.json`, so its servers are merged in underneath
    // and a same-named settings server wins. It has no global counterpart.
    const projectMcpJsonServers = global
      ? {}
      : await readProjectMcpJsonServers({ outputRoot, logger });
    const settingsServers = isPlainObject(json.mcpServers) ? json.mcpServers : {};
    const newJson = {
      ...json,
      mcpServers: { ...projectMcpJsonServers, ...settingsServers },
    };

    return new QwencodeMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify(newJson, null, 2),
      validate,
    });
  }

  static async fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromRulesyncMcpParams): Promise<QwencodeMcp> {
    const paths = this.getSettablePaths({ global });

    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent =
      (await readFileContentOrNull(filePath)) ?? JSON.stringify({ mcpServers: {} }, null, 2);
    const mcpPatch = buildMcpSettingsPatch({ rulesyncMcp, existingContent });

    return new QwencodeMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      // Use getMcpServers() (not getJson()) so rulesync-only fields and
      // codex-only fields (`envVars`) are stripped before writing the
      // qwen settings file. Then map the transport and the tool filters to
      // Qwen's own fields.
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "mcp",
        existingContent,
        patch: {
          // With no server left the key is retracted rather than left as an
          // empty object, so the file states nothing Rulesync no longer generates.
          mcpServers: undefinedWhenEmpty(
            convertToQwencodeFormat({ mcpServers: rulesyncMcp.getMcpServers(), logger }),
          ),
          ...(mcpPatch !== undefined && { mcp: mcpPatch }),
        },
        filePath,
      }),
      validate,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const mcpServers = convertFromQwencodeFormat(
      (this.json.mcpServers as Record<string, unknown>) ?? {},
    );
    const serverLists = pickServerLists(this.json.mcp);
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify(
        {
          mcpServers,
          ...(Object.keys(serverLists).length > 0 && { qwencode: serverLists }),
        },
        null,
        2,
      ),
    });
  }

  /**
   * settings.json may contain other settings, so it should not be deleted.
   */
  override isDeletable(): boolean {
    return false;
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): QwencodeMcp {
    return new QwencodeMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
