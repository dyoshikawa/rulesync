import { join } from "node:path";

import {
  GOOSE_GLOBAL_DIR,
  GOOSE_MCP_FILE_NAME,
  GOOSE_PLUGIN_MCP_DIR_PATH,
  GOOSE_PLUGIN_MCP_FILE_NAME,
} from "../../constants/goose-paths.js";
import { McpServers } from "../../types/mcp.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { warnWithFallback } from "../../utils/logger.js";
import {
  omitPrototypePollutionKeys,
  PROTOTYPE_POLLUTION_KEYS,
} from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject, isRecord, isStringArray } from "../../utils/type-guards.js";
import { loadYaml } from "../../utils/yaml.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
import { skipDisabledMcpServer, warnAndSkipMcpServer } from "./mcp-transport.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

const GOOSE_PLUGIN_MCP_RELATIVE_PATH = join(GOOSE_PLUGIN_MCP_DIR_PATH, GOOSE_PLUGIN_MCP_FILE_NAME);

function parseGooseConfig(
  fileContent: string,
  relativeDirPath: string,
  relativeFilePath: string,
): Record<string, unknown> {
  const configPath = join(relativeDirPath, relativeFilePath);
  let parsed: unknown;
  try {
    parsed = loadYaml(fileContent);
  } catch (error) {
    throw new Error(`Failed to parse Goose config at ${configPath}: ${formatError(error)}`, {
      cause: error,
    });
  }
  // An empty config.yaml parses to undefined/null; treat it as an empty object.
  if (parsed === undefined || parsed === null) {
    return {};
  }
  // `isPlainObject` (not `isRecord`) rejects class instances for
  // prototype-pollution hardening; a YAML mapping always parses to a plain object.
  if (!isPlainObject(parsed)) {
    throw new Error(`Failed to parse Goose config at ${configPath}: expected a YAML mapping`);
  }
  return parsed;
}

/**
 * Resolves the rulesync canonical transport for a server (`type` or `transport`).
 */
function canonicalTransport(config: Record<string, unknown>): string | undefined {
  if (typeof config.type === "string") return config.type;
  if (typeof config.transport === "string") return config.transport;
  return undefined;
}

/**
 * Resolves the canonical remote URL for a server (`url` or the `httpUrl` alias).
 */
function resolveGooseUrl(config: Record<string, unknown>): string | undefined {
  return (
    (typeof config.url === "string" ? config.url : undefined) ??
    (typeof config.httpUrl === "string" ? config.httpUrl : undefined)
  );
}

/**
 * Determines the Goose `type` for a server based on its command/url/transport.
 *
 * Goose no longer has an SSE extension type (it skips a `type: sse` entry as
 * unsupported), so every remote server is written as `streamable_http`.
 */
function resolveGooseType(config: Record<string, unknown>, url: string | undefined): string {
  if (config.command !== undefined) {
    return "stdio";
  }
  if (url !== undefined) {
    return "streamable_http";
  }
  return canonicalTransport(config) === "builtin" ? "builtin" : "stdio";
}

/**
 * The Goose extension types that carry an MCP server. `sse` is no longer one
 * Goose reads, but it stays here so a stale `type: sse` entry is still
 * recognized: imported as canonical `sse` and replaced by the regenerated
 * same-name `streamable_http` entry. Goose also documents
 * `builtin`, `platform`, `frontend` and `inline_python` extensions, which have
 * no canonical MCP counterpart: they name capabilities Goose provides itself
 * rather than a server rulesync could describe.
 */
const GOOSE_MCP_EXTENSION_TYPES: ReadonlySet<string> = new Set(["stdio", "streamable_http", "sse"]);

/**
 * Resolves the Goose extension type of an existing `extensions:` entry the way
 * Goose itself reads it: the declared `type`, or the shape of the entry when
 * the key is absent.
 */
function existingExtensionType(ext: Record<string, unknown>): string | undefined {
  if (typeof ext.type === "string") return ext.type;
  if (typeof ext.cmd === "string") return "stdio";
  if (typeof ext.uri === "string") return "streamable_http";
  return undefined;
}

