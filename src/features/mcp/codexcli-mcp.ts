import { createHash } from "node:crypto";
import { join } from "node:path";

import * as smolToml from "smol-toml";

import { CODEXCLI_DIR, CODEXCLI_MCP_FILE_NAME } from "../../constants/codexcli-paths.js";
import { isCodexcliToolConfig, isEnvVarEntryArray, McpServers } from "../../types/mcp.js";
import { getCodexcliRelativeDirPath } from "../../utils/codex-home.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { warnWithFallback } from "../../utils/logger.js";
import {
  omitPrototypePollutionKeys,
  PROTOTYPE_POLLUTION_KEYS,
} from "../../utils/prototype-pollution.js";
import { isPlainObject, isRecord, isStringArray } from "../../utils/type-guards.js";
import {
  applySharedConfigPatch,
  CODEXCLI_CONFIG_SHARED_FILE_KEY,
} from "../shared/shared-config-gateway.js";
import {
  type McpServerConfig,
  resolveLocalMcpCommand,
  resolveRemoteMcpUrl,
} from "./mcp-transport.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  type ToolMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

const CODEX_TO_RULESYNC_FIELD_MAP: Record<string, string> = {
  enabled_tools: "enabledTools",
  disabled_tools: "disabledTools",
  env_vars: "envVars",
};

const RULESYNC_TO_CODEX_FIELD_MAP: Record<string, string> = {
  enabledTools: "enabled_tools",
  disabledTools: "disabled_tools",
  envVars: "env_vars",
};

/**
 * Canonical per-server string keys Codex spells differently. Codex selects the
 * environment a server runs in (or connects through) with `environment_id`
 * (`local` by default, or a registered executor id such as `remote`); it
 * replaced the earlier `experimental_environment` key, which current Codex
 * ignores (openai/codex#23583, rust-v0.135.0).
 * @see https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/config/src/mcp_types.rs
 */
const RULESYNC_TO_CODEX_SCALAR_FIELD_MAP: Record<string, string> = {
  experimentalEnvironment: "environment_id",
};

const CODEX_TO_RULESYNC_SCALAR_FIELD_MAP: Record<string, string> = Object.fromEntries(
  Object.entries(RULESYNC_TO_CODEX_SCALAR_FIELD_MAP).map(([canonical, codex]) => [
    codex,
    canonical,
  ]),
);

/** The pre-rust-v0.135.0 spelling of `environment_id`, read on import only. */
const CODEX_LEGACY_ENVIRONMENT_KEY = "experimental_environment";

/** The environment Codex uses when a server sets no `environment_id`. */
const CODEX_LOCAL_ENVIRONMENT_ID = "local";

const MAX_REMOVE_EMPTY_ENTRIES_DEPTH = 32;

/**
 * Canonical per-server keys Codex has no counterpart for.
 *
 * Codex's deserializer (`RawMcpServerConfig`) does not reject unknown keys, so
 * these are inert rather than fatal — but they are rulesync's own spellings and
 * only add noise to a hand-edited `config.toml`. `type`/`transport` are safe to
 * drop because Codex infers the transport from `command` versus `url`.
 * `tools` is handled separately: it is fatal rather than inert.
 * `codexcliTools` is handled separately too: it becomes Codex's `tools` table.
 * @see https://github.com/openai/codex/blob/rust-v0.161.0/codex-rs/config/src/mcp_types.rs
 */
const CODEX_UNSUPPORTED_CANONICAL_KEYS = new Set([
  "type",
  "transport",
  "alwaysAllow",
  "trust",
  "kiroAutoApprove",
  "kiroAutoBlock",
]);

/**
 * Canonical millisecond timeouts and the Codex fields they translate to.
 * Codex takes both as seconds (`f64`), so the value is divided by 1000 and a
 * fractional result is emitted as-is.
 * - `timeout` → `tool_timeout_sec`: default timeout for tool calls on the server.
 * - `networkTimeout` → `startup_timeout_sec`: initialize + list-tools timeout.
 */
const RULESYNC_TO_CODEX_TIMEOUT_FIELD_MAP: Record<string, string> = {
  timeout: "tool_timeout_sec",
  networkTimeout: "startup_timeout_sec",
};

const CODEX_TO_RULESYNC_TIMEOUT_FIELD_MAP: Record<string, string> = Object.fromEntries(
  Object.entries(RULESYNC_TO_CODEX_TIMEOUT_FIELD_MAP).map(([canonical, codex]) => [
    codex,
    canonical,
  ]),
);

const MILLISECONDS_PER_SECOND = 1000;

/**
 * Whether a value is usable as a timeout. Codex builds a `Duration` out of both
 * timeout fields, and `Duration::try_from_secs_f64` errors on a negative value —
 * which fails the whole `config.toml`, not just the one server — so a negative
 * timeout is rejected here rather than written.
 */
