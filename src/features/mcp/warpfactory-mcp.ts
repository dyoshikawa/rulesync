import { join } from "node:path";

import {
  WARPFACTORY_FACTORY_FILE_NAME,
  WARPFACTORY_MCP_SERVERS_KEY,
  WARPFACTORY_ROOT_DIR,
} from "../../constants/warpfactory-paths.js";
import type { McpServer, McpServers } from "../../types/mcp.js";
import { readFileContentOrNull, toPosixPath } from "../../utils/file.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { PROTOTYPE_POLLUTION_KEYS } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord, isStringArray } from "../../utils/type-guards.js";
import {
  applySharedConfigPatch,
  parseSharedConfigFile,
  sharedConfigFileKey,
  undefinedWhenEmpty,
} from "../shared/shared-config-gateway.js";
import { resolveLocalMcpCommand, resolveRemoteMcpUrl } from "./mcp-transport.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

const LABEL = "Warp Factories";

/**
 * Server keys of a v1alpha1 `mcpServers` entry. An entry selects exactly one
 * transport: `warpId` (a Warp-managed server), `command` (stdio, with `args`
 * and `env`), or `url` (streamable HTTP / SSE, with `headers`); the schema
 * rejects any other key.
 * @see https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1 (common.schema.json `mcpServerEntry`)
 */
const STDIO_SERVER_KEYS: ReadonlySet<string> = new Set(["command", "args", "env"]);
const REMOTE_SERVER_KEYS: ReadonlySet<string> = new Set(["url", "headers"]);

/**
 * Canonical keys with no Warp Factories counterpart that are dropped silently:
 * Warp picks the transport from `command` / `url` itself, `httpUrl` is read as
 * the url, and `description` is only a label.
 */
const SILENTLY_DROPPED_KEYS = new Set(["type", "transport", "httpUrl", "description"]);

/** The v1alpha1 `url` pattern: an absolute http or https URL with a host. */
const HTTP_URL_PATTERN = /^\s*https?:\/\/[^/\s]+/i;

/** Whether `factory.yaml`'s `extends` (one reference or a list) names anything. */
function hasSharedSettings(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : typeof value === "string" && value.trim() !== "";
}

function hasEntries(value: Record<string, string> | undefined): value is Record<string, string> {
  return value !== undefined && Object.keys(value).length > 0;
}

/** A Warp managed-secret placeholder, `{{NAME}}`. */
const PLACEHOLDER_PATTERN = /\{\{[^{}]+\}\}/g;

/** An HTTP authentication scheme word that commonly precedes a credential. */
const AUTH_SCHEME_PATTERN = /^(?:bearer|basic|token)$/i;

/**
 * Whether a value carries nothing literal beyond placeholders: only
 * `{{NAME}}` placeholders and whitespace, optionally after an authentication
 * scheme word (`Bearer {{TOKEN}}`), or nothing at all.
 */
function isPlaceholderOnly(value: string): boolean {
  if (value.trim() === "") return true;
  const rest = value.replace(PLACEHOLDER_PATTERN, "").trim();
  if (rest === value.trim()) return false;
  return rest === "" || AUTH_SCHEME_PATTERN.test(rest);
}

/**
 * `factory.yaml` is committed and pushed, because Warp reads the definition
 * from the repository, so an `env` or `headers` value that is not a Warp
 * managed-secret placeholder ends up in version control. Warn about each such
 * value by server and key name only — never the value — and point at
 * `{{NAME}}`. A `${VAR}` reference is called out: Warp does not expand it, so
 * the reference itself is what the server receives.
 */
