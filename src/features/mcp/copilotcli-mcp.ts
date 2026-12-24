import { join } from "node:path";

import { CLAUDECODE_MCP_FILE_NAME } from "../../constants/claudecode-paths.js";
import {
  COPILOT_DIR,
  COPILOTCLI_MCP_FILE_NAME,
  COPILOTCLI_PROJECT_MCP_FILE_NAME,
  COPILOTCLI_PROJECT_SETTINGS_DIR_PATH,
  COPILOTCLI_SETTINGS_FILE_NAME,
  GITHUB_DIR,
} from "../../constants/copilot-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import { ValidationResult } from "../../types/ai-file.js";
import { McpServerSchema, type McpServer, type McpServers } from "../../types/mcp.js";
import { ToolFile } from "../../types/tool-file.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { parseJsonc } from "../../utils/jsonc.js";
import { type Logger, warnOnceWithFallback } from "../../utils/logger.js";
import { isPlainObject, isStringArray } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import {
  applySharedConfigPatch,
  parseSharedConfigFile,
  sharedConfigFileKey,
} from "../shared/shared-config-gateway.js";
import {
  declaresNoTransport,
  isRemoteMcpServer,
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
  type ToolMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";
import {
  namespaceToolOnlyMcpKeys,
  readToolOnlyMcpKeys,
  takeToolOnlyMcpKeys,
  type ToolOnlyMcpKey,
} from "./tool-only-mcp-keys.js";

type CopilotcliMcpConfig = {
  mcpServers?: Record<string, McpServer & Record<string, unknown>>;
};

type CopilotcliServerType = NonNullable<McpServer["type"]>;

/**
 * Reached over WebSocket, which Copilot CLI has no transport for. The url is
 * read as well as the declared transport: a `wss://` server that names no
 * transport would otherwise be written as `http`, which is the state the
 * declared-`ws` skip exists to avoid.
 */
const isWebSocketServer = (server: McpServer): boolean => {
  if ((server.type ?? server.transport) === "ws") {
    return true;
  }
  // The same resolution the write side uses, so the two cannot disagree about
  // which url is the one going out. Schemes are case-insensitive.
  const url = resolveRemoteMcpUrl(server);
  return url !== undefined && /^wss?:\/\//i.test(url);
};

/**
 * Copilot CLI knows `stdio`, `local`, `http` and `sse`. `streamable-http` is
 * the MCP spec's name for HTTP and resolves to `http` rather than falling
 * through to `stdio`, where it used to be reported as a server missing its
 * command. A server that states no transport is read from what it carries: a
 * command makes it `stdio`, a url makes it `http`.
 */
const resolveCopilotcliServerType = (server: McpServer): CopilotcliServerType => {
  const declared = server.type ?? server.transport;
  switch (declared) {
    case "sse":
      return "sse";
    case "http":
    case "streamable-http":
      return "http";
    case "stdio":
    case "local":
      return declared;
    default:
      break;
  }

  if (server.command !== undefined) {
    return "stdio";
  }
  return isRemoteMcpServer(server) ? "http" : "stdio";
};

/**
 * Copilot CLI's per-server tool allowlist. `tools` selects which of the
 * server's tools are exposed — `["*"]` (the default) for all, or a list of
 * names — so the canonical `enabledTools` is written under that name rather
 * than passed through as a key the CLI ignores.
 *
 * When a server carries both, the canonical `enabledTools` wins and the native
 * `tools` is dropped with a warning. rulesync owns the generated allowlist, and
 * the `tools` value most likely present is the upstream default `["*"]` — left
 * to win, it would silently discard a real allowlist in favour of "expose every
 * tool", which is the failure this mapping exists to prevent. That is the
 * "canonical wins" branch of the collision rule documented on `enabledTools` in
 * `src/types/mcp.ts`; `kiro-mcp.ts` merges instead (its native names are
 * redundant spellings of additive lists) and `codexcli-mcp.ts` refuses instead
 * (Codex's same-named key means a different thing).
 *
 * `disabledTools` has no counterpart upstream (expressing it would need the
 * server's full tool list), so the target keeps `supportsDisabledTools: false`
 * and the processor strips it before it reaches here.
 *
 * @see https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers
 */
function renameEnabledToolsToTools({
  server,
  serverName,
  logger,
}: {
  server: McpServer;
  serverName: string;
  logger?: Logger;
}): Record<string, unknown> {
  const { enabledTools, ...rest } = server;
  if (enabledTools === undefined) {
    return rest;
  }
  if (rest.tools !== undefined) {
    logger?.warn(
      `[CopilotcliMcp] MCP server ${quoteForLog(serverName)} declares both "tools" and "enabledTools"; keeping "enabledTools" and dropping "tools".`,
    );
  }
  return { ...rest, tools: enabledTools };
}

const MAX_PORT = 65535;

function isValidPort(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 1 && Number(value) <= MAX_PORT;
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return isStringArray(value) && value.length > 0;
}

/**
 * Canonical (Claude Code style) `oauth` keys that map onto a Copilot CLI
 * field. Copilot CLI reads OAuth settings flat on a remote server entry
 * (`oauthClientId`, `oauthScopes`, `oauthPublicClient`, `oauthGrantType`) plus
 * `auth.redirectPort`; the nested `oauth.clientId` / `oauth.callbackPort` it
 * once read are legacy, migrated since v1.0.52 and warned about at startup
 * since v1.0.118.
 */
const COPILOTCLI_OAUTH_KEYS: ReadonlySet<string> = new Set([
  "clientId",
  "callbackPort",
  "scopes",
  "scope",
]);

type OauthFieldMapping = {
  /** Fields to set on the server entry. */
  patch?: Record<string, unknown>;
  /** Why the nested value does not go out. */
  warning?: string;
};

const keptNativeWarning = (nativeKey: string, canonicalKey: string): string =>
  `keeping ${quoteForLog(nativeKey)} and dropping ${quoteForLog(`oauth.${canonicalKey}`)}, which sets the same field.`;

const malformedWarning = (key: string, expected: string): string =>
  `dropping malformed ${quoteForLog(`oauth.${key}`)}: expected ${expected}.`;

function mapOauthClientId({
  oauth,
  server,
}: {
  oauth: Record<string, unknown>;
  server: Record<string, unknown>;
}): OauthFieldMapping {
  const clientId = oauth["clientId"];
  if (clientId === undefined) return {};
  if (Object.hasOwn(server, "oauthClientId")) {
    return { warning: keptNativeWarning("oauthClientId", "clientId") };
  }
  if (typeof clientId === "string" && clientId.trim() !== "") {
    return { patch: { oauthClientId: clientId } };
  }
  return { warning: malformedWarning("clientId", "a non-empty string") };
}

function mapOauthCallbackPort({
  oauth,
  server,
}: {
  oauth: Record<string, unknown>;
  server: Record<string, unknown>;
}): OauthFieldMapping {
  const callbackPort = oauth["callbackPort"];
  if (callbackPort === undefined) return {};
  const auth = server["auth"];
  if (auth !== undefined && !isPlainObject(auth)) {
    return {
      warning:
        'dropping "oauth.callbackPort", since "auth" is not an object to hold "redirectPort".',
    };
  }
  if (isPlainObject(auth) && Object.hasOwn(auth, "redirectPort")) {
    return { warning: keptNativeWarning("auth.redirectPort", "callbackPort") };
  }
  if (!isValidPort(callbackPort)) {
    return { warning: malformedWarning("callbackPort", `a port number between 1 and ${MAX_PORT}`) };
  }
  return { patch: { auth: { ...auth, redirectPort: callbackPort } } };
}

function mapOauthScopes({
  oauth,
  server,
}: {
  oauth: Record<string, unknown>;
  server: Record<string, unknown>;
}): OauthFieldMapping {
  const scopes = oauth["scopes"];
  const scope = oauth["scope"];
  if (scopes === undefined && scope === undefined) return {};
  if (Object.hasOwn(server, "oauthScopes")) {
    return { warning: keptNativeWarning("oauthScopes", scopes !== undefined ? "scopes" : "scope") };
  }
  if (scopes !== undefined) {
    if (!isNonEmptyStringArray(scopes)) {
      return { warning: malformedWarning("scopes", "a non-empty list of strings") };
    }
    return {
      patch: { oauthScopes: scopes },
      ...(scope !== undefined && {
        warning: 'dropping "oauth.scope", since "oauth.scopes" already sets "oauthScopes".',
      }),
    };
  }
  const scopeList = typeof scope === "string" ? scope.split(/\s+/).filter(Boolean) : [];
  if (scopeList.length === 0) {
    return { warning: malformedWarning("scope", "a non-empty space-separated string") };
  }
  return { patch: { oauthScopes: scopeList } };
}

/**
 * Write a remote server's canonical `oauth` object as the flat fields Copilot
 * CLI reads, so the generated config does not carry the deprecated nested
 * shape:
 * - `clientId` (non-empty string) → `oauthClientId`
 * - `callbackPort` (port number) → `auth.redirectPort`, merged into any `auth`
 *   object the server already has
 * - `scopes` (non-empty string list), or else a space-separated `scope`
 *   string → `oauthScopes`
 *
 * A flat field the server already sets wins over its nested spelling, so a
 * value authored for Copilot CLI is never overwritten. Every other `oauth` key
 * (e.g. Claude Code's `authServerMetadataUrl`) has no Copilot CLI counterpart
 * and is dropped with a warning, as is a malformed value or a non-object
 * `oauth`.
 *
 * @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference
 * @see https://github.com/github/copilot-cli/blob/main/changelog.md
 */
function flattenOauthForCopilotcli({
  server,
  serverName,
  logger,
}: {
  server: Record<string, unknown>;
  serverName: string;
  logger?: Logger;
}): Record<string, unknown> {
  const { oauth, ...rest } = server;
  if (oauth === undefined) {
    return rest;
  }
  const warn = (message: string): void => {
    logger?.warn(`[CopilotcliMcp] MCP server ${quoteForLog(serverName)}: ${message}`);
  };
  if (!isPlainObject(oauth)) {
    warn(`dropping "oauth", which must be an object to map onto Copilot CLI's OAuth fields.`);
    return rest;
  }

  for (const key of Object.keys(oauth)) {
    if (!COPILOTCLI_OAUTH_KEYS.has(key)) {
      warn(`dropping ${quoteForLog(`oauth.${key}`)}, which Copilot CLI does not read.`);
    }
  }

  const result: Record<string, unknown> = { ...rest };
  for (const map of [mapOauthClientId, mapOauthCallbackPort, mapOauthScopes]) {
    const { patch, warning } = map({ oauth, server: rest });
    if (warning !== undefined) warn(warning);
    if (patch !== undefined) Object.assign(result, patch);
  }
  return result;
}

/**
 * How {@link COPILOTCLI_ONLY_FIELDS} names the nested `auth.redirectPath`. No
 * server holds a key of this name: import and generate move the value between
 * the namespaced key and the `auth` object themselves.
 */
const AUTH_REDIRECT_PATH_FIELD = "auth.redirectPath";

const isNonBlankString = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/**
 * Copilot CLI fields with no canonical counterpart: the OAuth fields of a
 * remote server, `oauthPublicClient` (`false` for a confidential client with a
 * stored secret), `oauthGrantType` (`"authorization_code"` by default, or
 * `"client_credentials"` for the headless flow) and `auth.redirectPath` (a
 * custom OAuth callback path, v1.0.129), and `oidc`, which turns on
 * OIDC token injection. With `oidc: true` Copilot CLI sends the token as a
 * `Bearer` `Authorization` header to a remote server, and fills in any
 * `GITHUB_COPILOT_OIDC_MCP_TOKEN` / `GITHUB_COPILOT_OIDC_MCP_TOKEN_<SUFFIX>`
 * variable the `env` block of a local server references, so `oidc` is the one
 * field here a local server keeps. They are authored under a
 * `copilotcli`-prefixed key, which import writes, and
 * `RulesyncMcp.getMcpServers()` strips both spellings, so no other tool's
 * config receives them; the generator here reads them back off the unfiltered
 * source and honours the raw Copilot CLI spelling as a fallback, for sources an
 * earlier Rulesync imported and entries copied out of a Copilot CLI config (the
 * `crush*` arrangement in `crush-mcp.ts`).
 *
 * @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference
 */
const COPILOTCLI_ONLY_FIELDS: readonly (ToolOnlyMcpKey & {
  expected: string;
  /** Whether Copilot CLI reads the field on remote (http/sse) servers only. */
  remoteOnly: boolean;
})[] = [
  {
    canonical: "copilotcliOauthPublicClient",
    native: "oauthPublicClient",
    accepts: (value) => typeof value === "boolean",
    expected: "true or false",
    remoteOnly: true,
  },
  {
    canonical: "copilotcliOauthGrantType",
    native: "oauthGrantType",
    accepts: isNonBlankString,
    expected: "a non-blank string",
    remoteOnly: true,
  },
  {
    canonical: "copilotcliOauthRedirectPath",
    native: AUTH_REDIRECT_PATH_FIELD,
    accepts: isNonBlankString,
    expected: "a non-blank string",
    remoteOnly: true,
  },
  {
    canonical: "copilotcliOidc",
    native: "oidc",
    accepts: (value) => typeof value === "boolean",
    expected: "true or false",
    remoteOnly: false,
  },
];

/** The Copilot-only fields a local (stdio) server keeps as well. */
const COPILOTCLI_ONLY_LOCAL_FIELDS = COPILOTCLI_ONLY_FIELDS.filter((field) => !field.remoteOnly);

/**
 * The Copilot-only fields of one raw canonical server entry, so the generator
 * sees them after the shared map stripped them. Each is kept under the key it
 * was written with (the namespaced one wins over the raw Copilot CLI
 * spelling), so a later warning names the key the author wrote.
 *
 * A namespaced value of the wrong type, or a blank `copilotcliOauthGrantType`,
 * never gets here from a validated source: the schema in `src/types/mcp.ts`
 * rejects the whole file. The raw spellings are unknown to the schema, so a raw
 * value of the wrong type, or a blank raw grant type, is dropped here with a
 * warning.
 */
function readCopilotcliOnlyFields({
  serverName,
  rawServer,
  logger,
}: {
  serverName: string;
  rawServer: unknown;
  logger?: Logger;
}): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (!isPlainObject(rawServer)) return result;
  const { found, rejected } = readToolOnlyMcpKeys({
    keys: COPILOTCLI_ONLY_FIELDS,
    rawServer,
    invalidCanonical: "reject",
  });
  for (const { key, value } of found) {
    result[key] = value;
  }
  for (const { entry, key } of rejected) {
    logger?.warn(
      `[CopilotcliMcp] MCP server ${quoteForLog(serverName)}: dropping malformed ${quoteForLog(key)}: expected ${entry.expected}.`,
    );
  }
  return result;
}