function isTimeoutValue(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Whether a value is usable as the canonical `headers` map, whose schema is
 * `record(string, string)`. Checked in both directions so a hand-written
 * `http_headers` can never be imported into a `.rulesync/mcp.jsonc` that the
 * next generate would refuse to parse.
 */
function isHeadersRecord(value: unknown): value is Record<string, string> {
  return isPlainObject(value) && Object.values(value).every((entry) => typeof entry === "string");
}

/**
 * Whether a server config describes a Codex stdio server. Codex branches on
 * `command` first; a config carrying both `command` and `url` is classified as
 * stdio here, which matches upstream in the sense that it never reaches the
 * remote arm — upstream rejects that combination outright ("url is not
 * supported for stdio").
 */
function isCodexStdioServer(config: Record<string, unknown>): boolean {
  return config["command"] !== undefined;
}

/**
 * `env_vars` entries are either a bare variable name or `{ name, source }`,
 * where `source = "remote"` reads the variable from the remote executor
 * environment. The other renamed keys (`enabled_tools`, `disabled_tools`) stay
 * plain string arrays, so the widened check applies to `env_vars` only.
 * @see https://learn.chatgpt.com/docs/extend/mcp
 */
function isValidRenamedArray(key: string, value: unknown): boolean {
  return key === "env_vars" || key === "envVars" ? isEnvVarEntryArray(value) : isStringArray(value);
}

/**
 * The keys of Codex's `McpServerOAuthConfig`. Anything else in a server's
 * `oauth` table is reported as an ignored setting at startup since Codex
 * 0.155.0, and is never read.
 * @see https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/config/src/mcp_types.rs
 */
const CODEX_OAUTH_KEYS = new Set([
  "client_id",
  "client_secret",
  // Added in rust-v0.164.0 (PR #56001) for confidential enterprise-managed
  // (`auth = "ema_auth"`) clients.
  "token_endpoint_auth_method",
  "callback_url",
  "callback_port",
  "authorization_server_issuer",
]);

/** Canonical (Claude Code style) `oauth` keys Codex spells differently. */
const RULESYNC_TO_CODEX_OAUTH_KEY_MAP: Record<string, string> = {
  clientId: "client_id",
  callbackPort: "callback_port",
};

const CODEX_TO_RULESYNC_OAUTH_KEY_MAP: Record<string, string> = Object.fromEntries(
  Object.entries(RULESYNC_TO_CODEX_OAUTH_KEY_MAP).map(([canonical, codex]) => [codex, canonical]),
);

const MAX_PORT = 65535;

/**
 * The values of Codex's `McpEmaTokenEndpointAuthMethod`.
 * @see https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/config/src/mcp_ema.rs
 */
const CODEX_TOKEN_ENDPOINT_AUTH_METHODS: ReadonlySet<unknown> = new Set([
  "client_secret_basic",
  "client_secret_post",
]);

/**
 * Whether a value fits the Codex `oauth` key it is written to. Codex reads
 * `callback_port` as a `u16`, `token_endpoint_auth_method` as an enum and
 * every other key as a string, and a value of the wrong type fails the whole
 * `config.toml`, not just the one server.
 */
function isValidCodexOauthValue(codexKey: string, value: unknown): boolean {
  if (codexKey === "callback_port") {
    return Number.isInteger(value) && Number(value) >= 0 && Number(value) <= MAX_PORT;
  }
  if (codexKey === "token_endpoint_auth_method") {
    return CODEX_TOKEN_ENDPOINT_AUTH_METHODS.has(value);
  }
  return typeof value === "string";
}

function describeExpectedOauthValue(codexKey: string): string {
  if (codexKey === "callback_port") return "a port number";
  if (codexKey === "token_endpoint_auth_method") {
    return '"client_secret_basic" or "client_secret_post"';
  }
  return "a string";
}

/**
 * Translate a server's `oauth` table from the canonical rulesync shape (Claude
 * Code style camelCase) into the keys Codex CLI reads. Codex expects the OAuth
 * client id under snake_case `client_id`; without it `codex mcp login` falls
 * back to dynamic client registration and fails for providers that do not
 * support it (e.g. Slack, see #2158). `clientId` → `client_id` and
 * `callbackPort` → `callback_port` are renamed rather than duplicated, the
 * Codex-native keys pass through (an explicit one wins over its canonical
 * spelling), and every other key — such as Claude Code's
 * `authServerMetadataUrl` — is dropped with a warning, since Codex would only
 * warn about it at startup.
 */
function mapOauthToCodex({
  oauth,
  serverName,
  serverAuth,
}: {
  oauth: Record<string, unknown>;
  serverName: string;
  serverAuth: unknown;
}): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(oauth)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
    const codexKey = CODEX_OAUTH_KEYS.has(key)
      ? key
      : Object.hasOwn(RULESYNC_TO_CODEX_OAUTH_KEY_MAP, key)
        ? RULESYNC_TO_CODEX_OAUTH_KEY_MAP[key]
        : undefined;
    if (codexKey === undefined) {
      warnWithFallback(
        undefined,
        `[CodexCliMcp] Dropping 'oauth.${key}' from MCP server "${serverName}": Codex does not read that key in its oauth table.`,
      );
      continue;
    }
    if (codexKey !== key && Object.hasOwn(oauth, codexKey)) continue;
    if (!isValidCodexOauthValue(codexKey, value)) {
      warnWithFallback(
        undefined,
        `[CodexCliMcp] Dropping malformed 'oauth.${key}' from MCP server "${serverName}": expected ${describeExpectedOauthValue(codexKey)}, got ${typeof value === "string" ? JSON.stringify(value) : typeof value}`,
      );
      continue;
    }
    result[codexKey] = value;
  }
  dropUnusableClientSecret(result, serverName);
  dropUnusableTokenEndpointAuthMethod({ oauth: result, serverName, serverAuth });
  dropUnusableAuthorizationServerIssuer({ oauth: result, serverName, serverAuth });
  return result;
}

function isBlankString(value: unknown): boolean {
  return typeof value !== "string" || value.trim() === "";
}

/**
 * Codex rejects a blank `client_secret`, and a `client_secret` without a
 * non-blank `client_id`, and either error fails the whole `config.toml`. Checked
 * after every key is translated, since the client id may arrive under either
 * spelling and in any order.
 */
function dropUnusableClientSecret(oauth: Record<string, unknown>, serverName: string): void {
  if (!Object.hasOwn(oauth, "client_secret")) return;
  const reason = isBlankString(oauth["client_secret"])
    ? "it is empty"
    : isBlankString(oauth["client_id"])
      ? "Codex requires a client id alongside it"
      : undefined;
  if (reason === undefined) return;
  delete oauth["client_secret"];
  warnWithFallback(
    undefined,
    `[CodexCliMcp] Dropping 'oauth.client_secret' from MCP server "${serverName}": ${reason}.`,
  );
}

/**
 * Codex rejects `oauth.token_endpoint_auth_method` unless the server sets
 * `auth = "ema_auth"` and the oauth table keeps a `client_secret`, and either
 * error fails the whole `config.toml`. Checked after
 * {@link dropUnusableClientSecret}, which may have removed the secret.
 * @see https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/config/src/mcp_types.rs
 */