function warnAboutLiteralValues({
  name,
  field,
  values,
  logger,
}: {
  name: string;
  field: "env" | "headers";
  values: Record<string, string>;
  logger?: Logger;
}): void {
  for (const [key, value] of Object.entries(values)) {
    if (isPlaceholderOnly(value)) continue;
    const reason = value.includes("${")
      ? "uses a ${...} reference, which Warp does not expand"
      : "is not a Warp managed-secret placeholder";
    warnWithFallback(
      logger,
      `${LABEL} MCP: ${field} ${quoteValueForWarning(key)} of the server ${quoteValueForWarning(name)} ${reason}; factory/factory.yaml is committed, so the value is stored in the repository as written. Use a managed secret placeholder such as {{NAME}} for credentials.`,
    );
  }
}

/**
 * Convert one canonical server to a Warp Factories `mcpServers` entry, or
 * `null` (after a warning) when it cannot be expressed: it is disabled, it
 * has no command or url, or its url is not http(s).
 */
function toWarpfactoryServer({
  name,
  server,
  logger,
}: {
  name: string;
  server: McpServer;
  logger?: Logger;
}): Record<string, unknown> | null {
  const label = quoteValueForWarning(name);
  if (server.disabled === true) {
    warnWithFallback(
      logger,
      `${LABEL} MCP: skipping the server ${label}: it is disabled, and a factory definition has no per-server disabled flag.`,
    );
    return null;
  }

  const [command, ...args] = resolveLocalMcpCommand(server);
  const url = resolveRemoteMcpUrl(server);

  if (command === undefined && url === undefined) {
    warnWithFallback(
      logger,
      `${LABEL} MCP: skipping the server ${label}: it has neither a command nor a url.`,
    );
    return null;
  }

  const result: Record<string, unknown> = {};
  if (command !== undefined) {
    if (url !== undefined) {
      warnWithFallback(
        logger,
        `${LABEL} MCP: the server ${label} sets both a command and a url; a factory MCP server takes one transport, so the command is kept and the url${hasEntries(server.headers) ? " and headers are" : " is"} dropped.`,
      );
    }
    result.command = command;
    if (args.length > 0) result.args = args;
    if (hasEntries(server.env)) {
      result.env = server.env;
      warnAboutLiteralValues({ name, field: "env", values: server.env, logger });
    }
  } else if (url !== undefined) {
    if (!HTTP_URL_PATTERN.test(url)) {
      warnWithFallback(
        logger,
        `${LABEL} MCP: skipping the server ${label}: its url ${quoteValueForWarning(url)} is not an http or https URL.`,
      );
      return null;
    }
    result.url = url;
    if (hasEntries(server.headers)) {
      result.headers = server.headers;
      warnAboutLiteralValues({ name, field: "headers", values: server.headers, logger });
    }
  }

  // Keys the chosen transport does not take are dropped with a warning. The
  // url keys of a stdio server that also sets a url are left out: the warning
  // above already reports them.
  const keptKeys = command !== undefined ? STDIO_SERVER_KEYS : REMOTE_SERVER_KEYS;
  const dropped = Object.keys(server).filter((key) => {
    if (keptKeys.has(key) || SILENTLY_DROPPED_KEYS.has(key) || key === "disabled") return false;
    if (command !== undefined && url !== undefined && REMOTE_SERVER_KEYS.has(key)) return false;
    const value = server[key];
    if (value === undefined) return false;
    return !(isRecord(value) || Array.isArray(value)) || Object.keys(value).length > 0;
  });
  if (dropped.length > 0) {
    warnWithFallback(
      logger,
      `${LABEL} MCP: the server ${label} sets ${dropped.map(quoteValueForWarning).join(", ")}, which a factory MCP server does not accept; dropped.`,
    );
  }
  return result;
}

function toWarpfactoryServers({
  mcpServers,
  logger,
}: {
  mcpServers: McpServers;
  logger?: Logger;
}): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(mcpServers)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(name) || !isRecord(server)) continue;
    const converted = toWarpfactoryServer({ name, server, logger });
    if (converted !== null) result[name] = converted;
  }
  return result;
}