/**
 * Split the Copilot-only fields that `readCopilotcliOnlyFields` merged back off
 * a server: `fields` holds the ones this kind of server keeps, under the names
 * Copilot CLI reads, `droppedKeys` the keys (as they were written) of the
 * remote-only ones a local server cannot carry, `rest` everything else.
 */
function takeCopilotcliOnlyFields<T extends Record<string, unknown>>({
  server,
  remote,
}: {
  server: T;
  remote: boolean;
}): {
  fields: Record<string, unknown>;
  droppedKeys: string[];
  rest: T;
} {
  const { taken, rest } = takeToolOnlyMcpKeys({ keys: COPILOTCLI_ONLY_FIELDS, server });
  const fields: Record<string, unknown> = {};
  const droppedKeys: string[] = [];
  for (const { entry, key, value } of taken) {
    if (remote || !entry.remoteOnly) {
      fields[entry.native] = value;
    } else {
      droppedKeys.push(key);
    }
  }
  return { fields, droppedKeys, rest };
}

/**
 * Whether `toolTarget` writes (and reads) Copilot CLI's own MCP config, the one
 * file `oidc` belongs in: the `copilotcli` target's files, and at global scope
 * the `copilot` target, which writes the same `~/.copilot/mcp-config.json`.
 */
function isCopilotcliOwnMcpConfig({
  toolTarget,
  global,
}: {
  toolTarget: string;
  global: boolean;
}): boolean {
  return toolTarget === "copilotcli" || (toolTarget === "copilot" && global);
}