function dropUnusableTokenEndpointAuthMethod({
  oauth,
  serverName,
  serverAuth,
}: {
  oauth: Record<string, unknown>;
  serverName: string;
  serverAuth: unknown;
}): void {
  if (!Object.hasOwn(oauth, "token_endpoint_auth_method")) return;
  const reason =
    serverAuth !== "ema_auth"
      ? 'Codex requires auth = "ema_auth" on the server'
      : !Object.hasOwn(oauth, "client_secret")
        ? "Codex requires a client_secret alongside it"
        : undefined;
  if (reason === undefined) return;
  delete oauth["token_endpoint_auth_method"];
  warnWithFallback(
    undefined,
    `[CodexCliMcp] Dropping 'oauth.token_endpoint_auth_method' from MCP server "${serverName}": ${reason}.`,
  );
}

/**
 * Codex rejects `oauth.authorization_server_issuer` unless the server sets
 * `auth = "ema_auth"`, and the error fails the whole `config.toml`.
 * @see https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/config/src/mcp_types.rs
 */
function dropUnusableAuthorizationServerIssuer({
  oauth,
  serverName,
  serverAuth,
}: {
  oauth: Record<string, unknown>;
  serverName: string;
  serverAuth: unknown;
}): void {
  if (!Object.hasOwn(oauth, "authorization_server_issuer") || serverAuth === "ema_auth") return;
  delete oauth["authorization_server_issuer"];
  warnWithFallback(
    undefined,
    `[CodexCliMcp] Dropping 'oauth.authorization_server_issuer' from MCP server "${serverName}": Codex requires auth = "ema_auth" on the server.`,
  );
}

/**
 * Reverse of {@link mapOauthToCodex}: rename Codex's `oauth.client_id` and
 * `oauth.callback_port` back to the canonical `clientId` and `callbackPort` on
 * import. When both spellings are present (the shape earlier rulesync versions
 * emitted for the client id) the canonical key wins and the Codex one is
 * dropped, so a subsequent generate does not accumulate duplicates.
 */
function mapOauthFromCodex(oauth: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(oauth)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
    const canonicalKey = Object.hasOwn(CODEX_TO_RULESYNC_OAUTH_KEY_MAP, key)
      ? CODEX_TO_RULESYNC_OAUTH_KEY_MAP[key]
      : undefined;
    if (canonicalKey !== undefined) {
      if (!Object.hasOwn(oauth, canonicalKey)) result[canonicalKey] = value;
      continue;
    }
    result[key] = value;
  }
  return result;
}

/**
 * Rewrite the canonical transport spellings Codex cannot read into the ones it
 * does. Codex declares `command` as a single string and accepts no `httpUrl`,
 * and either mismatch — an array `command`, or a server left with neither
 * `command` nor `url` — is a deserialization error that stops the whole
 * `config.toml` from loading, not just the one server. So an array `command`
 * is split into its program and leading `args`, and `httpUrl` becomes `url`
 * (an explicit `url` wins). An array `command` with no program, on a server
 * with no url either, is skipped with a warning instead. Returns a copy; the
 * canonical config is left untouched.
 * @see https://github.com/openai/codex/blob/rust-v0.161.0/codex-rs/config/src/mcp_types.rs
 */
function normalizeCodexTransport(
  config: Record<string, unknown>,
  serverName: string,
): Record<string, unknown> | null {
  const normalized = { ...config };
  // Canonical server configs reach here already validated by RulesyncMcp.
  const serverConfig = config as McpServerConfig;
  if (Array.isArray(config["command"])) {
    const [command, ...args] = resolveLocalMcpCommand(serverConfig);
    delete normalized["command"];
    delete normalized["args"];
    if (command !== undefined) {
      normalized["command"] = command;
      if (args.length > 0) normalized["args"] = args;
    } else if (resolveRemoteMcpUrl(serverConfig) === undefined) {
      warnWithFallback(
        undefined,
        `[CodexCliMcp] Skipping MCP server "${serverName}": its 'command' array is empty and it has no url, which Codex rejects for the whole config.toml.`,
      );
      return null;
    }
  }
  if (Object.hasOwn(config, "httpUrl")) {
    const url = resolveRemoteMcpUrl(serverConfig);
    delete normalized["httpUrl"];
    if (url !== undefined) normalized["url"] = url;
  }
  return normalized;
}

const CODEX_MCP_SERVER_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;

function normalizeCodexMcpServerName(name: string): { codexName: string; usedFallback: boolean } {
  if (!PROTOTYPE_POLLUTION_KEYS.has(name) && CODEX_MCP_SERVER_NAME_PATTERN.test(name)) {
    return { codexName: name, usedFallback: false };
  }

  const normalizedName = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

  if (normalizedName && !PROTOTYPE_POLLUTION_KEYS.has(normalizedName)) {
    return { codexName: normalizedName, usedFallback: false };
  }

  // Names with no ASCII-representable characters at all (e.g. a fully
  // Japanese name like 日本語サーバー) or that normalize to a
  // prototype-pollution key fall back to a stable hash-derived name instead
  // of being dropped, so the server still reaches the Codex config.
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
  return { codexName: `mcp_${hash}`, usedFallback: true };
}

/**
 * Keep the well-formed entries of a per-tool settings table (the canonical
 * `codexcliTools`, or Codex's own `tools`), warning about each entry dropped.
 * Checked in both directions so a hand-written approval table can never be
 * imported into a `.rulesync/mcp.jsonc` that the next generate would refuse
 * to parse, and so a value that would make Codex reject the whole
 * `config.toml` is never written. Returns `undefined` when nothing usable is
 * left.
 */
