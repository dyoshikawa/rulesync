import { join } from "node:path";

import {
  KIMI_CODE_CONFIG_FILE_NAME,
  KIMI_CODE_MCP_FILE_NAME,
} from "../../constants/kimi-code-paths.js";
import {
  RULESYNC_MCP_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import type { ValidationResult } from "../../types/ai-file.js";
import { isMcpServers, type McpServers } from "../../types/mcp.js";
import { ToolFile } from "../../types/tool-file.js";
import { readFileContentOrNull } from "../../utils/file.js";
import {
  getKimiCodeConfigSharedFileKey,
  getKimiCodeRelativeDirPath,
  getKimiCodeSharedConfigWritePaths,
  getKimiCodeRulesyncOutputRoot,
} from "../../utils/kimi-code.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { isRecord } from "../../utils/type-guards.js";
import { applySharedConfigPatch, parseSharedConfig } from "../shared/shared-config-gateway.js";
import { parseMcpJsonOrThrow } from "./mcp-json-config.js";
import { declaresNoTransport, splitMcpServersByTransport } from "./mcp-transport.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  type ToolMcpForDeletionParams,
  type ToolMcpFromFileParams,
  type ToolMcpFromRulesyncMcpParams,
  type ToolMcpParams,
  type ToolMcpSettablePaths,
} from "./tool-mcp.js";

function normalizeKimiCodeTransport({
  transport,
  hasCommand,
}: {
  transport: unknown;
  hasCommand: boolean;
}): "stdio" | "http" | "sse" {
  if (transport === "local" || transport === "stdio") {
    return "stdio";
  }
  if (transport === "sse") {
    return "sse";
  }
  if (transport === "http" || transport === "streamable-http") {
    return "http";
  }
  return hasCommand ? "stdio" : "http";
}

/**
 * The only `executor` value every current Kimi Code release accepts on a stdio
 * server. 2.2.0 removed the never-implemented `kaos` option and narrowed the
 * schema to `z.enum(['local'])`, so 2.2.0 through 2.4.x fail validation on any
 * other value when they load `mcp.json`. 2.5.0 widened the enum back to
 * `'local' | 'kaos'`, but `kaos` is still undocumented and would break the
 * older releases, so it keeps being dropped.
 * @see https://github.com/MoonshotAI/kimi-code/pull/4184
 * @see https://github.com/MoonshotAI/kimi-code/pull/4062
 */
const KIMI_CODE_MCP_EXECUTOR = "local";

/** Remove, with a warning, an `executor` value Kimi Code would reject. Mutates `server`. */
function dropUnsupportedKimiCodeExecutor({
  name,
  server,
  logger,
}: {
  name: string;
  server: Record<string, unknown>;
  logger?: Logger;
}): void {
  if (server.executor === undefined || server.executor === KIMI_CODE_MCP_EXECUTOR) {
    return;
  }
  warnWithFallback(
    logger,
    `Kimi Code MCP: dropping executor ${JSON.stringify(server.executor)} from "${name}" because Kimi Code 2.2.0 through 2.4.x accept only "${KIMI_CODE_MCP_EXECUTOR}".`,
  );
  delete server.executor;
}

/**
 * Remove, with a warning, an `environment_id` Kimi Code cannot use. Kimi Code
 * 2.5.0 added it to stdio servers only, as a non-empty string naming an
 * `[environments.<id>]` entry of `config.toml`; an empty or non-string value
 * fails Kimi's validation. Mutates `server`.
 * @see https://github.com/MoonshotAI/kimi-code/pull/4062
 */