/** The `oidc` entry of {@link COPILOTCLI_ONLY_FIELDS}. */
function copilotcliOidcField(): (typeof COPILOTCLI_ONLY_FIELDS)[number] | undefined {
  return COPILOTCLI_ONLY_FIELDS.find((field) => field.canonical === "copilotcliOidc");
}

/**
 * Say so when a target other than Copilot CLI's own config drops `oidc`.
 *
 * `oidc` makes a client attach an OIDC token to its requests to the server, so
 * it goes out only where Copilot CLI is documented to read it: the
 * `copilotcli` target's files and the global `copilot` target, which writes
 * the same file. Every other target loses the key in
 * `RulesyncMcp.getMcpServers()`. A raw `oidc` used to pass through to those
 * targets, so each server that still spells it that way is named once per run,
 * however many targets drop it; the namespaced `copilotcliOidc` states the
 * intent and stays quiet. Nothing is said for a `disabled` server or for
 * `oidc: false`, whose drop changes nothing. `copilotcli-plugin` keeps the
 * warning its field check gave before the key was stripped, for both
 * spellings. The server's url is never printed.
 */
export function warnCopilotcliOidcNotWritten({
  rulesyncMcp,
  toolTarget,
  global,
  logger,
}: {
  rulesyncMcp: RulesyncMcp;
  toolTarget: string;
  global: boolean;
  logger: Logger;
}): void {
  if (isCopilotcliOwnMcpConfig({ toolTarget, global })) return;
  const oidc = copilotcliOidcField();
  if (oidc === undefined) return;
  for (const [name, server] of Object.entries(rulesyncMcp.getMcpServers())) {
    if (server.disabled === true) continue;
    const rawServer = rulesyncMcp.getRawMcpServer(name);
    if (!isPlainObject(rawServer)) continue;
    const asksForToken = (key: string): boolean =>
      rawServer[key] !== undefined && rawServer[key] !== false;
    if (toolTarget === "copilotcli-plugin") {
      const dropped = [oidc.native, oidc.canonical].filter(asksForToken);
      if (dropped.length > 0) {
        logger.warn(
          `${toolTarget} MCP server ${quoteForLog(name)}: dropping ${dropped.map((key) => quoteForLog(key)).join(", ")}, ` +
            `which Copilot CLI's plugin mcp.json does not accept.`,
        );
      }
      continue;
    }
    if (!asksForToken(oidc.native)) continue;
    // The same text for every target, so a run prints it once per server.
    warnOnceWithFallback(
      logger,
      `MCP server ${quoteForLog(name)}: ${quoteForLog(oidc.native)} is written for the copilotcli target only ` +
        `(and the global copilot target), because it makes GitHub Copilot CLI send an OIDC token to the server, ` +
        `so the other targets drop it. Write it as ${quoteForLog(oidc.canonical)} to say so and silence this warning.`,
    );
  }
}