function filterCodexToolConfigs({
  value,
  key,
  serverName,
}: {
  value: unknown;
  key: string;
  serverName: string;
}): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    warnWithFallback(
      undefined,
      `[CodexCliMcp] Ignored malformed value for '${key}' in MCP server "${serverName}": expected a table keyed by tool name`,
    );
    return undefined;
  }
  const result: Record<string, unknown> = {};
  for (const [toolName, toolConfig] of Object.entries(value)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(toolName)) continue;
    if (!isCodexcliToolConfig(toolConfig)) {
      warnWithFallback(
        undefined,
        `[CodexCliMcp] Ignored malformed '${key}.${toolName}' in MCP server "${serverName}": approval_mode must be one of auto, prompt, writes, approve, and output_token_limit a positive integer`,
      );
      continue;
    }
    result[toolName] = omitPrototypePollutionKeys(toolConfig);
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** Outcome of a key translation: no entry means the key is dropped. */
type TranslatedKey = { entry?: [string, unknown] };

/**
 * Translate the Codex-native per-server keys that carry a canonical
 * counterpart under a different name or unit. Returns `undefined` for a key
 * this translation does not own, leaving it to the caller's other branches.
 */
function translateCodexOnlyKey({
  key,
  value,
  config,
  serverName,
}: {
  key: string;
  value: unknown;
  config: Record<string, unknown>;
  serverName: string;
}): TranslatedKey | undefined {
  if (key === "tools") {
    // Codex's per-tool settings table is shaped nothing like the canonical
    // `tools` string array, so it is lifted into the namespaced
    // `codexcliTools` instead.
    const tools = filterCodexToolConfigs({ value, key, serverName });
    return tools ? { entry: ["codexcliTools", tools] } : {};
  }
  if (key === "http_headers") {
    // Codex's spelling of the canonical `headers`. A config rulesync wrote
    // carries only `http_headers`; if a hand-written file has both, the
    // canonical key wins, mirroring `oauth.client_id` / `oauth.clientId`.
    if ("headers" in config) return {};
    if (isHeadersRecord(value)) {
      return { entry: ["headers", omitPrototypePollutionKeys(value)] };
    }
    warnWithFallback(
      undefined,
      `Ignored malformed value for ${key} in MCP server ${serverName}: expected a table of string values`,
    );
    return {};
  }
  if (key === CODEX_LEGACY_ENVIRONMENT_KEY) {
    // Codex renamed this key to `environment_id` and ignores it now. It is
    // still lifted into the canonical field (unless `environment_id` is also
    // set, which wins), so the next generate writes the current key.
    if (typeof config["environment_id"] === "string") return {};
    if (typeof value === "string") {
      warnWithFallback(
        undefined,
        `MCP server ${serverName} sets ${key}, which Codex renamed to environment_id and no longer reads. It was imported as experimentalEnvironment, so the next generate writes environment_id = ${JSON.stringify(value)} and Codex starts using that environment.`,
      );
      return { entry: ["experimentalEnvironment", value] };
    }
    warnWithFallback(
      undefined,
      `Ignored malformed value for ${key} in MCP server ${serverName}: expected a string`,
    );
    return {};
  }
  const mappedKey = CODEX_TO_RULESYNC_TIMEOUT_FIELD_MAP[key];
  if (mappedKey) {
    if (isTimeoutValue(value)) return { entry: [mappedKey, value * MILLISECONDS_PER_SECOND] };
    warnWithFallback(
      undefined,
      `Ignored malformed value for ${key} in MCP server ${serverName}: expected a non-negative number of seconds`,
    );
    return {};
  }
  if (key === "startup_timeout_ms") {
    // Codex accepts the startup timeout in either unit and prefers
    // `startup_timeout_sec` when both are set, so the millisecond spelling is
    // only read when the seconds one is absent. Canonical `networkTimeout` is
    // already in milliseconds, so no conversion.
    if ("startup_timeout_sec" in config) return {};
    if (isTimeoutValue(value)) return { entry: ["networkTimeout", value] };
    warnWithFallback(
      undefined,
      `Ignored malformed value for ${key} in MCP server ${serverName}: expected a non-negative number of milliseconds`,
    );
    return {};
  }
  return undefined;
}

/**
 * Translate the canonical per-server keys that Codex spells differently, reads
 * in another unit, or cannot accept at all. Returns `undefined` for a key this
 * translation does not own.
 */
function translateCanonicalKeyToCodex({
  key,
  value,
  config,
  isStdio,
  serverName,
}: {
  key: string;
  value: unknown;
  config: Record<string, unknown>;
  isStdio: boolean;
  serverName: string;
}): TranslatedKey | undefined {
  const scalarKey = Object.hasOwn(RULESYNC_TO_CODEX_SCALAR_FIELD_MAP, key)
    ? RULESYNC_TO_CODEX_SCALAR_FIELD_MAP[key]
    : undefined;
  if (scalarKey !== undefined) {
    // An explicit Codex-native key (e.g. `environment_id` written straight
    // into the source) wins over its canonical spelling, as in `oauth`.
    if (typeof config[scalarKey] === "string") return {};
    if (typeof value === "string") return { entry: [scalarKey, value] };
    warnWithFallback(
      undefined,
      `[CodexCliMcp] Skipping invalid value type for mapped key '${key}': expected string, got ${typeof value}`,
    );
    return {};
  }
  if (key === "tools") {
    // Codex declares `tools` as a table of per-tool approval settings
    // (`tools.<tool>.approval_mode`), while the canonical `tools` is a string
    // array. A TOML array where Codex expects a table is a serde type error
    // that takes the whole server entry down, so it is dropped rather than
    // written. Codex's own table is authored through `codexcliTools` and
    // preserved from the existing file. That is the "refuse the
    // canonical value" branch of the collision rule documented on
    // `enabledTools` in `src/types/mcp.ts` — it applies here because Codex's
    // same-named key means a different thing; `kiro-mcp.ts` merges instead and
    // `copilotcli-mcp.ts` lets the canonical value win instead.
    warnWithFallback(
      undefined,
      `[CodexCliMcp] Dropping 'tools' from MCP server "${serverName}": Codex reads it as a per-tool approval table, not a tool allowlist. Use 'enabledTools' / 'disabledTools' for an allowlist, or 'codexcliTools' for per-tool approval modes.`,
    );
    return {};
  }
  if (key === "codexcliTools") {
    const tools = filterCodexToolConfigs({ value, key, serverName });
    return tools ? { entry: ["tools", tools] } : {};
  }
  if (CODEX_UNSUPPORTED_CANONICAL_KEYS.has(key)) {
    // Inert in Codex, and `type`/`transport` appear on nearly every remote
    // canonical server, so these are dropped without a warning.
    return {};
  }
  if (key === "headers") {
    if (!isHeadersRecord(value)) {
      warnWithFallback(
        undefined,
        `[CodexCliMcp] Skipping invalid value type for mapped key 'headers': expected a table of string values, got ${typeof value}`,
      );
      return {};
    }
    if (isStdio) {
      // Codex rejects `http_headers` on a stdio server outright ("http_headers
      // is not supported for stdio"), which would fail the whole entry, so the
      // headers are dropped instead.
      warnWithFallback(
        undefined,
        `[CodexCliMcp] Dropping 'headers' from stdio MCP server "${serverName}": Codex accepts HTTP headers only on url-based servers.`,
      );
      return {};
    }
    return { entry: ["http_headers", omitPrototypePollutionKeys(value)] };
  }
  const mappedKey = RULESYNC_TO_CODEX_TIMEOUT_FIELD_MAP[key];
  if (mappedKey) {
    if (isTimeoutValue(value)) return { entry: [mappedKey, value / MILLISECONDS_PER_SECOND] };
    warnWithFallback(
      undefined,
      `[CodexCliMcp] Skipping invalid value type for mapped key '${key}': expected a non-negative number of milliseconds, got ${typeof value}`,
    );
    return {};
  }
  return undefined;
}

