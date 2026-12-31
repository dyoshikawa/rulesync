import { join } from "node:path";

import { DEEPAGENTS_DIR, DEEPAGENTS_MCP_FILE_NAME } from "../../constants/deepagents-paths.js";
import type { McpServers } from "../../types/mcp.js";
import {
  getDeepagentsRelativeDirPath,
  getDeepagentsRulesyncOutputRoot,
} from "../../utils/deepagents.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { PROTOTYPE_POLLUTION_KEYS } from "../../utils/prototype-pollution.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  isRemoteMcpServer,
  resolveLocalMcpCommand,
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

const TOOL_NAME = "deepagents";

/**
 * Map a canonical transport onto the three dcode accepts.
 *
 * `_resolve_server_type` takes `stdio`, `sse` and `http`, plus the aliases
 * `streamable_http` / `streamable-http` → `http`. Rulesync's canonical
 * vocabulary is wider: `local` and `ws` are spellings dcode rejects outright,
 * and a rejected server is dropped at load time with only a log line. `local`
 * has an exact equivalent so it is translated; `ws` has none and is skipped at
 * generate time instead, where the warning can still reach the author.
 *
 * @see https://docs.langchain.com/oss/deepagents/code/mcp-tools
 */
function normalizeDeepagentsTransport(transport: unknown): "stdio" | "http" | "sse" | undefined {
  switch (transport) {
    case "local":
    case "stdio":
      return "stdio";
    case "streamable-http":
    case "streamable_http":
    case "http":
      return "http";
    case "sse":
      return "sse";
    default:
      // Absent or unrecognized: dcode infers the transport from `url`, so the
      // key is left off rather than guessed at.
      return undefined;
  }
}

/**
 * Rewrite an array `command` in place on `converted`, or return `false` (after
 * warning) when the server has to be skipped.
 *
 * FastMCP 4's `StdioMCPServer.command` is a single string, so an array command
 * fails validation and dcode drops the server. The array's head is the
 * executable and its tail goes in front of `args`.
 */
function applyDeepagentsCommand({
  name,
  server,
  converted,
  logger,
}: {
  name: string;
  server: McpServers[string];
  converted: Record<string, unknown>;
  logger?: Logger;
}): boolean {
  if (!Array.isArray(server.command)) {
    return true;
  }
  const [command, ...args] = resolveLocalMcpCommand(server);
  if (command === undefined) {
    if (isRemoteMcpServer(server)) {
      // A remote server has no use for a command; an empty one is dropped so
      // dcode does not reject the server for declaring both.
      delete converted.command;
      return true;
    }
    warnAndSkipMcpServer({
      toolName: TOOL_NAME,
      serverName: name,
      reason: "an empty command list, which leaves deepagents nothing to spawn",
      logger,
    });
    return false;
  }
  converted.command = command;
  if (args.length > 0) {
    converted.args = args;
  } else {
    delete converted.args;
  }
  return true;
}

/** GitHub's MCP server signs in with its own app, so dcode refuses `oauth` there. */
const GITHUB_MCP_HOST = "api.githubcopilot.com";

/**
 * Translate a canonical `oauth` block into dcode's pre-registered OAuth client
 * settings, or `undefined` (after warning) when it has to be left out.
 *
 * Since deepagents-code 0.2.29, `_validate_oauth_client_config` accepts `oauth`
 * as `{ client_id, client_secret? }` of non-empty strings on any server with
 * `auth: "oauth"` but GitHub's; anything else makes dcode skip the whole
 * server. (Up to 0.2.28 it accepted `oauth` on Slack servers only.) The
 * canonical block usually carries Claude Code's `{ clientId, callbackPort, ... }`
 * shape, so `clientId` becomes `client_id` (a native `client_id` wins),
 * `client_secret` passes through, and every other key is dropped.
 *
 * @see https://github.com/langchain-ai/deepagents/blob/deepagents-code%3D%3D0.2.29/libs/code/deepagents_code/mcp_config.py
 */
