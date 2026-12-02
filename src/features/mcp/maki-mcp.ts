import { join } from "node:path";

import * as smolToml from "smol-toml";

import { MAKI_MCP_FILE_NAME, MAKI_MCP_KEY, makiConfigDir } from "../../constants/maki-paths.js";
import type { McpServers } from "../../types/mcp.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { PROTOTYPE_POLLUTION_KEYS } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord, isStringArray } from "../../utils/type-guards.js";
import {
  declaresNoTransport,
  isRemoteMcpServer,
  resolveHttpOrSseRemoteType,
  resolveLocalMcpCommand,
  resolveRemoteMcpUrl,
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

const TOOL_NAME = "Maki";

/** Server keys rulesync writes itself, so an existing value never survives. */
const MAKI_MANAGED_SERVER_KEYS: ReadonlySet<string> = new Set([
  "command",
  "environment",
  "url",
  "headers",
  "enabled",
]);

/**
 * Existing server keys that are bound to the server's url (an OAuth client
 * secret, a private CA bundle), so they are only kept while the url is
 * unchanged and never on a stdio server.
 */
const MAKI_URL_BOUND_SERVER_KEYS: ReadonlySet<string> = new Set(["oauth", "ca_file"]);

function copyStringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] =>
      !PROTOTYPE_POLLUTION_KEYS.has(entry[0]) && typeof entry[1] === "string",
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * Parse a Maki TOML file, refusing (rather than replacing) one that does not
 * parse, since it may hold settings rulesync does not own.
 */
export function parseMakiToml({
  fileContent,
  filePath,
}: {
  fileContent: string;
  filePath: string;
}): Record<string, unknown> {
  try {
    return smolToml.parse(fileContent);
  } catch (error) {
    throw new Error(`Failed to parse Maki config at ${filePath}: ${formatError(error)}`, {
      cause: error,
    });
  }
}

/** Maki's MCP server names: letters, digits and dashes, at most 64 characters. */
const MAKI_SERVER_NAME_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Maki's built-in tool names, which an MCP server may not take.
 * @see https://maki.sh/docs/tools/
 */
const MAKI_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash",
  "batch",
  "code_execution",
  "edit",
  "edit_lines",
  "glob",
  "grep",
  "index",
  "insert_lines",
  "list",
  "memory",
  "multiedit",
  "question",
  "read",
  "skill",
  "task",
  "task_message",
  "task_stop",
  "todo_write",
  "view_image",
  "webfetch",
  "websearch",
  "write",
]);

/**
 * Whether Maki accepts an MCP server name: `^[A-Za-z0-9-]{1,64}$` (server
 * names prefix tool names with a reserved `__` separator) and not the name of
 * a built-in tool.
 */
export function isValidMakiServerName(name: string): boolean {
  return MAKI_SERVER_NAME_PATTERN.test(name) && !MAKI_BUILTIN_TOOL_NAMES.has(name);
}

/** A `${VAR}` reference, which Maki expands only in `environment`, `headers` and `ca_file`. */
const ENV_VAR_REFERENCE_PATTERN = /\$\{[^}]+\}/;

/**
 * Convert canonical rulesync servers to Maki's `[mcp.<name>]` tables. A stdio
 * server becomes a single `command` array (program plus arguments) with
 * `environment`; a remote server becomes `url` with `headers`. Maki has no
 * transport key and documents only stdio and HTTP, so an SSE or WebSocket
 * server is skipped with a warning. A canonical `disabled: true` maps to
 * `enabled = false`. `${VAR}` references are written as they are, since Maki
 * expands the same syntax in `environment` and `headers`.
 *
 * Keys rulesync does not manage on a same-named server of the existing file
 * (`timeout`, `startup_timeout`, `always_load`, and `oauth` / `ca_file` while
 * the url is unchanged) are carried over.
 *
 * @see https://maki.sh/docs/mcp/
 */
export function convertToMakiFormat({
  mcpServers,
  logger,
  existingServers = {},
}: {
  mcpServers: McpServers;
  logger?: Logger;
  existingServers?: Record<string, unknown>;
}): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};

  for (const [name, config] of Object.entries(mcpServers)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(name) || !isRecord(config)) continue;
    const skip = (reason: string): void => {
      warnAndSkipMcpServer({ toolName: TOOL_NAME, serverName: name, reason, logger });
    };

    if (!isValidMakiServerName(name)) {
      skip(
        "a name Maki rejects (use 1 to 64 letters, digits or dashes, and not the name of a built-in tool)",
      );
      continue;
    }
    if (declaresNoTransport(config)) {
      skip("no transport");
      continue;
    }

    const converted = isRemoteMcpServer(config)
      ? toMakiRemoteServer({ name, config, skip, logger })
      : toMakiStdioServer({ name, config, skip, logger });
    if (converted === undefined) continue;
    if (config.disabled === true) converted.enabled = false;

    const existing = lookupOwn({ record: existingServers, key: name });
    if (isRecord(existing)) {
      for (const [key, value] of Object.entries(existing)) {
        if (
          PROTOTYPE_POLLUTION_KEYS.has(key) ||
          MAKI_MANAGED_SERVER_KEYS.has(key) ||
          Object.hasOwn(converted, key) ||
          (MAKI_URL_BOUND_SERVER_KEYS.has(key) &&
            (converted.url === undefined || existing.url !== converted.url))
        ) {
          continue;
        }
        converted[key] = value;
      }
    }
    result[name] = converted;
  }

  return result;
}