/**
 * A header value that is exactly one canonical `${VAR}` reference. Anchored and
 * without the `g` flag, so `.exec()` carries no `lastIndex` state between
 * calls. `${VAR:-default}` does not match (the name excludes `:`), because
 * Codex has no way to express the fallback.
 */
const WHOLE_ENV_VAR_REF_PATTERN = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

/**
 * An `Authorization` value that is exactly `Bearer ${VAR}`. The scheme is
 * matched case-insensitively, as HTTP authentication schemes are.
 */
const BEARER_ENV_VAR_REF_PATTERN = /^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)\}$/i;

const AUTHORIZATION_HEADER_NAME = "authorization";

/**
 * Whether a string still contains an unexpanded `${…}` reference. Codex writes
 * `url` and `http_headers` values as-is and never expands them, so such a value
 * reaches the server literally.
 */
function hasUnexpandedEnvVarRef(value: string): boolean {
  return value.includes("${");
}

/**
 * Rewrite canonical `${VAR}` header references into the keys Codex reads them
 * from, since Codex sends `http_headers` values verbatim:
 * - `Authorization: Bearer ${VAR}` → `bearer_token_env_var = "VAR"`
 * - a header whose whole value is `${VAR}` → `env_http_headers.<name> = "VAR"`
 *
 * Runs after every key is translated, so a `bearer_token_env_var` or
 * `env_http_headers` the source already carries (they pass through under their
 * own names) is seen regardless of key order. Those explicit values win: a
 * derived bearer is not written over an existing one, and an existing
 * `env_http_headers` entry for the same header is kept. Any value the rewrite
 * cannot express — a partial reference, a `${VAR:-default}` fallback — stays in
 * `http_headers` verbatim with a warning, as does a `${…}` in `url`, for which
 * Codex has no environment-sourced counterpart at all.
 * @see https://learn.chatgpt.com/docs/config-file/config-reference
 */
function convertEnvVarRefsForCodex({
  converted,
  serverName,
}: {
  converted: Record<string, unknown>;
  serverName: string;
}): void {
  const url = converted["url"];
  if (typeof url === "string" && hasUnexpandedEnvVarRef(url)) {
    warnWithFallback(
      undefined,
      `[CodexCliMcp] MCP server "${serverName}": 'url' contains an environment variable reference that Codex does not expand, so it is written verbatim and the server will likely fail to start.`,
    );
  }

  const httpHeaders = converted["http_headers"];
  if (!isHeadersRecord(httpHeaders)) return;

  const existingEnvHeaders = converted["env_http_headers"];
  const canWriteEnvHeaders =
    existingEnvHeaders === undefined || isHeadersRecord(existingEnvHeaders);
  const envHeaders: Record<string, string> = {};
  const staticHeaders: Record<string, string> = {};
  let bearerTokenEnvVar: string | undefined;

  for (const [name, value] of Object.entries(httpHeaders)) {
    const bearerMatch = BEARER_ENV_VAR_REF_PATTERN.exec(value);
    if (bearerMatch?.[1] && name.toLowerCase() === AUTHORIZATION_HEADER_NAME) {
      // An explicit `bearer_token_env_var` already supplies the Authorization
      // header, so the derived one is dropped rather than sent a second time
      // as a literal — mirroring how an explicit `env_http_headers` entry
      // replaces the header it names.
      if (converted["bearer_token_env_var"] === undefined && bearerTokenEnvVar === undefined) {
        bearerTokenEnvVar = bearerMatch[1];
      }
      continue;
    }
    const wholeMatch = WHOLE_ENV_VAR_REF_PATTERN.exec(value);
    if (wholeMatch?.[1] && canWriteEnvHeaders) {
      envHeaders[name] = wholeMatch[1];
      continue;
    }
    if (hasUnexpandedEnvVarRef(value)) {
      warnWithFallback(
        undefined,
        `[CodexCliMcp] MCP server "${serverName}": header '${name}' contains an environment variable reference that Codex cannot source from the environment, so it is written verbatim to 'http_headers' and sent literally. Only 'Authorization: Bearer \${VAR}' and a whole-value '\${VAR}' are converted.`,
      );
    }
    staticHeaders[name] = value;
  }

  converted["http_headers"] = staticHeaders;
  if (bearerTokenEnvVar !== undefined) {
    converted["bearer_token_env_var"] = bearerTokenEnvVar;
  }
  if (Object.keys(envHeaders).length > 0) {
    converted["env_http_headers"] = {
      ...envHeaders,
      ...(isHeadersRecord(existingEnvHeaders) ? existingEnvHeaders : {}),
    };
  }
}

