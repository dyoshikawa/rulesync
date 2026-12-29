import { join } from "node:path";

import { parse as parseJsonc, stripComments } from "jsonc-parser";

import { OPENCODE_LAYOUT, type OpencodeLayout } from "../../constants/opencode-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import type { FeatureOptions } from "../../types/features.js";
import { McpServers } from "../../types/mcp.js";
import { readFileContentOrNull, toPosixPath } from "../../utils/file.js";
import { parseJsonc as parseJsoncStrict } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import {
  findOpencodeV2McpContainers,
  getOpencodeMcpServerEntry,
  getOpencodeV2GlobalMcpTimeout,
  lowerOpencodeV2Mcp,
  mergeOpencodeConfigValues,
  raiseOpencodeServerToV2,
  readOpencodeDotDirConfigLayers,
  warnOpencodeDotDirOverrides,
} from "../opencode-config.js";
import {
  findOpencodeMcpToolKeyOwner,
  isBareOpencodeMcpServerPrefix,
  opencodeMcpToolPermissionKey,
} from "../shared/opencode-family-mcp-tool-keys.js";
import {
  applySharedConfigPatch,
  sharedConfigFileKey,
  undefinedWhenEmpty,
} from "../shared/shared-config-gateway.js";
import {
  convertEnvVarRefsFromToolFormat,
  convertEnvVarRefsToToolFormat,
  BRACE_ENV_VAR_PATTERN,
} from "./mcp-env-var-format.js";
import {
  declaresNoTransport,
  isRemoteMcpServer,
  type McpServerConfig,
  orphanMcpToolFiltersToRulesync,
  resolveLocalMcpCommand,
  resolveRemoteMcpUrl,
  splitMcpServersByTransport,
  skipServersWithEmptyEnabledTools,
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

// OpenCode MCP server schemas
// OpenCode uses "local"/"remote" instead of "stdio"/"sse"/"http",
// "environment" instead of "env", and "enabled" instead of "disabled"

// V2's `disabled` is lowered to `enabled` before parsing (see
// `lowerOpencodeV2Mcp`), which leaves a non-boolean one as it is so that it is
// rejected here rather than passed through as an unknown field.
const OpencodeMcpV2DisabledSchema = v.optional(v.boolean());

// OpenCode native format for local servers.
// looseObject preserves documented-but-unmodeled per-server fields (e.g. `timeout`)
// and future additions on round-trip, matching the project's frequently-changing
// tool-config convention. https://opencode.ai/docs/mcp-servers
const OpencodeMcpLocalServerSchema = v.looseObject({
  type: v.literal("local"),
  command: v.array(v.string()),
  environment: v.optional(v.record(v.string(), v.string())),
  enabled: v.optional(v.boolean(), true),
  disabled: OpencodeMcpV2DisabledSchema,
  cwd: v.optional(v.string()),
});

// OpenCode native format for remote servers.
// looseObject preserves documented-but-unmodeled per-server fields (e.g. `timeout`,
// `oauth`, `protocol`, `codemode`, `pool`) and future additions on round-trip. https://opencode.ai/docs/mcp-servers
const OpencodeMcpRemoteServerSchema = v.looseObject({
  type: v.literal("remote"),
  url: v.string(),
  headers: v.optional(v.record(v.string(), v.string())),
  enabled: v.optional(v.boolean(), true),
  disabled: OpencodeMcpV2DisabledSchema,
});

// OpenCode-supported per-server fields that rulesync does not map explicitly.
// On export these are copied verbatim so an OpenCode -> rulesync -> OpenCode
// round-trip preserves them. Unlike the import side — whose source is OpenCode's
// own format, where any unknown key is by definition an OpenCode field — the
// rulesync `mcp.json` is a multi-tool superset, so export uses an explicit
// allow-list to avoid leaking other tools' keys (e.g. `kiroAutoApprove`,
// `alwaysAllow`, `trust`) into `opencode.json`.
// `protocol` (`legacy` | `auto` | `2026-07-28`), `codemode` and `pool` (OpenCode
// 2.2.6+, shares one connection across directories) are OpenCode V2
// per-server keys (https://opencode.ai/v2/docs/mcp-servers/). The OpenCode V2
// target writes the `mcp.servers` envelope, while OpenCode V1 and MiMo Code
// write the V1 file shape (a flat `mcp` map) unless the `mcp` feature option
// `configShape` says otherwise, so these keys
// reach it only when a canonical server carries them — hand-authored in
// `.rulesync/mcp.jsonc`, or imported from an `opencode.json` entry that has
// them — and they are never emitted otherwise. V1's published schema does not
// list them.
// https://opencode.ai/docs/mcp-servers
const OPENCODE_PASSTHROUGH_SERVER_FIELDS = [
  "timeout",
  "oauth",
  "protocol",
  "codemode",
  "pool",
] as const;

// Every field of the two transport schemas except `enabled`, which is what a
// toggle entry carries, and `disabled`, which a toggle may carry too — plus
// the per-server keys the two transport arms accept only through their
// `looseObject` passthrough, so they are not in `.def.shape` but still mark
// an entry as a transport rather than a toggle. Without them
// `{"enabled": true, "oauth": {...}}` would be read as a toggle and its OAuth
// credentials dropped without a word.
const OPENCODE_MCP_TRANSPORT_KEYS = [
  ...Object.keys(OpencodeMcpLocalServerSchema.entries),
  ...Object.keys(OpencodeMcpRemoteServerSchema.entries),
  ...OPENCODE_PASSTHROUGH_SERVER_FIELDS,
].filter((key) => key !== "enabled" && key !== "disabled");

/**
 * A bare toggle entry: `{"enabled": <bool>}` with no transport of its own,
 * disabling a server another config layer defines. It is the third member of
 * OpenCode's own `mcp` union in the published schema, described in-source as
 * "the legacy `{ enabled: false }` form used to disable a server". Without this
 * arm the union rejects the entry and the whole MCP import aborts — taking
 * every valid server in the same file down with it.
 *
 * Loose, unlike the two transport arms, so a key OpenCode adds to a toggle
 * later does not bring that abort back — but refined to reject anything
 * carrying a key only a transport entry has. A plain loose arm would sit under
 * a malformed `local` or `remote` entry that happens to carry `enabled` and
 * swallow it, dropping its command, URL, or headers without a word instead of
 * failing the way it does today. Mirrors {@link KiloMcpToggleSchema}.
 *
 * @see https://opencode.ai/config.json
 */
const OpencodeMcpToggleSchema = v.pipe(
  v.looseObject({
    enabled: v.boolean(),
  }),
  v.check(
    (entry) => OPENCODE_MCP_TRANSPORT_KEYS.every((key) => !(key in entry)),
    'not a valid OpenCode MCP server: expected a local server ({type: "local", command: [...]}), ' +
      'a remote server ({type: "remote", url: "..."}), or a bare toggle ({enabled: <bool>}) ' +
      "carrying no field of either",
  ),
);

// OpenCode MCP server schema (local, remote, or a toggle for a server defined elsewhere)
const OpencodeMcpServerSchema = v.union([
  OpencodeMcpLocalServerSchema,
  OpencodeMcpRemoteServerSchema,
  OpencodeMcpToggleSchema,
]);

// Use looseObject to allow additional properties like model, provider, agent,
// etc.
const OpencodeConfigSchema = v.looseObject({
  $schema: v.optional(v.string()),
  mcp: v.optional(v.record(v.string(), OpencodeMcpServerSchema)),
  tools: v.optional(v.record(v.string(), v.boolean())),
});

type OpencodeConfig = v.InferOutput<typeof OpencodeConfigSchema>;
type OpencodeMcpServer = v.InferOutput<typeof OpencodeMcpServerSchema>;
type OpencodeMcpTransportServer =
  | v.InferOutput<typeof OpencodeMcpLocalServerSchema>
  | v.InferOutput<typeof OpencodeMcpRemoteServerSchema>;

/**
 * Tell the two transport arms from a toggle entry. Both carry a `type` literal
 * and a toggle never does — the schema refuses one that tries — but the toggle
 * arm is loose, so its index signature hides that from `in` narrowing.
 */
export function isOpencodeTransportServer(
  server: OpencodeMcpServer,
): server is OpencodeMcpTransportServer {
  return server.type === "local" || server.type === "remote";
}

/**
 * Convert OpenCode native format back to standard MCP format
 * - type: "local" -> "stdio", "remote" -> "sse" (OpenCode 1.x, which falls back
 *   to SSE) or "http" (OpenCode 2.x, which speaks Streamable HTTP only)
 * - command (array) -> command (first element) + args (rest)
 * - environment -> env
 * - enabled -> disabled (inverted)
 * - top-level tools map -> per-server enabledTools/disabledTools (strip server prefix)
 */
// OpenCode per-server keys that this converter transforms explicitly. Any other
// key (e.g. `timeout`, `oauth`, future additions) is passed through verbatim so it
// survives import — see https://opencode.ai/docs/mcp-servers
//
// `enabledTools`/`disabledTools` are also listed here: although OpenCode encodes
// them in the top-level `tools` map (not on the server object), including them
// guards against a stray same-named key on an OpenCode server object being passed
// through as an "extra" field and colliding with the values this converter derives
// from the `tools` map.
const OPENCODE_KNOWN_SERVER_KEYS = new Set([
  "type",
  "command",
  "environment",
  "enabled",
  "cwd",
  "url",
  "headers",
  "enabledTools",
  "disabledTools",
]);

function convertFromOpencodeFormat(
  opencodeMcp: Record<string, OpencodeMcpServer>,
  tools: Record<string, boolean> | undefined,
  remoteType: "sse" | "http",
): McpServers {
  const serverNames = Object.keys(opencodeMcp);
  // Pre-filter with findOpencodeToolOwner so sanitized and legacy raw prefixes
  // both count as owned. The owner lookup needs a nonempty tool suffix, so a
  // bare sanitized prefix (a_b_ for server a.b or a_b) is dropped here too;
  // otherwise the orphan importer splits it into server a and tool b_.
  // fromRulesyncMcp writes such a key back from the existing file, so the drop
  // loses nothing on generate. Only a bare raw prefix (a.b_ for server a.b) is
  // left to the raw `<server>_` check in orphanMcpToolFiltersToRulesync, which
  // is why that second pass must stay.
  const orphanTools = Object.fromEntries(
    Object.entries(tools ?? {}).filter(
      ([key]) =>
        !findOpencodeToolOwner({ key, serverNames }) &&
        !isBareOpencodeMcpServerPrefix({ key, serverNames }),
    ),
  );
  return {
    ...orphanMcpToolFiltersToRulesync(opencodeMcp, orphanTools),
    ...convertOpencodeServers(opencodeMcp, tools, remoteType),
  };
}

// OpenCode's top-level `tools` map holds only MCP toggles. Built-in tool names
// never appear there (unlike Kilo), so the owner lookup uses an empty set.
const OPENCODE_MCP_BUILTIN_TOOL_KEYS: ReadonlySet<string> = new Set();

/** Recognize both OpenCode's sanitized names and keys older rulesync versions wrote. */
function findOpencodeToolOwner({
  key,
  serverNames,
}: {
  key: string;
  serverNames: readonly string[];
}) {
  // When two server names sanitize to the same prefix of equal length (for
  // example `a.b` and `a_b`), findOpencodeMcpToolKeyOwner keeps the first
  // listed server, so the later server's filters are attributed to it.
  return findOpencodeMcpToolKeyOwner({
    key,
    serverNames,
    builtinKeys: OPENCODE_MCP_BUILTIN_TOOL_KEYS,
    acceptRawPrefix: true,
  });
}

/** Split the shared top-level `tools` map into this server's own two lists. */
function splitOpencodeServerTools(
  serverName: string,
  serverNames: readonly string[],
  tools: Record<string, boolean> | undefined,
): { enabledTools: string[]; disabledTools: string[] } {
  const enabledTools: string[] = [];
  const disabledTools: string[] = [];
  for (const [toolName, enabled] of Object.entries(tools ?? {})) {
    const owner = findOpencodeToolOwner({ key: toolName, serverNames });
    if (owner?.serverName !== serverName) {
      continue;
    }
    (enabled ? enabledTools : disabledTools).push(owner.toolName);
  }
  return { enabledTools, disabledTools };
}

function convertOpencodeServers(
  opencodeMcp: Record<string, OpencodeMcpServer>,
  tools: Record<string, boolean> | undefined,
  remoteType: "sse" | "http",
): McpServers {
  return Object.fromEntries(
    Object.entries(opencodeMcp).map(([serverName, serverConfig]) => {
      // Preserve documented-but-unmodeled fields (e.g. `timeout`, `oauth`) on import.
      const extraFields = Object.fromEntries(
        Object.entries(serverConfig).filter(([key]) => !OPENCODE_KNOWN_SERVER_KEYS.has(key)),
      );

      const { enabledTools, disabledTools } = splitOpencodeServerTools(
        serverName,
        Object.keys(opencodeMcp),
        tools,
      );

      if (!isOpencodeTransportServer(serverConfig)) {
        // A toggle entry names a server another config layer defines, so there
        // is no transport to import — only its enabled state crosses over. The
        // write side then skips it, exactly as it does a transport-less server.
        return [
          serverName,
          {
            ...extraFields,
            disabled: serverConfig.enabled === false,
            ...(enabledTools.length > 0 && { enabledTools }),
            ...(disabledTools.length > 0 && { disabledTools }),
          },
        ];
      }

      if (serverConfig.type === "remote") {
        return [
          serverName,
          {
            // Spread extras first so converter-derived fields below always win
            // on any key collision.
            ...extraFields,
            type: remoteType,
            url: serverConfig.url,
            ...(serverConfig.enabled === false && { disabled: true }),
            ...(serverConfig.headers && { headers: serverConfig.headers }),
            ...(enabledTools.length > 0 && { enabledTools }),
            ...(disabledTools.length > 0 && { disabledTools }),
          },
        ];
      }

      // local server -> stdio
      const [command, ...args] = serverConfig.command;
      if (!command) {
        // `{type: "local", command: []}` is what Rulesync used to write for a
        // server that named no transport, so it is on disk in real projects.
        // Throwing here took the whole `import` run down — every later feature
        // of it — over an entry with nothing to import. Read it as the
        // transport-less server it is; the write side then skips it.
        return [
          serverName,
          {
            ...extraFields,
            ...(serverConfig.enabled === false && { disabled: true }),
            ...(enabledTools.length > 0 && { enabledTools }),
            ...(disabledTools.length > 0 && { disabledTools }),
          },
        ];
      }
      return [
        serverName,
        {
          // Spread extras first so converter-derived fields below always win
          // on any key collision.
          ...extraFields,
          type: "stdio" as const,
          command,
          ...(args.length > 0 && { args }),
          ...(serverConfig.enabled === false && { disabled: true }),
          ...(serverConfig.environment && { env: serverConfig.environment }),
          ...(serverConfig.cwd && { cwd: serverConfig.cwd }),
          ...(enabledTools.length > 0 && { enabledTools }),
          ...(disabledTools.length > 0 && { disabledTools }),
        },
      ];
    }),
  );
}

// The only key a toggle entry carries across. Everything else on a
// transport-less canonical server has no place on `{enabled: <bool>}`.
const OPENCODE_TOGGLE_KEPT_KEYS = new Set(["disabled", "enabledTools", "disabledTools"]);

/**
 * Warn about the fields a transport-less server loses by being written as a
 * bare toggle, so the drop is never silent.
 */
function warnAboutToggleDroppedKeys(
  serverName: string,
  serverConfig: McpServerConfig,
  logger?: Logger,
): void {
  const dropped = Object.keys(serverConfig).filter((key) => !OPENCODE_TOGGLE_KEPT_KEYS.has(key));
  if (dropped.length === 0) {
    return;
  }
  logger?.warn(
    `OpenCode MCP: ${quoteValueForWarning(serverName)} declares no transport, so it is written ` +
      `as a toggle entry and ${dropped.toSorted().map(quoteValueForWarning).join(", ")} ` +
      `${dropped.length === 1 ? "is" : "are"} dropped.`,
  );
}

/**
 * Convert standard MCP format to OpenCode native format
 * - type: "stdio" -> "local", "sse"/"http" -> "remote"
 * - command + args -> command (merged array)
 * - env -> environment
 * - disabled -> enabled (inverted)
 * - enabledTools/disabledTools -> top-level tools map (with server name prefix)
 * - OpenCode-supported extras (timeout, oauth, protocol, codemode, pool) -> passed through verbatim
 */
function convertServerToOpencodeFormat(
  serverName: string,
  serverConfig: McpServerConfig,
  existingEntry: OpencodeMcpServer | undefined,
  configShape: OpencodeMcpConfigShape,
  logger?: Logger,
): OpencodeMcpServer | null {
  // Preserve OpenCode-supported extras (e.g. timeout, oauth, protocol, codemode, pool) on export so a
  // round-trip keeps them. Spread first so derived fields below always win.
  const serverRecord = serverConfig as Record<string, unknown>;
  const passthrough: Record<string, unknown> = {};
  for (const key of OPENCODE_PASSTHROUGH_SERVER_FIELDS) {
    if (serverRecord[key] !== undefined) {
      passthrough[key] = serverRecord[key];
    }
  }

  const enabled = serverConfig.disabled !== undefined ? !serverConfig.disabled : true;

  if (declaresNoTransport(serverConfig)) {
    if (configShape === "v2") {
      // OpenCode V2 documents no toggle-only entry: every `mcp.servers` entry
      // is a local or remote server, so there is nothing to write.
      return warnAndSkipMcpServer({
        toolName: "OpenCode",
        serverName,
        reason:
          'no transport, and the OpenCode V2 shape ("configShape": "v2") has no toggle-only entry',
        logger,
      });
    }
    if (serverConfig.disabled === undefined) {
      // A toggle overrides whatever the global config or a marketplace says
      // about a server of this name, so writing `enabled: true` for a server
      // that never asked to be enabled would switch back on what the user
      // turned off in that other layer.
      if (existingEntry !== undefined && !isOpencodeTransportServer(existingEntry)) {
        // Dropping the entry would switch the server back on just as surely,
        // since rulesync rewrites the whole `mcp` key. Leave the toggle the
        // file already carries exactly as it is.
        warnAboutToggleDroppedKeys(serverName, serverConfig, logger);
        return existingEntry;
      }
      return warnAndSkipMcpServer({
        toolName: "OpenCode",
        serverName,
        reason: "no transport and no enabled state, so there is nothing to toggle",
        logger,
      });
    }
    warnAboutToggleDroppedKeys(serverName, serverConfig, logger);
    return { enabled };
  }

  if (isRemoteMcpServer(serverConfig)) {
    const url = resolveRemoteMcpUrl(serverConfig);
    if (url === undefined) {
      return warnAndSkipMcpServer({
        toolName: "OpenCode",
        serverName,
        reason: "a remote transport but no url",
        logger,
      });
    }
    return {
      ...passthrough,
      type: "remote",
      url,
      enabled,
      ...(serverConfig.headers && { headers: serverConfig.headers }),
    };
  }

  const commandArray = resolveLocalMcpCommand(serverConfig);
  if (commandArray.length === 0) {
    // `{type: "local", command: []}` is a server OpenCode cannot start, and
    // this adapter throws on reading it back — so the file this generate
    // wrote would break the next import.
    return warnAndSkipMcpServer({
      toolName: "OpenCode",
      serverName,
      reason: "a local transport but no command",
      logger,
    });
  }

  return {
    ...passthrough,
    type: "local",
    command: commandArray,
    enabled,
    ...(serverConfig.env && { environment: serverConfig.env }),
    ...(serverConfig.cwd && { cwd: serverConfig.cwd }),
  };
}

/**
 * OpenCode 2.x connects a `remote` server over Streamable HTTP only (its MCP
 * client has no SSE fallback, unlike OpenCode 1.x), so a server that speaks
 * only the legacy SSE transport is written as `remote` but cannot connect.
 *
 * @see https://opencode.ai/v2/docs/mcp-servers/
 */
function warnAboutOpencodeV2SseServers({
  mcpServers,
  convertedMcp,
  logger,
}: {
  mcpServers: McpServers;
  convertedMcp: Record<string, OpencodeMcpServer>;
  logger?: Logger;
}): void {
  for (const [serverName, serverConfig] of Object.entries(mcpServers)) {
    const written = Object.hasOwn(convertedMcp, serverName) ? convertedMcp[serverName] : undefined;
    const isSse = serverConfig.type === "sse" || serverConfig.transport === "sse";
    if (isSse && written !== undefined && "type" in written && written.type === "remote") {
      logger?.warn(
        `OpenCode MCP: server "${serverName}" uses the SSE transport, but OpenCode 2.x connects remote servers over Streamable HTTP only. Point it at a Streamable HTTP endpoint, or target "opencodev1" (OpenCode 1.x falls back to SSE).`,
      );
    }
  }
}

function convertToOpencodeFormat(
  mcpServers: McpServers,
  existingMcp: Record<string, OpencodeMcpServer>,
  configShape: OpencodeMcpConfigShape,
  logger?: Logger,
): {
  mcp: Record<string, OpencodeMcpServer>;
  tools: Record<string, boolean>;
} {
  const tools: Record<string, boolean> = {};

  const mcp = Object.fromEntries(
    Object.entries(mcpServers)
      .map(([serverName, serverConfig]) => {
        const converted = convertServerToOpencodeFormat(
          serverName,
          serverConfig,
          existingMcp[serverName],
          configShape,
          logger,
        );

        // Collected whether or not an entry is written: the `tools` map is
        // keyed by server name and reaches servers `mcp` does not list, so a
        // filter turning off a dangerous tool is not this entry's to take away.
        if (serverConfig.enabledTools) {
          for (const tool of serverConfig.enabledTools) {
            const key = opencodeMcpToolPermissionKey(serverName, tool);
            // Different server/tool names can sanitize to the same key. An
            // existing deny must survive a later allow, regardless of order.
            tools[key] = tools[key] !== false;
          }
        }
        if (serverConfig.disabledTools) {
          for (const tool of serverConfig.disabledTools) {
            tools[opencodeMcpToolPermissionKey(serverName, tool)] = false;
          }
        }
        return converted === null ? null : ([serverName, converted] as const);
      })
      .filter((entry) => entry !== null),
  );

  return { mcp, tools };
}

/**
 * Copy each key of `existingTools` that is a bare sanitized `<server>_` prefix
 * of one of `serverNames` into `tools`, unless a generated filter already
 * writes the same key or another listed server owns it (`a_b_` is tool `b_` of
 * server `a` when `a` is listed too). An owned key is the rulesync config's to
 * write, so carrying it over would keep a filter the user removed. Mutates
 * `tools` in place.
 */
function preserveBareOpencodeMcpServerPrefixKeys({
  tools,
  existingTools,
  serverNames,
}: {
  tools: Record<string, boolean>;
  existingTools: Record<string, boolean> | undefined;
  serverNames: readonly string[];
}): void {
  for (const [key, enabled] of Object.entries(existingTools ?? {})) {
    if (
      !Object.hasOwn(tools, key) &&
      isBareOpencodeMcpServerPrefix({ key, serverNames }) &&
      !findOpencodeToolOwner({ key, serverNames })
    ) {
      tools[key] = enabled;
    }
  }
}

/**
 * When the existing file does not pass the schema, its `tools` map cannot be
 * read, so a bare `<server>_` key in it is not carried over. Say so rather
 * than lift the deny it may hold without a word.
 */
function warnAboutUnreadableBareOpencodeMcpServerPrefixKeys({
  existingJson,
  serverNames,
  logger,
}: {
  existingJson: unknown;
  serverNames: readonly string[];
  logger?: Logger;
}): void {
  const rawTools = isRecord(existingJson) ? existingJson.tools : undefined;
  if (!isRecord(rawTools)) {
    return;
  }
  // Same selection as preserveBareOpencodeMcpServerPrefixKeys: an owned key is
  // never carried over, so it is not worth a warning either.
  const bareKeys = Object.keys(rawTools).filter(
    (key) =>
      isBareOpencodeMcpServerPrefix({ key, serverNames }) &&
      !findOpencodeToolOwner({ key, serverNames }),
  );
  if (bareKeys.length > 0) {
    logger?.warn(
      `OpenCode MCP: the existing config does not match the expected schema, so the bare server-prefix ` +
        `tool ${bareKeys.length === 1 ? "key" : "keys"} ${bareKeys.map(quoteValueForWarning).join(", ")} ` +
        `${bareKeys.length === 1 ? "is" : "are"} not kept in "tools".`,
    );
  }
}

/**
 * The `mcp` key shape `generate` writes: OpenCode V1's flat `mcp.<name>` map
 * with `enabled` (the default, which both 1.x and 2.x read), or OpenCode V2's
 * `mcp.servers.<name>` envelope with `disabled`.
 * https://opencode.ai/v2/docs/mcp-servers/
 */
type OpencodeMcpConfigShape = "v1" | "v2";

const OpencodeMcpFeatureOptionsSchema = v.looseObject({
  configShape: v.optional(v.picklist(["v1", "v2"])),
});

export class OpencodeMcp extends ToolMcp {
  /** Directory layout; OpenCode forks (MiMo Code) override it. */
  protected static readonly layout: OpencodeLayout = OPENCODE_LAYOUT;

  /**
   * Per-server keys a fork's MCP schema adds on top of OpenCode's. On generate
   * each one a canonical server carries is copied verbatim onto that server's
   * local or remote entry, as `timeout` and `oauth` are. OpenCode adds none.
   */
  protected static readonly extraPassthroughServerFields: readonly string[] = [];

  /**
   * Extra global `instructions` prefixes rulesync owns because earlier releases
   * wrote them: OpenCode entries were once spelled relative to the global
   * config directory (`memories/<rule>.md`), which OpenCode never resolves
   * inside a project. Forks that never wrote that spelling override this so a
   * user's own `memories/...` entry is left alone.
   */
  protected static readonly legacyGlobalInstructionPrefixes: readonly string[] = ["memories/"];

  private readonly json: OpencodeConfig;

  /**
   * With a `logger`, the V2 values that lowering the content drops are warned
   * about (see {@link OpencodeMcp.lowerConfig}); `fromFile` passes one so the
   * warnings come from the lowering that builds the parsed view rather than
   * from an extra pass of their own. (`validate()`, which the parent
   * constructor calls before this view exists, lowers separately and silently.)
   */
  constructor({ logger, ...params }: ToolMcpParams & { logger?: Logger }) {
    super(params);
    this.json = v.parse(
      OpencodeConfigSchema,
      (this.constructor as typeof OpencodeMcp).lowerConfig(
        parseJsonc(this.fileContent || "{}"),
        logger,
      ),
    );
  }

  /**
   * Lowers the OpenCode V2 `mcp` spellings of a parsed config for a layout
   * that reads them (see {@link lowerOpencodeV2Mcp}), so every reader — import,
   * the toggle lookup on generate, and the rules feature's `instructions`
   * write to the same file — accepts a V2-shaped `mcp`. Only the parsed view
   * is lowered; content written back keeps whatever `mcp` a feature that does
   * not own the key found there. With a `logger`, each V2 value the lowering
   * drops is warned about.
   */
  protected static lowerConfig(json: unknown, logger?: Logger): unknown {
    if (!this.layout.readsV2ConfigSpellings || !isRecord(json) || json.mcp === undefined) {
      return json;
    }
    return {
      ...json,
      mcp: lowerOpencodeV2Mcp(json.mcp, (path, reason) => {
        // Quoted, not interpolated: a server name in a repository's config
        // could carry control characters or bidirectional overrides.
        const quoted = quoteValueForWarning(path);
        logger?.warn(
          reason === "conflict"
            ? `OpenCode MCP: ${quoted} conflicts with a V1 value that takes precedence ` +
                '(the flat "mcp" entry of the same name, or "enabled"), so it is dropped on import.'
            : `OpenCode MCP: ${quoted} has no Rulesync equivalent, so it is dropped on import.`,
        );
      }),
    };
  }

  getJson(): OpencodeConfig {
    return this.json;
  }

  /**
   * Reads the `configShape` option of the target's `mcp` feature options
   * (`targets.opencode.mcp.configShape`). It defaults to the layout's config
   * version: the V2 envelope for OpenCode 2.x, the flat V1 map otherwise.
   * Only a layout that reads the V2 spellings back can be given the V2 shape.
   */
  protected static resolveConfigShape(options?: FeatureOptions): OpencodeMcpConfigShape {
    const defaultShape = this.layout.configVersion;
    if (!options) {
      return defaultShape;
    }
    const parsed = v.safeParse(OpencodeMcpFeatureOptionsSchema, options);
    if (!parsed.success) {
      throw new Error(
        `Invalid options for the ${this.layout.toolTarget} mcp feature: \`configShape\` must be either "v1" or "v2".`,
      );
    }
    const configShape = parsed.data.configShape ?? defaultShape;
    if (configShape === "v2" && !this.layout.readsV2ConfigSpellings) {
      throw new Error(
        `Invalid options for the ${this.layout.toolTarget} mcp feature: \`configShape: "v2"\` is supported only for OpenCode.`,
      );
    }
    return configShape;
  }

  /**
   * opencode.json may contain other settings, so it should not be deleted.
   */
  override isDeletable(): boolean {
    return false;
  }

  static getSettablePaths({ global }: { global?: boolean } = {}): ToolMcpSettablePaths {
    return {
      relativeDirPath: global ? this.layout.globalDir : this.layout.configDir,
      relativeFilePath: this.layout.jsonFileName,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromFileParams): Promise<OpencodeMcp> {
    const basePaths = this.getSettablePaths({ global });
    const jsonDir = join(outputRoot, basePaths.relativeDirPath);

    let fileContent: string | null = null;
    let relativeFilePath = this.layout.jsoncFileName;

    const jsoncPath = join(jsonDir, this.layout.jsoncFileName);
    const jsonPath = join(jsonDir, this.layout.jsonFileName);

    // Always try JSONC first (preferred format), then fall back to JSON
    fileContent = await readFileContentOrNull(jsoncPath);
    if (!fileContent) {
      fileContent = await readFileContentOrNull(jsonPath);
      if (fileContent) {
        relativeFilePath = this.layout.jsonFileName;
      }
    }

    // OpenCode merges `.opencode/opencode.json(c)` over the root config, so
    // their servers are imported too, each file lowered on its own first.
    const overlays = await readOpencodeDotDirConfigLayers({
      outputRoot,
      global,
      layout: this.layout,
    });
    // Strict, so a malformed file is not imported as if it had no servers. A
    // root file with nothing in it must not hide the servers of the overlays.
    const isRootBlank = fileContent !== null && stripComments(fileContent).trim() === "";
    const rootConfig =
      isRootBlank && overlays.length > 0 ? {} : parseJsoncStrict(fileContent ?? '{"mcp":{}}');
    const json =
      overlays.length === 0
        ? rootConfig
        : [rootConfig, ...overlays.map(({ config }) => config)]
            .map((layer: unknown) => this.lowerConfig(layer, logger))
            .reduce(mergeOpencodeConfigValues);
    const newJson = isRecord(json) ? { ...json, mcp: json.mcp ?? {} } : { mcp: {} };

    return new this({
      outputRoot,
      relativeDirPath: basePaths.relativeDirPath,
      relativeFilePath,
      fileContent: JSON.stringify(newJson, null, 2),
      validate,
      logger,
    });
  }

  static async fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    global = false,
    logger,
    featureOptions,
  }: ToolMcpFromRulesyncMcpParams): Promise<OpencodeMcp> {
    const configShape = this.resolveConfigShape(featureOptions);
    const basePaths = this.getSettablePaths({ global });
    const jsonDir = join(outputRoot, basePaths.relativeDirPath);

    let fileContent: string | null = null;
    let relativeFilePath = this.layout.jsoncFileName;

    const jsoncPath = join(jsonDir, this.layout.jsoncFileName);
    const jsonPath = join(jsonDir, this.layout.jsonFileName);

    // Try JSONC first (preferred format), then fall back to JSON
    fileContent = await readFileContentOrNull(jsoncPath);
    if (!fileContent) {
      fileContent = await readFileContentOrNull(jsonPath);
      if (fileContent) {
        relativeFilePath = this.layout.jsonFileName;
      }
    }

    const mcpServers = skipServersWithEmptyEnabledTools({
      mcpServers: rulesyncMcp.getMcpServers(),
      toolName: "OpenCode",
      logger,
    });
    const transformedServers = convertEnvVarRefsToToolFormat({
      mcpServers,
      replacement: "{env:$1}",
    });
    // The toggle a transport-less server needs may already be in the file; read
    // it so a server the user disabled in another config layer is not switched
    // back on by rewriting the whole `mcp` key without it.
    // A toggle under the V2 `mcp.servers` envelope counts too.
    const existingJson: unknown = parseJsonc(fileContent || "{}");
    const existingMcp = v.safeParse(OpencodeConfigSchema, this.lowerConfig(existingJson));
    const existingRawMcp = isRecord(existingJson) ? existingJson.mcp : undefined;
    if (configShape === "v1" && this.layout.readsV2ConfigSpellings) {
      const containers = findOpencodeV2McpContainers(existingRawMcp);
      if (containers.length > 0) {
        logger?.warn(
          `OpenCode MCP: the whole "mcp" key is rewritten in the flat V1 shape, so ` +
            `${containers.map(quoteValueForWarning).join(" and ")} ` +
            `${containers.length === 1 ? "is" : "are"} not kept.`,
        );
      }
    }
    const { mcp: convertedMcp, tools: mcpTools } = convertToOpencodeFormat(
      transformedServers,
      (existingMcp.success ? existingMcp.data.mcp : undefined) ?? {},
      configShape,
      logger,
    );
    this.copyExtraPassthroughServerFields({ convertedMcp, mcpServers: transformedServers });
    // A bare `<server>_` key is left out on import (see
    // isBareOpencodeMcpServerPrefix), so nothing in the rulesync config writes
    // it back. Carry it over from the file instead: rewriting `tools` without
    // it would silently lift a deny another config layer's server relies on.
    if (existingMcp.success) {
      preserveBareOpencodeMcpServerPrefixKeys({
        tools: mcpTools,
        existingTools: existingMcp.data.tools,
        serverNames: Object.keys(transformedServers),
      });
    } else {
      warnAboutUnreadableBareOpencodeMcpServerPrefixKeys({
        existingJson: this.lowerConfig(existingJson),
        serverNames: Object.keys(transformedServers),
        logger,
      });
    }
    if (this.layout.configVersion === "v2") {
      warnAboutOpencodeV2SseServers({ mcpServers: transformedServers, convertedMcp, logger });
    }
    const generatedServers = undefinedWhenEmpty(convertedMcp);
    const generatedMcp =
      configShape === "v2"
        ? this.toV2Mcp({ servers: convertedMcp, existingRawMcp })
        : generatedServers;
    const generatedTools = Object.keys(mcpTools).length > 0 ? mcpTools : undefined;
    warnOpencodeDotDirOverrides({
      // Overlays are compared in their lowered (flat) form, so the flat
      // server map is what is checked in either shape.
      generated: { mcp: generatedServers, tools: generatedTools },
      overlays: (
        await readOpencodeDotDirConfigLayers({ outputRoot, global, layout: this.layout })
      ).map((overlay) => {
        const lowered = this.lowerConfig(overlay.config);
        return { ...overlay, config: isRecord(lowered) ? lowered : {} };
      }),
      rootFileName: relativeFilePath,
      logger,
    });

    return new this({
      outputRoot,
      relativeDirPath: basePaths.relativeDirPath,
      relativeFilePath,
      // Keyed by the base settable paths: a resolved `.jsonc` twin shares the
      // `.json` ownership declaration. `mcp` is retracted when no server is
      // left, and `tools` when the generated servers carry no tool filters.
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(basePaths),
        feature: "mcp",
        existingContent: fileContent ?? "",
        patch: { mcp: generatedMcp, tools: generatedTools },
        filePath: join(jsonDir, relativeFilePath),
        logger,
      }),
      validate,
    });
  }

  /**
   * Copies {@link OpencodeMcp.extraPassthroughServerFields} from each canonical
   * server onto its generated transport entry. A toggle entry is left alone:
   * it has no transport for these keys to configure.
   */
  private static copyExtraPassthroughServerFields({
    convertedMcp,
    mcpServers,
  }: {
    convertedMcp: Record<string, OpencodeMcpServer>;
    mcpServers: McpServers;
  }): void {
    if (this.extraPassthroughServerFields.length === 0) {
      return;
    }
    for (const [serverName, entry] of Object.entries(convertedMcp)) {
      const source = Object.hasOwn(mcpServers, serverName) ? mcpServers[serverName] : undefined;
      if (source === undefined || !isOpencodeTransportServer(entry)) {
        continue;
      }
      const sourceRecord = source as Record<string, unknown>;
      const entryRecord = entry as Record<string, unknown>;
      for (const key of this.extraPassthroughServerFields) {
        if (sourceRecord[key] !== undefined) {
          entryRecord[key] = sourceRecord[key];
        }
      }
    }
  }

  /**
   * Builds the V2 `mcp` value: each server raised to the V2 spelling under the
   * `mcp.servers` envelope, keeping what the existing file has that Rulesync
   * cannot express (see {@link raiseOpencodeServerToV2}), plus the existing
   * global `mcp.timeout`, which has no canonical counterpart.
   */
  private static toV2Mcp({
    servers,
    existingRawMcp,
  }: {
    servers: Record<string, OpencodeMcpServer>;
    existingRawMcp: unknown;
  }): Record<string, unknown> | undefined {
    const v2Servers: Record<string, unknown> = {};
    for (const [name, server] of Object.entries(servers)) {
      Object.defineProperty(v2Servers, name, {
        value: raiseOpencodeServerToV2(server, getOpencodeMcpServerEntry(existingRawMcp, name)),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    const globalTimeout = getOpencodeV2GlobalMcpTimeout(existingRawMcp);
    const hasServers = Object.keys(v2Servers).length > 0;
    if (!hasServers && globalTimeout === undefined) {
      return undefined;
    }
    return {
      ...(globalTimeout !== undefined && { timeout: globalTimeout }),
      ...(hasServers && { servers: v2Servers }),
    };
  }

  /**
   * Register additional instruction file paths into the shared opencode config
   * (`opencode.json` / `opencode.jsonc`) under the `instructions` key.
   *
   * OpenCode auto-loads only the root `AGENTS.md` plus any files explicitly
   * listed in the `instructions` array of `opencode.json`; it does NOT
   * auto-discover a rules directory. rulesync writes non-root OpenCode rules to
   * `.opencode/memories/`, so those files must be registered here or they are
   * silently ignored. The root `AGENTS.md` is auto-loaded and must NOT be
   * registered. This merge is non-destructive: existing keys (notably
   * `mcp`/`tools`/`permission`/`$schema`) are preserved, and the resulting
   * `instructions` list is deduped and sorted for stable output.
   *
   * @see https://opencode.ai/docs/rules/
   * @see https://opencode.ai/docs/config/
   */
  static async fromInstructions({
    outputRoot = process.cwd(),
    instructions,
    validate = true,
    global = false,
    logger,
  }: {
    outputRoot?: string;
    instructions: string[];
    validate?: boolean;
    global?: boolean;
    logger?: Logger;
  }): Promise<OpencodeMcp | null> {
    const basePaths = this.getSettablePaths({ global });
    const jsonDir = join(outputRoot, basePaths.relativeDirPath);

    // At project scope a relative entry is searched from the workspace up to
    // the project root, where the rules live, so paths pass through. At global
    // scope a relative entry would also be searched inside the current project
    // (it resolves against the global config dir only outside any project), so
    // global rules are written home-rooted (`~/.config/opencode/...`).
    const configDirPrefix = `${toPosixPath(basePaths.relativeDirPath).replace(/\/+$/, "")}/`;
    const normalizedInstructions = instructions.map((path) =>
      global && path.startsWith(configDirPrefix) ? this.toGlobalInstructionEntry({ path }) : path,
    );

    let fileContent: string | null = null;
    let relativeFilePath = this.layout.jsoncFileName;

    const jsoncPath = join(jsonDir, this.layout.jsoncFileName);
    const jsonPath = join(jsonDir, this.layout.jsonFileName);

    // Prefer opencode.jsonc, fall back to opencode.json, mirroring fromRulesyncMcp.
    fileContent = await readFileContentOrNull(jsoncPath);
    if (!fileContent) {
      fileContent = await readFileContentOrNull(jsonPath);
      if (fileContent) {
        relativeFilePath = this.layout.jsonFileName;
      }
    }

    // Nothing to register and nothing to clean up: do not create the shared
    // config just to hold an empty payload.
    if (instructions.length === 0 && fileContent === null) {
      return null;
    }

    const json = fileContent ? parseJsonc(fileContent) : {};
    const existingInstructions: string[] = Array.isArray(json.instructions)
      ? json.instructions.filter((entry: unknown): entry is string => typeof entry === "string")
      : [];

    // rulesync owns the entries that point under its managed rules directory:
    // that subset is rebuilt from the current generate, so an entry registered
    // for a since-deleted rule does not accumulate forever. At global scope the
    // spellings earlier releases wrote are owned too, so they are replaced
    // instead of left as dead or duplicate entries. Entries outside the
    // managed directory are the user's and pass through verbatim.
    const managedPrefixes = global
      ? [
          this.toGlobalInstructionEntry({ path: `${configDirPrefix}memories/` }),
          `${configDirPrefix}memories/`,
          ...this.legacyGlobalInstructionPrefixes,
        ]
      : [`${toPosixPath(this.layout.dir)}/memories/`];
    const preservedInstructions = existingInstructions.filter((entry) => {
      const normalized = toPosixPath(entry).replace(/^\.\//, "");
      return !managedPrefixes.some((prefix) => normalized.startsWith(prefix));
    });

    const mergedInstructions = Array.from(
      new Set([...preservedInstructions, ...normalizedInstructions]),
    ).toSorted();

    return new this({
      outputRoot,
      relativeDirPath: basePaths.relativeDirPath,
      relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(basePaths),
        feature: "rules",
        existingContent: fileContent ?? "",
        // An emptied list retracts the key rather than writing `[]`.
        patch: { instructions: mergedInstructions.length > 0 ? mergedInstructions : undefined },
        filePath: join(jsonDir, relativeFilePath),
        logger,
      }),
      validate,
    });
  }

  /**
   * Spells a global rule path (relative to the home directory, under the
   * global config directory) as an `instructions` entry. OpenCode searches a
   * relative entry from the workspace up to the project root whenever it runs
   * inside a project (it falls back to the global config directory only
   * outside one), so the entry is written `~/`-rooted, which OpenCode expands
   * to the home directory in both generations.
   *
   * @see https://opencode.ai/docs/rules/
   * @see https://github.com/anomalyco/opencode/blob/dev/packages/core/src/config/plugin/instruction.ts
   */
  protected static toGlobalInstructionEntry({ path }: { path: string }): string {
    return `~/${path}`;
  }

  toRulesyncMcp(): RulesyncMcp {
    const convertedMcpServers = convertFromOpencodeFormat(
      this.json.mcp ?? {},
      this.json.tools,
      // OpenCode 2.x connects a `remote` server over Streamable HTTP only.
      (this.constructor as typeof OpencodeMcp).layout.configVersion === "v2" ? "http" : "sse",
    );
    const transformedServers = convertEnvVarRefsFromToolFormat({
      mcpServers: convertedMcpServers,
      pattern: BRACE_ENV_VAR_PATTERN,
    });
    // A transport-less server is an OpenCode idea — a filter for a server
    // another config layer defines — so it goes in the block only OpenCode
    // reads rather than into the shared map every other tool writes out.
    const { shared, toolOnly } = splitMcpServersByTransport(transformedServers);
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify(
        {
          mcpServers: shared,
          ...(Object.keys(toolOnly).length > 0 && {
            [(this.constructor as typeof OpencodeMcp).layout.toolTarget]: { mcpServers: toolOnly },
          }),
        },
        null,
        2,
      ),
    });
  }

  validate(): ValidationResult {
    // Parse fileContent directly since this.json may not be initialized yet
    // when validate() is called from parent constructor
    // Strict JSONC rather than JSON: `opencode.json`/`opencode.jsonc` may
    // carry the user's comments, which the gateway preserves on write-back.
    const json = parseJsoncStrict(this.fileContent || "{}");
    const result = v.safeParse(
      OpencodeConfigSchema,
      (this.constructor as typeof OpencodeMcp).lowerConfig(json),
    );
    if (!result.success) {
      return { success: false, error: result.error };
    }
    return { success: true, error: null };
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): OpencodeMcp {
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