function toDeepagentsOauth({
  name,
  oauth,
  converted,
  logger,
}: {
  name: string;
  oauth: unknown;
  converted: Record<string, unknown>;
  logger?: Logger;
}): Record<string, string> | undefined {
  if (converted.auth !== "oauth" || typeof converted.url !== "string") {
    logger?.warn(
      `${TOOL_NAME} MCP: dropping oauth on "${name}"; deepagents reads it only on a remote ` +
        `server with auth: "oauth" and skips any other server that sets it.`,
    );
    return undefined;
  }
  if (isGithubMcpUrl(converted.url)) {
    logger?.warn(
      `${TOOL_NAME} MCP: dropping oauth on "${name}"; deepagents signs in to ` +
        `${GITHUB_MCP_HOST} with its own app and skips the server when oauth is set.`,
    );
    return undefined;
  }
  const source = isRecord(oauth) ? oauth : {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
    const nativeKey = key === "clientId" ? "client_id" : key;
    if (nativeKey !== "client_id" && nativeKey !== "client_secret") {
      logger?.warn(
        `${TOOL_NAME} MCP: dropping oauth.${key} on "${name}"; deepagents accepts only ` +
          `client_id and client_secret.`,
      );
      continue;
    }
    // A usable native `client_id` wins; an unusable one falls back to `clientId`.
    if (nativeKey !== key && isDeepagentsOauthValue(source[nativeKey])) continue;
    if (!isDeepagentsOauthValue(value)) {
      logger?.warn(
        `${TOOL_NAME} MCP: dropping oauth.${key} on "${name}"; deepagents requires a ` +
          `non-empty string without control characters.`,
      );
      continue;
    }
    result[nativeKey] = value;
  }
  if (result.client_id === undefined) {
    logger?.warn(
      `${TOOL_NAME} MCP: dropping oauth on "${name}"; deepagents requires oauth.client_id ` +
        `(canonical clientId) and skips a server without it.`,
    );
    return undefined;
  }
  return result;
}

function isDeepagentsOauthValue(value: unknown): value is string {
  // Mirrors upstream's `[\x00-\x1f\x7f]` check.
  // oxlint-disable-next-line no-control-regex
  return typeof value === "string" && value.trim() !== "" && !/[\x00-\x1f\x7f]/.test(value);
}

/**
 * A url that does not parse (such as one built from `${VAR}` references, which
 * dcode expands at load time) cannot be told apart here, so it counts as any
 * other server.
 */
function isGithubMcpUrl(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase() === GITHUB_MCP_HOST;
  } catch {
    return false;
  }
}

const MILLISECONDS_PER_SECOND = 1000;

/**
 * Bounds of dcode's per-server `startupTimeout` (seconds, both inclusive):
 * `MCP_STARTUP_TIMEOUT_FLOOR` / `MCP_STARTUP_TIMEOUT_CEILING` in
 * `config_manifest.py`.
 *
 * @see https://github.com/langchain-ai/deepagents/blob/main/libs/code/deepagents_code/config_manifest.py
 */
const DEEPAGENTS_STARTUP_TIMEOUT_MIN_SECONDS = 1;
const DEEPAGENTS_STARTUP_TIMEOUT_MAX_SECONDS = 600;

/**
 * Mirrors `_validate_startup_timeout`: a finite number (booleans excluded)
 * within `[1, 600]` seconds. dcode drops a server that fails it.
 */
function isDeepagentsStartupTimeout(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= DEEPAGENTS_STARTUP_TIMEOUT_MIN_SECONDS &&
    value <= DEEPAGENTS_STARTUP_TIMEOUT_MAX_SECONDS
  );
}