function dropUnsupportedKimiCodeEnvironmentId({
  name,
  server,
  isStdio,
  logger,
}: {
  name: string;
  server: Record<string, unknown>;
  isStdio: boolean;
  logger?: Logger;
}): void {
  const environmentId = server.environment_id;
  if (environmentId === undefined) {
    return;
  }
  if (!isStdio) {
    warnWithFallback(
      logger,
      `Kimi Code MCP: dropping environment_id from "${name}" because Kimi Code only accepts it on stdio servers.`,
    );
    delete server.environment_id;
    return;
  }
  if (typeof environmentId !== "string" || environmentId.length === 0) {
    warnWithFallback(
      logger,
      `Kimi Code MCP: dropping environment_id ${JSON.stringify(environmentId)} from "${name}" because Kimi Code requires a non-empty string.`,
    );
    delete server.environment_id;
  }
}

/**
 * The only keys Kimi Code 2.9.0+ accepts on a project-level `mcp.json` entry
 * without connection fields (`command`, `url`, `transport`). Such a partial
 * override reuses the connection settings of the same-named user-level server;
 * Kimi rejects credential fields (`env`, `headers`) on it, and releases before
 * 2.9.0 reject the connection-less entry altogether.
 * @see https://github.com/MoonshotAI/kimi-code/pull/5555
 * @see https://moonshotai.github.io/kimi-code/en/customization/mcp.html
 */
const KIMI_CODE_PARTIAL_OVERRIDE_KEYS = [
  "enabled",
  "deferred",
  "enabledTools",
  "disabledTools",
] as const;

/**
 * The override keys copied as-is from a canonical server. Kimi's `enabled` is
 * derived from canonical `disabled` only: canonical `enabled` is rulesync's
 * generation filter, not a tool setting, so it is never copied.
 */
const KIMI_CODE_PARTIAL_OVERRIDE_COPIED_KEYS = [
  "deferred",
  "enabledTools",
  "disabledTools",
] as const;

/**
 * Convert a canonical server without connection fields into Kimi's partial
 * project override, keeping only the override keys. Kimi's `enabled` comes
 * from canonical `disabled` alone; canonical `enabled` (rulesync's generation
 * filter, normally stripped by `getMcpServers()`) is ignored. Returns `null`
 * when nothing is left to override.
 */
function toKimiCodePartialOverride({
  name,
  server,
  logger,
}: {
  name: string;
  server: McpServers[string];
  logger?: Logger;
}): Record<string, unknown> | null {
  const converted: Record<string, unknown> = {};
  for (const field of KIMI_CODE_PARTIAL_OVERRIDE_COPIED_KEYS) {
    if (server[field] !== undefined) {
      converted[field] = server[field];
    }
  }
  if (typeof server.disabled === "boolean") {
    converted.enabled = !server.disabled;
  }
  if (Object.keys(converted).length === 0) {
    logger?.warn(
      `Kimi Code MCP: skipping "${name}" because it has neither connection fields nor override keys (${KIMI_CODE_PARTIAL_OVERRIDE_KEYS.join(", ")}).`,
    );
    return null;
  }
  const dropped = Object.keys(server).filter(
    (key) =>
      key !== "disabled" &&
      key !== "enabled" &&
      !(KIMI_CODE_PARTIAL_OVERRIDE_COPIED_KEYS as readonly string[]).includes(key) &&
      server[key] !== undefined,
  );
  if (dropped.length > 0) {
    logger?.warn(
      `Kimi Code MCP: dropping ${dropped.join(", ")} from the partial override "${name}" because Kimi Code accepts only ${KIMI_CODE_PARTIAL_OVERRIDE_KEYS.join(", ")} on an entry without connection fields.`,
    );
  }
  return converted;
}

/** A server without connection fields: a partial override, or skipped with a warning. */
function toKimiCodeConnectionlessServer({
  name,
  server,
  allowPartialOverride,
  logger,
}: {
  name: string;
  server: McpServers[string];
  allowPartialOverride: boolean;
  logger?: Logger;
}): Record<string, unknown> | null {
  if (allowPartialOverride) {
    return toKimiCodePartialOverride({ name, server, logger });
  }
  logger?.warn(
    `Kimi Code MCP: skipping "${name}" because it has no command or url; an entry without connection fields is only accepted as a partial override in a project-level mcp.json.`,
  );
  return null;
}