/**
 * Resolves the canonical timeout for a server (`timeout` or `networkTimeout`).
 */
function resolveGooseTimeout(config: Record<string, unknown>): number | undefined {
  if (typeof config.timeout === "number") return config.timeout;
  if (typeof config.networkTimeout === "number") return config.networkTimeout;
  return undefined;
}

/**
 * Populates the stdio-specific fields (`cmd`, `args`, `envs`, `cwd`) on a Goose ext.
 */
function applyGooseStdioFields(
  ext: Record<string, unknown>,
  config: Record<string, unknown>,
): void {
  const command = config.command;
  // `command` may be a string or an array; Goose `cmd` is a single
  // executable, so an array's tail is folded into `args`.
  if (Array.isArray(command)) {
    if (typeof command[0] === "string") ext.cmd = command[0];
    const rest = command.slice(1).filter((c): c is string => typeof c === "string");
    const args = isStringArray(config.args) ? config.args : [];
    ext.args = [...rest, ...args];
  } else if (typeof command === "string") {
    ext.cmd = command;
    if (isStringArray(config.args)) ext.args = config.args;
  }
  // Goose's `Stdio` variant declares `args: Vec<String>` without a serde
  // default, so an entry without `args` fails to deserialize and Goose skips it
  // as malformed. Always write the key, even when the server takes no arguments.
  ext.args ??= [];
  if (isPlainObject(config.env)) ext.envs = omitPrototypePollutionKeys(config.env);
  if (typeof config.cwd === "string") ext.cwd = config.cwd;
}

/**
 * Converts a single rulesync canonical MCP server into a Goose `extensions:` entry.
 */
function convertServerToGooseExtension(
  name: string,
  config: Record<string, unknown>,
  logger: Logger | undefined,
): Record<string, unknown> | undefined {
  const url = resolveGooseUrl(config);
  const gooseType = resolveGooseType(config, url);

  const ext: Record<string, unknown> = { name, type: gooseType };

  if (gooseType === "stdio") {
    applyGooseStdioFields(ext, config);
    // A `stdio` extension without `cmd` gives Goose no executable to launch.
    // Skipping keeps the entry out of `config.yaml` instead of writing an
    // extension the user has to delete by hand before Goose will start it.
    if (typeof ext.cmd !== "string" || ext.cmd === "") {
      warnWithFallback(
        logger,
        `Goose extension ${quoteValueForWarning(name)} has no command to run; skipping it rather than writing ` +
          `a stdio extension Goose cannot start to ~/.config/goose/config.yaml.`,
      );
      return undefined;
    }
  } else if (gooseType === "streamable_http") {
    if (canonicalTransport(config) === "sse") {
      warnWithFallback(
        logger,
        `Goose extension ${quoteValueForWarning(name)} uses SSE, which Goose no longer supports; writing it as ` +
          `streamable_http, which only works if the server also speaks Streamable HTTP.`,
      );
    }
    if (url !== undefined) ext.uri = url;
    if (isPlainObject(config.headers)) ext.headers = omitPrototypePollutionKeys(config.headers);
    // Goose's `StreamableHttp` variant reads `envs` too (for `$VAR`
    // substitution in headers and the OAuth client secret).
    if (isPlainObject(config.env)) ext.envs = omitPrototypePollutionKeys(config.env);
  }

  ext.enabled = config.disabled !== true;

  const timeout = resolveGooseTimeout(config);
  if (timeout !== undefined) ext.timeout = timeout;

  return ext;
}

/**
 * The keys of a Goose MCP extension that rulesync derives from the canonical
 * server and therefore owns. Every other key on an existing entry (`socket`,
 * `env_keys`, `available_tools`, `client_id`, `client_secret_key`, `scopes`,
 * `description`, `display_name`, `bundled`, ...) has no canonical counterpart
 * and is carried over when rulesync regenerates the entry. `env` is listed
 * because it is Goose's serde alias for `envs` on stdio extensions: keeping a
 * stale `env` beside the regenerated `envs` would make the entry a duplicate
 * field Goose refuses to load.
 */