/**
 * Drop `oidc` from the servers imported from any MCP file but Copilot CLI's
 * own config.
 *
 * Import namespaces Copilot CLI's `oidc` as `copilotcliOidc` (see
 * `nestOauthFromCopilotcli`), and the `copilotcli` generator also honours a
 * raw `oidc` left in the canonical source, for sources an earlier Rulesync
 * imported and entries copied out of a Copilot CLI config. Another tool's
 * file is not Copilot CLI's config, and some are shared by several tools (the
 * workspace `.mcp.json` is read by Claude Code and Copilot CLI alike), so
 * Rulesync cannot tell that a key found there was meant for Copilot CLI;
 * written to the canonical source as it was, it would make the next
 * `copilotcli` generate send an OIDC token to that server. Both spellings are
 * therefore dropped, with a warning unless they are `false`, and the author
 * writes `copilotcliOidc` into the canonical source where the token is meant.
 * The server's url is never printed.
 */
export function dropOidcImportedFromOtherTools({
  rulesyncMcp,
  toolTarget,
  global,
  logger,
}: {
  rulesyncMcp: RulesyncMcp;
  toolTarget: string;
  global: boolean;
  logger?: Logger;
}): RulesyncMcp {
  if (isCopilotcliOwnMcpConfig({ toolTarget, global })) return rulesyncMcp;
  const oidc = copilotcliOidcField();
  const json: unknown = rulesyncMcp.getJson();
  if (oidc === undefined || !isPlainObject(json) || !isPlainObject(json.mcpServers)) {
    return rulesyncMcp;
  }
  const keys = [oidc.native, oidc.canonical];
  let changed = false;
  const mcpServers: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(json.mcpServers)) {
    const found = isPlainObject(server) ? keys.filter((key) => Object.hasOwn(server, key)) : [];
    if (!isPlainObject(server) || found.length === 0) {
      mcpServers[name] = server;
      continue;
    }
    changed = true;
    mcpServers[name] = Object.fromEntries(
      Object.entries(server).filter(([key]) => !found.includes(key)),
    );
    // `false` asks for no token, so dropping it changes nothing.
    if (found.every((key) => server[key] === false)) continue;
    logger?.warn(
      `Import from ${toolTarget}: dropping ${found.map((key) => quoteForLog(key)).join(", ")} from MCP server ` +
        `${quoteForLog(name)}. Rulesync reads it as GitHub Copilot CLI's OIDC token injection only from Copilot CLI's own config; ` +
        `write ${quoteForLog(oidc.canonical)}: true in the rulesync MCP source if Copilot CLI should send this server an OIDC token.`,
    );
  }
  if (!changed) return rulesyncMcp;
  return new RulesyncMcp({
    outputRoot: rulesyncMcp.getOutputRoot(),
    relativeDirPath: rulesyncMcp.getRelativeDirPath(),
    relativeFilePath: rulesyncMcp.getRelativeFilePath(),
    fileContent: JSON.stringify({ ...json, mcpServers }, null, 2),
  });
}

/**
 * Reverse of {@link flattenOauthForCopilotcli}: gather Copilot CLI's flat
 * `oauthClientId`, `auth.redirectPort` and `oauthScopes` back into the
 * canonical `oauth` object, so they reach other tools on the next generate in
 * the shape those tools are translated from. A legacy nested `oauth` object
 * the file still carries is kept as the base, with the flat fields winning, as
 * Copilot CLI's own migration does. `auth` is removed once nothing else is
 * left in it. The Copilot-only fields with no canonical counterpart
 * (`oauthPublicClient`, `oauthGrantType`, `auth.redirectPath`, `oidc`) move to their namespaced keys
 * (see `COPILOTCLI_ONLY_FIELDS`), so they do not reach other tools. A value of
 * the wrong type keeps its Copilot CLI spelling, which `getMcpServers()` strips
 * as well, so it reaches no other tool either; the next generate reports it.
 * The exception is a malformed `auth.redirectPath`: it stays in `auth`, a key
 * Rulesync passes through to every target as authored.
 */
function nestOauthFromCopilotcli(server: Record<string, unknown>): Record<string, unknown> {
  const { oauthClientId, oauthScopes, auth, oauth: legacyOauth, ...rest } = server;
  const oauth: Record<string, unknown> = isPlainObject(legacyOauth) ? { ...legacyOauth } : {};
  const result: Record<string, unknown> = { ...rest };

  if (typeof oauthClientId === "string") {
    oauth["clientId"] = oauthClientId;
  } else if (oauthClientId !== undefined) {
    result["oauthClientId"] = oauthClientId;
  }

  if (isStringArray(oauthScopes)) {
    oauth["scopes"] = oauthScopes;
  } else if (oauthScopes !== undefined) {
    result["oauthScopes"] = oauthScopes;
  }

  const otherAuth = isPlainObject(auth) ? { ...auth } : undefined;
  if (isValidPort(otherAuth?.["redirectPort"])) {
    oauth["callbackPort"] = otherAuth["redirectPort"];
    delete otherAuth["redirectPort"];
  }
  if (isNonBlankString(otherAuth?.["redirectPath"])) {
    result[AUTH_REDIRECT_PATH_FIELD] = otherAuth["redirectPath"];
    delete otherAuth["redirectPath"];
  }
  if (otherAuth === undefined) {
    if (auth !== undefined) result["auth"] = auth;
  } else if (Object.keys(otherAuth).length > 0) {
    result["auth"] = otherAuth;
  }

  if (Object.keys(oauth).length > 0) {
    result["oauth"] = oauth;
  } else if (legacyOauth !== undefined) {
    result["oauth"] = legacyOauth;
  }
  return namespaceToolOnlyMcpKeys({ keys: COPILOTCLI_ONLY_FIELDS, server: result });
}

/**
 * Resolves and sets the transport type for each MCP server config.
 * GitHub Copilot CLI requires the "type" field for each server. A server it
 * cannot express — one that names no transport, or names one it carries no way
 * to reach — is skipped with a warning: every entry in `mcp-config.json`
 * defines a server, and throwing would abort the whole generate run, every
 * target and feature of it, over a single entry.
 */
