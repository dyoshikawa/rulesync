import { McpServers } from "../../types/mcp.js";
import type { Logger } from "../../utils/logger.js";
import { warnWithFallback } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";

export type McpServerConfig = McpServers[string];

/**
 * A server that names no way to be reached at all. It is what a Kilo bare
 * `{"enabled": <bool>}` entry imports as — a switch for a server another config
 * layer defines, which only Kilo's config spells this way. Every other tool's
 * config defines the servers it lists, so there the entry has no equivalent and
 * must be skipped rather than written as a server with an empty command.
 */
export function declaresNoTransport(serverConfig: McpServerConfig): boolean {
  return (
    serverConfig.type === undefined &&
    serverConfig.transport === undefined &&
    serverConfig.command === undefined &&
    serverConfig.url === undefined &&
    serverConfig.httpUrl === undefined
  );
}

// `ws` is here because it is reached by URL like the rest, even though no
// adapter using this module speaks WebSocket; classifying it as local would
// have such a server skipped for "no command", which is not why it cannot be
// written.
export const REMOTE_TRANSPORTS: ReadonlySet<unknown> = new Set([
  "sse",
  "http",
  "streamable-http",
  "ws",
]);

/**
 * Whether the server speaks over the network rather than over a spawned
 * process. `httpUrl`, the Claude-specific alias several adapters accept, counts
 * as much as `url` does, and so does `transport`, the alias `type` has
 * everywhere in the canonical config.
 */
export function isRemoteMcpServer(serverConfig: McpServerConfig): boolean {
  return (
    REMOTE_TRANSPORTS.has(serverConfig.type ?? "") ||
    REMOTE_TRANSPORTS.has(serverConfig.transport ?? "") ||
    serverConfig.url !== undefined ||
    serverConfig.httpUrl !== undefined
  );
}

/** The URL a remote server is reached at, or `undefined` if it states none. */
export function resolveRemoteMcpUrl(serverConfig: McpServerConfig): string | undefined {
  return serverConfig.url || serverConfig.httpUrl || undefined;
}

/**
 * The remote transport a tool that accepts `http` (streamable HTTP) and `sse`
 * reads a `url` server as. The canonical `streamable-http` spelling is folded
 * into `http`, and a server stating no transport defaults to `http` unless its
 * URL is `ws://`/`wss://`. A WebSocket URL or any other stated transport has
 * no equivalent there, so `undefined` tells the caller to skip the server.
 */
export function resolveHttpOrSseRemoteType({
  stated,
  url,
}: {
  stated: string | undefined;
  url: string;
}): "http" | "sse" | undefined {
  if (stated === "sse") return "sse";
  if (stated === "http" || stated === "streamable-http") return "http";
  if (stated === undefined) {
    return /^wss?:\/\//i.test(url) ? undefined : "http";
  }
  return undefined;
}

/**
 * The `command` array a `local` server is spawned with, `args` merged in. An
 * entry carrying `args` but no `command` comes back empty rather than with
 * `args[0]` promoted to its program: every adapter writes element 0 back out
 * as the executable (or the whole array as the command line), so the caller
 * skips such an entry the same way as one with nothing to spawn at all.
 */
export function resolveLocalMcpCommand(serverConfig: McpServerConfig): string[] {
  const { command } = serverConfig;
  const commandArray: string[] = Array.isArray(command) ? [...command] : command ? [command] : [];
  if (commandArray.length === 0) {
    return [];
  }
  if (serverConfig.args) {
    commandArray.push(...serverConfig.args);
  }
  return commandArray;
}

/**
 * A server that names a transport but carries nothing to reach it — a `type`
 * with no `command`, an `http` with no `url` — has no form in a config that
 * spells the transport out. Writing `{type: "local", command: []}` for it would
 * give the tool a server it cannot start and the importer a file it cannot read
 * back, so it is skipped out loud instead.
 *
 * The server name comes straight from the user's config, so it is quoted
 * through `quoteValueForWarning` rather than interpolated: a crafted name could
 * otherwise carry a line break or control characters into the log.
 *
 * Without a `logger` the warning goes to the fallback logger, so a server is
 * never left out silently.
 */
export function warnAndSkipMcpServer({
  toolName,
  serverName,
  reason,
  logger,
}: {
  toolName: string;
  serverName: string;
  reason: string;
  logger?: Logger;
}): null {
  warnWithFallback(
    logger,
    `${toolName} MCP: skipping ${quoteValueForWarning(serverName)} because it declares ${reason}.`,
  );
  return null;
}

/**
 * Whether a `disabled: true` server has to be left out, warning when it does,
 * for a tool whose config has no off switch: written there, the server would
 * still run. `reason` completes the `warnAndSkipMcpServer` message.
 */
