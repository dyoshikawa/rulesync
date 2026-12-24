import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import * as smolToml from "smol-toml";

import { ValidationResult } from "../../types/ai-file.js";
import type { McpServer, McpServers } from "../../types/mcp.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import {
  applySharedConfigPatch,
  parseSharedConfig,
  sharedConfigFileKey,
} from "../shared/shared-config-gateway.js";
import {
  readVibeConfigFragments,
  readVibeConfigFragmentsForWarning,
  VIBE_CONFIG_FRAGMENTS_DISPLAY_PATH,
  type VibeConfigFragment,
} from "../shared/vibe-config-fragments.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

type VibeConfig = Record<string, unknown> & {
  mcp_servers?: VibeMcpServer[];
};

type VibeMcpServer = Record<string, unknown> & {
  name: string;
  transport?: string;
};

const VIBE_MCP_SERVER_FIELDS = [
  "transport",
  "url",
  "headers",
  "api_key_env",
  "api_key_header",
  "api_key_format",
  "command",
  "args",
  "env",
  "cwd",
  "auth",
  "startup_timeout_sec",
  "tool_timeout_sec",
  // Vibe's `/mcp` panel persists these into `config.toml` when a user toggles a
  // server or one of its tools. `disabled` matches the canonical field name;
  // `disabled_tools` is handled separately because canonical spells it
  // `disabledTools`, and `prompt` / `sampling_enabled` have no canonical
  // equivalent so they pass through as-is.
  "prompt",
  "sampling_enabled",
  "disabled",
] as const;

/**
 * Per-server keys a user sets through Vibe's `/mcp` panel rather than through
 * rulesync. `mcp_servers` is replaced as a whole array on each generate, so an
 * entry rulesync writes is seeded from the on-disk server of the same name
 * unless the rulesync source states the value itself.
 */
const VIBE_MCP_USER_MANAGED_FIELDS = [
  "prompt",
  "sampling_enabled",
  "disabled",
  "disabled_tools",
] as const;

// Legacy top-level static-auth keys. Vibe auto-promotes these into an `[auth]`
// block, but mixing them with an explicit `auth` table raises an error upstream,
// so they are suppressed whenever a structured `auth` block is present.
const VIBE_LEGACY_STATIC_AUTH_FIELDS = [
  "headers",
  "api_key_env",
  "api_key_header",
  "api_key_format",
] as const;

export class VibeMcp extends ToolMcp {
  private readonly toml: VibeConfig;

  constructor(params: ToolMcpParams) {
    super(params);
    this.toml = parseVibeConfig(this.fileContent);
  }

  getToml(): VibeConfig {
    return this.toml;
  }

  override isDeletable(): boolean {
    return false;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolMcpSettablePaths {
    return {
      relativeDirPath: ".vibe",
      relativeFilePath: "config.toml",
    };
  }

  /**
   * In global mode the servers of the user config fragments
   * (`~/.vibe/config.d/*.toml`, Vibe v3.2.4+) are imported too, merged the
   * way Vibe merges them: by `name`, in file-name order, below `config.toml`.
   */
  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromFileParams): Promise<VibeMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? smolToml.stringify({});
    const config = parseVibeConfig(fileContent);
    const fragments = global ? await readVibeConfigFragments({ outputRoot }) : [];
    const configServerNames = new Set(
      normalizeMcpServersArray(config.mcp_servers).map((server) => server.name),
    );
    config.mcp_servers = mergeVibeMcpServerLayers([
      ...fragments.map((fragment) => fragment.config.mcp_servers),
      config.mcp_servers,
    ]);
    warnOnImportedFragmentServers({ fragments, configServerNames, logger });

    return new VibeMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: smolToml.stringify(config),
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
  }: ToolMcpFromRulesyncMcpParams): Promise<VibeMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    // Through the gateway rather than `parseVibeConfig`, so a malformed file
    // reports the same message this write path produces a few lines later
    // instead of smol-toml's bare one, which names no file.
    const existingServers = normalizeMcpServersArray(
      parseSharedConfig({ format: "toml", fileContent: existingContent, filePath }).mcp_servers,
    );
    const existingByName = new Map(existingServers.map((server) => [server.name, server]));

    const rulesyncServers = rulesyncMcp.getMcpServers();
    const managedNames = new Set(Object.keys(rulesyncServers));
    const mcpServers = Object.entries(rulesyncServers).map(([name, server]) =>
      rulesyncMcpServerToVibe(name, server, existingByName.get(name)),
    );

    // Servers added outside rulesync — most importantly through `vibe mcp add`
    // (v2.23.0) and the `/mcp add` panel, which persist straight into this
    // TOML — are preserved after the managed entries instead of being deleted
    // by the whole-array replace. The flip side is documented: removing a
    // server from `.rulesync/mcp.jsonc` no longer removes it from
    // `config.toml`; delete it there (or via `vibe mcp remove`) as well.
    const unmanagedServers = existingServers.filter((server) => !managedNames.has(server.name));
    const servers = [...mcpServers, ...unmanagedServers];
    if (global) {
      await warnOnFragmentServers({
        outputRoot,
        managedServers: new Map(mcpServers.map((server) => [server.name, server])),
        logger,
      });
    }

    return new VibeMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "mcp",
        existingContent,
        // An empty list retracts the key instead of writing `mcp_servers = []`.
        patch: { mcp_servers: servers.length > 0 ? servers : undefined },
        filePath,
      }),
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const mcpServers: McpServers = Object.fromEntries(
      normalizeMcpServersArray(this.toml.mcp_servers).map((server) => [
        server.name,
        vibeMcpServerToRulesync(server),
      ]),
    );

    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers }, null, 2),
    });
  }

  validate(): ValidationResult {
    try {
      parseVibeConfig(this.fileContent);
      return { success: true, error: null };
    } catch (error) {
      return {
        success: false,
        error: new Error(`Failed to parse Vibe config TOML: ${formatError(error)}`),
      };
    }
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): VibeMcp {
    return new VibeMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: smolToml.stringify({}),
      validate: false,
      global,
    });
  }
}