function toKimiCodeServer({
  name,
  server,
  allowPartialOverride,
  logger,
}: {
  name: string;
  server: McpServers[string];
  allowPartialOverride: boolean;
  logger?: Logger;
}): Record<string, unknown> | null {
  const transport = server.transport ?? server.type;
  if (transport === "ws") {
    logger?.warn(`Kimi Code MCP: skipping "${name}" because WebSocket transport is unsupported.`);
    return null;
  }

  if (declaresNoTransport(server)) {
    return toKimiCodeConnectionlessServer({ name, server, allowPartialOverride, logger });
  }

  const command = server.command;
  const normalizedCommand = Array.isArray(command) ? command[0] : command;
  const commandArgs = Array.isArray(command) ? command.slice(1) : [];
  const args = [...commandArgs, ...(server.args ?? [])];
  const url = server.httpUrl ?? server.url;
  const normalizedTransport = normalizeKimiCodeTransport({
    transport,
    hasCommand: normalizedCommand !== undefined,
  });
  if (
    (normalizedTransport === "stdio" && !normalizedCommand) ||
    (normalizedTransport !== "stdio" && !url)
  ) {
    logger?.warn(
      `Kimi Code MCP: skipping "${name}" because its ${normalizedTransport} configuration is incomplete.`,
    );
    return null;
  }

  const converted: Record<string, unknown> = {
    transport: normalizedTransport,
    ...(normalizedCommand && { command: normalizedCommand }),
    ...(args.length > 0 && { args }),
    ...(url && { url }),
  };
  // Kimi's documented per-server keys beyond the transport itself. `deferred`
  // (0.43.0) keeps the server's tools out of the top-level tool list until the
  // model loads them on demand; since 2.9.0 it falls back to `[mcp]
  // default_deferred`, which now defaults to `true`, so `deferred: false` is
  // what puts a server's tools inline. `environment_id` (2.5.0) starts a stdio server
  // inside a remote environment declared under `[environments.<id>]`.
  // `executor` and `runtime_id` are undocumented stdio keys: `runtime_id` is
  // accepted by 2.2.0 through 2.4.x and silently stripped by 2.5.0+, which
  // replaced it with `environment_id`; it is passed through unchanged for the
  // older releases.
  // https://moonshotai.github.io/kimi-code/en/customization/mcp.html
  // https://github.com/MoonshotAI/kimi-code/blob/%40moonshot-ai/kimi-code%402.5.2/packages/agent-core-v2/src/mcpCore/config-schema.ts
  for (const field of [
    "env",
    "cwd",
    "environment_id",
    "executor",
    "runtime_id",
    "headers",
    "bearerTokenEnvVar",
    "enabled",
    "deferred",
    "startupTimeoutMs",
    "toolTimeoutMs",
    "enabledTools",
    "disabledTools",
  ]) {
    if (server[field] !== undefined) {
      converted[field] = server[field];
    }
  }
  dropUnsupportedKimiCodeExecutor({ name, server: converted, logger });
  dropUnsupportedKimiCodeEnvironmentId({
    name,
    server: converted,
    isStdio: normalizedTransport === "stdio",
    logger,
  });
  if (server.disabled === true) {
    converted.enabled = false;
  }
  return converted;
}

export function toKimiCodeServers({
  servers,
  allowPartialOverrides = false,
  logger,
}: {
  servers: McpServers;
  /**
   * Emit a server without connection fields as a partial override (Kimi Code
   * 2.9.0). Only a project-level `mcp.json` has a user-level server to reuse;
   * everywhere else such an entry is skipped with a warning.
   */
  allowPartialOverrides?: boolean;
  logger?: Logger;
}): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  for (const [name, server] of Object.entries(servers)) {
    const converted = toKimiCodeServer({
      name,
      server,
      allowPartialOverride: allowPartialOverrides,
      logger,
    });
    if (converted) {
      result[name] = converted;
    }
  }
  return result;
}