/**
 * Resolve the per-server `startupTimeout` (seconds) dcode should receive, or
 * `undefined` when none is usable.
 *
 * Since deepagents-code 0.2.17 a server may override how long it gets to
 * connect and list its tools; that is what canonical `networkTimeout`
 * (milliseconds, "initialize + list-tools") describes, so it is converted to
 * seconds. An explicit `startupTimeout` on the server wins. A value dcode would
 * reject is dropped with a warning instead of being written, because an
 * invalid `startupTimeout` makes dcode drop the whole server; without the key
 * the server falls back to the global `[mcp].startup_timeout` default.
 *
 * @see https://github.com/langchain-ai/deepagents/pull/8075
 */
function toDeepagentsStartupTimeout({
  name,
  startupTimeout,
  networkTimeout,
  logger,
}: {
  name: string;
  startupTimeout: unknown;
  networkTimeout: unknown;
  logger?: Logger;
}): number | undefined {
  const range = `${DEEPAGENTS_STARTUP_TIMEOUT_MIN_SECONDS}–${DEEPAGENTS_STARTUP_TIMEOUT_MAX_SECONDS} seconds`;
  if (startupTimeout !== undefined) {
    if (isDeepagentsStartupTimeout(startupTimeout)) {
      return startupTimeout;
    }
    logger?.warn(
      `${TOOL_NAME} MCP: dropping startupTimeout on "${name}"; deepagents requires a number of ` +
        `seconds within ${range} and skips a server with any other value.`,
    );
  }
  if (networkTimeout === undefined) {
    return undefined;
  }
  const seconds =
    typeof networkTimeout === "number" ? networkTimeout / MILLISECONDS_PER_SECOND : Number.NaN;
  if (isDeepagentsStartupTimeout(seconds)) {
    return seconds;
  }
  logger?.warn(
    `${TOOL_NAME} MCP: dropping networkTimeout on "${name}"; deepagents' startupTimeout accepts ` +
      `only ${range} (${DEEPAGENTS_STARTUP_TIMEOUT_MIN_SECONDS * MILLISECONDS_PER_SECOND}–` +
      `${DEEPAGENTS_STARTUP_TIMEOUT_MAX_SECONDS * MILLISECONDS_PER_SECOND} ms), so the server ` +
      `keeps the global default.`,
  );
  return undefined;
}

/** Write the resolved `startupTimeout` onto `converted`, when there is one. */
function applyDeepagentsStartupTimeout({
  converted,
  ...params
}: Parameters<typeof toDeepagentsStartupTimeout>[0] & {
  converted: Record<string, unknown>;
}): void {
  const startupTimeout = toDeepagentsStartupTimeout(params);
  if (startupTimeout !== undefined) {
    converted.startupTimeout = startupTimeout;
  }
}

/**
 * Translate one canonical server into dcode's `.mcp.json` shape, or `null` to
 * skip it.
 *
 * Two upstream constraints from `_validate_tool_filter_fields` are enforced
 * here, because breaking either one makes dcode drop the whole server: the two
 * filters are mutually exclusive on a single server, and neither may be an
 * empty list.
 */
