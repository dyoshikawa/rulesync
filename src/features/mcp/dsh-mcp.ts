import { join } from "node:path";

import { CORE_SCHEMA, defineScalarTag, DUMP_SCHEMA, dump } from "js-yaml";

import {
  DSH_CORDIS_PATCH_FILE_NAME,
  DSH_DIR,
  DSH_MCP_CLIENT_PLUGIN_NAME,
} from "../../constants/dsh-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import type { McpServer, McpServers } from "../../types/mcp.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import {
  omitPrototypePollutionKeys,
  PROTOTYPE_POLLUTION_KEYS,
} from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject, isStringArray } from "../../utils/type-guards.js";
import { loadYaml } from "../../utils/yaml.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

const DSH_GLOBAL_ONLY_MESSAGE =
  "DeepSeek Harness MCP is global-only; use --global to sync ~/.dsh/cordis.patch.yml";

/**
 * An unevaluated Cordis `!!js` expression (`cwd: !!js process.cwd()`). Kept as
 * an opaque value so the patch entries rulesync does not own are written back
 * with the tag intact; js-yaml's default schema rejects the tag outright.
 */
class DshJsExpression {
  constructor(readonly source: string) {}
}

const DSH_JS_TAG = defineScalarTag<DshJsExpression>("tag:yaml.org,2002:js", {
  resolve: (source) => new DshJsExpression(source),
  identify: (data) => data instanceof DshJsExpression,
  represent: (data: DshJsExpression) => data.source,
});

const DSH_LOAD_SCHEMA = CORE_SCHEMA.withTags(DSH_JS_TAG);
const DSH_DUMP_SCHEMA = DUMP_SCHEMA.withTags(DSH_JS_TAG);

/** `serverName` pattern enforced by `@deepseek-ai/dsh-mcp-client`. */
const DSH_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * `@deepseek-ai/dsh-mcp-client` config keys with no canonical counterpart,
 * mapped to the kind of value each accepts. They round-trip through the
 * `dsh.mcpServers` block rather than the shared `mcpServers` map, so they
 * never leak into other tools' configs. `toolCallTimeoutMs` is not derived
 * from the canonical `timeout`, whose unit differs between tools.
 */
const DSH_PASSTHROUGH_FIELDS = {
  // Listed in output order; the first four keep their original order so
  // existing rows are not rewritten.
  toolCallTimeoutMs: "number",
  failOnStartupError: "boolean",
  maxInstructionBytes: "number",
  reconnect: "object",
  startupTimeoutMs: "number",
  closeTimeoutMs: "number",
  expandTemplates: "boolean",
  toolLoading: "toolLoading",
  catalogDescriptionMaxLength: "number",
} as const satisfies Record<string, "number" | "boolean" | "toolLoading" | "object">;

const DSH_PASSTHROUGH_FIELD_NAMES = Object.keys(DSH_PASSTHROUGH_FIELDS) as Array<
  keyof typeof DSH_PASSTHROUGH_FIELDS
>;

/** Values `toolLoading` accepts upstream; anything else makes dsh refuse the row. */
const DSH_TOOL_LOADING_VALUES: ReadonlySet<unknown> = new Set(["eager", "on-demand"]);

/**
 * The namespaced canonical key that carries dsh's per-server `oauth` object
 * (`credentialKey`, `clientId`, `scope`, ...). The canonical `oauth` key
 * already carries Claude Code's `{ clientId }` object, which dsh cannot read.
 */
const DSH_OAUTH_CANONICAL_KEY = "dshOauth";

type DshTransport = "stdio" | "streamable-http";

type DshMcpRow = {
  id: string;
  name: typeof DSH_MCP_CLIENT_PLUGIN_NAME;
  disabled?: true;
  config: { serverName: string } & Record<string, unknown>;
};

/**
 * Parse the Cordis patch list. The root is a YAML sequence of patch entries;
 * an empty (or comment-only) file is an empty list. Any other root is refused
 * rather than overwritten, since the file carries the user's own patches.
 */
function parseCordisPatchList(fileContent: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = loadYaml(fileContent, { schema: DSH_LOAD_SCHEMA });
  } catch (error) {
    throw new Error(`Failed to parse DeepSeek Harness cordis.patch.yml: ${formatError(error)}`, {
      cause: error,
    });
  }
  if (parsed === undefined || parsed === null) {
    return [];
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      "DeepSeek Harness cordis.patch.yml must be a YAML list of patch entries; refusing to overwrite it",
    );
  }
  return parsed;
}