export function fromKimiCodeServers({
  servers,
  logger,
}: {
  servers: McpServers;
  logger?: Logger;
}): McpServers {
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => {
      const { transport, enabled, ...rest } = server;
      if (declaresNoTransport(server)) {
        // A partial project override (Kimi Code 2.9.0). Keep an explicit
        // `enabled: true` as `disabled: false`: here it re-enables a user-level
        // server, so dropping it as the default would change behavior.
        return [
          name,
          {
            ...rest,
            ...(typeof enabled === "boolean" && { disabled: !enabled }),
          },
        ];
      }
      dropUnsupportedKimiCodeExecutor({ name, server: rest, logger });
      const type =
        transport === "stdio" || transport === "sse" || transport === "http"
          ? transport
          : undefined;
      dropUnsupportedKimiCodeEnvironmentId({
        name,
        server: rest,
        isStdio:
          normalizeKimiCodeTransport({ transport, hasCommand: rest.command !== undefined }) ===
          "stdio",
        logger,
      });
      return [
        name,
        {
          ...rest,
          ...(type && { type }),
          ...(enabled === false && { disabled: true }),
        },
      ];
    }),
  );
}

/**
 * Kimi Code MCP configuration.
 *
 * Both project and user scope use `.kimi-code/mcp.json`, resolved against the
 * project root or home directory respectively.
 *
 * @see https://moonshotai.github.io/kimi-code/en/customization/mcp.html
 */

/** Kimi's `[mcp]` global defaults, in rulesync's camelCase spelling. */
type KimiCodeMcpDefaults = {
  startupTimeoutMs?: number;
  /**
   * `[mcp] startup_wait_ms` (Kimi Code 2.9.0): how long session startup waits
   * for the initial MCP discovery before going on with the tools already
   * available (default 2000, `0` skips the wait). Slower servers keep
   * connecting in the background.
   * @see https://github.com/MoonshotAI/kimi-code/pull/5433
   * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#mcp
   */
  startupWaitMs?: number;
  toolTimeoutMs?: number;
  /**
   * `[mcp] max_stdio_message_bytes` (Kimi Code 2.10.1): the largest single
   * newline-delimited message a stdio MCP server may send (default 32 MiB). A
   * larger message, or an unterminated stream past the cap, closes the
   * connection and stops the server; at startup the server is marked `failed`
   * without a retry. Applies to new connections.
   * @see https://github.com/MoonshotAI/kimi-code/pull/5854
   * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#mcp
   */
  maxStdioMessageBytes?: number;
  /**
   * `[mcp] default_deferred` (Kimi Code 2.3.0): load every server's tools on
   * demand unless the server sets `deferred: false` in `mcp.json`. Kimi Code
   * 2.9.0 changed its default from `false` to `true`, so on-demand loading is
   * now the default and `false` restores inline tools. Takes
   * effect when the model declares `dynamically_loaded_tools` (official models
   * do); Kimi Code 2.3.0 through 2.7.x also needed the experimental
   * `tool-select` flag, which 2.8.0 removed. Captured when a server connects
   * (a change applies after reconnect or restart).
   * @see https://github.com/MoonshotAI/kimi-code/pull/4210
   * @see https://github.com/MoonshotAI/kimi-code/pull/5237
   * @see https://moonshotai.github.io/kimi-code/en/customization/mcp.html
   */
  defaultDeferred?: boolean;
  /**
   * `[mcp] reconnect_initial_delay_ms` / `reconnect_max_delay_ms` (Kimi Code
   * 2.4.0): the first delay and the cap of the exponential backoff with which
   * Kimi automatically reconnects a workspace-level MCP server that failed to
   * connect or dropped unexpectedly. Kimi's defaults are 5000 and 300000.
   * @see https://github.com/MoonshotAI/kimi-code/pull/4283
   * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#mcp
   */
  reconnectInitialDelayMs?: number;
  reconnectMaxDelayMs?: number;
};

type KimiCodeMcpExtraParams = {
  configDefaults?: KimiCodeMcpDefaults;
  /** Kept for the synchronous `toRulesyncMcp`, which warns about dropped keys. */
  logger?: Logger;
};

