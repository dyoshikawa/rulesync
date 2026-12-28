import { join } from "node:path";

import type { McpServer, McpServers } from "../../types/mcp.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isRecord } from "../../utils/type-guards.js";
import { quoteUrlForLog } from "../../utils/url-for-log.js";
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
 * spec makes a server whose `env` defines them invalid. Compared without
 * case, since environment variable names are case-insensitive on Windows (so
 * `plugin_root` overrides `PLUGIN_ROOT` there, and Codex rejects it).
 *
 * @see https://github.com/agentplugins/agent-plugins-spec/blob/main/spec/1.0.0.md
 */
const RESERVED_ENV: ReadonlySet<string> = new Set(["PLUGIN_ROOT", "PLUGIN_DATA"]);

function isReservedEnv(key: string): boolean {
  return RESERVED_ENV.has(key.toUpperCase());
}

/**
 * HTTP headers Codex sets itself and strips from a plugin server's `headers`.
 *
 * @see https://github.com/openai/codex/blob/640a5d9e2442628656617620ff45059c2c2aacc2/codex-rs/codex-mcp/src/agent_plugin_config.rs
 */
const CLIENT_OWNED_HTTP_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "authorization",
  "connection",
  "content-encoding",
  "content-length",
  "content-type",
  "host",
  "last-event-id",
  "mcp-protocol-version",
  "mcp-session-id",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "user-agent",
]);

/**
 * Why a client with strict remote endpoint rules refuses `url`, or
 * `undefined` when it accepts it: the URL must be absolute HTTP or HTTPS with
 * a host, carry no user information or fragment, and use HTTPS unless the
 * host is loopback (`localhost`, `127.0.0.0/8`, `::1`).
 */
function describeRejectedRemoteUrl(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "it is not an absolute URL";
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.hostname === "") {
    return "it is not an absolute HTTP or HTTPS URL";
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return "it contains user information";
  }
  if (parsed.hash !== "" || url.includes("#")) {
    return "it contains a fragment";
  }
  const host = parsed.hostname;
  const isLoopback = host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host);
  if (parsed.protocol === "http:" && !isLoopback) {
    return "a non-loopback endpoint must use HTTPS";
  }
  return undefined;
}

/**
 * The authority of an HTTP(S) URL as written: what stands between `//` and the
 * first `/`, `\`, `?` or `#`, which is where the URL parser ends it.
 */