function stringifyCordisPatchList(entries: unknown[]): string {
  return dump(entries, { schema: DSH_DUMP_SCHEMA, noRefs: true, lineWidth: -1 });
}

function isMcpClientRow(row: unknown): row is Record<string, unknown> {
  return isPlainObject(row) && row.name === DSH_MCP_CLIENT_PLUGIN_NAME;
}

/** Every row of every `insert` entry in the file. */
function collectInsertRows(entries: unknown[]): Record<string, unknown>[] {
  return entries.flatMap((entry) =>
    isPlainObject(entry) && Array.isArray(entry.insert) ? entry.insert.filter(isPlainObject) : [],
  );
}

/** Every `@deepseek-ai/dsh-mcp-client` row across the file's `insert` entries. */
function collectMcpClientRows(entries: unknown[]): Record<string, unknown>[] {
  return collectInsertRows(entries).filter(isMcpClientRow);
}

function getRowServerName(row: Record<string, unknown>): string | undefined {
  const config = row.config;
  return isPlainObject(config) && typeof config.serverName === "string"
    ? config.serverName
    : undefined;
}

function hasOnlyInsertKey(entry: Record<string, unknown>): boolean {
  return Object.keys(entry).every((key) => key === "insert");
}

/**
 * Replace every `@deepseek-ai/dsh-mcp-client` row with `rows`, leaving all
 * other patch entries and rows untouched. A server that already had a row is
 * written where that row stood, so it stays in the same entry (an `insert`
 * into a group keeps inserting into that group) and any later patch that
 * targets it by `id` still follows it. Rows of servers that are gone are
 * removed; an entry left with an empty `insert` loses that key, and is dropped
 * only if `insert` was its sole key. New servers are appended to the first
 * plain top-level `insert` entry, or to a new one at the end of the file.
 */
function replaceMcpClientRows(entries: unknown[], rows: DshMcpRow[]): unknown[] {
  const pending = new Map(rows.map((row) => [row.config.serverName, row]));
  const result: unknown[] = [];
  for (const entry of entries) {
    if (
      !isPlainObject(entry) ||
      !Array.isArray(entry.insert) ||
      !entry.insert.some(isMcpClientRow)
    ) {
      result.push(entry);
      continue;
    }
    const insert: unknown[] = [];
    for (const row of entry.insert) {
      if (!isMcpClientRow(row)) {
        insert.push(row);
        continue;
      }
      const serverName = getRowServerName(row);
      const replacement = serverName === undefined ? undefined : pending.get(serverName);
      if (serverName !== undefined && replacement !== undefined) {
        insert.push(replacement);
        pending.delete(serverName);
      }
    }
    if (insert.length > 0) {
      result.push({ ...entry, insert });
    } else if (!hasOnlyInsertKey(entry)) {
      const { insert: _removed, ...rest } = entry;
      result.push(rest);
    }
  }

  const remaining = [...pending.values()];
  if (remaining.length === 0) return result;
  const targetIndex = result.findIndex(
    (entry) => isPlainObject(entry) && Array.isArray(entry.insert) && hasOnlyInsertKey(entry),
  );
  const target = result[targetIndex];
  if (isPlainObject(target) && Array.isArray(target.insert)) {
    result[targetIndex] = { ...target, insert: [...target.insert, ...remaining] };
  } else {
    result.push({ insert: remaining });
  }
  return result;
}

/**
 * Assign each server a row `id`: the id of its existing row when there is one
 * (other patch layers target rows by `id`), otherwise `mcp-<name>`, suffixed
 * when that would collide with an id already in the file.
 */
function assignRowIds({
  serverNames,
  entries,
}: {
  serverNames: string[];
  entries: unknown[];
}): Map<string, string> {
  // Ids of other plugins' rows are never taken over.
  const usedIds = new Set<string>();
  for (const row of collectInsertRows(entries)) {
    if (row.name !== DSH_MCP_CLIENT_PLUGIN_NAME && typeof row.id === "string") usedIds.add(row.id);
  }
  const existingIds = new Map<string, string>();
  for (const row of collectMcpClientRows(entries)) {
    const serverName = getRowServerName(row);
    if (
      serverName === undefined ||
      !serverNames.includes(serverName) ||
      existingIds.has(serverName) ||
      typeof row.id !== "string" ||
      usedIds.has(row.id)
    ) {
      continue;
    }
    existingIds.set(serverName, row.id);
    usedIds.add(row.id);
  }
  // Ids targeted by top-level patch entries are reserved only for fresh ids: a
  // reused id is expected to be targeted (that is why it is kept), but a new
  // row must not silently pick up a patch meant for something else.
  for (const entry of entries) {
    if (isPlainObject(entry) && typeof entry.id === "string") usedIds.add(entry.id);
  }
  const ids = new Map(existingIds);
  for (const serverName of serverNames) {
    if (ids.has(serverName)) continue;
    const base = `mcp-${serverName}`;
    let id = base;
    for (let suffix = 2; usedIds.has(id); suffix++) id = `${base}-${suffix}`;
    usedIds.add(id);
    ids.set(serverName, id);
  }
  return ids;
}

