import { join } from "node:path";

import {
  CODEBUFF_AGENTS_DIR,
  CODEBUFF_IMPORTED_MCP_OFF_FILE_NAME,
  CODEBUFF_MCP_FILE_NAME,
} from "../../constants/codebuff-paths.js";
import type { McpServers } from "../../types/mcp.js";
import { formatError } from "../../utils/error.js";
import { readFileContent, readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { omitPrototypePollutionKeys } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  isRemoteMcpServer,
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

const TOOL_NAME = "codebuff";

// Keys rulesync maps onto Codebuff's server shape; every other canonical key is
// dropped (with a warning) because Codebuff's per-server schemas are strict.
const MAPPED_KEYS = new Set([
  "type",
  "transport",
  "command",
  "args",
  "env",
  "url",
  "httpUrl",
  "headers",
  "params",
  // `disabled: true` skips the server; `false` is the default and needs no key.
  "disabled",
]);

// A whole canonical `${VAR}` value, the only form with a Codebuff equivalent.
const WHOLE_CANONICAL_ENV_REF = /^\$\{(?!env:)([^}:]+)\}$/;
const CANONICAL_ENV_REF = /\$\{(?!env:)[^}:]+\}/;
// Codebuff's own `$VAR` form: any `env` value starting with `$` names a variable.
const WHOLE_CODEBUFF_ENV_REF = /^\$([A-Za-z_][A-Za-z0-9_]*)$/;

/**
 * Codebuff treats every `env` value starting with `$` as a variable reference
 * (the rest of the value is the variable name) and throws — dropping the whole
 * `mcp.json` — when that variable is unset. A whole-value canonical `${NAME}`
 * is rewritten to `$NAME`. Any other value starting with `$` has no Codebuff
 * form and would break the whole file, so `null` is returned and the caller
 * skips the server. A reference embedded later in a value is not resolved by
 * Codebuff; it is written as literal text with a warning.
 */
function toCodebuffEnv({
  name,
  env,
  logger,
}: {
  name: string;
  env: Record<string, string>;
  logger?: Logger;
}): Record<string, string> | null {
  const converted: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(env)) {
    const match = WHOLE_CANONICAL_ENV_REF.exec(value);
    if (match) {
      converted.push([key, `$${match[1]}`]);
      continue;
    }
    if (value.startsWith("$")) {
      warnAndSkipMcpServer({
        toolName: TOOL_NAME,
        serverName: name,
        reason:
          `env ${quoteValueForWarning(key)} starting with "$" that is not a whole \${VAR} reference, ` +
          "which Codebuff would resolve as a variable name and fail to load the whole mcp.json",
        logger,
      });
      return null;
    }
    if (CANONICAL_ENV_REF.test(value)) {
      logger?.warn(
        `${TOOL_NAME} MCP: env ${quoteValueForWarning(key)} of server ${quoteValueForWarning(name)} embeds a \${VAR} reference; ` +
          "Codebuff only resolves a whole-value $VAR, so it is written as literal text.",
      );
    }
    converted.push([key, value]);
  }
  return Object.fromEntries(converted);
}

/**
 * Translate one canonical server into Codebuff's shape, or `null` to skip it.
 *
 * Codebuff validates each server with a strict schema — stdio
 * `{type, command, args, env}` or remote `{type: "http" | "sse", url, params,
 * headers}` — and skips the WHOLE file when any server fails, so only those keys
 * are written.
 *
 * @see https://github.com/CodebuffAI/freebuff/blob/main/common/src/types/mcp.ts
 */
function toCodebuffServer({
  name,
  server,
  logger,
}: {
  name: string;
  server: McpServers[string];
  logger?: Logger;
}): Record<string, unknown> | null {
  if (
    skipDisabledMcpServer({
      toolName: TOOL_NAME,
      serverName: name,
      serverConfig: server,
      reason: "disabled: true, which Codebuff has no per-server switch for",
      logger,
    })
  ) {
    return null;
  }

  const transport = server.type ?? server.transport;
  if (transport === "ws") {
    return warnAndSkipMcpServer({
      toolName: TOOL_NAME,
      serverName: name,
      reason: "the WebSocket transport, which Codebuff does not support",
      logger,
    });
  }

  const dropped = Object.keys(server).filter((key) => !MAPPED_KEYS.has(key));
  if (dropped.length > 0) {
    logger?.warn(
      `${TOOL_NAME} MCP: dropping ${dropped.map((key) => quoteValueForWarning(key)).join(", ")} from server ${quoteValueForWarning(name)}; ` +
        "Codebuff rejects keys outside its server schema.",
    );
  }

  if (isRemoteMcpServer(server)) {
    const url = resolveRemoteMcpUrl(server);
    if (url === undefined) {
      return warnAndSkipMcpServer({
        toolName: TOOL_NAME,
        serverName: name,
        reason: "a remote transport without a url",
        logger,
      });
    }
    const params: unknown = server.params;
    const validParams =
      isRecord(params) && Object.values(params).every((value) => typeof value === "string");
    if (params !== undefined && !validParams) {
      logger?.warn(
        `${TOOL_NAME} MCP: dropping params from server ${quoteValueForWarning(name)}; ` +
          "Codebuff accepts only a map of string values.",
      );
    }
    return {
      type: transport === "sse" ? "sse" : "http",
      url,
      ...(validParams && { params }),
      ...(server.headers && { headers: server.headers }),
    };
  }

  const [command, ...args] = resolveLocalMcpCommand(server);
  if (command === undefined) {
    return warnAndSkipMcpServer({
      toolName: TOOL_NAME,
      serverName: name,
      reason: "no command to spawn",
      logger,
    });
  }
  const env = server.env ? toCodebuffEnv({ name, env: server.env, logger }) : undefined;
  if (env === null) {
    return null;
  }
  return {
    type: "stdio",
    command,
    ...(args.length > 0 && { args }),
    ...(env && { env }),
  };
}