function parseVibeConfig(fileContent: string): VibeConfig {
  const parsed = smolToml.parse(fileContent || smolToml.stringify({}));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  return { ...(parsed as Record<string, unknown>) };
}

function normalizeMcpServersArray(value: unknown): VibeMcpServer[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((entry): entry is Record<string, unknown> => {
      return entry !== null && typeof entry === "object" && !Array.isArray(entry);
    })
    .filter((entry): entry is VibeMcpServer => typeof entry.name === "string");
}

/**
 * Merge `mcp_servers` lists lowest layer first, the way Vibe's union merge
 * does: a later entry of the same `name` replaces the earlier one whole, in
 * the earlier one's place.
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.2.7/vibe/core/utils/merge.py
 */
function mergeVibeMcpServerLayers(layers: unknown[]): VibeMcpServer[] {
  const byName = new Map<string, VibeMcpServer>();
  for (const layer of layers) {
    for (const server of normalizeMcpServersArray(layer)) {
      byName.set(server.name, server);
    }
  }
  return [...byName.values()];
}

/** Each fragment server name, with the fragment that declares it last. */
function fragmentServerSources(fragments: VibeConfigFragment[]): Map<string, string> {
  const sources = new Map<string, string>();
  for (const { fileName, config } of fragments) {
    for (const server of normalizeMcpServersArray(config.mcp_servers)) {
      sources.set(server.name, fileName);
    }
  }
  return sources;
}

function describeFragmentServers(sources: Map<string, string>): string {
  return [...sources]
    .map(([name, fileName]) => `${quoteForLog(name)} (${quoteForLog(fileName)})`)
    .join(", ");
}

/**
 * The fragment servers an import takes, leaving out the names `config.toml`
 * also defines: its entry is the one imported. Once generate writes them into
 * `config.toml`, that copy replaces the fragment's entry of the same name, so
 * a later edit to the fragment no longer takes effect — worth a warning.
 */
function warnOnImportedFragmentServers({
  fragments,
  configServerNames,
  logger,
}: {
  fragments: VibeConfigFragment[];
  configServerNames: ReadonlySet<string>;
  logger?: Logger;
}): void {
  const imported = new Map(
    [...fragmentServerSources(fragments)].filter(([name]) => !configServerNames.has(name)),
  );
  if (imported.size === 0) {
    return;
  }
  logger?.warn(
    `Importing Vibe MCP servers from ${VIBE_CONFIG_FRAGMENTS_DISPLAY_PATH}: ` +
      `${describeFragmentServers(imported)}. A later global generate writes them into ` +
      "~/.vibe/config.toml, whose entries replace the fragments' entries of the same name, so " +
      "edit them in rulesync from then on, or remove them from the fragment.",
  );
}

/**
 * Generate writes only `~/.vibe/config.toml`, which Vibe merges above the
 * fragments by server name. A fragment server rulesync does not declare
 * stays active, and removing it from the rulesync sources cannot turn it off;
 * one it does declare is replaced whole by the `config.toml` entry, so an
 * edit to the fragment's entry (`disabled`, `disabled_tools`, a new URL) has
 * no effect. An entry equal to the one written is not reported: replacing it
 * changes nothing until one of the two is edited.
 */