function resolveDshTransport(
  server: McpServer,
): DshTransport | { unsupported: string } | undefined {
  const candidate = server.type ?? server.transport;
  if (candidate === "stdio" || candidate === "local") return "stdio";
  if (candidate === "http" || candidate === "streamable-http") return "streamable-http";
  if (candidate !== undefined) return { unsupported: candidate };
  if (server.command !== undefined) return "stdio";
  const url = server.url ?? server.httpUrl;
  if (typeof url === "string") {
    return /^wss?:\/\//i.test(url) ? { unsupported: "ws" } : "streamable-http";
  }
  return undefined;
}

function copyPassthroughFields({
  source,
  target,
  serverName,
  logger,
}: {
  source: Record<string, unknown>;
  target: Record<string, unknown>;
  serverName: string;
  logger?: Logger;
}): boolean {
  let copied = false;
  for (const field of DSH_PASSTHROUGH_FIELD_NAMES) {
    const value = source[field];
    if (value === undefined) continue;
    const kind = DSH_PASSTHROUGH_FIELDS[field];
    if (kind === "object") {
      if (isPlainObject(value)) {
        target[field] = omitPrototypePollutionKeys(structuredClone(value));
        copied = true;
      }
    } else if (kind === "toolLoading") {
      if (DSH_TOOL_LOADING_VALUES.has(value)) {
        target[field] = value;
        copied = true;
      } else {
        warnWithFallback(
          logger,
          `DeepSeek Harness MCP server ${quoteValueForWarning(serverName)}: dropping toolLoading ` +
            `${quoteValueForWarning(value)}, as it must be "eager" or "on-demand".`,
        );
      }
    } else if (typeof value === kind) {
      target[field] = value;
      copied = true;
    }
  }
  return copied;
}

function hasAuthorizationHeader(headers: unknown): boolean {
  return isPlainObject(headers) && Object.keys(headers).some((key) => /^authorization$/i.test(key));
}

/**
 * dsh's `oauth` object for a row, or `undefined` when there is none or it
 * cannot be written: dsh accepts it only on a Streamable HTTP entry and
 * refuses it beside an `Authorization` header.
 */
function resolveDshOauth({
  oauth,
  config,
  serverName,
  logger,
}: {
  oauth: unknown;
  config: Record<string, unknown>;
  serverName: string;
  logger?: Logger;
}): Record<string, unknown> | undefined {
  if (oauth === undefined) return undefined;
  const drop = (reason: string): undefined => {
    warnWithFallback(
      logger,
      `DeepSeek Harness MCP server ${quoteValueForWarning(serverName)}: dropping its OAuth settings, ${reason}.`,
    );
    return undefined;
  };
  if (!isPlainObject(oauth)) return drop("as it must be an object");
  if (config.transport !== "streamable-http") {
    return drop("as dsh supports OAuth only on Streamable HTTP servers");
  }
  if (hasAuthorizationHeader(config.headers)) {
    return drop("as dsh refuses OAuth beside an Authorization header");
  }
  return omitPrototypePollutionKeys(structuredClone(oauth));
}

/** Transport-specific config fields, or the reason the server cannot be written. */
function buildStdioFields(server: McpServer): Record<string, unknown> | string {
  const [command, ...commandArgs] = Array.isArray(server.command)
    ? server.command
    : [server.command];
  if (typeof command !== "string" || command === "") return "it has no command";
  const fields: Record<string, unknown> = { command };
  const args = [...commandArgs, ...(server.args ?? [])];
  if (args.length > 0) fields.args = args;
  if (isPlainObject(server.env)) fields.env = omitPrototypePollutionKeys(server.env);
  if (typeof server.cwd === "string") fields.cwd = server.cwd;
  return fields;
}

function buildStreamableHttpFields(server: McpServer): Record<string, unknown> | string {
  const url = server.url ?? server.httpUrl;
  if (typeof url !== "string" || url === "") return "it has no URL";
  const fields: Record<string, unknown> = { url };
  if (isPlainObject(server.headers)) fields.headers = omitPrototypePollutionKeys(server.headers);
  return fields;
}