/**
 * The marker Freebuff's `/import` command writes in place of a secret it keeps
 * in the OS keychain; `common/src/mcp/client.ts` resolves it at connect time.
 * @see https://github.com/CodebuffAI/freebuff/blob/9cd8afdd0c21c74e639250d0299247435e314eba/common/src/mcp/client.ts
 */
const FREEBUFF_KEYCHAIN_MARKER = "freebuff-keychain:";

/** Whether any string inside the server config holds a keychain marker. */
function holdsKeychainMarker(value: unknown): boolean {
  if (typeof value === "string") {
    return value.includes(FREEBUFF_KEYCHAIN_MARKER);
  }
  if (Array.isArray(value)) {
    return value.some(holdsKeychainMarker);
  }
  return isRecord(value) && Object.values(value).some(holdsKeychainMarker);
}

/**
 * The server names listed in `~/.agents/mcp-imported-off.json`: servers
 * Freebuff's `/import` added that the CLI must not start until the user turns
 * them on. A missing or unreadable file lists none, as upstream reads it.
 */
async function readImportedOffNames(outputRoot: string): Promise<ReadonlySet<string>> {
  const content = await readFileContentOrNull(
    join(outputRoot, CODEBUFF_AGENTS_DIR, CODEBUFF_IMPORTED_MCP_OFF_FILE_NAME),
  ).catch(() => null);
  if (content === null) {
    return new Set();
  }
  try {
    const parsed: unknown = JSON.parse(blankBom(content));
    const names = isRecord(parsed) ? parsed.servers : undefined;
    return new Set(
      Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [],
    );
  } catch {
    return new Set();
  }
}

/** Whether a server in `~/.agents/mcp.json` came from Freebuff's `/import`. */
function isFreebuffImportedServer({
  name,
  server,
  importedOffNames,
}: {
  name: string;
  server: unknown;
  importedOffNames: ReadonlySet<string>;
}): boolean {
  return importedOffNames.has(name) || holdsKeychainMarker(server);
}

/** Lift Codebuff's `$VAR` env references back into the canonical `${VAR}`. */
function toRulesyncServer(server: unknown): unknown {
  if (!isRecord(server) || !isRecord(server.env)) {
    return server;
  }
  const env = Object.fromEntries(
    Object.entries(server.env).map(([key, value]) => [
      key,
      typeof value === "string" ? value.replace(WHOLE_CODEBUFF_ENV_REF, "$${$1}") : value,
    ]),
  );
  return { ...server, env };
}

/**
 * Codebuff (Freebuff) MCP servers.
 *
 * Codebuff reads the `mcpServers` map of `mcp.json` inside `.agents/` — at the
 * project root (`.agents/mcp.json`) and in the home directory
 * (`~/.agents/mcp.json`) — and hands the servers to its base agents.
 *
 * @see https://www.codebuff.com/docs/tips/mcp-servers
 * @see https://github.com/CodebuffAI/freebuff/blob/main/sdk/src/agents/load-mcp-config.ts
 */
export class CodebuffMcp extends ToolMcp {
  private readonly json: Record<string, unknown>;
  /**
   * Kept on the instance because `toRulesyncMcp` is synchronous, while the off
   * list lives in a different file that only the async `fromFile` can read.
   */
  private readonly importedOffNames: ReadonlySet<string>;
  private readonly logger: Logger | undefined;

  constructor({
    importedOffNames = new Set(),
    logger,
    ...params
  }: ToolMcpParams & { importedOffNames?: ReadonlySet<string>; logger?: Logger }) {
    super(params);
    this.json = this.fileContent !== undefined ? JSON.parse(blankBom(this.fileContent)) : {};
    this.importedOffNames = importedOffNames;
    this.logger = logger;
  }

  getJson(): Record<string, unknown> {
    return this.json;
  }