/**
 * Codex states no transport of its own — it infers one from `command` versus
 * `url`, which is why generate drops the canonical `type`. Restate it for a url
 * server on the way back, so a config imported from Codex reaches the adapters
 * that branch on `type` as a remote server rather than one with no transport at
 * all. `streamable_http` is Codex's only remote transport, and canonical spells
 * that `http`.
 */
function restateCanonicalTransport(converted: Record<string, unknown>): void {
  if (converted["type"] !== undefined) return;
  if (isCodexStdioServer(converted)) return;
  if (typeof converted["url"] !== "string") return;
  converted["type"] = "http";
}

function convertFromCodexFormat(codexMcp: Record<string, unknown>): McpServers {
  const result: McpServers = {};

  for (const [name, config] of Object.entries(codexMcp)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(name) || !isRecord(config)) continue;

    const converted: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(config)) {
      if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
      const codexOnly = translateCodexOnlyKey({ key, value, config, serverName: name });
      if (codexOnly) {
        if (codexOnly.entry) converted[codexOnly.entry[0]] = codexOnly.entry[1];
      } else if (key === "enabled") {
        if (value === false) {
          converted["disabled"] = true;
        }
      } else if (key === "oauth" && isRecord(value)) {
        converted[key] = mapOauthFromCodex(value);
      } else if (Object.hasOwn(CODEX_TO_RULESYNC_FIELD_MAP, key)) {
        const mappedKey = CODEX_TO_RULESYNC_FIELD_MAP[key];
        if (mappedKey) {
          if (isValidRenamedArray(key, value)) {
            converted[mappedKey] = value;
          } else {
            warnWithFallback(undefined, `Ignored malformed array for ${key} in MCP server ${name}`);
          }
        }
      } else if (Object.hasOwn(CODEX_TO_RULESYNC_SCALAR_FIELD_MAP, key)) {
        const mappedKey = CODEX_TO_RULESYNC_SCALAR_FIELD_MAP[key];
        if (mappedKey) {
          if (typeof value === "string") {
            converted[mappedKey] = value;
          } else {
            warnWithFallback(
              undefined,
              `Ignored malformed value for ${key} in MCP server ${name}: expected a string`,
            );
          }
        }
      } else {
        converted[key] = value;
      }
    }

    restateCanonicalTransport(converted);

    result[name] = converted;
  }

  return result;
}

/**
 * Keys Codex refuses on each transport. Its `McpServerConfig` deserializer
 * calls `throw_if_set` for these, and the error fails the whole `config.toml`,
 * not just the one server, so they are dropped with a warning instead of
 * written. Checked against `codex-rs/config/src/mcp_types.rs` at rust-v0.162.1.
 */
const CODEX_STDIO_REJECTED_KEYS = [
  "url",
  "bearer_token_env_var",
  "bearer_token",
  "http_headers_helper",
  "http_headers",
  "env_http_headers",
  "oauth",
  "oauth_resource",
  "auth",
] as const;
const CODEX_HTTP_REJECTED_KEYS = ["args", "env", "env_vars", "cwd", "bearer_token"] as const;

function dropTransportRejectedKeys({
  converted,
  isStdio,
  serverName,
}: {
  converted: Record<string, unknown>;
  isStdio: boolean;
  serverName: string;
}): void {
  const rejected = isStdio ? CODEX_STDIO_REJECTED_KEYS : CODEX_HTTP_REJECTED_KEYS;
  const dropped = rejected.filter((key) => converted[key] !== undefined);
  for (const key of dropped) delete converted[key];
  if (dropped.length > 0) {
    warnWithFallback(
      undefined,
      `[CodexCliMcp] Dropping ${dropped.map((key) => `'${key}'`).join(", ")} from ${isStdio ? "stdio" : "url-based"} MCP server "${serverName}": Codex rejects ${dropped.length === 1 ? "this key" : "these keys"} on a ${isStdio ? "stdio" : "url-based"} server and would fail to load the whole config.toml.`,
    );
  }
}

/**
 * Drop the keys whose value Codex refuses even on the right transport. Like
 * the `throw_if_set` keys, each of these errors fails the whole `config.toml`
 * rather than one server: an `environment_id` that is not a string, a blank
 * `http_headers_helper`, and an `http_headers_helper` on a server that runs in
 * a non-local environment (the helper is a local command).
 * @see https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/config/src/mcp_types.rs
 */
function dropValueRejectedKeys({
  converted,
  serverName,
}: {
  converted: Record<string, unknown>;
  serverName: string;
}): void {
  const drop = (key: string, reason: string): void => {
    delete converted[key];
    warnWithFallback(
      undefined,
      `[CodexCliMcp] Dropping '${key}' from MCP server "${serverName}": ${reason}, and Codex would fail to load the whole config.toml.`,
    );
  };
  const environmentId = converted["environment_id"];
  if (environmentId !== undefined && typeof environmentId !== "string") {
    drop("environment_id", `expected a string, got ${typeof environmentId}`);
  }
  const helper = converted["http_headers_helper"];
  if (helper === undefined) return;
  if (isBlankString(helper)) {
    drop("http_headers_helper", "it is not a non-empty command string");
    return;
  }
  const effectiveEnvironment = converted["environment_id"];
  if (
    typeof effectiveEnvironment === "string" &&
    effectiveEnvironment !== CODEX_LOCAL_ENVIRONMENT_ID
  ) {
    drop(
      "http_headers_helper",
      `Codex runs the helper only for servers in the "${CODEX_LOCAL_ENVIRONMENT_ID}" environment, and this one sets environment_id = ${JSON.stringify(effectiveEnvironment)}`,
    );
  }
}