function toMakiRemoteServer({
  name,
  config,
  skip,
  logger,
}: {
  name: string;
  config: McpServers[string];
  skip: (reason: string) => void;
  logger?: Logger;
}): Record<string, unknown> | undefined {
  const url = resolveRemoteMcpUrl(config);
  if (!url) {
    skip("a remote transport without a url");
    return undefined;
  }
  const stated = config.type ?? config.transport;
  const type = resolveHttpOrSseRemoteType({ stated, url });
  if (type !== "http") {
    skip(
      type === "sse"
        ? 'the "sse" transport, which Maki does not document (only stdio and http)'
        : stated === undefined
          ? "a WebSocket url, which Maki's documented remote transport (http) cannot reach"
          : `the "${stated}" transport, which Maki does not document (only stdio and http)`,
    );
    return undefined;
  }
  if (ENV_VAR_REFERENCE_PATTERN.test(url)) {
    logger?.warn(
      `${TOOL_NAME} MCP server ${quoteValueForWarning(name)}: its url holds a \${VAR} reference, which Maki does not expand there (only in environment, headers and ca_file); it is written literally.`,
    );
  }
  const converted: Record<string, unknown> = { url };
  const headers = copyStringMap(config.headers);
  if (headers) converted.headers = headers;
  return converted;
}

function toMakiStdioServer({
  name,
  config,
  skip,
  logger,
}: {
  name: string;
  config: McpServers[string];
  skip: (reason: string) => void;
  logger?: Logger;
}): Record<string, unknown> | undefined {
  const command = resolveLocalMcpCommand(config);
  if (command.length === 0 || !command[0]) {
    skip("a stdio transport without a command");
    return undefined;
  }
  if (command.some((part) => ENV_VAR_REFERENCE_PATTERN.test(part))) {
    logger?.warn(
      `${TOOL_NAME} MCP server ${quoteValueForWarning(name)}: its command holds a \${VAR} reference, which Maki does not expand there (only in environment, headers and ca_file); it is written literally.`,
    );
  }
  const converted: Record<string, unknown> = { command };
  const environment = copyStringMap(config.env);
  if (environment) converted.environment = environment;
  if (typeof config.cwd === "string" && config.cwd !== "") {
    logger?.warn(
      `${TOOL_NAME} MCP server ${quoteValueForWarning(name)}: dropping cwd, which Maki's server config has no key for.`,
    );
  }
  return converted;
}

/**
 * Convert Maki's `[mcp.<name>]` tables back to canonical rulesync servers.
 * Only the transport keys and `enabled` are imported: `oauth` may carry a
 * client secret and `ca_file` a machine-local path, so neither is copied into
 * the source that every MCP target reads.
 */
export function convertFromMakiFormat(servers: Record<string, unknown>): McpServers {
  const result: McpServers = {};
  for (const [name, config] of Object.entries(servers)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(name) || !isRecord(config)) continue;
    const server: Record<string, unknown> = {};
    if (typeof config.url === "string") {
      server.type = "http";
      server.url = config.url;
      const headers = copyStringMap(config.headers);
      if (headers) server.headers = headers;
    } else if (isStringArray(config.command) && config.command.length > 0) {
      const [command, ...args] = config.command;
      server.type = "stdio";
      server.command = command;
      if (args.length > 0) server.args = args;
      const env = copyStringMap(config.environment);
      if (env) server.env = env;
    } else {
      continue;
    }
    if (config.enabled === false) server.disabled = true;
    result[name] = server;
  }
  return result;
}

/**
 * Maki MCP servers.
 *
 * Maki reads `[mcp.<name>]` tables from `.maki/mcp.toml` (project, wins on
 * conflict) and `~/.config/maki/mcp.toml` (user; `%APPDATA%\maki\mcp.toml` on
 * Windows). rulesync owns the `mcp` table and keeps every other top-level key
 * (such as `defer_tools`). A file that does not parse is refused, and the file
 * is never deleted. A project file takes effect only once the folder is
 * trusted in Maki.
 *
 * @see https://maki.sh/docs/mcp/
 * @see https://maki.sh/docs/folder-trust/
 */
export class MakiMcp extends ToolMcp {
  private readonly toml: Record<string, unknown>;

  constructor(params: ToolMcpParams) {
    super(params);
    this.toml = parseMakiToml({
      fileContent: this.fileContent ?? "",
      filePath: join(this.relativeDirPath, this.relativeFilePath),
    });
  }

  getToml(): Record<string, unknown> {
    return this.toml;
  }

  override isDeletable(): boolean {
    // mcp.toml may hold settings rulesync does not own (`defer_tools`), so it
    // is never removed.
    return false;
  }

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolMcpSettablePaths {
    return { relativeDirPath: makiConfigDir({ global }), relativeFilePath: MAKI_MCP_FILE_NAME };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolMcpFromFileParams): Promise<MakiMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? "";
    return new MakiMcp({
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
  }: ToolMcpFromRulesyncMcpParams): Promise<MakiMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    // Read without initializing so this stays side-effect-free under
    // `--dry-run`/`--check`; the actual write happens later.
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const existing = parseMakiToml({ fileContent: existingContent, filePath });

    const servers = convertToMakiFormat({
      mcpServers: rulesyncMcp.getMcpServers(),
      logger,
      existingServers: isRecord(existing[MAKI_MCP_KEY]) ? existing[MAKI_MCP_KEY] : {},
    });

    const document: Record<string, unknown> = { ...existing };
    if (Object.keys(servers).length > 0) {
      document[MAKI_MCP_KEY] = servers;
    } else {
      delete document[MAKI_MCP_KEY];
    }

    return new MakiMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: smolToml.stringify(document),
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const servers = isRecord(this.toml[MAKI_MCP_KEY]) ? this.toml[MAKI_MCP_KEY] : {};
    // Never spread the document itself: only the server tables are imported.
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers: convertFromMakiFormat(servers) }, null, 2),
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): MakiMcp {
    return new MakiMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      global,
    });
  }
}