const GOOSE_OWNED_EXTENSION_KEYS: ReadonlySet<string> = new Set([
  "name",
  "type",
  "cmd",
  "args",
  "envs",
  "env",
  "cwd",
  "uri",
  "headers",
  "enabled",
  "timeout",
]);

/**
 * Merges a regenerated MCP extension onto the existing entry of the same name,
 * so the keys rulesync does not model survive a regenerate. Dropping
 * `available_tools` would silently widen a tool allowlist the user configured,
 * and dropping `client_id` / `socket` would break an OAuth or Unix-socket
 * server. The unmodeled keys are only kept while the transport stays the same
 * (or moves from the retired `sse` to `streamable_http`, Goose's documented
 * migration): when a server switches between `stdio` and a remote transport it
 * is a different server, and the old keys may not apply to it.
 */
function mergeGooseExtension({
  generated,
  existing,
  existingType,
}: {
  generated: Record<string, unknown>;
  existing: Record<string, unknown>;
  existingType: string;
}): Record<string, unknown> {
  const generatedType = generated.type;
  const sameTransport =
    existingType === generatedType ||
    (existingType === "sse" && generatedType === "streamable_http");
  if (!sameTransport) return generated;

  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(existing)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key) || GOOSE_OWNED_EXTENSION_KEYS.has(key)) continue;
    merged[key] = value;
  }
  return { ...generated, ...merged };
}

/**
 * Converts rulesync canonical MCP servers into Goose `extensions:` entries.
 *
 * Goose uses a non-standard schema: `name`, `type` (`stdio` | `streamable_http`
 * | `builtin`), `cmd`/`args`/`envs` for stdio, `uri`/`headers` for remote, plus
 * `enabled` and `timeout`. A canonical `sse` server is written as
 * `streamable_http` with a warning, since Goose dropped SSE support.
 *
 * `extensions:` is co-owned: alongside the MCP servers rulesync manages it also
 * holds Goose's own `builtin`/`platform`/`frontend`/`inline_python` extensions
 * (`developer`, `memory`, ...), which have no canonical MCP representation.
 * Those entries are carried over from `existingExtensions` untouched — removing
 * `developer` alone costs the agent its shell and text-editor tools. Only an
 * entry rulesync can positively identify as an MCP server is rulesync's to
 * replace, so a server deleted from `.rulesync/.mcp.json` is retracted (with a
 * warning naming it) while an entry of an unrecognized shape or a future
 * extension type is left alone rather than assumed to be ours. Within a
 * regenerated MCP entry, ownership is per key: rulesync rewrites the keys it
 * derives from the canonical server and keeps the rest (see
 * `mergeGooseExtension`).
 */
function convertToGooseFormat({
  mcpServers,
  existingExtensions,
  logger,
}: {
  mcpServers: McpServers;
  existingExtensions: Record<string, unknown>;
  logger: Logger | undefined;
}): Record<string, unknown> {
  const generated: Record<string, Record<string, unknown>> = {};
  for (const [name, config] of Object.entries(mcpServers)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(name) || !isRecord(config)) continue;
    const ext = convertServerToGooseExtension(name, config, logger);
    if (ext !== undefined) generated[name] = ext;
  }

  const extensions: Record<string, unknown> = {};
  const retracted: string[] = [];

  for (const [name, ext] of Object.entries(existingExtensions)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(name)) continue;
    // Anything rulesync cannot read as an MCP server — a non-MCP extension
    // type, an entry of an unknown shape, a value that is not even a mapping —
    // is the user's, and stays. Only a recognized MCP entry is dropped when this
    // run does not regenerate it, whether because the canonical config no
    // longer names it or because it could not be converted.
    const type = isRecord(ext) ? existingExtensionType(ext) : undefined;
    if (type !== undefined && GOOSE_MCP_EXTENSION_TYPES.has(type)) {
      const regenerated = Object.hasOwn(generated, name) ? generated[name] : undefined;
      if (regenerated === undefined) {
        retracted.push(name);
      } else if (isRecord(ext)) {
        // Always true once a type was resolved; the check narrows `ext`.
        generated[name] = mergeGooseExtension({
          generated: regenerated,
          existing: ext,
          existingType: type,
        });
      }
      continue;
    }
    if (!Object.hasOwn(generated, name)) {
      extensions[name] = ext;
      continue;
    }
    // A regenerated entry of the same type is this writer's own previous
    // output, not a collision with something the user put there.
    if (generated[name]?.type !== type) {
      warnWithFallback(
        logger,
        `Goose extension ${quoteValueForWarning(name)} already exists in config.yaml as a non-MCP extension; ` +
          `the MCP server of the same name replaces it.`,
      );
    }
  }

  if (retracted.length > 0) {
    warnWithFallback(
      logger,
      `Removing MCP extension(s) ${retracted.map((name) => quoteValueForWarning(name)).join(", ")} from ` +
        `~/.config/goose/config.yaml: they are not in the generated rulesync MCP config. ` +
        `Import them first if they were added with \`goose configure\`.`,
    );
  }

  Object.assign(extensions, generated);

  return extensions;
}