/** Path of the shared user `config.toml`, relative to the output root. */
function kimiCodeConfigRelativePath(): { relativeDirPath: string; relativeFilePath: string } {
  return {
    relativeDirPath: getKimiCodeRelativeDirPath({ global: true }),
    relativeFilePath: KIMI_CODE_CONFIG_FILE_NAME,
  };
}

type KimiCodeConfigRead =
  | { readonly parsed: true; readonly content: string; readonly mcp: Record<string, unknown> }
  | { readonly parsed: false; readonly content: string };

/**
 * Read the shared user `config.toml` once and report whether it parsed. Both
 * the generate and import paths need the raw content *and* the `[mcp]` table,
 * and they must agree about a file that does not parse — reading it twice with
 * different error policies is what let a hand-broken config abort work that had
 * nothing to do with it.
 */
async function readKimiCodeConfig({
  outputRoot,
}: {
  outputRoot: string;
}): Promise<KimiCodeConfigRead> {
  const paths = kimiCodeConfigRelativePath();
  const content =
    (await readFileContentOrNull(
      join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
    )) ?? "";
  try {
    const mcp = parseSharedConfig({ format: "toml", fileContent: content }).mcp;
    return { parsed: true, content, mcp: isRecord(mcp) ? mcp : {} };
  } catch {
    return { parsed: false, content };
  }
}

/**
 * Upper bound of `[mcp] startup_wait_ms`, which Kimi validates as a 32-bit
 * signed integer (0 to 2147483647).
 * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#mcp
 */
const KIMI_CODE_MAX_STARTUP_WAIT_MS = 2147483647;

/**
 * Upper bound of `[mcp] max_stdio_message_bytes`: Node's
 * `buffer.constants.MAX_STRING_LENGTH` on 64-bit platforms, which Kimi uses as
 * the cap because one message is decoded into a single string.
 * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#mcp
 */
const KIMI_CODE_MAX_STDIO_MESSAGE_BYTES = 536870888;

/**
 * Kimi validates `[mcp] max_stdio_message_bytes` as an integer from 1 to
 * {@link KIMI_CODE_MAX_STDIO_MESSAGE_BYTES}, so anything else is dropped with
 * a warning rather than written into, or lifted out of, the shared global
 * `config.toml`.
 */
function toKimiCodeMaxStdioMessageBytes({
  value,
  key,
  logger,
}: {
  value: unknown;
  key: string;
  logger?: Logger;
}): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= KIMI_CODE_MAX_STDIO_MESSAGE_BYTES
  ) {
    return value;
  }
  warnWithFallback(
    logger,
    `Kimi Code MCP: dropping ${key} because it is not an integer number of bytes from 1 to ${KIMI_CODE_MAX_STDIO_MESSAGE_BYTES}.`,
  );
  return undefined;
}

/**
 * Kimi's reconnect delays and startup wait are millisecond counts, so only a
 * non-negative safe integer (up to `max` when given) is passed through.
 * Anything else (a negative, a fraction, a string) is dropped with a warning
 * rather than written into, or lifted out of, the shared global `config.toml`.
 */
function toKimiCodeMilliseconds({
  value,
  key,
  max,
  logger,
}: {
  value: unknown;
  key: string;
  max?: number;
  logger?: Logger;
}): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    (max === undefined || value <= max)
  ) {
    return value;
  }
  if (max !== undefined) {
    warnWithFallback(
      logger,
      `Kimi Code MCP: dropping ${key} because it is not an integer number of milliseconds from 0 to ${max}.`,
    );
    return undefined;
  }
  warnWithFallback(
    logger,
    `Kimi Code MCP: dropping ${key} because it is not a non-negative integer number of milliseconds.`,
  );
  return undefined;
}

/**
 * Read the `[mcp]` defaults back out of the shared user `config.toml` so a
 * generate → import round trip keeps them. Absent or unparseable content yields
 * no defaults rather than failing the import: this file belongs to three
 * features plus the user.
 */