function convertToCodexFormat(mcpServers: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, Record<string, unknown>> = {};
  const originalNames = new Map<string, string>();

  for (const [name, config] of Object.entries(mcpServers)) {
    if (!isRecord(config)) continue;
    const { codexName, usedFallback } = normalizeCodexMcpServerName(name);
    if (usedFallback) {
      warnWithFallback(
        undefined,
        `MCP server "${name}" cannot be represented as a Codex MCP server name (ASCII [a-zA-Z0-9_-] only), so the stable fallback name "${codexName}" was used. Rename the server in .rulesync/mcp.jsonc to choose a readable Codex name.`,
      );
    }
    const normalized = normalizeCodexTransport(config, name);
    if (!normalized) continue;
    const converted: Record<string, unknown> = {};
    const isStdio = isCodexStdioServer(normalized);
    for (const [key, value] of Object.entries(normalized)) {
      if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
      const translated = translateCanonicalKeyToCodex({
        key,
        value,
        config: normalized,
        isStdio,
        serverName: name,
      });
      if (translated) {
        if (translated.entry) converted[translated.entry[0]] = translated.entry[1];
      } else if (key === "disabled") {
        if (value === true) {
          converted["enabled"] = false;
        }
      } else if (key === "oauth" && isRecord(value)) {
        converted[key] = mapOauthToCodex({
          oauth: value,
          serverName: name,
          serverAuth: normalized["auth"],
        });
      } else if (Object.hasOwn(RULESYNC_TO_CODEX_FIELD_MAP, key)) {
        const mappedKey = RULESYNC_TO_CODEX_FIELD_MAP[key];
        if (mappedKey) {
          if (isValidRenamedArray(key, value)) {
            converted[mappedKey] = value;
          } else {
            warnWithFallback(
              undefined,
              `[CodexCliMcp] Skipping invalid value type for mapped key '${key}': expected string array, got ${typeof value}`,
            );
          }
        }
      } else if (
        key === "environment_id" &&
        typeof value !== "string" &&
        typeof normalized["experimentalEnvironment"] === "string"
      ) {
        // A malformed explicit key does not shadow the canonical spelling,
        // whichever order the two keys come in.
        continue;
      } else {
        converted[key] = value;
      }
    }

    convertEnvVarRefsForCodex({ converted, serverName: name });
    dropTransportRejectedKeys({ converted, isStdio, serverName: name });
    dropValueRejectedKeys({ converted, serverName: name });

    const previousName = originalNames.get(codexName);
    if (previousName !== undefined) {
      // Worded as an overwrite (not "will be used") because the surviving
      // entry can still be dropped later by removeEmptyEntries when its
      // config is empty — in that case its own dropped-entry warning fires.
      warnWithFallback(
        undefined,
        `Codex MCP server name collision: "${previousName}" and "${name}" both normalize to "${codexName}"; "${name}" (processed last) overwrites "${previousName}".`,
      );
    }
    originalNames.set(codexName, name);
    result[codexName] = converted;
  }

  return result;
}

export class CodexcliMcp extends ToolMcp {
  private readonly toml: smolToml.TomlTable;

  constructor({ ...rest }: ToolMcpParams) {
    super({
      ...rest,
      validate: false,
    });

    let toml: smolToml.TomlTable;
    try {
      toml = smolToml.parse(this.fileContent);
    } catch (error) {
      throw new Error(
        `Failed to parse Codex CLI config at ${this.getFilePath()}: ${formatError(error)}`,
        { cause: error },
      );
    }
    this.toml = toml;

    if (rest.validate) {
      const result = this.validate();
      if (!result.success) {
        throw result.error;
      }
    }
  }

  getToml(): smolToml.TomlTable {
    return this.toml;
  }

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolMcpSettablePaths {
    // Both global (~/.codex/config.toml) and local (.codex/config.toml) use the same
    // relative path. The difference is resolved by the outputRoot passed to the processor.
    // `CODEX_HOME` relocates the global one.
    return {
      relativeDirPath: getCodexcliRelativeDirPath({ global, relativeDirPath: CODEXCLI_DIR }),
      relativeFilePath: CODEXCLI_MCP_FILE_NAME,
    };
  }