function stringRecordOf(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key) || typeof entry !== "string") continue;
    result[key] = entry;
  }
  return result;
}

/**
 * Convert a factory's `mcpServers` map back to canonical servers. A
 * Warp-managed server (`warpId`) has no canonical form, so it is left out of
 * the import with a warning; it stays in `factory.yaml` on every generate.
 */
function fromWarpfactoryServers({
  servers,
  logger,
}: {
  servers: Record<string, unknown>;
  logger?: Logger;
}): McpServers {
  const result: McpServers = {};
  for (const [name, entry] of Object.entries(servers)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(name) || !isRecord(entry)) continue;
    // A Warp-managed server is checked first: an entry that also carries a
    // `command` or `url` is invalid in Warp (one transport only) and is still
    // not a server rulesync can own.
    if (entry.warpId !== undefined) {
      warnWithFallback(
        logger,
        `${LABEL} MCP: the server ${quoteValueForWarning(name)} is a Warp-managed server (warpId); it has no rulesync form and was not imported.`,
      );
      continue;
    }
    if (typeof entry.command === "string") {
      const env = stringRecordOf(entry.env);
      result[name] = {
        command: entry.command,
        ...(isStringArray(entry.args) && entry.args.length > 0 && { args: entry.args }),
        ...(hasEntries(env) && { env }),
      };
      continue;
    }
    if (typeof entry.url === "string") {
      const headers = stringRecordOf(entry.headers);
      result[name] = { url: entry.url, ...(hasEntries(headers) && { headers }) };
      continue;
    }
    warnWithFallback(
      logger,
      `${LABEL} MCP: the server ${quoteValueForWarning(name)} has no command or url; it was not imported.`,
    );
  }
  return result;
}

/**
 * Warp Factories MCP servers: the `mcpServers` map of the factory definition's
 * `factory/factory.yaml` (schema `v1alpha1`), which grants the servers to
 * every worker.
 *
 * `factory.yaml` is the team's factory settings file, so rulesync owns only
 * `mcpServers` and keeps every other key; it never creates the file (a valid
 * one needs `schemaVersion`, `name` and `repositories`, which rulesync cannot
 * know) and never deletes it. Within `mcpServers`, entries that select a
 * Warp-managed server (`warpId`) are kept unless a rulesync server has the
 * same name, because rulesync has no way to express them.
 *
 * @see https://docs.warp.dev/factories/mcp/
 * @see https://docs.warp.dev/factories/factory-as-code/
 */
export class WarpfactoryMcp extends ToolMcp {
  private readonly settings: Record<string, unknown>;
  private readonly logger: Logger | undefined;

  constructor({ logger, ...params }: ToolMcpParams & { logger?: Logger }) {
    super(params);
    this.logger = logger;
    this.settings = parseSharedConfigFile({
      fileKey: sharedConfigFileKey(WarpfactoryMcp.getSettablePaths()),
      fileContent: this.fileContent ?? "",
      filePath: join(this.relativeDirPath, this.relativeFilePath),
    });
  }

  getSettings(): Record<string, unknown> {
    return this.settings;
  }

  override isDeletable(): boolean {
    // factory.yaml defines the whole factory; it is never removed.
    return false;
  }

  /**
   * Never create `factory.yaml`: matched here rather than only through the
   * shared-path list, which compares paths from the working directory and so
   * misses the file under an `--output-roots` directory.
   */
  override shouldSkipCreationWhenPayloadEmpty(): boolean {
    return true;
  }