async function readKimiCodeMcpDefaults({
  outputRoot,
  logger,
}: {
  outputRoot: string;
  logger?: Logger;
}): Promise<KimiCodeMcpDefaults> {
  const config = await readKimiCodeConfig({ outputRoot });
  if (!config.parsed) {
    return {};
  }
  const startupWaitMs = toKimiCodeMilliseconds({
    value: config.mcp.startup_wait_ms,
    key: "[mcp] startup_wait_ms",
    max: KIMI_CODE_MAX_STARTUP_WAIT_MS,
    logger,
  });
  const maxStdioMessageBytes = toKimiCodeMaxStdioMessageBytes({
    value: config.mcp.max_stdio_message_bytes,
    key: "[mcp] max_stdio_message_bytes",
    logger,
  });
  const reconnectInitialDelayMs = toKimiCodeMilliseconds({
    value: config.mcp.reconnect_initial_delay_ms,
    key: "[mcp] reconnect_initial_delay_ms",
    logger,
  });
  const reconnectMaxDelayMs = toKimiCodeMilliseconds({
    value: config.mcp.reconnect_max_delay_ms,
    key: "[mcp] reconnect_max_delay_ms",
    logger,
  });
  return {
    ...(typeof config.mcp.startup_timeout_ms === "number" && {
      startupTimeoutMs: config.mcp.startup_timeout_ms,
    }),
    ...(startupWaitMs !== undefined && { startupWaitMs }),
    ...(typeof config.mcp.tool_timeout_ms === "number" && {
      toolTimeoutMs: config.mcp.tool_timeout_ms,
    }),
    ...(maxStdioMessageBytes !== undefined && { maxStdioMessageBytes }),
    ...(typeof config.mcp.default_deferred === "boolean" && {
      defaultDeferred: config.mcp.default_deferred,
    }),
    ...(reconnectInitialDelayMs !== undefined && { reconnectInitialDelayMs }),
    ...(reconnectMaxDelayMs !== undefined && { reconnectMaxDelayMs }),
  };
}

/**
 * Kimi's `[mcp]` section in the shared user config sets the default connect and
 * per-tool-call timeouts, how long session startup waits for MCP discovery,
 * the stdio message size cap, whether tools load on demand, and the automatic
 * reconnect backoff for *every* MCP server, including ones rulesync did not write. Per-server values in
 * `mcp.json` still take precedence; this only moves the default.
 *
 * Written as an auxiliary file so it goes through the normal write phase and
 * respects `--dry-run`, and merged through the shared-config gateway so the
 * `hooks` and `permissions` sections of the same `config.toml` survive.
 *
 * The gateway replaces an owned key wholesale, and `mcp` is a table, so the
 * section is recomputed from the existing file: authoring only
 * `startupTimeoutMs` must not delete a hand-written `tool_timeout_ms` or
 * `default_deferred`. Same
 * approach the `.vibe/config.toml` `tools` writer takes.
 *
 * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#mcp
 */
export class KimiCodeMcpConfigToml extends ToolFile {
  override isDeletable(): boolean {
    // Shared with the hooks and permissions features, and with the user's own
    // settings; only the `mcp` key is rulesync-managed.
    return false;
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }

  static fromDefaults({
    outputRoot,
    defaults,
    existing,
  }: {
    outputRoot: string;
    defaults: KimiCodeMcpDefaults;
    existing: Extract<KimiCodeConfigRead, { parsed: true }>;
  }): KimiCodeMcpConfigToml {
    const paths = kimiCodeConfigRelativePath();
    const relativeConfigPath = join(paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = existing.content;
    const existingSection = existing.mcp;
    const fileContent = applySharedConfigPatch({
      fileKey: getKimiCodeConfigSharedFileKey({ global: true }),
      feature: "mcp",
      existingContent,
      patch: {
        mcp: {
          ...existingSection,
          ...(defaults.startupTimeoutMs !== undefined && {
            startup_timeout_ms: defaults.startupTimeoutMs,
          }),
          ...(defaults.startupWaitMs !== undefined && {
            startup_wait_ms: defaults.startupWaitMs,
          }),
          ...(defaults.toolTimeoutMs !== undefined && {
            tool_timeout_ms: defaults.toolTimeoutMs,
          }),
          ...(defaults.maxStdioMessageBytes !== undefined && {
            max_stdio_message_bytes: defaults.maxStdioMessageBytes,
          }),
          ...(defaults.defaultDeferred !== undefined && {
            default_deferred: defaults.defaultDeferred,
          }),
          ...(defaults.reconnectInitialDelayMs !== undefined && {
            reconnect_initial_delay_ms: defaults.reconnectInitialDelayMs,
          }),
          ...(defaults.reconnectMaxDelayMs !== undefined && {
            reconnect_max_delay_ms: defaults.reconnectMaxDelayMs,
          }),
        },
      },
      // Relative, matching the hooks and permissions writers of the same file,
      // so an error message does not leak the user's home path.
      filePath: relativeConfigPath,
    });

    return new KimiCodeMcpConfigToml({
      outputRoot,
      ...paths,
      fileContent,
    });
  }
}

export class KimiCodeMcp extends ToolMcp {
  private readonly json: Record<string, unknown>;
  /**
   * `[mcp]` defaults read from the shared user `config.toml`. Held on the
   * instance because `toRulesyncMcp` is synchronous, while the defaults live in
   * a different file that only the async `fromFile` can read.
   */
  private readonly configDefaults: KimiCodeMcpDefaults;
  private readonly logger: Logger | undefined;

  constructor({ configDefaults, logger, ...params }: ToolMcpParams & KimiCodeMcpExtraParams) {
    super(params);
    this.configDefaults = configDefaults ?? {};
    this.logger = logger;
    this.json = this.fileContent
      ? parseMcpJsonOrThrow({
          fileContent: this.fileContent,
          relativePath: join(this.relativeDirPath, this.relativeFilePath),
          label: "Kimi Code",
        })
      : {};
  }