function addTypeField(mcpServers: McpServers, logger?: Logger): CopilotcliMcpConfig["mcpServers"] {
  const result: NonNullable<CopilotcliMcpConfig["mcpServers"]> = {};

  for (const [name, server] of Object.entries(mcpServers)) {
    const parsed = v.parse(McpServerSchema, server);
    // The shape a Kilo `{"enabled": …}` toggle imports as, which switches off a
    // server some other config layer defines. Copilot CLI has no equivalent.
    if (declaresNoTransport(parsed)) {
      warnAndSkipMcpServer({
        toolName: "GitHub Copilot CLI",
        serverName: name,
        reason: "no transport at all",
        logger,
      });
      continue;
    }

    // Writing it as `http` would leave a `wss://` url under a transport
    // Copilot CLI speaks HTTP to, so it is skipped the way the Kimi Code
    // adapter skips one over the same missing transport.
    if (isWebSocketServer(parsed)) {
      warnAndSkipMcpServer({
        toolName: "GitHub Copilot CLI",
        serverName: name,
        reason: "a WebSocket transport, which it does not support",
        logger,
      });
      continue;
    }

    const type = resolveCopilotcliServerType(parsed);

    if (type === "http" || type === "sse") {
      const url = resolveRemoteMcpUrl(parsed);
      if (url === undefined) {
        warnAndSkipMcpServer({
          toolName: "GitHub Copilot CLI",
          serverName: name,
          reason: "a remote transport but no url",
          logger,
        });
        continue;
      }

      // `httpUrl` is a canonical-only alias; Copilot CLI reads `url`, so the
      // resolved value is written there and the alias does not go out.
      // `disabled` does not go out either: Copilot CLI switches a server off
      // through `disabledMcpServers` in its settings file, written by
      // `CopilotcliMcp.getAuxiliaryFiles`.
      const { httpUrl: _httpUrl, disabled: _disabled, ...rest } = parsed;
      const { fields: copilotcliOnly, rest: withoutCopilotcliOnly } = takeCopilotcliOnlyFields({
        server: rest,
        remote: true,
      });
      const { [AUTH_REDIRECT_PATH_FIELD]: redirectPath, ...flatFields } = copilotcliOnly;
      const flattened = flattenOauthForCopilotcli({
        server: renameEnabledToolsToTools({
          server: withoutCopilotcliOnly,
          serverName: name,
          logger,
        }),
        serverName: name,
        logger,
      });
      result[name] = {
        ...flattened,
        ...(redirectPath !== undefined && {
          auth: { ...(isPlainObject(flattened.auth) && flattened.auth), redirectPath },
        }),
        ...flatFields,
        type,
        url,
      };
      continue;
    }

    // `httpUrl` is a canonical-only alias and does not go out on this branch
    // either, even though a local server has no business carrying one.
    // OAuth applies to remote servers only, and a nested `oauth` object is the
    // legacy shape Copilot CLI warns about at startup, so it does not go out.
    const {
      httpUrl: _localHttpUrl,
      disabled: _localDisabled,
      oauth: localOauth,
      ...local
    } = parsed;
    if (localOauth !== undefined) {
      logger?.warn(
        `[CopilotcliMcp] MCP server ${quoteForLog(name)}: dropping "oauth", which Copilot CLI reads only on remote (http/sse) servers.`,
      );
    }
    // `oidc` is the one Copilot-only field a local server keeps: Copilot CLI
    // injects the token into the `GITHUB_COPILOT_OIDC_MCP_TOKEN*` variables its
    // `env` block references.
    const {
      fields: localCopilotcliOnly,
      droppedKeys: localRemoteOnlyKeys,
      rest: localWithoutCopilotcliOnly,
    } = takeCopilotcliOnlyFields({ server: local, remote: false });
    for (const key of localRemoteOnlyKeys) {
      logger?.warn(
        `[CopilotcliMcp] MCP server ${quoteForLog(name)}: dropping ${quoteForLog(key)}, which Copilot CLI reads only on remote (http/sse) servers.`,
      );
    }
    const command = resolveLocalMcpCommand(parsed);
    const [head, ...tail] = command;
    if (head === undefined) {
      warnAndSkipMcpServer({
        toolName: "GitHub Copilot CLI",
        serverName: name,
        reason: "a local transport but no command",
        logger,
      });
      continue;
    }

    result[name] = {
      ...renameEnabledToolsToTools({
        server: localWithoutCopilotcliOnly,
        serverName: name,
        logger,
      }),
      ...localCopilotcliOnly,
      type,
      command: head,
      ...(tail.length > 0 && { args: tail }),
    };
  }

  return result;
}

/**
 * Removes the "type" field when converting back to rulesync format.
 */
function removeTypeField(config: CopilotcliMcpConfig): McpServers {
  const result: McpServers = {};

  for (const [name, server] of Object.entries(config.mcpServers ?? {})) {
    // `tools` is Copilot CLI's spelling of the canonical `enabledTools`; it is
    // read back so a hand-written allowlist survives an import round-trip. A
    // value the canonical schema cannot hold (e.g. the documented bare `"*"`)
    // stays under `tools` rather than failing validation of the whole file.
    //
    // Copilot CLI's `tools` accepts more than the canonical `enabledTools`
    // shape: `--tools` documents `*`, a comma-separated list, or `""`, so a
    // hand-written or CLI-written entry can be a bare string. Canonical
    // `enabledTools` is `string[]`, and `RulesyncMcp` throws on a schema
    // failure — carrying a string through would reject the WHOLE imported MCP
    // file rather than one key.
    // Copilot CLI's flat OAuth fields are folded back into the canonical
    // `oauth` object first (see `nestOauthFromCopilotcli`). Only a remote
    // server (one with a url) is folded, matching generate, which writes
    // OAuth for remote servers only; a local entry is left as it is, apart from
    // `oidc`, the one Copilot-only field a local server carries too.
    const { tools, ...withoutTools } =
      server.url !== undefined
        ? nestOauthFromCopilotcli(server)
        : namespaceToolOnlyMcpKeys({ keys: COPILOTCLI_ONLY_LOCAL_FIELDS, server });
    const restored = (
      isStringArray(tools)
        ? { ...withoutTools, enabledTools: tools }
        : { ...withoutTools, ...(tools !== undefined && { tools }) }
    ) as McpServers[string];

    if (restored.type !== "stdio") {
      result[name] = restored;
      continue;
    }

    const { type: _, ...rest } = restored;
    result[name] = rest;
  }

  return result;
}

/**
 * The per-checkout MCP file Copilot CLI reads next to `.github/mcp.json`. It is
 * the same file `claudecode` writes, so the shared constant keeps the two in
 * step.
 *
 * @see https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers
 */
const WORKSPACE_MCP_FILE_NAME = CLAUDECODE_MCP_FILE_NAME;

/**
 * The names of the servers in an MCP file (wrapped or bare, as
 * `workspaceMcpServerNames` reads it) that turn on `oidc`. Empty when the file
 * cannot be read as one.
 */