/**
 * Converts Goose `extensions:` entries back into rulesync canonical MCP servers.
 *
 * Goose's schema is a lossy projection of the canonical model, so import
 * normalizes rather than perfectly round-trips: Goose has a single `uri` field,
 * so both `url` and the Claude-specific `httpUrl` alias come back as `url`; and
 * the `streamable_http` type maps back to canonical `http`. These are the
 * canonical/preferred forms, so re-generating produces an equivalent config.
 *
 * Non-MCP extension types (`builtin`, `platform`, `frontend`, `inline_python`)
 * are skipped: they describe capabilities Goose provides itself, and importing
 * one would strip the type that makes it work — a `builtin` entry came back as
 * a `stdio` extension with no `cmd` that Goose cannot start. They stay in `config.yaml`,
 * which generation preserves.
 */
function convertFromGooseFormat(extensions: Record<string, unknown>): McpServers {
  const result: McpServers = {};
  const skipped: string[] = [];

  for (const [name, ext] of Object.entries(extensions)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(name) || !isRecord(ext)) continue;

    const type = existingExtensionType(ext);
    if (type === undefined || !GOOSE_MCP_EXTENSION_TYPES.has(type)) {
      // Aggregated below: every Goose install carries at least `developer` and
      // `memory`, so a line per entry would be noise on every import.
      skipped.push(name);
      continue;
    }

    const server: Record<string, unknown> = {};
    if (type === "sse") {
      server.type = "sse";
    } else if (type === "streamable_http") {
      server.type = "http";
    } else {
      server.type = "stdio";
    }

    if (typeof ext.cmd === "string") server.command = ext.cmd;
    if (isStringArray(ext.args)) server.args = ext.args;
    // `env` is Goose's serde alias for `envs` on stdio extensions.
    const envs = isPlainObject(ext.envs) ? ext.envs : isPlainObject(ext.env) ? ext.env : undefined;
    if (envs !== undefined) server.env = omitPrototypePollutionKeys(envs);
    if (typeof ext.cwd === "string") server.cwd = ext.cwd;
    if (typeof ext.uri === "string") server.url = ext.uri;
    if (isPlainObject(ext.headers)) server.headers = omitPrototypePollutionKeys(ext.headers);
    if (ext.enabled === false) server.disabled = true;
    if (typeof ext.timeout === "number") server.timeout = ext.timeout;

    result[name] = server;
  }

  if (skipped.length > 0) {
    warnWithFallback(
      undefined,
      `Skipping ${skipped.length} non-MCP Goose extension(s) ` +
        `(${skipped.map((name) => quoteValueForWarning(name)).join(", ")}): they describe capabilities Goose ` +
        `provides itself and have no rulesync representation.`,
    );
  }

  return result;
}

/**
 * Builds a Claude-style stdio server entry (`command`/`args`/`env`/`cwd`) for the
 * open-plugins `.mcp.json` manifest.
 */