  override isDeletable(): boolean {
    return !this.global;
  }

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolMcpSettablePaths {
    return {
      relativeDirPath: getKimiCodeRelativeDirPath({ global }),
      relativeFilePath: KIMI_CODE_MCP_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromFileParams): Promise<KimiCodeMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? '{"mcpServers":{}}';
    return new KimiCodeMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
      configDefaults: global ? await readKimiCodeMcpDefaults({ outputRoot, logger }) : {},
      logger,
    });
  }

  static async fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromRulesyncMcpParams): Promise<KimiCodeMcp> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "{}";

    const existing = parseMcpJsonOrThrow({
      fileContent: existingContent,
      relativePath: filePath,
      label: "Kimi Code",
    });

    return new KimiCodeMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify(
        {
          ...existing,
          mcpServers: toKimiCodeServers({
            servers: rulesyncMcp.getMcpServers(),
            allowPartialOverrides: !global,
            logger,
          }),
        },
        null,
        2,
      ),
      validate,
      global,
    });
  }

  /**
   * The `[mcp]` defaults reach the shared user `config.toml`, which the hooks
   * and permissions features also write. Declared here so the write-order
   * derivation sees this feature as one of that file's writers — it is not a
   * settable path, since the servers themselves live in `mcp.json`.
   */
  static getExtraSharedWritePaths(): SharedWritePath[] {
    return getKimiCodeSharedConfigWritePaths();
  }

  /**
   * The `[mcp]` defaults live in the shared user `config.toml`, not in
   * `mcp.json`, so they are emitted as an auxiliary file. Global scope only:
   * `config.toml` has no project counterpart.
   */
  static override async getAuxiliaryFiles({
    outputRoot = process.cwd(),
    global = false,
    rulesyncMcp,
    logger,
  }: {
    outputRoot?: string;
    global?: boolean;
    rulesyncMcp: RulesyncMcp;
    logger?: Logger;
  }): Promise<ToolFile[]> {
    if (!global) {
      return [];
    }
    const block = (rulesyncMcp.getJson() as Record<string, unknown>)["kimi-code"];
    if (!isRecord(block)) {
      return [];
    }
    const startupTimeoutMs =
      typeof block.startupTimeoutMs === "number" ? block.startupTimeoutMs : undefined;
    const startupWaitMs = toKimiCodeMilliseconds({
      value: block.startupWaitMs,
      key: "kimi-code.startupWaitMs",
      max: KIMI_CODE_MAX_STARTUP_WAIT_MS,
      logger,
    });
    const toolTimeoutMs = typeof block.toolTimeoutMs === "number" ? block.toolTimeoutMs : undefined;
    const maxStdioMessageBytes = toKimiCodeMaxStdioMessageBytes({
      value: block.maxStdioMessageBytes,
      key: "kimi-code.maxStdioMessageBytes",
      logger,
    });
    const defaultDeferred =
      typeof block.defaultDeferred === "boolean" ? block.defaultDeferred : undefined;
    const reconnectInitialDelayMs = toKimiCodeMilliseconds({
      value: block.reconnectInitialDelayMs,
      key: "kimi-code.reconnectInitialDelayMs",
      logger,
    });
    const reconnectMaxDelayMs = toKimiCodeMilliseconds({
      value: block.reconnectMaxDelayMs,
      key: "kimi-code.reconnectMaxDelayMs",
      logger,
    });
    if (
      startupTimeoutMs === undefined &&
      startupWaitMs === undefined &&
      toolTimeoutMs === undefined &&
      maxStdioMessageBytes === undefined &&
      defaultDeferred === undefined &&
      reconnectInitialDelayMs === undefined &&
      reconnectMaxDelayMs === undefined
    ) {
      return [];
    }

    const existing = await readKimiCodeConfig({ outputRoot });
    if (!existing.parsed) {
      // Skip only this file. The servers in `mcp.json` have nothing to do with
      // `config.toml`, so a hand-broken config must not stop them being written.
      const paths = kimiCodeConfigRelativePath();
      warnWithFallback(
        logger,
        `Skipping the Kimi Code MCP [mcp] defaults: ${join(paths.relativeDirPath, paths.relativeFilePath)} is not valid TOML.`,
      );
      return [];
    }

    return [
      KimiCodeMcpConfigToml.fromDefaults({
        outputRoot,
        defaults: {
          startupTimeoutMs,
          startupWaitMs,
          toolTimeoutMs,
          maxStdioMessageBytes,
          defaultDeferred,
          reconnectInitialDelayMs,
          reconnectMaxDelayMs,
        },
        existing,
      }),
    ];
  }

  toRulesyncMcp(): RulesyncMcp {
    // A partial project override (an entry without connection fields) only
    // means something to Kimi, which reuses the same-named user-level server.
    // In the shared map every other target would try to write it as a server
    // it can start, so it goes in the `kimi-code.mcpServers` block instead.
    const { shared, toolOnly } = splitMcpServersByTransport(
      fromKimiCodeServers({
        servers: isMcpServers(this.json.mcpServers) ? this.json.mcpServers : {},
        logger: this.logger,
      }),
    );
    const kimiCodeBlock = {
      ...this.configDefaults,
      ...(Object.keys(toolOnly).length > 0 && { mcpServers: toolOnly }),
    };
    return new RulesyncMcp({
      outputRoot: getKimiCodeRulesyncOutputRoot({
        nativeOutputRoot: this.outputRoot,
        global: this.global,
      }),
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_MCP_FILE_NAME,
      fileContent: JSON.stringify(
        {
          ...this.json,
          mcpServers: shared,
          ...(Object.keys(kimiCodeBlock).length > 0 && { "kimi-code": kimiCodeBlock }),
        },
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
  }: ToolMcpForDeletionParams): KimiCodeMcp {
    return new KimiCodeMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