function oidcServerNames(content: string): Set<string> {
  let parsed: unknown;
  try {
    parsed = parseJsonc(content);
  } catch {
    return new Set();
  }
  if (!isPlainObject(parsed)) return new Set();
  const servers = Object.hasOwn(parsed, "mcpServers") ? parsed.mcpServers : parsed;
  if (!isPlainObject(servers)) return new Set();
  return new Set(
    Object.entries(servers)
      .filter(([, server]) => isPlainObject(server) && server.oidc === true)
      .map(([name]) => name),
  );
}

/**
 * The server names a workspace `.mcp.json` defines. Copilot CLI accepts both
 * the `mcpServers` wrapper and the bare format where every top-level key is a
 * server name. Returns `null` when the file cannot be parsed, holds no
 * object, or has an `mcpServers` key that is not an object, so the caller can
 * say so instead of guessing.
 */
function workspaceMcpServerNames(content: string): Set<string> | null {
  let parsed: unknown;
  try {
    parsed = parseJsonc(content);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) {
    return null;
  }
  if (!Object.hasOwn(parsed, "mcpServers")) {
    return new Set(Object.keys(parsed));
  }
  return isPlainObject(parsed.mcpServers) ? new Set(Object.keys(parsed.mcpServers)) : null;
}

/**
 * Warn when a project-root `.mcp.json` hides servers rulesync wrote to
 * `.github/mcp.json`. Copilot CLI ignores a directory's `.github/mcp.json`
 * when the same directory has a `.mcp.json` (changelog: "copilot help mcp now
 * says that a directory's .github/mcp.json is ignored when the same directory
 * has a .mcp.json"), so a stale hand-written file shadows the generated one
 * with no diff to notice.
 *
 * Called by `generate` once every target has written and every sweep has run
 * (see `src/lib/copilotcli-mcp-shadowing.ts`), so the files compared are the
 * ones the run leaves on disk. A `.mcp.json` another target (such as
 * `claudecode`) generates from the same sources is seen after it is rewritten,
 * whatever the target order, and stays quiet when it lists every server
 * `.github/mcp.json` holds. A server scoped to `copilotcli` alone is still
 * reported, since Copilot CLI really will not load it.
 *
 * The warning fires only when the `.mcp.json` lacks a server name in
 * `.github/mcp.json`, or when a server there turns on `oidc` and the
 * `.mcp.json` lists it without: Rulesync writes `oidc` to `.github/mcp.json`
 * only, so the shadowing file silently switches the token injection off. Each
 * server is named in one of the two warnings, never both. The check
 * only ever warns: a file it cannot read is reported, never thrown.
 *
 * @see https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers
 * @see https://github.com/github/copilot-cli/blob/main/changelog.md
 */
export async function warnIfCopilotcliMcpShadowed({
  outputRoot,
  logger,
}: {
  outputRoot: string;
  logger: Logger;
}): Promise<void> {
  const generatedPath = join(GITHUB_DIR, COPILOTCLI_PROJECT_MCP_FILE_NAME);
  let generatedContent: string | null;
  let workspaceContent: string | null;
  try {
    generatedContent = await readFileContentOrNull(join(outputRoot, generatedPath));
    workspaceContent = await readFileContentOrNull(join(outputRoot, WORKSPACE_MCP_FILE_NAME));
  } catch (error) {
    logger.warn(
      `[CopilotcliMcp] Could not read ${WORKSPACE_MCP_FILE_NAME} or ${generatedPath} to check whether ` +
        `${WORKSPACE_MCP_FILE_NAME} hides the generated servers: ${formatError(error)}`,
    );
    return;
  }
  if (generatedContent === null || workspaceContent === null) {
    return;
  }
  const generatedNames = workspaceMcpServerNames(generatedContent);
  if (generatedNames === null || generatedNames.size === 0) {
    return;
  }
  const workspaceNames = workspaceMcpServerNames(workspaceContent);
  if (workspaceNames === null) {
    logger.warn(
      `[CopilotcliMcp] ${WORKSPACE_MCP_FILE_NAME} exists but cannot be read as an MCP config. ` +
        `GitHub Copilot CLI ignores ${generatedPath} when ${WORKSPACE_MCP_FILE_NAME} is in the same directory, ` +
        `so the servers there will not load. Fix or remove ${WORKSPACE_MCP_FILE_NAME}.`,
    );
    return;
  }
  // A server listed in both files loads from the workspace file, where no
  // other target writes `oidc`, so the token injection asked for in the
  // generated file silently does not happen. A server the workspace file
  // lacks does not load at all, which the warning below reports, so it is
  // not named twice.
  const workspaceOidcNames = oidcServerNames(workspaceContent);
  const oidcLost = [...oidcServerNames(generatedContent)].filter(
    (name) => workspaceNames.has(name) && !workspaceOidcNames.has(name),
  );
  if (oidcLost.length > 0) {
    logger.warn(
      `[CopilotcliMcp] ${WORKSPACE_MCP_FILE_NAME} takes precedence over ${generatedPath} in GitHub Copilot CLI, ` +
        `which then ignores ${generatedPath}, so "oidc" is not in effect for these servers and no OIDC token is injected: ` +
        `${oidcLost.map((name) => quoteForLog(name)).join(", ")}. ` +
        `Rulesync writes "oidc" to ${generatedPath} only, so to have GitHub Copilot CLI read it, remove ${WORKSPACE_MCP_FILE_NAME} ` +
        `and stop generating it: a target that writes it (such as claudecode) rewrites it on the next generate.`,
    );
  }
  const missing = [...generatedNames].filter((name) => !workspaceNames.has(name));
  if (missing.length === 0) {
    return;
  }
  logger.warn(
    `[CopilotcliMcp] ${WORKSPACE_MCP_FILE_NAME} takes precedence over ${generatedPath} in GitHub Copilot CLI, ` +
      `which then ignores ${generatedPath}. These servers in ${generatedPath} are missing from ${WORKSPACE_MCP_FILE_NAME} ` +
      `and will not load: ${missing.map((name) => quoteForLog(name)).join(", ")}. ` +
      `Add them to ${WORKSPACE_MCP_FILE_NAME}, also target a tool that generates it (such as claudecode), ` +
      `or remove it and stop generating it.`,
  );
}

/**
 * The Copilot CLI settings file carrying `disabledMcpServers`:
 * `.github/copilot/settings.json` (project) / `~/.copilot/settings.json`
 * (global). Both scopes document the key ("MCP server names to disable. Listed
 * servers are configured but not started"); at repository scope it is
 * union-merged with the user value, so a repository can add names but never
 * remove them.
 *
 * @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference
 */