async function warnOnFragmentServers({
  outputRoot,
  managedServers,
  logger,
}: {
  outputRoot: string;
  managedServers: ReadonlyMap<string, VibeMcpServer>;
  logger?: Logger;
}): Promise<void> {
  const fragments = await readVibeConfigFragmentsForWarning({ outputRoot, logger });
  const sources = [...fragmentServerSources(fragments)];
  const effective = new Map(
    mergeVibeMcpServerLayers(fragments.map((fragment) => fragment.config.mcp_servers)).map(
      (server) => [server.name, server],
    ),
  );
  const unmanaged = new Map(sources.filter(([name]) => !managedServers.has(name)));
  const shadowed = new Map(
    sources.filter(
      ([name]) =>
        managedServers.has(name) &&
        !isDeepStrictEqual({ ...effective.get(name) }, { ...managedServers.get(name) }),
    ),
  );
  if (unmanaged.size > 0) {
    logger?.warn(
      `Vibe MCP servers ${describeFragmentServers(unmanaged)} in ` +
        `${VIBE_CONFIG_FRAGMENTS_DISPLAY_PATH} are not declared in rulesync but stay active: ` +
        "rulesync writes only ~/.vibe/config.toml, and Vibe v3.2.4+ merges the fragments " +
        "below it. Remove them from the fragment to turn them off.",
    );
  }
  if (shadowed.size > 0) {
    logger?.warn(
      `Vibe MCP servers ${describeFragmentServers(shadowed)} in ` +
        `${VIBE_CONFIG_FRAGMENTS_DISPLAY_PATH} are also declared in rulesync: the entry ` +
        "rulesync writes into ~/.vibe/config.toml replaces the fragment's entry of the same " +
        "name whole, so changes made in the fragment have no effect. Edit them in rulesync " +
        "and remove them from the fragment.",
    );
  }
}

function rulesyncMcpServerToVibe(
  name: string,
  server: McpServer,
  existing?: VibeMcpServer,
): VibeMcpServer {
  const serverRecord = server as Record<string, unknown>;
  const transport = resolveVibeTransport(server);
  const vibeServer: VibeMcpServer = {
    name,
    ...(transport !== undefined && { transport }),
  };

  if (server.command !== undefined) {
    if (Array.isArray(server.command)) {
      const [command, ...commandArgs] = server.command;
      if (command !== undefined) {
        vibeServer.command = command;
      }
      const args = [...commandArgs, ...(server.args ?? [])];
      if (args.length > 0) {
        vibeServer.args = args;
      }
    } else {
      vibeServer.command = server.command;
      if (server.args !== undefined) {
        vibeServer.args = server.args;
      }
    }
  }

  const hasStructuredAuth = serverRecord.auth !== undefined;
  for (const field of VIBE_MCP_SERVER_FIELDS) {
    if (field === "transport" || field === "command" || field === "args") {
      continue;
    }
    // Never emit legacy top-level static-auth keys alongside an `[auth]` block;
    // upstream rejects the mix.
    if (
      hasStructuredAuth &&
      (VIBE_LEGACY_STATIC_AUTH_FIELDS as readonly string[]).includes(field)
    ) {
      continue;
    }
    if (serverRecord[field] !== undefined) {
      vibeServer[field] = serverRecord[field];
    }
  }
  if (vibeServer.url === undefined && server.httpUrl !== undefined) {
    vibeServer.url = server.httpUrl;
  }
  // Canonical `disabledTools` is Vibe's `disabled_tools` (same semantics: hide
  // the named tools of this server), mirroring how `codexcli` renames it.
  if (server.disabledTools !== undefined) {
    vibeServer.disabled_tools = server.disabledTools;
  }

  return seedVibeUserManagedFields(vibeServer, existing);
}

/**
 * Carry over what the user set through Vibe's `/mcp` panel, unless the rulesync
 * source states it: `mcp_servers` is rewritten as a whole array, so anything not
 * re-stated here is lost.
 */
function seedVibeUserManagedFields(
  vibeServer: VibeMcpServer,
  existing: VibeMcpServer | undefined,
): VibeMcpServer {
  if (!existing) {
    return vibeServer;
  }
  for (const field of VIBE_MCP_USER_MANAGED_FIELDS) {
    if (vibeServer[field] === undefined && existing[field] !== undefined) {
      vibeServer[field] = existing[field];
    }
  }
  return vibeServer;
}

function vibeMcpServerToRulesync(server: VibeMcpServer): McpServer {
  const result: Record<string, unknown> = {};
  if (server.disabled_tools !== undefined) {
    result.disabledTools = server.disabled_tools;
  }
  const transport = typeof server.transport === "string" ? server.transport : undefined;
  if (transport !== undefined) {
    result.transport = transport;
    result.type = transport === "streamable-http" ? "streamable-http" : transport;
  }

  for (const field of VIBE_MCP_SERVER_FIELDS) {
    if (field === "transport") {
      continue;
    }
    if (server[field] !== undefined) {
      result[field] = server[field];
    }
  }

  return result as McpServer;
}

function resolveVibeTransport(server: McpServer): string | undefined {
  if (server.transport) {
    if (server.transport === "sse") {
      return "http";
    }
    if (server.transport === "local") {
      return "stdio";
    }
    return server.transport;
  }
  if (server.type) {
    if (server.type === "sse") {
      return "http";
    }
    if (server.type === "local") {
      return "stdio";
    }
    return server.type;
  }
  if (server.command) {
    return "stdio";
  }
  if (server.url || server.httpUrl) {
    return "http";
  }
  return undefined;
}
