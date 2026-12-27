import { join } from "node:path";

import {
  DEVIN_CONFIG_FILE_NAME,
  DEVIN_DIR,
  DEVIN_GLOBAL_CONFIG_DIR_PATH,
  DEVIN_MCP_CONFIG_FILE_NAME,
} from "../../constants/devin-paths.js";
import type { McpServer } from "../../types/mcp.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { withoutKeys } from "../../utils/object.js";
import { isPlainObject, isRecord } from "../../utils/type-guards.js";
import {
  flattenOauth,
  foldFlatOauthClient,
  keptNativeWarning,
  malformedWarning,
  mapOauthClientId,
  mapOauthScopes,
  type OauthFieldMapping,
} from "./flat-oauth.js";
import { parseMcpJsonOrThrow } from "./mcp-json-config.js";
import {
  isRemoteMcpServer,
  resolveHttpOrSseRemoteType,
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
import {
  namespaceToolOnlyMcpKeys,
  readToolOnlyMcpKeys,
  type ToolOnlyMcpKey,
} from "./tool-only-mcp-keys.js";

const CLIENT_SECRET_KEY = "oauthClientSecret";
const DEVIN_CLIENT_SECRET_CANONICAL_KEY = "devinOauthClientSecret";

const isNonBlankString = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/**
 * Devin's flat client secret has no place in the canonical `oauth` object,
 * which other tools' configs receive as it is. Import moves it to a namespaced
 * key `RulesyncMcp.getMcpServers()` strips (the `crushOauthClientSecret`
 * arrangement), and generate reads it back off the unfiltered source.
 */
const DEVIN_ONLY_KEYS: readonly ToolOnlyMcpKey[] = [
  {
    canonical: DEVIN_CLIENT_SECRET_CANONICAL_KEY,
    native: CLIENT_SECRET_KEY,
    accepts: isNonBlankString,
  },
];

/** The nested spellings of a client secret a canonical `oauth` object may hold. */
const NESTED_CLIENT_SECRET_KEYS = ["clientSecret", "client_secret"] as const;

/** Canonical `oauth` keys that map onto a flat Devin field. */
const DEVIN_OAUTH_KEYS: ReadonlySet<string> = new Set([
  "clientId",
  "scopes",
  "scope",
  "resource",
  ...NESTED_CLIENT_SECRET_KEYS,
]);

/** The flat OAuth fields Devin reads on a remote server. */
const DEVIN_FLAT_OAUTH_KEYS = [
  "oauthClientId",
  CLIENT_SECRET_KEY,
  "oauthResource",
  "oauthScopes",
] as const;

type OauthMapperParams = {
  oauth: Record<string, unknown>;
  server: Record<string, unknown>;
};

function mapOauthClientSecret({ oauth, server }: OauthMapperParams): OauthFieldMapping {
  const key = NESTED_CLIENT_SECRET_KEYS.find((candidate) => oauth[candidate] !== undefined);
  if (key === undefined) return {};
  if (Object.hasOwn(server, CLIENT_SECRET_KEY)) {
    return { warning: keptNativeWarning(CLIENT_SECRET_KEY, key) };
  }
  const secret = oauth[key];
  return isNonBlankString(secret)
    ? { patch: { [CLIENT_SECRET_KEY]: secret } }
    : { warning: malformedWarning(key, "a non-empty string") };
}

/**
 * `resource: false` means "send no RFC 8707 resource parameter" canonically
 * (as in Zoo Code and Kiro), which Devin spells as an empty `oauthResource`.
 * `"auto"`, Zoo Code's name for the default, is Devin's default as well.
 */
function mapOauthResource({ oauth, server }: OauthMapperParams): OauthFieldMapping {
  const { resource } = oauth;
  if (resource === undefined || resource === "auto") return {};
  if (Object.hasOwn(server, "oauthResource")) {
    return { warning: keptNativeWarning("oauthResource", "resource") };
  }
  if (resource === false) return { patch: { oauthResource: "" } };
  return typeof resource === "string"
    ? { patch: { oauthResource: resource } }
    : { warning: malformedWarning("resource", "a string or false") };
}

/** Remove the flat fields a plugin may not carry from a converted server. */
function dropOauthFieldsPluginsRefuse({
  server,
  warn,
}: {
  server: Record<string, unknown>;
  warn: (message: string) => void;
}): Record<string, unknown> {
  const { [CLIENT_SECRET_KEY]: secret, oauthScopes, ...rest } = server;
  if (secret !== undefined) {
    warn(
      "leaving out the OAuth client secret, because Devin rejects a plugin server that carries " +
        "one. Enter it in the server's settings in Devin after installing the plugin.",
    );
  }
  if (oauthScopes === undefined) return rest;
  if (!isNonBlankString(rest.oauthClientId)) {
    warn(`dropping "oauthScopes", which Devin reads in a plugin only next to "oauthClientId".`);
    return rest;
  }
  return { ...rest, oauthScopes };
}

/**
 * The server with the client secret that `getMcpServers()` stripped off it,
 * and the key the author wrote the secret under.
 */
function withClientSecret({
  server,
  rawServer,
  warn,
}: {
  server: McpServer;
  rawServer: unknown;
  warn: (message: string) => void;
}): { server: Record<string, unknown>; secretKey: string } {
  const { found, rejected } = readToolOnlyMcpKeys({
    keys: DEVIN_ONLY_KEYS,
    rawServer: isPlainObject(rawServer) ? rawServer : {},
    invalidCanonical: "fallBackToNative",
  });
  for (const { key } of rejected) {
    warn(`dropping malformed ${quoteForLog(key)}: expected a non-empty string.`);
  }
  const secret = found[0];
  return {
    server: { ...server, ...(secret !== undefined && { [CLIENT_SECRET_KEY]: secret.value }) },
    secretKey: secret?.key ?? CLIENT_SECRET_KEY,
  };
}

/** Devin reads OAuth settings on remote servers only. */
function withoutOauth({
  server,
  secretKey,
  warn,
}: {
  server: Record<string, unknown>;
  secretKey: string;
  warn: (message: string) => void;
}): Record<string, unknown> {
  const dropped = ["oauth", ...DEVIN_FLAT_OAUTH_KEYS].filter((key) => server[key] !== undefined);
  if (dropped.length === 0) return server;
  warn(
    `dropping ${dropped.map((key) => quoteForLog(key === CLIENT_SECRET_KEY ? secretKey : key)).join(", ")}, which Devin reads only on remote servers.`,
  );
  return withoutKeys(server, dropped);
}

function toDevinServer({
  name,
  server,
  rawServer,
  plugin,
  logger,
}: {
  name: string;
  server: McpServer;
  rawServer: unknown;
  plugin: boolean;
  logger?: Logger;
}): Record<string, unknown> | null {
  const warn = (message: string): void => {
    logger?.warn(`Devin MCP server ${quoteForLog(name)}: ${message}`);
  };
  const { server: withSecret, secretKey } = withClientSecret({ server, rawServer, warn });
  const stated = server.type ?? server.transport;
  const url = resolveRemoteMcpUrl(server) ?? withSecret.serverUrl;
  const isLocal = stated === "stdio" || stated === "local";
  if (isLocal || (!isRemoteMcpServer(server) && typeof url !== "string")) {
    return withoutOauth({ server: withSecret, secretKey, warn });
  }

  const remoteType = resolveHttpOrSseRemoteType({
    stated,
    url: typeof url === "string" ? url : "",
  });
  if (remoteType === undefined) {
    return warnAndSkipMcpServer({
      toolName: "Devin",
      serverName: name,
      reason: "a WebSocket transport, which Devin does not support",
      logger,
    });
  }

  const flattened = flattenOauth({
    server: withSecret,
    canonicalKeys: DEVIN_OAUTH_KEYS,
    mappers: [mapOauthClientId, mapOauthClientSecret, mapOauthScopes, mapOauthResource],
    productName: "Devin",
    warn,
  });
  if (!plugin) {
    const rest = withoutKeys(flattened, ["type", "transport"]);
    return { ...rest, ...(stated !== undefined && { transport: remoteType }) };
  }
  // The docs ask to omit `transport` for HTTP. `type` stays as authored, so a
  // plain HTTP server reads the same as in another plugin target's `.mcp.json`.
  // OAuth and SSE servers still differ there: see
  // `warnIfDevinPluginBundleConflicts` in `mcp-processor.ts`.
  const converted = dropOauthFieldsPluginsRefuse({ server: flattened, warn });
  return {
    ...converted,
    ...((remoteType === "sse" || converted.transport !== undefined) && { transport: remoteType }),
  };
}

/**
 * Convert the canonical servers to the shape Devin documents:
 *
 * - The `oauth` object of a remote server becomes the flat `oauthClientId`,
 *   `oauthClientSecret`, `oauthScopes` and `oauthResource`. A flat field the
 *   server already sets wins, and any other `oauth` key is dropped with a
 *   warning, as Devin reads no nested `oauth`.
 * - The transport of a remote server goes out as `transport` (`"http"` or
 *   `"sse"`). A WebSocket server is skipped with a warning.
 * - For a `plugin`, the client secret is left out (Devin rejects the
 *   declaration otherwise), and so is `oauthScopes` without `oauthClientId`.
 *
 * @see https://docs.devin.ai/cli/extensibility/mcp/configuration
 * @see https://docs.devin.ai/product-guides/plugin-mcp-setups
 */
export function convertToDevinServers({
  rulesyncMcp,
  plugin,
  logger,
}: {
  rulesyncMcp: RulesyncMcp;
  plugin: boolean;
  logger?: Logger;
}): Record<string, unknown> {
  const entries: [string, unknown][] = [];
  for (const [name, server] of Object.entries(rulesyncMcp.getMcpServers())) {
    const converted = toDevinServer({
      name,
      server,
      rawServer: rulesyncMcp.getRawMcpServer(name),
      plugin,
      logger,
    });
    if (converted !== null) entries.push([name, converted]);
  }
  return Object.fromEntries(entries);
}

/**
 * Reverse of {@link convertToDevinServers} for one server: the flat OAuth
 * fields go back into the canonical `oauth` object (on top of a nested one an
 * earlier Rulesync wrote), the client secret to `devinOauthClientSecret`, and
 * `transport` to the canonical `type`, so that no Devin-only spelling reaches
 * another tool on the next generate.
 */
function fromDevinServer(server: unknown): unknown {
  if (!isRecord(server)) return server;
  const { oauth: legacyOauth, oauthResource, transport, ...flat } = server;
  const { oauth, rest } = foldFlatOauthClient({ server: flat, legacyOauth });

  if (typeof oauthResource === "string") {
    oauth.resource = oauthResource === "" ? false : oauthResource;
  } else if (oauthResource !== undefined) {
    rest.oauthResource = oauthResource;
  }

  for (const key of NESTED_CLIENT_SECRET_KEYS) {
    if (!isNonBlankString(oauth[key])) continue;
    if (!isNonBlankString(rest[CLIENT_SECRET_KEY])) rest[CLIENT_SECRET_KEY] = oauth[key];
    delete oauth[key];
  }

  if (transport === "http" || transport === "streamable-http" || transport === "sse") {
    rest.type = transport;
  } else if (transport !== undefined) {
    rest.transport = transport;
  }

  if (Object.keys(oauth).length > 0) {
    rest.oauth = oauth;
  } else if (legacyOauth !== undefined && !isPlainObject(legacyOauth)) {
    rest.oauth = legacyOauth;
  }
  return namespaceToolOnlyMcpKeys({ keys: DEVIN_ONLY_KEYS, server: rest });
}

/**
 * MCP generator for Devin Local (native `.devin/` configuration).
 *
 * Since v3000.3 (the Local 3.6 release), Devin reads MCP servers from a
 * dedicated `mcpServers`-keyed config file rather than the shared
 * `config.json`:
 * - Project scope: `.devin/mcp_config.json`
 * - Global scope: `~/.config/devin/mcp_config.json`
 *
 * Legacy `mcpServers` entries left in `config.json` are auto-migrated into
 * the dedicated file on Devin startup, so writing the legacy key would fight
 * the migration. Import still falls back to the legacy `config.json`
 * `mcpServers` key when no dedicated file exists, so pre-v3000.3 repos
 * migrate cleanly. The gitignored `.devin/mcp_config.local.json` override is
 * the user's personal territory and is never read or written.
 *
 * Each server is a stdio entry ({ command, args, env }) or a remote entry
 * ({ serverUrl | url, transport, headers, oauthClientId, ... }), and may carry
 * an optional `disabledTools` array (see {@link convertToDevinServers}).
 *
 * @see https://docs.devin.ai/cli/extensibility/mcp/configuration
 */
export class DevinMcp extends ToolMcp {
  private readonly json: Record<string, unknown>;

  constructor(params: ToolMcpParams) {
    super(params);
    this.json =
      this.fileContent !== undefined
        ? parseMcpJsonOrThrow({
            fileContent: this.fileContent,
            relativePath: join(this.relativeDirPath, this.relativeFilePath),
            label: "Devin",
          })
        : {};
  }

  getJson(): Record<string, unknown> {
    return this.json;
  }

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolMcpSettablePaths {
    if (global) {
      return {
        relativeDirPath: DEVIN_GLOBAL_CONFIG_DIR_PATH,
        relativeFilePath: DEVIN_MCP_CONFIG_FILE_NAME,
      };
    }
    return {
      relativeDirPath: DEVIN_DIR,
      relativeFilePath: DEVIN_MCP_CONFIG_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolMcpFromFileParams): Promise<DevinMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    let fileContent = await readFileContentOrNull(filePath);

    if (fileContent === null) {
      // Pre-v3000.3 installs kept servers under the `mcpServers` key of the
      // shared config.json; read it as a fallback so existing repos import
      // cleanly before Devin's own auto-migration has run.
      const legacyPath = join(outputRoot, paths.relativeDirPath, DEVIN_CONFIG_FILE_NAME);
      const legacyContent = await readFileContentOrNull(legacyPath);
      if (legacyContent !== null) {
        const legacyJson = parseMcpJsonOrThrow({
          fileContent: legacyContent,
          relativePath: join(paths.relativeDirPath, DEVIN_CONFIG_FILE_NAME),
          label: "Devin",
        });
        fileContent = JSON.stringify({ mcpServers: legacyJson.mcpServers ?? {} }, null, 2);
      }
    }

    const json = parseMcpJsonOrThrow({
      fileContent: fileContent ?? '{"mcpServers":{}}',
      relativePath: join(paths.relativeDirPath, paths.relativeFilePath),
      label: "Devin",
    });
    const newJson = { mcpServers: json.mcpServers ?? {} };

    return new DevinMcp({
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
  }: ToolMcpFromRulesyncMcpParams): Promise<DevinMcp> {
    const paths = this.getSettablePaths({ global });

    // Devin's own auto-migration (and `devin mcp add`) writes user servers
    // into this same file, so an unmanaged entry about to be dropped by the
    // whole-file rewrite deserves a heads-up: import it first or move it to
    // the personal mcp_config.local.json, which rulesync never touches.
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = await readFileContentOrNull(filePath);
    if (existingContent !== null) {
      // Parse unconditionally so a malformed existing file aborts the
      // generate (protecting possibly-recoverable user data) whether or not
      // a logger was provided.
      const existingJson = parseMcpJsonOrThrow({
        fileContent: existingContent,
        relativePath: join(paths.relativeDirPath, paths.relativeFilePath),
        label: "Devin",
      });
      const existingServers =
        existingJson.mcpServers && typeof existingJson.mcpServers === "object"
          ? Object.keys(existingJson.mcpServers)
          : [];
      const managedServers = new Set(Object.keys(rulesyncMcp.getMcpServers()));
      const dropped = existingServers.filter((name) => !managedServers.has(name));
      if (dropped.length > 0) {
        logger?.warn(
          `Devin MCP servers not managed by rulesync will be removed from ${join(paths.relativeDirPath, paths.relativeFilePath)}: ${dropped.join(", ")}. ` +
            `Run 'rulesync import' first to keep them, or move them to mcp_config.local.json.`,
        );
      }
    }

    return new DevinMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      // The dedicated file is MCP-only, so rulesync owns it outright — no
      // shared-config merge is needed.
      fileContent: JSON.stringify(
        { mcpServers: convertToDevinServers({ rulesyncMcp, plugin: false, logger }) },
        null,
        2,
      ),
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const servers = this.json.mcpServers ?? {};
    const mcpServers = isRecord(servers)
      ? Object.fromEntries(
          Object.entries(servers).map(([name, server]) => [name, fromDevinServer(server)]),
        )
      : servers;
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers }, null, 2),
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): DevinMcp {
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