export function copilotCliSettingsPaths({ global }: { global: boolean }): SharedWritePath {
  return global
    ? { relativeDirPath: COPILOT_DIR, relativeFilePath: COPILOTCLI_SETTINGS_FILE_NAME }
    : {
        relativeDirPath: COPILOTCLI_PROJECT_SETTINGS_DIR_PATH,
        relativeFilePath: COPILOTCLI_SETTINGS_FILE_NAME,
      };
}

type CopilotCliSettings = {
  paths: SharedWritePath;
  /** The file as it is on disk, `""` when it does not exist. */
  existingContent: string;
  /** The parsed document; `null` when the file exists but cannot be parsed. */
  document: Record<string, unknown> | null;
  /** The parse failure behind a `null` document. */
  error?: unknown;
};

async function readCopilotCliSettings({
  outputRoot,
  global,
}: {
  outputRoot: string;
  global: boolean;
}): Promise<CopilotCliSettings> {
  const paths = copilotCliSettingsPaths({ global });
  const existingContent =
    (await readFileContentOrNull(
      join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
    )) ?? "";
  try {
    const document = parseSharedConfigFile({
      fileKey: sharedConfigFileKey(paths),
      fileContent: existingContent,
      filePath: join(paths.relativeDirPath, paths.relativeFilePath),
    });
    return { paths, existingContent, document };
  } catch (error) {
    return { paths, existingContent, document: null, error };
  }
}

/**
 * The names of the servers rulesync actually writes for this target: one
 * `addTypeField` skips (no transport, WebSocket, missing url or command) is
 * not managed, so its name neither gains a toggle nor strips a same-named
 * user-authored entry from the settings file.
 */
function managedServerNames(mcpServers: McpServers): string[] {
  return Object.keys(addTypeField(mcpServers) ?? {});
}

/**
 * Overlays `disabled: true` on the servers the scope's settings file lists in
 * `disabledMcpServers`, so import round-trips the toggle into the canonical
 * config. A settings file that exists but cannot be parsed throws
 * (fail-closed): importing past it would re-enable every disabled server.
 */
async function overlayDisabledServers({
  mcpServers,
  outputRoot,
  global,
}: {
  mcpServers: Record<string, unknown>;
  outputRoot: string;
  global: boolean;
}): Promise<Record<string, unknown>> {
  const settings = await readCopilotCliSettings({ outputRoot, global });
  if (settings.document === null) {
    throw new Error(
      `Cannot import Copilot CLI MCP servers: ${formatError(settings.error)}. ` +
        `Fix the file so disabledMcpServers can be read.`,
      { cause: settings.error },
    );
  }
  const disabled = settings.document.disabledMcpServers;
  if (!isStringArray(disabled) || disabled.length === 0) {
    return mcpServers;
  }
  const servers = { ...mcpServers };
  for (const name of disabled) {
    // Own-property guard: a committed `__proto__` entry must not reach the
    // object's prototype.
    if (!Object.hasOwn(servers, name)) {
      continue;
    }
    const server = servers[name];
    if (isPlainObject(server)) {
      servers[name] = { ...server, disabled: true };
    }
  }
  return servers;
}

/**
 * The servers of the global `~/.copilot/mcp-config.json` that the sources do
 * not declare, kept under `preserveUnownedMcpServers`: the file is shared with
 * `copilot mcp add` and hand edits. A declared server is never taken from the
 * file, even one this run skips (a disabled server whose off switch cannot be
 * written, for example), so the option cannot keep a runnable copy of it.
 */
function unownedServers({
  existing,
  declaredNames,
}: {
  existing: unknown;
  declaredNames: string[];
}): Record<string, unknown> {
  if (!isPlainObject(existing)) {
    return {};
  }
  const declared = new Set(declaredNames);
  return Object.fromEntries(Object.entries(existing).filter(([name]) => !declared.has(name)));
}

/**
 * Auxiliary writer for `disabledMcpServers` in the Copilot CLI settings file.
 * Only that key is owned (through the shared-config gateway), so `deniedUrls`,
 * `disableAllHooks`, `model` and every other setting are preserved. It is a
 * shared, user-owned file and is never deleted.
 */
export class CopilotcliMcpSettings extends ToolFile {
  validate(): ValidationResult {
    return { success: true, error: null };
  }

  override isDeletable(): boolean {
    return false;
  }
}

/**
 * Builds the `disabledMcpServers` update for the Copilot settings file that
 * sits next to `mcp-config.json`. Shared by `copilotcli` and by the global
 * scope of `copilot`, which writes the same `~/.copilot/mcp-config.json`: each
 * resolves its own tool-scoped server block through `toolTarget`, so the two
 * targets produce the same file when their server lists agree.
 */
export async function buildCopilotcliMcpSettingsFiles({
  outputRoot,
  global,
  rulesyncMcp,
  logger,
  toolTarget,
}: {
  outputRoot: string;
  global: boolean;
  rulesyncMcp: RulesyncMcp;
  logger?: Logger;
  toolTarget: "copilotcli" | "copilot";
}): Promise<ToolFile[]> {
  const servers = rulesyncMcp.forTarget({ toolTarget, global }).getMcpServers();
  const managedNames = managedServerNames(servers);
  const disabledNames = managedNames.filter((name) => servers[name]?.disabled === true);

  const settings = await readCopilotCliSettings({ outputRoot, global });
  if (settings.document === null) {
    // Skip only this file: the servers themselves must still be written.
    // `fromRulesyncMcp` already left the disabled ones out.
    logger?.warn(
      `Skipping the Copilot CLI disabledMcpServers update: ${formatError(settings.error)}`,
    );
    return [];
  }

  const existing = settings.document.disabledMcpServers;
  if (existing !== undefined && !isStringArray(existing)) {
    // Rewriting it would silently drop whatever the user put there, so the
    // value is left as it is and the toggle is not updated this run.
    logger?.warn(
      `Skipping the Copilot CLI disabledMcpServers update: the existing value is not an array ` +
        `of server names. Fix it in ${join(settings.paths.relativeDirPath, settings.paths.relativeFilePath)} ` +
        `so rulesync can manage the toggle.`,
    );
    return [];
  }
  const existingDisabled = existing ?? [];
  const managedNameSet = new Set(managedNames);
  // Removal flips an off-switch, so a managed name that is disabled on disk
  // but enabled canonically is called out rather than silently re-enabled.
  const reEnabled = existingDisabled.filter(
    (name) => managedNameSet.has(name) && !disabledNames.includes(name),
  );
  if (reEnabled.length > 0) {
    logger?.warn(
      `Copilot CLI MCP: re-enabling ${reEnabled.join(", ")} — the canonical config does not mark ` +
        `${reEnabled.length === 1 ? "it" : "them"} disabled. Set "disabled": true in ` +
        `.rulesync/mcp.jsonc to keep a managed server off.`,
    );
  }
  const mergedDisabled = [
    ...existingDisabled.filter((name) => !managedNameSet.has(name)),
    ...disabledNames,
  ].toSorted();

  if (mergedDisabled.length === 0 && existing === undefined) {
    return [];
  }
  if (
    isStringArray(existing) &&
    existing.length === mergedDisabled.length &&
    existing.toSorted().every((name, index) => name === mergedDisabled[index])
  ) {
    return [];
  }

  const { paths } = settings;
  const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
  return [
    new CopilotcliMcpSettings({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "mcp",
        existingContent: settings.existingContent,
        patch: { disabledMcpServers: mergedDisabled.length > 0 ? mergedDisabled : undefined },
        filePath,
      }),
      global,
    }),
  ];
}