function buildGoosePluginStdioServer(config: Record<string, unknown>): Record<string, unknown> {
  const server: Record<string, unknown> = {};

  const command = config.command;
  // `command` may be a string or an array; the Claude-style manifest uses a
  // single `command` plus an `args` array, so an array's tail folds into `args`.
  if (Array.isArray(command)) {
    if (typeof command[0] === "string") server.command = command[0];
    const rest = command.slice(1).filter((c): c is string => typeof c === "string");
    const args = isStringArray(config.args) ? config.args : [];
    if (rest.length > 0 || args.length > 0) server.args = [...rest, ...args];
  } else if (typeof command === "string") {
    server.command = command;
    if (isStringArray(config.args)) server.args = config.args;
  }

  if (isPlainObject(config.env)) server.env = omitPrototypePollutionKeys(config.env);
  if (typeof config.cwd === "string") server.cwd = config.cwd;

  return server;
}

/**
 * Converts rulesync canonical MCP servers into the Claude-style `mcpServers` map
 * used by Goose open-plugin manifests (`.agents/plugins/rulesync/.mcp.json`).
 *
 * The open-plugins manifest is **stdio-only** (no `url`/`headers`), so remote
 * (http/sse/streamable_http) and `builtin` servers cannot be represented. They
 * are skipped with a warning rather than silently dropped — remote servers stay
 * global-config-only (sync them with `--global` to `~/.config/goose/config.yaml`).
 * A `disabled: true` server is skipped with a warning as well: the manifest has no
 * off switch, while the global config writes it as `enabled: false`.
 */
function convertToGoosePluginMcpServers(
  mcpServers: McpServers,
  logger: Logger | undefined,
): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};

  for (const [name, config] of Object.entries(mcpServers)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(name) || !isRecord(config)) continue;

    const url = resolveGooseUrl(config);
    const gooseType = resolveGooseType(config, url);
    if (gooseType !== "stdio") {
      warnAndSkipMcpServer({
        toolName: "Goose",
        serverName: name,
        reason:
          `the ${gooseType} transport, which the stdio-only ${GOOSE_PLUGIN_MCP_RELATIVE_PATH} cannot express; ` +
          "sync it with --global to ~/.config/goose/config.yaml instead",
        logger,
      });
      continue;
    }

    // Goose starts every server of the manifest and reads no `disabled` there.
    // https://github.com/aaif-goose/goose/blob/main/crates/goose/src/plugins/mcp_servers.rs
    if (
      skipDisabledMcpServer({
        toolName: "Goose",
        serverName: name,
        serverConfig: config,
        reason:
          `disabled: true, which Goose does not read from ${GOOSE_PLUGIN_MCP_RELATIVE_PATH} (the server would still run); ` +
          "sync it with --global to keep it switched off in ~/.config/goose/config.yaml",
        logger,
      })
    ) {
      continue;
    }

    result[name] = buildGoosePluginStdioServer(config);
  }

  return result;
}

/**
 * Goose MCP servers.
 *
 * Goose configures MCP servers in two locations:
 *
 * - **Global** (`--global`): "extensions" in the shared user config
 *   `~/.config/goose/config.yaml`. That file also holds other Goose settings
 *   (model, provider, ...), so generation merges the `extensions:` block into the
 *   existing config instead of overwriting it, and the file is never deleted.
 *   This location supports both stdio and remote servers (SSE is written as
 *   `streamable_http`, since Goose no longer reads `type: sse`).
 * - **Project**: a stdio-only open-plugin manifest at
 *   `.agents/plugins/rulesync/.mcp.json` (Goose v1.39.0+), reusing the same
 *   `.agents/plugins/rulesync/` tree as Goose hooks. The manifest uses the
 *   Claude-style `{ "mcpServers": { "<name>": { command, args, env, cwd } } }`
 *   shape and cannot express `url`/`headers`, so remote servers are skipped with
 *   a warning in project mode (use `--global` to sync them instead).
 *
 * @see https://goose-docs.ai/docs/getting-started/using-extensions/
 * @see https://github.com/aaif-goose/goose/pull/9471
 */