function convertServerToDshRow({
  name,
  server,
  rawServer,
  id,
  logger,
}: {
  name: string;
  server: McpServer;
  /** The server as authored, which still carries the stripped `dshOauth`. */
  rawServer: unknown;
  id: string;
  logger?: Logger;
}): DshMcpRow | null {
  const skip = (reason: string): null => {
    warnWithFallback(
      logger,
      `DeepSeek Harness MCP: skipping ${quoteValueForWarning(name)} because ${reason}.`,
    );
    return null;
  };
  if (!DSH_SERVER_NAME_PATTERN.test(name)) {
    return skip("dsh requires server names to match [A-Za-z0-9_-]{1,32}");
  }
  const transport = resolveDshTransport(server);
  if (transport === undefined) return skip("it has neither a command nor a URL");
  if (typeof transport === "object") {
    return skip(
      `it uses the "${transport.unsupported}" transport, which dsh does not implement ` +
        `(only stdio and streamable-http)`,
    );
  }

  const fields =
    transport === "stdio" ? buildStdioFields(server) : buildStreamableHttpFields(server);
  if (typeof fields === "string") return skip(fields);

  const config: DshMcpRow["config"] = { serverName: name, transport, ...fields };
  copyPassthroughFields({
    source: server as Record<string, unknown>,
    target: config,
    serverName: name,
    logger,
  });
  const oauth = resolveDshOauth({
    oauth: isPlainObject(rawServer) ? rawServer[DSH_OAUTH_CANONICAL_KEY] : undefined,
    config,
    serverName: name,
    logger,
  });
  if (oauth !== undefined) config.oauth = oauth;

  return {
    id,
    name: DSH_MCP_CLIENT_PLUGIN_NAME,
    ...(server.disabled === true && { disabled: true }),
    config,
  };
}