  /**
   * config.toml may contain other Codex settings, so it should not be deleted.
   */
  override isDeletable(): boolean {
    return false;
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolMcpFromFileParams): Promise<CodexcliMcp> {
    const paths = this.getSettablePaths({ global });
    const fileContent =
      (await readFileContentOrNull(
        join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
      )) ?? smolToml.stringify({});

    return new CodexcliMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  static async fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    global = false,
    preserveUnowned = false,
  }: ToolMcpFromRulesyncMcpParams): Promise<CodexcliMcp> {
    const paths = this.getSettablePaths({ global });

    const configTomlFilePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const configTomlFileContent = (await readFileContentOrNull(configTomlFilePath)) ?? "";

    let configToml: smolToml.TomlTable;
    try {
      configToml = smolToml.parse(configTomlFileContent || smolToml.stringify({}));
    } catch (error) {
      throw new Error(
        `Failed to parse existing Codex CLI config at ${configTomlFilePath}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const strippedMcpServers = rulesyncMcp.getMcpServers();
    const mcpServersWithCodexFields = Object.fromEntries(
      Object.entries(strippedMcpServers).map(([serverName, serverConfig]) => {
        const rawServer = rulesyncMcp.getRawMcpServer(serverName);
        return [
          serverName,
          {
            ...serverConfig,
            // Only the codex-only fields stripped by `getMcpServers()` need
            // manual re-merging here. Other codex-specific fields (like
            // disabledTools) are preserved by RulesyncMcp's filtering natively.
            ...(isRecord(rawServer) && isEnvVarEntryArray(rawServer.envVars)
              ? { envVars: rawServer.envVars }
              : {}),
            // Both spellings are accepted, so a server config copied straight
            // out of an older codex `config.toml` keeps working (it is written
            // as the current `environment_id`); the canonical camelCase form
            // wins when someone wrote both.
            ...(isRecord(rawServer) && typeof rawServer.experimental_environment === "string"
              ? { experimentalEnvironment: rawServer.experimental_environment }
              : {}),
            ...(isRecord(rawServer) && typeof rawServer.experimentalEnvironment === "string"
              ? { experimentalEnvironment: rawServer.experimentalEnvironment }
              : {}),
            ...(isRecord(rawServer) && rawServer.codexcliTools !== undefined
              ? { codexcliTools: rawServer.codexcliTools }
              : {}),
          },
        ];
      }),
    );
    const converted = convertToCodexFormat(mcpServersWithCodexFields);
    const filteredMcpServers = this.removeEmptyEntries(converted);

    for (const name of Object.keys(converted)) {
      if (!Object.hasOwn(filteredMcpServers, name)) {
        warnWithFallback(
          undefined,
          `MCP server "${name}" had no non-empty configuration and was dropped from the codex CLI config`,
        );
      }
    }

    // Preserve per-tool approval state (`[mcp_servers.<server>.tools.<tool>]`
    // `approval_mode` decisions) that Codex's CLI writes when the user approves
    // an MCP tool. Without re-merging it here a regenerate would wipe the
    // user's saved approvals and re-introduce approval prompts (#1709). It is
    // the only user/CLI-written nested state Codex persists under a server.
    // The table authored through `codexcliTools` is merged over it field by
    // field: an authored field wins, and every saved tool and saved field the
    // source does not name is kept — so authoring only `output_token_limit`
    // for a tool does not wipe the `approval_mode` Codex saved for it.
    // Additive like the Kiro lists, because the CLI-written and the authored
    // entries are the same concept and both are meant to apply.
    const existingMcpServers = isRecord(configToml["mcp_servers"]) ? configToml["mcp_servers"] : {};
    const mergedMcpServers = Object.fromEntries(
      Object.entries(filteredMcpServers).map(([name, serverConfig]) => {
        const existingServer = isRecord(existingMcpServers[name])
          ? existingMcpServers[name]
          : undefined;
        const serverRecord = serverConfig as Record<string, unknown>;
        if (existingServer && isPlainObject(existingServer["tools"])) {
          const tools = omitPrototypePollutionKeys(existingServer["tools"]);
          const authoredTools = isPlainObject(serverRecord["tools"]) ? serverRecord["tools"] : {};
          for (const [toolName, authored] of Object.entries(authoredTools)) {
            const saved = tools[toolName];
            tools[toolName] =
              isPlainObject(saved) && isPlainObject(authored)
                ? { ...omitPrototypePollutionKeys(saved), ...authored }
                : authored;
          }
          return [name, { ...serverRecord, tools }];
        }
        return [name, serverConfig];
      }),
    );

    // `preserveUnownedMcpServers`: the Codex desktop app writes servers of its
    // own (e.g. `node_repl`) into the same `mcp_servers` table, so with the
    // option on every server the sources do not declare is carried over
    // verbatim and the declared ones are laid over it (a declared server wins
    // on a name clash). Rulesync keeps no record of the servers it generated
    // earlier, so a server removed from the sources is kept as well.
    // A declared server is never carried over, even one dropped above (an
    // invalid transport, or no non-empty configuration), so the exclusion is
    // built from every declared name as Codex spells it.
    const declaredCodexNames = new Set(
      Object.keys(mcpServersWithCodexFields).map(
        (name) => normalizeCodexMcpServerName(name).codexName,
      ),
    );
    const outputMcpServers = preserveUnowned
      ? {
          ...Object.fromEntries(
            Object.entries(omitPrototypePollutionKeys(existingMcpServers)).filter(
              ([name]) => !declaredCodexNames.has(name),
            ),
          ),
          ...mergedMcpServers,
        }
      : mergedMcpServers;

    return new CodexcliMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: CODEXCLI_CONFIG_SHARED_FILE_KEY,
        feature: "mcp",
        existingContent: configTomlFileContent,
        // With no server left the key is retracted rather than left as an
        // empty `[mcp_servers]` table, so the file states nothing Rulesync
        // no longer generates.
        patch: {
          mcp_servers: Object.keys(outputMcpServers).length > 0 ? outputMcpServers : undefined,
        },
        filePath: configTomlFilePath,
      }),
      validate,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const mcpServers = (this.toml.mcp_servers ?? {}) as Record<string, unknown>;
    const converted = convertFromCodexFormat(mcpServers);

    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers: converted }, null, 2),
    });
  }

  private static removeEmptyEntries(
    obj: Record<string, unknown> | undefined,
    depth = 0,
  ): Record<string, unknown> {
    if (!obj) return {};
    if (depth > MAX_REMOVE_EMPTY_ENTRIES_DEPTH) {
      warnWithFallback(
        undefined,
        `removeEmptyEntries: maximum recursion depth (${MAX_REMOVE_EMPTY_ENTRIES_DEPTH}) exceeded; empty nested objects may remain`,
      );
      return obj;
    }

    const filtered: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(obj)) {
      if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
      // Skip null values
      if (value === null) continue;

      // Recurse into nested plain objects so empty inner tables (e.g.
      // `env: {}`) are stripped too. Without this, smol-toml emits an
      // empty `[mcp_servers.X.env]` header, which codex CLI rejects for
      // remote (sse/http/streamable_http) transports with:
      //   "env is not supported for streamable_http"
      // Arrays are preserved verbatim — individual array elements are not
      // recursed into because an empty inline table like `[{}, "a"]` in
      // TOML differs from a table header `[mcp_servers.X.env]` that codex
      // CLI rejects. Only plain objects trigger the recursive strip.
      if (isPlainObject(value)) {
        const cleaned = this.removeEmptyEntries(value, depth + 1);
        if (Object.keys(cleaned).length === 0) continue;
        filtered[key] = cleaned;
        continue;
      }

      filtered[key] = value;
    }

    return filtered;
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolMcpForDeletionParams): CodexcliMcp {
    return new CodexcliMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
    });
  }
}