export function skipDisabledMcpServer({
  serverConfig,
  ...warning
}: {
  serverConfig: Pick<McpServerConfig, "disabled">;
  toolName: string;
  serverName: string;
  reason: string;
  logger?: Logger;
}): boolean {
  if (serverConfig.disabled !== true) return false;
  warnAndSkipMcpServer(warning);
  return true;
}

/**
 * Drops every server whose `enabledTools` allowlist is empty, warning about
 * each one, for a tool that reads an empty (or missing) allowlist as "no
 * filter". Canonically an empty allowlist allows no tools at all, so emitting
 * the server unfiltered would expose every tool it reports. With
 * `ignoreBlankNames`, blank entries count as absent, for a tool that drops
 * them before applying the list. `productName` names the tool in the reason
 * when it differs from the `toolName` the warning starts with.
 */
export function skipServersWithEmptyEnabledTools<TServer extends { enabledTools?: unknown }>({
  mcpServers,
  toolName,
  logger,
  ignoreBlankNames = false,
  productName = toolName,
}: {
  mcpServers: Record<string, TServer>;
  toolName: string;
  logger?: Logger;
  ignoreBlankNames?: boolean;
  productName?: string;
}): Record<string, TServer> {
  const kept: Record<string, TServer> = {};
  for (const [name, server] of Object.entries(mcpServers)) {
    const { enabledTools } = server;
    if (Array.isArray(enabledTools)) {
      const names = ignoreBlankNames
        ? enabledTools.filter((tool) => typeof tool !== "string" || tool.trim() !== "")
        : enabledTools;
      if (names.length === 0) {
        warnAndSkipMcpServer({
          toolName,
          serverName: name,
          reason: `an empty enabledTools list, which allows no tools at all but which ${productName} treats as no filter`,
          logger,
        });
        continue;
      }
    }
    // Defined rather than assigned, so a server named `__proto__` stays a key.
    Object.defineProperty(kept, name, {
      value: server,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return kept;
}

/**
 * The `tools` map Kilo and OpenCode keep beside `mcp` is keyed `<server>_<tool>`
 * and reaches servers `mcp` does not list — ones the global config or a
 * marketplace defines — so entries naming no listed
 * server are filters that would be dropped by a walk over `mcp` alone, and
 * deleted from the file on the next generate. They come back as transport-less
 * servers carrying nothing but the filters.
 *
 * The split is at the first `_`, which is where the write side joined them. A
 * server whose own name contains one is reconstructed under a shorter name, but
 * the key it is written back as is character-for-character the one that was
 * read, so Kilo sees exactly what it saw before.
 */
export function orphanMcpToolFiltersToRulesync(
  servers: Record<string, unknown>,
  tools: Record<string, boolean> | undefined,
): McpServers {
  const orphans: McpServers = {};

  for (const [toolName, enabled] of Object.entries(tools ?? {})) {
    if (Object.keys(servers).some((serverName) => toolName.startsWith(`${serverName}_`))) {
      continue;
    }
    const separator = toolName.indexOf("_");
    if (separator <= 0 || separator === toolName.length - 1) {
      continue;
    }
    const serverName = toolName.slice(0, separator);
    const toolSuffix = toolName.slice(separator + 1);
    // Own properties only: `orphans.constructor` is truthy on a plain object,
    // so `??=` would leave the filter unwritten and assign onto `Object`.
    if (!Object.hasOwn(orphans, serverName)) {
      orphans[serverName] = {};
    }
    const server = orphans[serverName] as { enabledTools?: string[]; disabledTools?: string[] };
    if (enabled) {
      server.enabledTools = [...(server.enabledTools ?? []), toolSuffix];
    } else {
      server.disabledTools = [...(server.disabledTools ?? []), toolSuffix];
    }
  }

  return orphans;
}

/**
 * Split imported servers into the ones every tool can use and the ones only the
 * importing tool can. A server with no transport is a Kilo/OpenCode idea — a
 * switch for a server another config layer defines, or a filter for one — and
 * nothing else knows what to do with it: written to `.mcp.json` and the rest,
 * it is an entry no tool can start. It goes into the tool-scoped
 * `{tool}.mcpServers` block instead, which only that tool reads.
 */
export function splitMcpServersByTransport(servers: McpServers): {
  shared: McpServers;
  toolOnly: McpServers;
} {
  const shared: McpServers = {};
  const toolOnly: McpServers = {};

  for (const [serverName, serverConfig] of Object.entries(servers)) {
    if (declaresNoTransport(serverConfig)) {
      toolOnly[serverName] = serverConfig;
    } else {
      shared[serverName] = serverConfig;
    }
  }

  return { shared, toolOnly };
}