/** String-valued map entries only: a `!!js` expression has no canonical form. */
function copyStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isPlainObject(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!PROTOTYPE_POLLUTION_KEYS.has(key) && typeof entry === "string") {
      result[key] = entry;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * The first field that decides what a row runs, or whether or how it runs, and
 * is (or, for `reconnect` and `oauth`, contains) a `!!js` expression. Such a row has no faithful canonical form, so import
 * skips it instead of carrying a server with a hole in it. A `!!js` value in
 * `env` or `headers` only drops that one entry.
 */
function findJsExpressionField(row: Record<string, unknown>): string | undefined {
  if (row.disabled instanceof DshJsExpression) return "disabled";
  const config = row.config;
  if (!isPlainObject(config)) return undefined;
  for (const field of ["transport", "command", "url", "cwd"] as const) {
    if (config[field] instanceof DshJsExpression) return field;
  }
  if (Array.isArray(config.args) && config.args.some((arg) => arg instanceof DshJsExpression)) {
    return "args";
  }
  return [...DSH_PASSTHROUGH_FIELD_NAMES, "oauth"].find((field) =>
    containsJsExpression(config[field]),
  );
}

function containsJsExpression(value: unknown): boolean {
  if (value instanceof DshJsExpression) return true;
  if (Array.isArray(value)) return value.some(containsJsExpression);
  return isPlainObject(value) && Object.values(value).some(containsJsExpression);
}

function convertRowsFromDsh(
  rows: Record<string, unknown>[],
  logger?: Logger,
): {
  mcpServers: McpServers;
  dshOverrides: McpServers;
} {
  const mcpServers: McpServers = {};
  const dshOverrides: McpServers = {};
  const skip = (label: string, reason: string) =>
    warnWithFallback(
      logger,
      `DeepSeek Harness MCP: not importing ${label} because ${reason}, which has no rulesync ` +
        `equivalent. Define it in .rulesync/mcp.jsonc, or the next generate will remove the row.`,
    );
  for (const row of rows) {
    const config = row.config;
    if (config instanceof DshJsExpression) {
      skip(`the row ${quoteValueForWarning(row.id)}`, "its `config` is a !!js expression");
      continue;
    }
    if (isPlainObject(config) && config.serverName instanceof DshJsExpression) {
      skip(`the row ${quoteValueForWarning(row.id)}`, "its `serverName` is a !!js expression");
      continue;
    }
    const name = getRowServerName(row);
    if (!isPlainObject(config) || name === undefined || PROTOTYPE_POLLUTION_KEYS.has(name)) {
      continue;
    }
    const jsField = findJsExpressionField(row);
    if (jsField !== undefined) {
      skip(quoteValueForWarning(name), `its \`${jsField}\` holds a !!js expression`);
      continue;
    }
    const server: Record<string, unknown> = {};
    if (config.transport === "streamable-http") {
      server.type = "http";
      if (typeof config.url === "string") server.url = config.url;
      const headers = copyStringRecord(config.headers);
      if (headers !== undefined) server.headers = headers;
    } else {
      server.type = "stdio";
      if (typeof config.command === "string") server.command = config.command;
      if (isStringArray(config.args)) server.args = config.args;
      const env = copyStringRecord(config.env);
      if (env !== undefined) server.env = env;
      if (typeof config.cwd === "string") server.cwd = config.cwd;
    }
    if (row.disabled === true) server.disabled = true;

    mcpServers[name] = server;
    const dshServer: Record<string, unknown> = { ...server };
    let hasDshOnlyFields = copyPassthroughFields({
      source: config,
      target: dshServer,
      serverName: name,
      logger,
    });
    // Imported under the namespaced key, never as canonical `oauth`.
    const oauth = resolveDshOauth({ oauth: config.oauth, config, serverName: name, logger });
    if (oauth !== undefined) {
      dshServer[DSH_OAUTH_CANONICAL_KEY] = oauth;
      hasDshOnlyFields = true;
    }
    if (hasDshOnlyFields) {
      dshOverrides[name] = dshServer;
    }
  }
  return { mcpServers, dshOverrides };
}

/**
 * DeepSeek Harness (`dsh`) MCP servers.
 *
 * dsh persists MCP servers as `insert` rows of the `@deepseek-ai/dsh-mcp-client`
 * plugin in a Cordis patch layer. Rulesync writes the home-level
 * `~/.dsh/cordis.patch.yml` (global only — dsh has no project-scoped MCP file).
 * That file also carries the user's other patches, so rulesync owns only the
 * `@deepseek-ai/dsh-mcp-client` rows: they are rewritten as a whole, every other
 * entry is preserved (including `!!js` expressions), and the file is never
 * deleted.
 *
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/mcp-memory.md
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-client/README.md
 */
export class DshMcp extends ToolMcp {
  /** Reports rows that import skips; set by `fromFile`. */
  private importLogger?: Logger;

  override isDeletable(): boolean {
    return false;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolMcpSettablePaths {
    return {
      relativeDirPath: DSH_DIR,
      relativeFilePath: DSH_CORDIS_PATCH_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromFileParams): Promise<DshMcp> {
    if (!global) {
      throw new Error(DSH_GLOBAL_ONLY_MESSAGE);
    }
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? "";

    const dshMcp = new DshMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
    });
    dshMcp.importLogger = logger;
    return dshMcp;
  }

  static async fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromRulesyncMcpParams): Promise<DshMcp> {
    if (!global) {
      throw new Error(DSH_GLOBAL_ONLY_MESSAGE);
    }
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const entries = parseCordisPatchList(existingContent);
    const hasMcpRows = collectMcpClientRows(entries).length > 0;

    const servers = Object.entries(rulesyncMcp.getMcpServers()).filter(
      ([name]) => !PROTOTYPE_POLLUTION_KEYS.has(name),
    );
    const ids = assignRowIds({ serverNames: servers.map(([name]) => name), entries });
    const rows = servers
      .map(([name, server]) =>
        convertServerToDshRow({
          name,
          server,
          rawServer: rulesyncMcp.getRawMcpServer(name),
          id: ids.get(name) ?? `mcp-${name}`,
          logger,
        }),
      )
      .filter((row) => row !== null);

    return new DshMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      // Nothing to add or remove: leave an existing file byte-for-byte alone
      // rather than normalizing the user's formatting and comments.
      fileContent:
        !hasMcpRows && rows.length === 0 && existingContent !== ""
          ? existingContent
          : stringifyCordisPatchList(replaceMcpClientRows(entries, rows)),
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const { mcpServers, dshOverrides } = convertRowsFromDsh(
      collectMcpClientRows(parseCordisPatchList(this.fileContent)),
      this.importLogger,
    );
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify(
        {
          mcpServers,
          ...(Object.keys(dshOverrides).length > 0 && { dsh: { mcpServers: dshOverrides } }),
        },
        null,
        2,
      ),
    });
  }

  validate(): ValidationResult {
    try {
      parseCordisPatchList(this.fileContent);
      return { success: true, error: null };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): DshMcp {
    return new DshMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      global,
    });
  }
}