function toDeepagentsServer({
  name,
  server,
  logger,
}: {
  name: string;
  server: McpServers[string];
  logger?: Logger;
}): Record<string, unknown> | null {
  // dcode reads no per-server `disabled` key — its only off switch is the
  // server viewer's `[mcp].disabled_servers` list in `config.toml` — and
  // FastMCP ignores unknown keys, so writing `disabled: true` would leave the
  // server running. Leaving it out is the only form "disabled" has here.
  if (
    skipDisabledMcpServer({
      toolName: TOOL_NAME,
      serverName: name,
      serverConfig: server,
      reason:
        "disabled: true, which deepagents does not read from .mcp.json (the server would still run)",
      logger,
    })
  ) {
    return null;
  }

  const rawTransport = server.transport ?? server.type;
  if (rawTransport === "ws") {
    return warnAndSkipMcpServer({
      toolName: TOOL_NAME,
      serverName: name,
      reason: "the WebSocket transport, which deepagents does not support",
      logger,
    });
  }

  const {
    enabledTools,
    disabledTools,
    type: _type,
    transport,
    disabled: _disabled,
    httpUrl,
    oauth,
    networkTimeout,
    startupTimeout,
    ...rest
  } = server;
  const converted: Record<string, unknown> = { ...rest };

  if (!applyDeepagentsCommand({ name, server, converted, logger })) {
    return null;
  }

  // dcode resolves a remote server from `url` alone and never reads the
  // `httpUrl` alias, so an `httpUrl`-only entry would be taken for stdio and
  // rejected for its missing `command`. `url` wins when both are set.
  const pinsStreamableHttp = server.url === undefined && httpUrl !== undefined;
  if (pinsStreamableHttp) {
    converted.url = httpUrl;
  }

  const normalized =
    normalizeDeepagentsTransport(rawTransport) ??
    // `httpUrl` names a streamable HTTP endpoint specifically, so the transport
    // is pinned rather than left for FastMCP to infer from the URL's path.
    (pinsStreamableHttp ? "http" : undefined);
  if (normalized !== undefined) {
    // The canonical key is preserved: a server authored with `transport` keeps
    // using it, and dcode reads either one.
    if (transport !== undefined) {
      converted.transport = normalized;
    } else {
      converted.type = normalized;
    }
  }

  if (oauth !== undefined) {
    const deepagentsOauth = toDeepagentsOauth({ name, oauth, converted, logger });
    if (deepagentsOauth !== undefined) {
      converted.oauth = deepagentsOauth;
    }
  }

  // Upstream reads `allowedTools`, never `enabledTools`, and ignores unknown
  // keys silently — so forwarding the canonical name verbatim would be a no-op.
  //
  // `_validate_tool_filter_fields` raises on a server that sets both filters and
  // on an empty list, and dcode drops a server it cannot validate. Each case is
  // resolved the way that does not hand the model more tools than the canonical
  // config allows:
  if (enabledTools !== undefined && disabledTools !== undefined) {
    // Both set is valid canonically (other targets apply the two lists
    // independently) but has no form here, and upstream refuses it outright.
    // Writing neither would leave the server running with every tool, denied
    // ones included, so the server is skipped like the `ws` case above.
    return warnAndSkipMcpServer({
      toolName: TOOL_NAME,
      serverName: name,
      reason: "both enabledTools and disabledTools, which deepagents rejects — pick one",
      logger,
    });
  }

  if (enabledTools !== undefined) {
    if (enabledTools.length === 0) {
      // An allowlist of nothing means no tools at all. Dropping the key would
      // publish every tool instead, so the server is skipped — which is also
      // what an empty allowlist asks for.
      return warnAndSkipMcpServer({
        toolName: TOOL_NAME,
        serverName: name,
        reason:
          "an empty enabledTools list, which allows no tools at all and which deepagents rejects",
        logger,
      });
    }
    converted.allowedTools = enabledTools;
  } else if (disabledTools !== undefined) {
    if (disabledTools.length === 0) {
      // A denylist of nothing is genuinely a no-op, so only the key is dropped —
      // skipping the server here would remove tools the config never denied.
      logger?.warn(
        `${TOOL_NAME} MCP: dropping the empty disabledTools list on "${name}"; it denies nothing, ` +
          `and deepagents rejects the empty form.`,
      );
    } else {
      converted.disabledTools = disabledTools;
    }
  }

  // Applied after every skip above, so a skipped server warns only once.
  applyDeepagentsStartupTimeout({ name, startupTimeout, networkTimeout, converted, logger });

  return converted;
}