export class CopilotcliMcp extends ToolMcp {
  private readonly json: CopilotcliMcpConfig;

  constructor(params: ToolMcpParams) {
    super(params);
    this.json = this.fileContent !== undefined ? JSON.parse(this.fileContent) : {};
  }

  getJson(): CopilotcliMcpConfig {
    return this.json;
  }

  /**
   * In global mode, ~/.copilot/mcp-config.json should not be deleted
   * as it may contain other user settings.
   * In project mode, .github/mcp.json is a rulesync-managed workspace MCP file
   * and can be safely deleted.
   */
  override isDeletable(): boolean {
    return !this.global;
  }

  /**
   * - **Project scope**: `<project>/.github/mcp.json` — the Copilot CLI
   *   auto-loads MCP servers from this workspace config file. It uses the
   *   standard `{ "mcpServers": {...} }` shape.
   *   https://github.com/github/copilot-cli (changelog v1.0.61, 2026-06-09)
   * - **Global scope**: `~/.copilot/mcp-config.json` — the personal/global
   *   Copilot CLI MCP configuration.
   */
  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolMcpSettablePaths {
    if (global) {
      return {
        relativeDirPath: COPILOT_DIR,
        relativeFilePath: COPILOTCLI_MCP_FILE_NAME,
      };
    }
    return {
      relativeDirPath: GITHUB_DIR,
      relativeFilePath: COPILOTCLI_PROJECT_MCP_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolMcpFromFileParams): Promise<CopilotcliMcp> {
    const paths = this.getSettablePaths({ global });
    const fileContent =
      (await readFileContentOrNull(
        join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
      )) ?? '{"mcpServers":{}}';
    const json = JSON.parse(fileContent);
    const newJson = {
      ...json,
      mcpServers: await overlayDisabledServers({
        mcpServers: json.mcpServers ?? {},
        outputRoot,
        global,
      }),
    };

    return new CopilotcliMcp({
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
    preserveUnowned = false,
  }: ToolMcpFromRulesyncMcpParams): Promise<CopilotcliMcp> {
    const paths = this.getSettablePaths({ global });

    const fileContent =
      (await readFileContentOrNull(
        join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
      )) ?? JSON.stringify({ mcpServers: {} }, null, 2);
    const json = JSON.parse(fileContent);

    // The off-switch for a disabled server lives in the settings file (written
    // by `getAuxiliaryFiles`). When that file exists but cannot be parsed, or
    // its `disabledMcpServers` is not a string array (left untouched), the
    // switch cannot be written — so the disabled server's runnable definition
    // is not written either, or it would simply start (fail-closed).
    const settings = await readCopilotCliSettings({ outputRoot, global });
    const existingDisabled = settings.document?.disabledMcpServers;
    const offSwitchBlocker =
      settings.document === null
        ? "cannot be parsed"
        : existingDisabled !== undefined && !isStringArray(existingDisabled)
          ? "has a disabledMcpServers value that is not an array of server names"
          : undefined;
    // The Copilot-only fields are stripped by `getMcpServers()` so they
    // cannot leak into other tools' configs; read them back off the unfiltered
    // source JSON.
    const mcpServers = Object.fromEntries(
      Object.entries(rulesyncMcp.getMcpServers())
        .filter(([name, server]) => {
          if (server.disabled !== true || offSwitchBlocker === undefined) {
            return true;
          }
          logger?.warn(
            `[CopilotcliMcp] Skipping disabled MCP server "${name}": ` +
              `${join(settings.paths.relativeDirPath, settings.paths.relativeFilePath)} ` +
              `${offSwitchBlocker}, so disabledMcpServers cannot be written to switch it off.`,
          );
          return false;
        })
        .map(([name, server]) => [
          name,
          {
            ...server,
            ...readCopilotcliOnlyFields({
              serverName: name,
              rawServer: rulesyncMcp.getRawMcpServer(name),
              logger,
            }),
          },
        ]),
    );

    // Convert rulesync format to Copilot CLI format (add "type": "stdio")
    const copilotCliMcpServers = addTypeField(mcpServers, logger);
    const mcpJson = {
      ...json,
      mcpServers:
        global && preserveUnowned
          ? {
              ...unownedServers({
                existing: json.mcpServers,
                declaredNames: Object.keys(rulesyncMcp.getMcpServers()),
              }),
              ...copilotCliMcpServers,
            }
          : copilotCliMcpServers,
    };

    return new CopilotcliMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify(mcpJson, null, 2),
      validate,
      global,
    });
  }

  /**
   * `disabledMcpServers` lives in the Copilot CLI settings file the hooks and
   * permissions features also write. Declared here so the write-order
   * derivation sees this feature as one of that file's writers — it is not a
   * settable path, since the servers themselves live in the MCP file.
   */
  static getExtraSharedWritePaths({
    global = false,
  }: { global?: boolean } = {}): SharedWritePath[] {
    return [copilotCliSettingsPaths({ global })];
  }

  /**
   * Routes the canonical `disabled: true` to `disabledMcpServers`, the key
   * Copilot CLI actually consults: an MCP file entry has no `disabled` field.
   * rulesync owns the toggle for the servers it writes; names it does not
   * manage keep their existing state. The file is not created or touched when
   * there is nothing to disable and nothing to retract, nor when the existing
   * `disabledMcpServers` is not a string array (left as is, with a warning).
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
    return buildCopilotcliMcpSettingsFiles({
      outputRoot,
      global,
      rulesyncMcp,
      logger,
      toolTarget: "copilotcli",
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    // Convert Copilot CLI format back to rulesync format (remove "type" field)
    const mcpServers = removeTypeField(this.json);
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers }, null, 2),
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): CopilotcliMcp {
    return new CopilotcliMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