export class GooseMcp extends ToolMcp {
  private readonly config: Record<string, unknown>;

  constructor(params: ToolMcpParams) {
    super(params);
    if (this.fileContent === undefined) {
      this.config = {};
    } else if (params.global) {
      // Global config.yaml is YAML.
      this.config = parseGooseConfig(this.fileContent, this.relativeDirPath, this.relativeFilePath);
    } else {
      // Project `.mcp.json` is a Claude-style JSON manifest. An empty string
      // (e.g. from `forDeletion`) is treated as an empty manifest.
      this.config = this.fileContent ? this.parsePluginManifest(this.fileContent) : {};
    }
  }

  private parsePluginManifest(fileContent: string): Record<string, unknown> {
    try {
      const parsed: unknown = JSON.parse(blankBom(fileContent));
      return isRecord(parsed) ? parsed : {};
    } catch (error) {
      throw new Error(
        `Failed to parse Goose MCP manifest at ${join(this.relativeDirPath, this.relativeFilePath)}: ${formatError(error)}`,
        { cause: error },
      );
    }
  }

  getConfig(): Record<string, unknown> {
    return this.config;
  }

  override isDeletable(): boolean {
    // Global config.yaml holds other Goose settings, so it must never be removed
    // wholesale; clearing MCP happens via an in-place merge instead. The project
    // `.mcp.json` is a rulesync-owned manifest and can be safely deleted.
    return !this.global;
  }

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolMcpSettablePaths {
    if (global) {
      return {
        relativeDirPath: GOOSE_GLOBAL_DIR,
        relativeFilePath: GOOSE_MCP_FILE_NAME,
      };
    }
    return {
      relativeDirPath: GOOSE_PLUGIN_MCP_DIR_PATH,
      relativeFilePath: GOOSE_PLUGIN_MCP_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolMcpFromFileParams): Promise<GooseMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent =
      (await readFileContentOrNull(filePath)) ??
      (global ? "" : JSON.stringify({ mcpServers: {} }, null, 2));

    return new GooseMcp({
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
  }: ToolMcpFromRulesyncMcpParams): Promise<GooseMcp> {
    const paths = this.getSettablePaths({ global });

    if (!global) {
      // Project: emit a stdio-only Claude-style `.mcp.json` manifest. Remote
      // servers are skipped with a warning (handled in the converter).
      const mcpServers = convertToGoosePluginMcpServers(rulesyncMcp.getMcpServers(), logger);
      return new GooseMcp({
        outputRoot,
        relativeDirPath: paths.relativeDirPath,
        relativeFilePath: paths.relativeFilePath,
        fileContent: JSON.stringify({ mcpServers }, null, 2),
        validate,
        global,
      });
    }

    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const config = parseGooseConfig(existingContent, paths.relativeDirPath, paths.relativeFilePath);
    const existingExtensions = isRecord(config.extensions) ? config.extensions : {};

    // The `extensions:` block is recomputed from the existing file (non-MCP
    // extensions carried over) before being applied, so the gateway can own the
    // whole key while every other Goose setting (model, provider, ...) is
    // preserved by the shared merge policy.
    return new GooseMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "mcp",
        existingContent,
        patch: {
          extensions: convertToGooseFormat({
            mcpServers: rulesyncMcp.getMcpServers(),
            existingExtensions,
            logger,
          }),
        },
        filePath,
      }),
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    if (!this.global) {
      // Project manifest is already Claude-style canonical `mcpServers`.
      const mcpServers = isRecord(this.config.mcpServers) ? this.config.mcpServers : {};
      return this.toRulesyncMcpDefault({
        fileContent: JSON.stringify({ mcpServers }, null, 2),
      });
    }
    const extensions = isRecord(this.config.extensions) ? this.config.extensions : {};
    const mcpServers = convertFromGooseFormat(extensions);
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers }, null, 2),
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): GooseMcp {
    return new GooseMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      global,
    });
  }
}