/** Lift dcode's spellings back into the canonical model. */
function toRulesyncServer(server: Record<string, unknown>): Record<string, unknown> {
  const { allowedTools, ...rest } = server;
  const converted: Record<string, unknown> = { ...rest };

  for (const key of ["type", "transport"] as const) {
    if (converted[key] === "streamable_http" || converted[key] === "streamable-http") {
      converted[key] = "http";
    }
  }

  if (Array.isArray(allowedTools)) {
    converted.enabledTools = allowedTools;
  }

  // dcode's `startupTimeout` (seconds) is the canonical `networkTimeout`
  // (milliseconds). Lifting it back keeps the dcode-only key from leaking into
  // every other target's output. A value that is not a finite number is left
  // under its dcode name rather than guessed at. When the file also carries a
  // stray `networkTimeout`, `startupTimeout` wins, since it is the key dcode
  // actually reads. Rounding absorbs float noise such as `1.1 * 1000`.
  const { startupTimeout } = converted;
  if (typeof startupTimeout === "number" && Number.isFinite(startupTimeout)) {
    delete converted.startupTimeout;
    converted.networkTimeout = Math.round(startupTimeout * MILLISECONDS_PER_SECOND);
  }

  // dcode's `client_id` is the canonical (Claude Code) `clientId`; renaming it
  // back keeps generate → import → generate stable. `client_secret` has no
  // canonical spelling, so it stays as is.
  if (isRecord(converted.oauth) && Object.hasOwn(converted.oauth, "client_id")) {
    const { client_id: clientId, ...oauthRest } = converted.oauth;
    converted.oauth = Object.hasOwn(oauthRest, "clientId") ? oauthRest : { clientId, ...oauthRest };
  }

  return converted;
}

export class DeepagentsMcp extends ToolMcp {
  private readonly json: Record<string, unknown>;

  constructor(params: ToolMcpParams) {
    super(params);
    this.json = JSON.parse(blankBom(this.fileContent || "{}"));
  }

  getJson(): Record<string, unknown> {
    return this.json;
  }

  override isDeletable(): boolean {
    return !this.global;
  }

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolMcpSettablePaths {
    // `.deepagents/.mcp.json` in both scopes; `DEEPAGENTS_HOME`, when set, is
    // the global directory itself.
    return {
      relativeDirPath: getDeepagentsRelativeDirPath({ global, relativeDirPath: DEEPAGENTS_DIR }),
      relativeFilePath: DEEPAGENTS_MCP_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolMcpFromFileParams): Promise<DeepagentsMcp> {
    const paths = this.getSettablePaths({ global });
    const fileContent =
      (await readFileContentOrNull(
        join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
      )) ?? '{"mcpServers":{}}';
    const json = JSON.parse(blankBom(fileContent));
    const newJson = { ...json, mcpServers: json.mcpServers ?? {} };

    return new DeepagentsMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify(newJson, null, 2),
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
  }: ToolMcpFromRulesyncMcpParams): Promise<DeepagentsMcp> {
    const paths = this.getSettablePaths({ global });

    const fileContent =
      (await readFileContentOrNull(
        join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
      )) ?? JSON.stringify({ mcpServers: {} }, null, 2);
    const json = JSON.parse(blankBom(fileContent));

    const mcpServers: Record<string, unknown> = {};
    for (const [name, server] of Object.entries(rulesyncMcp.getMcpServers())) {
      const converted = toDeepagentsServer({ name, server, logger });
      if (converted !== null) {
        mcpServers[name] = converted;
      }
    }

    const mcpJson = { ...json, mcpServers };

    return new DeepagentsMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify(mcpJson, null, 2),
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const servers = isRecord(this.json.mcpServers) ? this.json.mcpServers : {};
    const mcpServers = Object.fromEntries(
      Object.entries(servers).map(([name, server]) => [
        name,
        isRecord(server) ? toRulesyncServer(server) : server,
      ]),
    );

    return this.toRulesyncMcpDefault({
      outputRoot: getDeepagentsRulesyncOutputRoot({
        nativeOutputRoot: this.outputRoot,
        global: this.global,
      }),
      fileContent: JSON.stringify({ mcpServers }, null, 2),
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): DeepagentsMcp {
    return new DeepagentsMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