const RAW_HTTP_AUTHORITY_PATTERN = /^\s*https?:\/\/([^/\\?#]*)/i;

/**
 * The characters read as the end of user information: `@`, and the fullwidth
 * (U+FF20) and small (U+FE6B) commercial at an input method or a pasted
 * document can leave in a URL. The same three as `AT_SIGNS` in
 * `src/utils/url-for-log.ts`, which redacts the URL the warning shows; a
 * percent-encoded `%40` is not one of them.
 */
const AT_SIGNS = ["@", "\uFF20", "\uFE6B"] as const;

/**
 * Whether an accepted `url` looks like `user:password@host` whose password
 * holds an unencoded `/` or `?`. The URL parser ends the authority at that
 * character, so it reads the user name as the host and the digits before the
 * character as the port (`https://user:12?x@host/mcp` is host `user`, port
 * `12`, query `x@host/mcp`): the URL parses, carries no user information and
 * names a host that was never meant.
 *
 * An `@` after the authority is ordinary (`/users/@me`, `/@scope/pkg`,
 * `?email=a@b.c`), so all three of these must hold:
 *
 * - the authority is written as `name:port` (a user name and password need
 *   the colon; without one nothing tells a user name from a host);
 * - `name` has no dot and is not `localhost` or an IP literal, since a host
 *   reached over HTTPS is almost always a dotted name while a user name
 *   rarely is, which leaves `https://api.example.com:8443/users/@me` alone;
 * - a host can be read right after the last `@` (see `AT_SIGNS`).
 *
 * The character that ends the authority can also be a `\`, which the URL
 * parser reads as `/` in an HTTP(S) URL.
 *
 * A dotless host with a port and an `@` later (`https://intranet:8443/@me`)
 * cannot be told from the mistyped form, so it warns too; the URL is written
 * either way, and percent-encoding that at sign (`%40` for `@`) keeps it
 * quiet. A `#` in the password never gets here: a URL with a fragment is
 * refused before.
 *
 * Returns the at sign that was found (one of `AT_SIGNS`), so the warning can
 * name it, or `undefined` when the URL does not look mistyped.
 */
function findMistypedUserInfoAtSign(url: string): string | undefined {
  const authority = RAW_HTTP_AUTHORITY_PATTERN.exec(url)?.[1];
  if (authority === undefined) return undefined;
  const separator = authority.indexOf(":");
  if (separator <= 0) return undefined;
  const name = authority.slice(0, separator);
  if (name.includes(".") || name.includes("[") || name.toLowerCase() === "localhost") {
    return undefined;
  }
  const at = Math.max(...AT_SIGNS.map((sign) => url.lastIndexOf(sign)));
  if (at === -1) return undefined;
  const candidateHost = /^[^/\\?#]*/.exec(url.slice(at + 1))?.[0] ?? "";
  if (candidateHost === "" || !URL.canParse(`https://${candidateHost}/`)) return undefined;
  const candidate = new URL(`https://${candidateHost}/`);
  return candidate.hostname !== "" && candidate.username === "" && candidate.password === ""
    ? url.charAt(at)
    : undefined;
}

/**
 * The advice of the mistyped-user-information warning for the at sign that
 * was found: how to write user information, and how to write the at sign so
 * the warning stops when the host is the one meant. A fullwidth or small at
 * sign is not the `@` that ends user information, so the first piece of
 * advice also says to write an ASCII `@`, and the second gives that
 * character's own percent-encoding rather than `%40`, which would turn it
 * into a different character.
 */
function describeMistypedUserInfoAdvice({ atSign, tool }: { atSign: string; tool: string }): {
  shownSign: string;
  advice: string;
} {
  const isAscii = atSign === "@";
  const codePoint = atSign.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0");
  const shownSign = isAscii ? `"@"` : `"${atSign}" (U+${codePoint})`;
  return {
    shownSign,
    advice:
      `If user information was meant, percent-encode those characters in it ` +
      `("/" as %2F, "\\" as %5C, "?" as %3F)` +
      (isAscii ? "" : ` and write the ${shownSign} as an ASCII "@"`) +
      `; note that ${tool} rejects a url that contains user information, so a credential belongs in \`headers\`. ` +
      `If the host is the one meant, write the ${shownSign} as ${encodeURIComponent(atSign)} to silence this warning.`,
  };
}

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
  /**
   * Apply Codex's remote endpoint rules: skip a server whose `url` the client
   * refuses (not absolute HTTP(S), user information, a fragment, or plain HTTP
   * to a non-loopback host), drop the client-owned `headers` it strips, and
   * drop the headers whose name or value would make it refuse the server.
   */
  enforcesRemoteEndpointRules?: boolean;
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
      `${dialect.target} MCP server ${quoteForLog(name)}: dropping ${dropped.map((key) => quoteForLog(key)).join(", ")}, ` +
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
      `Skipping ${dialect.target} MCP server ${quoteForLog(name)}: a stdio server needs a command.`,
    );
    return undefined;
  }
  // The spec resolves `./` against the plugin root and refuses any other path.
  if (!command.startsWith("./") && /[\\/]/.test(command)) {
    logger?.warn(
      `${dialect.target} MCP server ${quoteForLog(name)}: ${dialect.tool} accepts only a bare executable or a ` +
        `"./"-relative path inside the plugin as the command, so ${quoteForLog(command)} ` +
        `will be rejected.`,
    );
  }
  if (
    server.cwd !== undefined &&
    !server.cwd.startsWith("./") &&
    !/^\$\{PLUGIN_(?:ROOT|DATA)\}(?:\/|$)/.test(server.cwd)
  ) {
    logger?.warn(
      `${dialect.target} MCP server ${quoteForLog(name)}: ${dialect.tool} requires cwd to start with "./", ` +
        `"\${PLUGIN_ROOT}" or "\${PLUGIN_DATA}", so ${quoteForLog(server.cwd)} will be rejected.`,
    );
  }
  const env = Object.fromEntries(
    Object.entries(server.env ?? {}).filter(([key]) => {
      if (!isReservedEnv(key)) return true;
      logger?.warn(
        `${dialect.target} MCP server ${quoteForLog(name)}: dropping env ${key}, which ${dialect.tool} ` +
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
 * Drop the client-owned headers a client with strict remote endpoint rules
 * strips, with a warning; `undefined` when none is left.
 */
function dropClientOwnedHeaders({
  name,
  headers,
  dialect,
  logger,
}: {
  name: string;
  headers: Record<string, string>;
  dialect: AgentPluginsMcpDialect;
  logger?: Logger;
}): Record<string, string> | undefined {
  const owned = Object.keys(headers).filter((key) =>
    CLIENT_OWNED_HTTP_HEADERS.has(key.toLowerCase()),
  );
  if (owned.length === 0) return headers;
  logger?.warn(
    `${dialect.target} MCP server ${quoteForLog(name)}: dropping headers ${owned.join(", ")}, ` +
      `which ${dialect.tool} sets itself and strips from a plugin server.`,
  );
  const kept = Object.entries(headers).filter(([key]) => !owned.includes(key));
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/**
 * A valid HTTP header name: a non-empty token of ASCII letters, digits and
 * ``!#$%&'*+-.^_`|~``, as Codex checks it (`is_valid_http_header_name`).
 */
const HTTP_HEADER_NAME = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;

/** Whether a header value holds a control character other than tab, or DEL. */
function hasControlCharacterInHeaderValue(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return (code < 0x20 && code !== 0x09) || code === 0x7f;
  });
}

/**
 * Drop, with a warning each, the headers that would make a client with strict
 * remote endpoint rules reject the whole server: a name that is not a valid
 * HTTP header name, a value holding a control character other than tab, and a
 * name that repeats an earlier one in another letter case (the first, as
 * authored, is kept). Codex checks all three on a plugin server and refuses the
 * server on any of them; `undefined` when no header is left.
 *
 * @see https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/codex-mcp/src/agent_plugin_config.rs
 */
function dropRejectedHeaders({
  name,
  headers,
  dialect,
  logger,
}: {
  name: string;
  headers: Record<string, string>;
  dialect: AgentPluginsMcpDialect;
  logger?: Logger;
}): Record<string, string> | undefined {
  const kept: [string, string][] = [];
  const keptByLowerCaseName = new Map<string, string>();
  for (const [header, value] of Object.entries(headers)) {
    const earlier = keptByLowerCaseName.get(header.toLowerCase());
    const reason = !HTTP_HEADER_NAME.test(header)
      ? "its name is not a valid HTTP header name"
      : hasControlCharacterInHeaderValue(value)
        ? "its value holds a control character"
        : earlier !== undefined
          ? `its name repeats ${quoteForLog(earlier)} in another letter case`
          : undefined;
    if (reason !== undefined) {
      logger?.warn(
        `${dialect.target} MCP server ${quoteForLog(name)}: dropping header ${quoteForLog(header)}, ` +
          `since ${reason}, which would make ${dialect.tool} reject the whole server.`,
      );
      continue;
    }
    keptByLowerCaseName.set(header.toLowerCase(), header);
    kept.push([header, value]);
  }
  if (kept.length === Object.keys(headers).length) return headers;
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

function toRemoteServer({
  name,
  server,
  type,
  dialect,
  logger,
}: {
  name: string;
  server: McpServer;
  type: "streamable-http" | "sse";
  dialect: AgentPluginsMcpDialect;
  logger?: Logger;
}): AgentPluginsMcpServer | undefined {
  const url = server.url ?? server.httpUrl;
  if (url === undefined) {
    logger?.warn(
      `Skipping ${dialect.target} MCP server ${quoteForLog(name)}: a remote server needs a url.`,
    );
    return undefined;
  }
  let headers = server.headers;
  if (dialect.enforcesRemoteEndpointRules === true) {
    const rejection = describeRejectedRemoteUrl(url);
    if (rejection !== undefined) {
      logger?.warn(
        `Skipping ${dialect.target} MCP server ${quoteForLog(name)}: ${dialect.tool} rejects the url ` +
          `${quoteUrlForLog(url)} because ${rejection}.`,
      );
      return undefined;
    }
    const atSign = findMistypedUserInfoAtSign(url);
    if (atSign !== undefined) {
      // Warning only: the URL is valid and is written as authored.
      const { shownSign, advice } = describeMistypedUserInfoAdvice({ atSign, tool: dialect.tool });
      logger?.warn(
        `${dialect.target} MCP server ${quoteForLog(name)}: the url ${quoteUrlForLog(url)} has an ${shownSign} after ` +
          `a "/", "\\" or "?", so what stands before that character is read as the host and port, ` +
          `not as a user name and password, and the server would be reached at the wrong host. ` +
          advice,
      );
    }
    if (headers !== undefined) {
      headers = dropClientOwnedHeaders({ name, headers, dialect, logger });
    }
    if (headers !== undefined) {
      headers = dropRejectedHeaders({ name, headers, dialect, logger });
    }
  }
  warnDroppedFields({
    name,
    server: { ...server, disabled: undefined },
    supported: REMOTE_FIELDS,
    dialect,
    logger,
  });
  return { type, url, ...(headers !== undefined && { headers }) };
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
      logger?.warn(
        `Skipping ${dialect.target} MCP server ${quoteForLog(name)}: the name is reserved.`,
      );
      continue;
    }
    if (server.disabled === true) {
      logger?.warn(
        `Skipping disabled ${dialect.target} MCP server ${quoteForLog(name)}: ${dialect.tool}'s plugin ` +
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
      const converted = toRemoteServer({ name, server, type: remoteType, dialect, logger });
      if (converted) result[name] = converted;
      continue;
    }
    const supportedTransports = dialect.supportsSse
      ? "stdio, streamable-http and sse"
      : "stdio and streamable-http";
    logger?.warn(
      `Skipping ${dialect.target} MCP server ${quoteForLog(name)}: ${dialect.tool} runs only ` +
        `${supportedTransports} servers from a plugin` +
        (transport === undefined ? "." : `, not ${quoteForLog(transport)}.`),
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
      parsed = JSON.parse(blankBom(this.fileContent || "{}"));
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