  override isDeletable(): boolean {
    // `~/.agents/` is shared with other tools and may hold servers the user
    // manages by hand, so the global file is never deleted.
    return !this.global;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolMcpSettablePaths {
    // The same relative path in both scopes; global mode resolves it under the
    // user home (`~/.agents/mcp.json`).
    return {
      relativeDirPath: CODEBUFF_AGENTS_DIR,
      relativeFilePath: CODEBUFF_MCP_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromFileParams): Promise<CodebuffMcp> {
    const paths = this.getSettablePaths({ global });
    const fileContent = await readFileContent(
      join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
    );

    return new CodebuffMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
      // Only Freebuff's `/import` writes the off list, and only in the home.
      importedOffNames: global ? await readImportedOffNames(outputRoot) : new Set(),
      logger,
    });
  }

  static async fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    global = false,
    preserveUnowned = false,
    logger,
  }: ToolMcpFromRulesyncMcpParams): Promise<CodebuffMcp> {
    const paths = this.getSettablePaths({ global });

    const declared = rulesyncMcp.getMcpServers();
    const entries: Array<[string, Record<string, unknown>]> = [];
    for (const [name, server] of Object.entries(declared)) {
      const converted = toCodebuffServer({ name, server, logger });
      if (converted !== null) {
        entries.push([name, converted]);
      }
    }
    const generated = Object.fromEntries(entries);
    const importedOffNames = global ? await readImportedOffNames(outputRoot) : new Set<string>();
    for (const name of Object.keys(generated)) {
      if (importedOffNames.has(name)) {
        logger?.warn(
          `${TOOL_NAME} MCP: server ${quoteValueForWarning(name)} is listed in ~/.agents/${CODEBUFF_IMPORTED_MCP_OFF_FILE_NAME}, ` +
            "so the Freebuff CLI does not start it until it is switched on in Freebuff (or removed from that list).",
        );
      }
    }
    const mcpServers = global
      ? {
          ...(await this.undeclaredGlobalServers({
            filePath: join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
            declaredNames: new Set(Object.keys(declared)),
            importedOffNames,
            preserveUnowned,
            logger,
          })),
          ...generated,
        }
      : generated;

    return new CodebuffMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify({ mcpServers }, null, 2),
      validate,
      global,
    });
  }

  /**
   * The servers `~/.agents/mcp.json` already lists that the sources do not
   * declare, to keep under `preserveUnownedMcpServers`. Freebuff's `/import`
   * adds servers there (their secrets as keychain markers, their names on the
   * off list), so without the option each such server about to be dropped is
   * named in a warning and nothing is kept. A declared server is never kept,
   * even one skipped on conversion.
   */
  private static async undeclaredGlobalServers({
    filePath,
    declaredNames,
    importedOffNames,
    preserveUnowned,
    logger,
  }: {
    filePath: string;
    declaredNames: ReadonlySet<string>;
    importedOffNames: ReadonlySet<string>;
    preserveUnowned: boolean;
    logger?: Logger;
  }): Promise<Record<string, unknown>> {
    const content = await readFileContentOrNull(filePath);
    if (content === null) {
      return {};
    }
    let existing: unknown;
    try {
      existing = JSON.parse(blankBom(content));
    } catch (error) {
      if (preserveUnowned) {
        throw new Error(
          `Failed to parse existing Codebuff MCP config at ${filePath}: ${formatError(error)}`,
          { cause: error },
        );
      }
      return {};
    }
    const existingServers =
      isRecord(existing) && isRecord(existing.mcpServers)
        ? omitPrototypePollutionKeys(existing.mcpServers)
        : {};
    const undeclared = Object.entries(existingServers).filter(([name]) => !declaredNames.has(name));
    if (preserveUnowned) {
      return Object.fromEntries(undeclared);
    }
    for (const [name, server] of undeclared) {
      if (isFreebuffImportedServer({ name, server, importedOffNames })) {
        logger?.warn(
          `${TOOL_NAME} MCP: removing server ${quoteValueForWarning(name)} that Freebuff's /import added to ${filePath}; ` +
            'set "preserveUnownedMcpServers": true in rulesync.jsonc to keep servers the sources do not declare.',
        );
      }
    }
    return {};
  }

  toRulesyncMcp(): RulesyncMcp {
    const servers = isRecord(this.json.mcpServers) ? this.json.mcpServers : {};
    const mcpServers = Object.fromEntries(
      Object.entries(servers)
        .filter(([name, server]) => {
          // A server Freebuff's `/import` added is the user's to switch on in
          // Freebuff, and its keychain marker means nothing to other tools.
          if (
            !isFreebuffImportedServer({ name, server, importedOffNames: this.importedOffNames })
          ) {
            return true;
          }
          this.logger?.warn(
            `${TOOL_NAME} MCP: skipping server ${quoteValueForWarning(name)} on import; ` +
              "Freebuff's /import added it (keychain-stored secret or not switched on yet).",
          );
          return false;
        })
        .map(([name, server]) => [name, toRulesyncServer(server)]),
    );
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers }, null, 2),
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): CodebuffMcp {
    return new CodebuffMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