  /** The file is the team's even when rulesync takes its last key out of it. */
  override shouldRemoveWhenLeftEmpty(): boolean {
    return false;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolMcpSettablePaths {
    return {
      relativeDirPath: WARPFACTORY_ROOT_DIR,
      relativeFilePath: WARPFACTORY_FACTORY_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromFileParams): Promise<WarpfactoryMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? "";

    return new WarpfactoryMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
      logger,
    });
  }

  static async fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    global = false,
    logger,
    preserveUnowned = false,
  }: ToolMcpFromRulesyncMcpParams): Promise<WarpfactoryMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = await readFileContentOrNull(filePath);
    const declaredServers = rulesyncMcp.getMcpServers();
    const converted = toWarpfactoryServers({ mcpServers: declaredServers, logger });

    if (existingContent === null) {
      if (Object.keys(converted).length > 0) {
        warnWithFallback(
          logger,
          `${LABEL} MCP: ${join(paths.relativeDirPath, paths.relativeFilePath)} does not exist, so the MCP servers were not written. Create the factory definition first (factory.yaml needs schemaVersion, name and repositories), then generate again.`,
        );
      }
      // An empty payload: the writer never creates `factory.yaml`
      // (`shouldSkipCreationWhenPayloadEmpty`).
      return new WarpfactoryMcp({
        outputRoot,
        relativeDirPath: paths.relativeDirPath,
        relativeFilePath: paths.relativeFilePath,
        fileContent: "",
        validate,
        global,
      });
    }

    const fileKey = sharedConfigFileKey(paths);
    const existing = parseSharedConfigFile({ fileKey, fileContent: existingContent, filePath });
    const existingServers = isRecord(existing[WARPFACTORY_MCP_SERVERS_KEY])
      ? existing[WARPFACTORY_MCP_SERVERS_KEY]
      : {};
    // Carried over: Warp-managed servers (`warpId`), which rulesync cannot
    // express, unless a server of the same name is written this run (one the
    // sources declare but that was skipped above does not displace it); and
    // with `preserveUnownedMcpServers` every server the sources do not
    // declare.
    const carriedOver = Object.fromEntries(
      Object.entries(existingServers).filter(([name, entry]) => {
        if (PROTOTYPE_POLLUTION_KEYS.has(name) || Object.hasOwn(converted, name)) return false;
        if (isRecord(entry) && entry.warpId !== undefined) return true;
        return preserveUnowned && !Object.hasOwn(declaredServers, name);
      }),
    );

    const servers = { ...carriedOver, ...converted };
    // Warned once: after this write the key is the file's own.
    if (
      Object.keys(servers).length > 0 &&
      !Object.hasOwn(existing, WARPFACTORY_MCP_SERVERS_KEY) &&
      hasSharedSettings(existing.extends)
    ) {
      warnWithFallback(
        logger,
        `${LABEL} MCP: adding ${WARPFACTORY_MCP_SERVERS_KEY} to ${toPosixPath(join(paths.relativeDirPath, paths.relativeFilePath))}, which inherits shared settings through its top-level \`extends\`. A key set in the file replaces the whole inherited value, so MCP servers those shared settings define no longer reach the workers. Declare the shared servers you still need in .rulesync/mcp.jsonc as well, or put these servers in a worker's own \`mcpServers\`.`,
      );
    }

    return new WarpfactoryMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey,
        feature: "mcp",
        existingContent,
        // With no server left the key is retracted rather than left as an
        // empty map, so the file states nothing rulesync no longer generates.
        patch: {
          [WARPFACTORY_MCP_SERVERS_KEY]: undefinedWhenEmpty(servers),
        },
        filePath,
      }),
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const servers = isRecord(this.settings[WARPFACTORY_MCP_SERVERS_KEY])
      ? this.settings[WARPFACTORY_MCP_SERVERS_KEY]
      : {};
    // Only the servers: the factory's own keys (`name`, `repositories`,
    // `workerDefaults`, ...) must not leak into rulesync mcp.json.
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify(
        { mcpServers: fromWarpfactoryServers({ servers, logger: this.logger }) },
        null,
        2,
      ),
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): WarpfactoryMcp {
    // factory.yaml is never deleted (isDeletable() === false), but forDeletion
    // must still return a well-formed instance.
    return new WarpfactoryMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      global,
    });
  }
}
